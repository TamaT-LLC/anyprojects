import type { AcpSessionEvent } from "@anyprojects/acp-adapters";
import { ANYPROJECTS_MCP_SERVER_NAME } from "@anyprojects/mcp-bridge";
import { isCurrentLocalFolder } from "../../git/worktree.js";
import { resolveThreadTrustLevel } from "../../orchestrator/evidence.js";
import { isTurnActive } from "../../orchestrator/state-machine.js";
import { SECRET_PATH_DENIAL } from "../../security/secret-paths.js";
import { resolvedModel } from "../model-catalog.js";
import { boundedToolOutput } from "../tool-output.js";
import { uncachedTurnTokens } from "./context-hygiene.js";
import {
  CHAT_SCOPE,
  htmlToolDisplay,
  inferElicitationSourceKind,
  isElicitationAllowedForTurn,
  isPlaceholderToolSummary,
  normalizeToolCallDisplay,
  type ProjectRepository,
  requestsPrivilegeEscalation,
  resolveEffectivePermissionMode,
  sanitizeToolAttribution,
  summarizeToolOutput,
  type ThreadRole,
  type ToolAutoDenyReason,
} from "./contracts.js";
import { join } from "./filesystem.js";
import { flushActiveMessage, getActiveMessageText } from "./message-buffer.js";
import {
  allowsStagedAttachmentAccess,
  attachmentTargetPaths,
  boundaryInput,
  COORDINATOR_ALLOWED_TOOL_KINDS,
  canonicalizeForBoundaryCheck,
  DENY_COORDINATOR,
  escalate,
  evaluatePermissionPolicyDetailed,
  formatPermissionInputSummary,
  isEagerBuiltin,
  type PermissionPolicyResult,
  privilegedInputSummary,
  resolveFolderTargets,
  resolvePermissionMcpServer,
  summarizeInput,
  WORKER_FILE_WRITE_TOOL_KINDS,
  writableFolders,
} from "./permission-policy.js";
import {
  cleanupElicitationRoute,
  deferFolderPermission,
  folderTargetsUnchanged,
  syncTurnBudgetTimer,
} from "./permission-routing.js";
import type { SessionRuntime } from "./runtime.js";
import type {
  ActiveTurnContext,
  PendingElicitationRoute,
  SessionHandle,
  ToolCallMetaEntry,
} from "./types.js";

const BLOB_INLINE_THRESHOLD_BYTES = 64 * 1024;

export async function handleAcpEvent(
  runtime: SessionRuntime,
  turnCtx: ActiveTurnContext,
  session: SessionHandle,
  event: AcpSessionEvent,
): Promise<void> {
  if (
    (event.type !== "TurnEnded" && (turnCtx.cancelled || turnCtx.finished)) ||
    turnCtx.sessionHandle !== session ||
    runtime.shuttingDown
  ) {
    if (event.type === "ElicitationRequested") {
      session.client.resolveElicitation(event.requestId, { action: "cancel" });
    }
    return;
  }

  const { projectId, threadId, turnId } = turnCtx;

  // 接続先が矛盾した後は、先に記録した拒否理由にも表示用の接続先を残さない。
  if (
    "mcpServerConflict" in event &&
    event.mcpServerConflict &&
    !(event.type === "PermissionRequested" && event.syntheticToolCallId)
  ) {
    const meta: ToolCallMetaEntry = turnCtx.toolCallMetaMap.get(event.toolCallId) ?? {};
    meta.mcpServerConflict = true;
    if (meta.denial?.mcpServer)
      meta.denial = sanitizeToolAttribution({ ...meta.denial, mcpServer: "" });
    turnCtx.toolCallMetaMap.set(event.toolCallId, meta);
  }

  switch (event.type) {
    case "PermissionAutoAllowed": {
      if (event.sessionId !== session.acpSessionId) break;
      const meta: ToolCallMetaEntry = turnCtx.toolCallMetaMap.get(event.toolCallId) ?? {};
      delete meta.denial;
      meta.ran = true;
      turnCtx.toolCallMetaMap.set(event.toolCallId, meta);
      break;
    }
    case "TextDelta":
    case "ThoughtDelta": {
      if (event.text.length === 0) {
        return;
      }
      turnCtx.budgetTimer?.recordActivity();
      const role = event.type === "TextDelta" ? "assistant" : "thought";

      // If transitioning between thought and assistant text, close the previous message cleanly
      if (turnCtx.activeMessage && turnCtx.activeMessage.role !== role) {
        await flushActiveMessage(runtime, turnCtx);
      }

      if (!turnCtx.activeMessage) {
        const messageId = runtime.nextId();
        // Invariant I1: Commit & broadcast `message.started` BEFORE any stream frame
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "StartMessage",
            projectId,
            threadId,
            turnId,
            messageId,
            role,
          },
        });
        turnCtx.activeMessage = { messageId, role, chunks: [], joinedText: "" };
      }

      const active = turnCtx.activeMessage;
      active.chunks.push(event.text);
      active.joinedText = null;

      // Ephemeral stream push (Invariants I2 & I4)
      runtime.wsGateway.appendStreamDelta(active.messageId, projectId, threadId, event.text);

      // Journal 250-500ms throttled UPSERT (joins chunks lazily on flush, not per token)
      runtime.journalDb.recordInflight({
        messageId: active.messageId,
        threadId,
        turnId,
        getText: () => getActiveMessageText(active),
      });
      break;
    }

    case "ToolCallStarted": {
      turnCtx.budgetTimer?.recordActivity();
      await flushActiveMessage(runtime, turnCtx);
      const toolCallId = runtime.nextId();
      turnCtx.toolCallIdMap.set(event.toolCallId, toolCallId);
      const wtPath = runtime.commandQueue.getState().worktrees[threadId]?.worktreePath ?? null;
      const normalized = normalizeToolCallDisplay({
        hasExplicitToolName: event.hasExplicitToolName,
        mcpServer: event.mcpServer,
        toolName: event.toolName,
        title: event.title,
        toolKind: event.toolKind,
        rawInput: event.rawInput,
        worktreePath: wtPath,
      });
      const meta: ToolCallMetaEntry = turnCtx.toolCallMetaMap.get(event.toolCallId) ?? {};
      if (event.status === "in_progress" && !event.implicitStatus) meta.ran = true;
      meta.display = {
        displayServer: event.mcpServer,
        toolName: event.toolName,
        toolKind: event.toolKind,
        persistedToolKind: event.toolKind,
        title: event.title,
        ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
        normalizedToolName: normalized.toolName,
        normalizedSummary: normalized.inputSummary,
        updatedCount: 0,
      };
      turnCtx.toolCallMetaMap.set(event.toolCallId, meta);
      await runtime.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordToolCallStarted",
          projectId,
          threadId,
          turnId,
          toolCallId,
          acpToolCallId: event.toolCallId,
          toolName: normalized.toolName,
          toolKind: event.toolKind,
          inputSummary: normalized.inputSummary,
        },
      });
      break;
    }

    case "ToolCallUpdated": {
      turnCtx.budgetTimer?.recordActivity();
      const toolCallId = turnCtx.toolCallIdMap.get(event.toolCallId);
      let meta = turnCtx.toolCallMetaMap.get(event.toolCallId);
      if (event.status === "in_progress" && !meta?.denial) {
        meta ??= {};
        meta.ran = true;
        turnCtx.toolCallMetaMap.set(event.toolCallId, meta);
      }
      const prevMeta = meta?.display;
      if (!toolCallId || !prevMeta) {
        break;
      }
      const mergedToolName = event.toolName ?? prevMeta.toolName;
      const mergedToolKind = event.toolKind ?? prevMeta.toolKind;
      const mergedTitle = event.title ?? prevMeta.title;
      const mergedRawInput = event.rawInput !== undefined ? event.rawInput : prevMeta.rawInput;
      const wtPath = runtime.commandQueue.getState().worktrees[threadId]?.worktreePath ?? null;
      const normalized = normalizeToolCallDisplay({
        hasExplicitToolName: event.hasExplicitToolName,
        mcpServer: event.mcpServer ?? prevMeta.displayServer,
        toolName: mergedToolName,
        title: mergedTitle,
        toolKind: mergedToolKind,
        rawInput: mergedRawInput,
        worktreePath: wtPath,
      });
      const changed =
        normalized.toolName !== prevMeta.normalizedToolName ||
        mergedToolKind !== prevMeta.persistedToolKind ||
        normalized.inputSummary !== prevMeta.normalizedSummary;
      // ACP は両項目を別々に送るため、それぞれ最新の参照だけを保持し終端で要約する。
      if (event.rawOutput !== undefined) prevMeta.lastRawOutput = event.rawOutput;
      if (event.content !== undefined) prevMeta.lastContent = event.content;
      prevMeta.displayServer = event.mcpServer ?? prevMeta.displayServer;
      prevMeta.toolName = mergedToolName;
      prevMeta.toolKind = mergedToolKind;
      prevMeta.title = mergedTitle;
      if (mergedRawInput !== undefined) {
        prevMeta.rawInput = mergedRawInput;
      }
      if (
        changed &&
        prevMeta.updatedCount < 2 &&
        !isPlaceholderToolSummary(normalized.toolName, normalized.inputSummary)
      ) {
        prevMeta.normalizedToolName = normalized.toolName;
        prevMeta.persistedToolKind = mergedToolKind;
        prevMeta.normalizedSummary = normalized.inputSummary;
        prevMeta.updatedCount += 1;
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RecordToolCallUpdated",
            projectId,
            threadId,
            turnId,
            toolCallId,
            toolName: normalized.toolName,
            toolKind: mergedToolKind,
            inputSummary: normalized.inputSummary,
          },
        });
      }
      break;
    }

    case "ToolCallCompleted": {
      turnCtx.budgetTimer?.recordActivity();
      const wtPath = runtime.commandQueue.getState().worktrees[threadId]?.worktreePath ?? null;
      let toolCallId = turnCtx.toolCallIdMap.get(event.toolCallId);
      const role = runtime.commandQueue.getState().threads[threadId]?.role;
      const meta = turnCtx.toolCallMetaMap.get(event.toolCallId);
      let prevMeta = meta?.display;
      if (!toolCallId) {
        toolCallId = runtime.nextId();
        turnCtx.toolCallIdMap.set(event.toolCallId, toolCallId);
        const normStart = normalizeToolCallDisplay({
          hasExplicitToolName: event.hasExplicitToolName,
          mcpServer: event.mcpServer,
          toolName: event.toolName ?? "tool",
          title: event.title ?? event.toolName ?? "tool",
          toolKind: event.toolKind ?? "other",
          rawInput: event.rawInput,
          worktreePath: wtPath,
        });
        prevMeta = {
          toolName: event.toolName ?? "tool",
          toolKind: event.toolKind ?? "other",
          persistedToolKind: event.toolKind ?? "other",
          title: event.title ?? event.toolName ?? "tool",
          ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
          normalizedToolName: normStart.toolName,
          normalizedSummary: normStart.inputSummary,
          updatedCount: 0,
        };
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RecordToolCallStarted",
            projectId,
            threadId,
            turnId,
            toolCallId,
            acpToolCallId: event.toolCallId,
            toolName: normStart.toolName,
            toolKind: event.toolKind ?? "other",
            inputSummary: normStart.inputSummary,
          },
        });
      }

      let metadataUpdates: {
        toolName?: string;
        toolKind?: string;
        inputSummary?: string;
      } = {};
      if (prevMeta) {
        const mergedToolName = event.toolName ?? prevMeta.toolName;
        const mergedToolKind = event.toolKind ?? prevMeta.toolKind;
        const mergedTitle = event.title ?? prevMeta.title;
        const mergedRawInput = event.rawInput !== undefined ? event.rawInput : prevMeta.rawInput;
        const normalized = normalizeToolCallDisplay({
          hasExplicitToolName: event.hasExplicitToolName,
          mcpServer: event.mcpServer ?? prevMeta.displayServer,
          toolName: mergedToolName,
          title: mergedTitle,
          toolKind: mergedToolKind,
          rawInput: mergedRawInput,
          worktreePath: wtPath,
        });
        if (
          !isPlaceholderToolSummary(normalized.toolName, normalized.inputSummary) &&
          (normalized.toolName !== prevMeta.normalizedToolName ||
            mergedToolKind !== prevMeta.persistedToolKind ||
            normalized.inputSummary !== prevMeta.normalizedSummary)
        ) {
          metadataUpdates = {
            toolName: normalized.toolName,
            toolKind: mergedToolKind,
            inputSummary: normalized.inputSummary,
          };
        }
      }

      const outputSummary = summarizeToolOutput(
        event.rawOutput ?? prevMeta?.lastRawOutput,
        event.content ?? prevMeta?.lastContent,
        event.status,
      );
      let outputBlobSha256: string | null = null;
      const outputPayload = event.rawOutput ?? event.content;
      if (outputPayload !== undefined) {
        const serialized =
          typeof outputPayload === "string" ? outputPayload : JSON.stringify(outputPayload);
        if (
          serialized.length * 3 > BLOB_INLINE_THRESHOLD_BYTES &&
          Buffer.byteLength(serialized, "utf8") > BLOB_INLINE_THRESHOLD_BYTES
        ) {
          outputBlobSha256 = runtime.mainDb.putBlob(
            boundedToolOutput(serialized),
            "application/json",
            runtime.now(),
          ).sha256;
        }
      }

      await runtime.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordToolCallCompleted",
          projectId,
          threadId,
          turnId,
          toolCallId,
          status: event.status,
          failureAttribution:
            event.status === "completed"
              ? null
              : (meta?.denial ??
                (event.status === "failed"
                  ? sanitizeToolAttribution({
                      cause: meta?.ran ? "execution_error" : "unconfirmed",
                      toolName: event.hasExplicitToolName
                        ? (event.toolName ?? "unknown")
                        : "unknown",
                      engine: session.engine,
                      ...(role ? { role } : {}),
                      toolKind: event.toolKind ?? prevMeta?.toolKind ?? "other",
                      mcpServer: meta?.mcpServerConflict ? "" : (event.mcpServer ?? ""),
                    })
                  : null)),
          outputSummary,
          outputBlobSha256,
          ...metadataUpdates,
        },
      });
      turnCtx.toolCallMetaMap.delete(event.toolCallId);
      break;
    }

    case "PermissionRequested": {
      if (event.requestSignal.aborted) break;
      const state = runtime.commandQueue.getState();
      const thread = state.threads[threadId];
      const role: ThreadRole = thread?.role ?? "worker";
      const turn = state.turns[turnId];
      const activeTurnTrust =
        thread?.projectId === projectId &&
        turn?.threadId === threadId &&
        turn.trustLevel === "trusted"
          ? resolveThreadTrustLevel(state, threadId, turnId)
          : "untrusted";
      const hasExplicitToolName = event.hasExplicitToolName !== false;
      const resolvedMcpServer = event.mcpServerConflict
        ? undefined
        : resolvePermissionMcpServer({
            toolName: event.toolName,
            rawInput: event.rawInput,
            ...(event.mcpServer !== undefined ? { mcpServer: event.mcpServer } : {}),
            hasExplicitToolName,
          });
      const privileged = requestsPrivilegeEscalation(
        event.rawInput,
        event.toolKind === "execute" ? event.title : undefined,
      );
      // 権限要求が開始通知に先行することがある。表示用の RPC ID では照合しない。
      const meta: ToolCallMetaEntry = event.syntheticToolCallId
        ? {}
        : (turnCtx.toolCallMetaMap.get(event.toolCallId) ?? {});
      if (!event.syntheticToolCallId) turnCtx.toolCallMetaMap.set(event.toolCallId, meta);
      const recordDecision = (
        decision: "approved" | "denied",
        policyReason?: ToolAutoDenyReason,
      ) => {
        if (decision === "approved") {
          delete meta.denial;
          meta.ran = true;
          return;
        }
        meta.denial = sanitizeToolAttribution({
          cause: policyReason ? "auto_denied" : "user_denied",
          toolName: event.hasExplicitToolName === true ? event.toolName : "unknown",
          ...(policyReason ? { policyReason } : {}),
          engine: session.engine,
          role,
          toolKind: event.toolKind,
          mcpServer: meta.mcpServerConflict ? "" : (resolvedMcpServer ?? ""),
        });
      };
      let attachmentViolation = false;
      const store = runtime.wsGateway.attachments;
      const target = boundaryInput(
        event.rawInput,
        event.toolKind,
        hasExplicitToolName ? event.toolName : "",
        isEagerBuiltin(
          session.engine,
          session.catalogRole,
          event.toolName,
          event.hasExplicitToolName,
        ),
        resolvedMcpServer,
      );
      const paths = attachmentTargetPaths(
        target.input,
        target.kind,
        session.cwd,
        store?.root,
        event.rawInput,
      );
      if (store && paths) {
        const stagedAttachmentPaths =
          event.toolKind === "read" &&
          thread?.projectId === projectId &&
          activeTurnTrust === "trusted" &&
          !resolvedMcpServer &&
          !event.mcpServerConflict &&
          !event.invalidWrapperArguments
            ? new Set(
                runtime.mainDb
                  .listMessageAttachmentsForThread(threadId)
                  .map((a) => canonicalizeForBoundaryCheck(store.stagePath(a))),
              )
            : null;
        const allowed = allowsStagedAttachmentAccess(paths, stagedAttachmentPaths);
        attachmentViolation =
          (role === "coordinator" || thread?.readOnly === true) &&
          !COORDINATOR_ALLOWED_TOOL_KINDS.has(event.toolKind);
        if (!attachmentViolation) {
          const decision = allowed && !privileged ? "approved" : "denied";
          recordDecision(decision, allowed ? "policy_denied" : "deny_attachment_boundary");
          session.client.resolvePermission(event.requestId, { decision });
          break;
        }
      }
      // 書き込みの許可範囲はロックの空き状況から独立させ、待機した場合は再評価する。
      const evaluate = () => {
        const state = runtime.commandQueue.getState();
        const thread = state.threads[threadId];
        const worktree = state.worktrees[threadId] ?? runtime.mainDb.getThreadWorktree(threadId);
        const activePlan = thread?.planId ? state.executionPlans[thread.planId] : undefined;
        const extraAllowedCommands =
          activePlan && activePlan.status === "running" && activeTurnTrust !== "untrusted"
            ? activePlan.permissionEnvelope.extraAllowedCommands
            : undefined;
        const localFolders =
          thread &&
          thread.projectId !== CHAT_SCOPE &&
          (thread.role === "worker" || thread.role === "chat")
            ? runtime.commandQueue
                .getRepositoriesForProject(thread.projectId)
                .filter((r) => r.kind === "folder")
            : [];
        const additionalReadableRoots: string[] =
          activeTurnTrust === "trusted" &&
          (event.toolKind === "read" || event.toolKind === "search")
            ? localFolders.filter(isCurrentLocalFolder).map((folder) => folder.rootPath)
            : [];
        if (
          activeTurnTrust === "trusted" &&
          thread?.role === "worker" &&
          thread.projectId !== CHAT_SCOPE &&
          (event.toolKind === "read" || event.toolKind === "search")
        ) {
          // メインチェックアウトの未追跡ファイルを自動許可の対象に含めない。
          for (const [tid, candidate] of Object.entries(state.worktrees)) {
            const owner = state.threads[tid];
            if (tid !== threadId && owner?.projectId === projectId && owner.status !== "archived") {
              additionalReadableRoots.push(candidate.worktreePath);
            }
          }
        }
        const assignedFolder =
          thread?.role === "worker"
            ? localFolders.find(
                (folder) =>
                  folder.id === thread.repoId &&
                  folder.rootPath === session.cwd &&
                  isCurrentLocalFolder(folder),
              )
            : undefined;
        const assignedWritable = thread ? writableFolders(thread, localFolders) : [];
        const unassignedFolders = localFolders.filter(
          (folder) => !assignedWritable.includes(folder),
        );
        const assignedTargets = resolveFolderTargets(
          event.rawInput,
          event.toolKind,
          session.cwd,
          assignedWritable,
        );
        const unassignedTargets = resolveFolderTargets(
          event.rawInput,
          event.toolKind,
          session.cwd,
          unassignedFolders,
        );
        const policyResult: PermissionPolicyResult = attachmentViolation
          ? DENY_COORDINATOR
          : evaluatePermissionPolicyDetailed({
              engine: session.engine,
              catalogRole: session.catalogRole,
              mcpServerConflict: event.mcpServerConflict === true,
              invalidWrapperArguments: event.invalidWrapperArguments === true,
              privileged,
              secretsDir: join(runtime.dataDir, "secrets"),
              toolCwd: session.cwd,
              permissionMode: resolveEffectivePermissionMode(state.projects[projectId], thread),
              role,
              toolName: event.toolName,
              toolKind: event.toolKind,
              rawInput: event.rawInput,
              ...(resolvedMcpServer !== undefined ? { mcpServer: resolvedMcpServer } : {}),
              ...(event.hasExplicitToolName !== undefined
                ? { hasExplicitToolName: event.hasExplicitToolName }
                : {}),
              additionalReadableRoots,
              additionalWritableRoots: assignedWritable.map((folder) => folder.rootPath),
              ...unassignedTargets,
              worktreePath:
                role === "chat"
                  ? session.cwd
                  : (worktree?.worktreePath ??
                    assignedFolder?.rootPath ??
                    (thread?.repoId === null ? session.cwd : null)),
              ...(thread?.readOnly === true ? { readOnly: true } : {}),
              trustLevel: activeTurnTrust,
              ...(extraAllowedCommands ? { extraAllowedCommands } : {}),
            });

        // 内蔵 MCP のパスを持たない引数は、操作先不明のフォルダ書き込みではない。
        const expandUnresolvedTargets = resolvedMcpServer !== ANYPROJECTS_MCP_SERVER_NAME;
        const needed = new Set(
          expandUnresolvedTargets && assignedTargets.hasUnresolvableTarget
            ? assignedWritable
            : assignedTargets.matchedFolders,
        );
        if (
          assignedFolder &&
          (WORKER_FILE_WRITE_TOOL_KINDS.has(event.toolKind) || event.toolKind === "execute")
        )
          needed.add(assignedFolder);
        const protectedTargets =
          expandUnresolvedTargets && unassignedTargets.hasUnresolvableTarget
            ? unassignedFolders.filter(isCurrentLocalFolder)
            : unassignedTargets.matchedFolders;
        return {
          policyResult,
          neededFolders: [...needed],
          folders: [...new Set([...needed, ...protectedTargets])],
        };
      };

      const initial = evaluate();
      const keys = initial.neededFolders.map((folder) => folder.rootPath);
      const respond = async (
        policyResult: PermissionPolicyResult,
        folders: readonly ProjectRepository[],
      ) => {
        const policy = policyResult.outcome;
        if (policy === "auto_allow") {
          if (session.client.resolvePermission(event.requestId, { decision: "approved" })) {
            runtime.folderWriters.markInUse(turnId, keys);
            recordDecision("approved");
          } else {
            runtime.folderWriters.releaseUnusedKeys(turnId, keys);
          }
          return;
        }

        // ACP は名前がない場合に、引数を含み得る表示タイトルを toolName に補う。
        // 永続化する表示だけを整形し、上のポリシー判定には元の入力を使う。
        const html = htmlToolDisplay(event.toolName, event.title, event.rawInput, {
          hasExplicitToolName,
          mcpServer: resolvedMcpServer,
        });
        const recordedToolName = html?.toolName ?? event.toolName;
        if (policy === "deny_coordinator" || policy === "deny_secret") {
          recordDecision(
            "denied",
            attachmentViolation
              ? "deny_attachment_boundary"
              : policy === "deny_coordinator" && thread?.readOnly
                ? "read_only"
                : policy,
          );
          const hint = "Use read_repo_file, git_diff, search_files, list_files, git_summary.";
          session.client.resolvePermission(event.requestId, {
            decision: "denied",
            ...(policy === "deny_coordinator" ? { hint } : {}),
          });
          const subject = role === "coordinator" ? "Coordinator" : "read-only worker";
          await runtime.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "RecordCoordinatorViolation",
              projectId,
              violationId: runtime.nextId(),
              threadId,
              turnId,
              kind: "disallowed_tool",
              detail:
                policy === "deny_secret"
                  ? SECRET_PATH_DENIAL
                  : `Mechanically denied ${subject} tool "${recordedToolName}" (kind=${event.toolKind}). ${hint} ${summarizeInput(event.title, event.rawInput, html)}`,
            },
          });
          return;
        }

        const inputSummary = privileged
          ? privilegedInputSummary(event.title, event.rawInput, resolvedMcpServer)
          : formatPermissionInputSummary(event.title, event.rawInput, resolvedMcpServer, html);
        if (
          inputSummary === null ||
          (privileged &&
            (event.invalidPermissionOptions ||
              (event.options.length > 0 &&
                !event.options.some((option) => option.kind === "allow_once"))))
        ) {
          session.client.resolvePermission(event.requestId, { decision: "denied" });
          recordDecision("denied", "policy_denied");
          console.warn(
            "特権コマンドを拒否しました",
            inputSummary === null
              ? "確認できない長さです（上限 4,000 文字）"
              : "今回だけの承認（allow_once）を確認できません",
          );
          return;
        }
        const permissionId = runtime.nextId();
        runtime.pendingPermissions.set(permissionId, {
          folders,
          resolveFolders: () => evaluate().folders,
          requestSignal: event.requestSignal,
          recordDecision,
          permissionId,
          threadId,
          turnId,
          acpRequestId: event.requestId,
          sessionHandle: session,
        });
        try {
          await runtime.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "RequestPermission",
              projectId,
              threadId,
              turnId,
              permissionId,
              engineGeneration: session.generation,
              acpRequestId: event.requestId,
              toolName: recordedToolName,
              toolKind: event.toolKind,
              inputSummary,
              ...(privileged ? { privileged: true } : {}),
              trustLevel: activeTurnTrust,
              origin: "acp",
              ...(policyResult.outcome === "escalate"
                ? { escalationReason: policyResult.escalationReason }
                : {}),
            },
          });
        } catch {
          runtime.pendingPermissions.delete(permissionId);
          if (!event.requestSignal.aborted)
            session.client.resolvePermission(event.requestId, { outcome: "cancelled" });
        }
      };

      if (
        initial.policyResult.outcome !== "auto_allow" ||
        runtime.folderWriters.tryAcquireAll(turnId, keys, turnCtx.threadId)
      ) {
        await respond(initial.policyResult, initial.folders);
        break;
      }
      deferFolderPermission(
        runtime,
        turnCtx,
        session,
        event.requestId,
        event.requestSignal,
        keys,
        () => {
          const latest = evaluate();
          let { policyResult } = latest;
          if (
            policyResult.outcome !== "auto_allow" ||
            !folderTargetsUnchanged(runtime, initial.neededFolders, latest.neededFolders)
          ) {
            runtime.folderWriters.releaseUnusedKeys(turnId, keys);
            // 切断後は保護対象の一覧からも消える。auto_trusted でも既存の許可は引き継がない。
            if (policyResult.outcome === "auto_allow") policyResult = escalate("outside_worktree");
          }
          return respond(policyResult, latest.folders);
        },
      );
      break;
    }

    case "ElicitationRequested": {
      const state = runtime.commandQueue.getState();
      const thread = state.threads[threadId];
      const turn = state.turns[turnId];
      if (!thread || !turn || !isTurnActive(turn.status)) {
        session.client.resolveElicitation(event.requestId, { action: "cancel" });
        break;
      }
      if (!isElicitationAllowedForTurn(thread, turn)) {
        const message =
          thread.role === "coordinator"
            ? "Interactive form elicitation is unavailable in background turns; use escalate_decision instead."
            : "Interactive form elicitation is unavailable for autonomous worker threads; use finish(needs_input) instead.";
        session.client.rejectElicitation(event.requestId, {
          code: -32000,
          message,
        });
        break;
      }
      const trustLevel = resolveThreadTrustLevel(state, threadId, turnId);
      const resolvedToolCallId = event.toolCallId
        ? (turnCtx.toolCallIdMap.get(event.toolCallId) ?? null)
        : null;
      const sourceKind = inferElicitationSourceKind({
        toolName: event.toolName ?? undefined,
        toolCallId: event.toolCallId,
        schema: event.requestedSchema,
        meta: event.meta,
      });
      if (
        trustLevel === "untrusted" &&
        (event.hasFreeformField || event.hasSecretField || sourceKind === "dialog")
      ) {
        session.client.rejectElicitation(event.requestId, {
          code: -32000,
          message: "Freeform, secret, and dialog elicitations are blocked on untrusted threads.",
        });
        break;
      }

      const elicitationId = runtime.nextId();
      const autoResolutionMs =
        event.autoResolutionMs !== null ? Math.max(1, Math.round(event.autoResolutionMs)) : null;
      const autoResolutionAt = autoResolutionMs !== null ? runtime.now() + autoResolutionMs : null;

      const route: PendingElicitationRoute = {
        elicitationId,
        projectId,
        threadId,
        turnId,
        delivery: event.delivery,
        acpRequestId: event.requestId,
        sessionHandle: session,
        autoResolutionTimer: null,
      };
      runtime.pendingElicitations.set(elicitationId, route);
      if (event.delivery === "sync") {
        turnCtx.pendingSyncElicitationIds.add(elicitationId);
        syncTurnBudgetTimer(turnCtx);
      }

      try {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RequestElicitation",
            projectId,
            threadId,
            turnId,
            elicitationId,
            engineGeneration: session.generation,
            acpRequestId: event.requestId,
            toolCallId: resolvedToolCallId,
            sourceKind,
            delivery: event.delivery,
            trustLevel,
            message: event.message,
            requestedSchema: event.requestedSchema,
            hasSecretField: event.hasSecretField,
            hasFreeformField: event.hasFreeformField,
            autoResolutionAt,
          },
        });
      } catch (err) {
        runtime.elicitationVault.delete(elicitationId);
        cleanupElicitationRoute(runtime, elicitationId);
        session.client.rejectElicitation(event.requestId, {
          code: -32000,
          message: "Failed to persist elicitation request.",
        });
        throw err;
      }

      // Arm autoResolutionTimer AFTER RequestElicitation is durably committed so
      // CancelElicitation(auto_resolution_timeout) can never race ahead of RequestElicitation.
      if (
        autoResolutionAt !== null &&
        !runtime.shuttingDown &&
        runtime.pendingElicitations.get(elicitationId) === route
      ) {
        const expireOnTimeout = () => {
          route.autoResolutionTimer = null;
          if (runtime.shuttingDown || runtime.pendingElicitations.get(elicitationId) !== route) {
            return;
          }
          if (!route.sessionHandle.client.claimPendingElicitation(route.acpRequestId)) {
            return;
          }
          route.sessionHandle.client.resolveElicitation(route.acpRequestId, {
            action: "cancel",
          });
          runtime.elicitationVault.delete(elicitationId);
          cleanupElicitationRoute(runtime, elicitationId);
          void runtime.commandQueue
            .enqueue({
              source: "runtime",
              command: {
                type: "CancelElicitation",
                projectId,
                elicitationId,
                reason: "auto_resolution_timeout",
              },
            })
            .catch(() => undefined);
        };
        const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;
        const scheduleAutoResolution = () => {
          if (!runtime.pendingElicitations.has(elicitationId) || runtime.shuttingDown) {
            return;
          }
          const remainingMs = autoResolutionAt - runtime.now();
          if (remainingMs <= 0) {
            expireOnTimeout();
            return;
          }
          route.autoResolutionTimer = setTimeout(
            remainingMs > MAX_SAFE_TIMEOUT_MS ? scheduleAutoResolution : expireOnTimeout,
            Math.min(remainingMs, MAX_SAFE_TIMEOUT_MS),
          );
          route.autoResolutionTimer.unref();
        };
        scheduleAutoResolution();
      }
      break;
    }

    case "PermissionCancelled":
    case "ElicitationCancelled":
      await handleAcpCancellationEvent(runtime, session, event);
      break;

    case "QuotaStatusUpdated":
    case "PlanTierDetected":
      // Handled directly at connection scope in createAcpClient() so events emitted during
      // session/new or outside an active turn are never dropped.
      break;

    case "TurnEnded": {
      if (event.turnUsage && event.turnUsage.length > 0 && turnCtx) {
        const models = new Set(
          event.turnUsage.map((row) => resolvedModel(row.model)).filter(Boolean),
        );
        turnCtx.reportedTokens = uncachedTurnTokens(event.turnUsage);
        const turn = runtime.commandQueue.getState().turns[turnId];
        if (turn && (turn.triggerKind === "subscription" || turn.backgroundParentId))
          await runtime.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "RecordTurnUsage",
              projectId,
              threadId,
              turnId,
              reportedTokens: turnCtx.reportedTokens,
            },
          });
        turnCtx.usageModel = models.size === 1 ? ([...models][0] ?? null) : null;
        const session = runtime.sessions.get(threadId);
        const engine =
          session?.engine ?? runtime.commandQueue.getState().threads[threadId]?.preferredEngine;
        if (engine) {
          const recordedAt = runtime.now();
          try {
            runtime.mainDb.recordTurnTokenUsage(
              event.turnUsage.map((row) => ({
                turnId: turnCtx.turnId,
                engine,
                model: row.model ?? session?.model ?? null,
                inputTokens: row.inputTokens,
                outputTokens: row.outputTokens,
                cachedTokens: row.cachedTokens,
                totalTokens: row.totalTokens,
                recordedAt,
              })),
            );
            runtime.engineUsageService?.notifyConsumptionChanged();
          } catch {
            // Non-durable telemetry must never fail turn completion.
          }
        }
      }
      break;
    }

    case "UsageUpdated":
    case "ExtNotification":
      break;
  }
}

export async function handleAcpCancellationEvent(
  runtime: SessionRuntime,
  session: SessionHandle,
  event: Extract<AcpSessionEvent, { type: "PermissionCancelled" | "ElicitationCancelled" }>,
): Promise<void> {
  if (runtime.shuttingDown) {
    return;
  }
  if (event.type === "PermissionCancelled") {
    let matchedPermId: string | null = null;
    for (const [permId, route] of runtime.pendingPermissions.entries()) {
      if (route.sessionHandle === session && route.acpRequestId === event.requestId) {
        matchedPermId = permId;
        break;
      }
    }
    if (!matchedPermId) {
      return;
    }
    runtime.pendingPermissions.delete(matchedPermId);
    const state = runtime.commandQueue.getState();
    const perm = state.permissions[matchedPermId];
    const thread = perm ? state.threads[perm.threadId] : undefined;
    if (perm?.status === "pending" && thread) {
      await runtime.commandQueue
        .enqueue({
          source: "runtime",
          command: {
            type: "CancelPermission",
            projectId: thread.projectId,
            permissionId: matchedPermId,
            reason: event.reason,
          },
        })
        .catch(() => undefined);
    }
    return;
  }

  let matchedElicitationId: string | null = null;
  for (const [elicitationId, route] of runtime.pendingElicitations.entries()) {
    if (route.sessionHandle === session && route.acpRequestId === event.requestId) {
      matchedElicitationId = elicitationId;
      break;
    }
  }
  if (!matchedElicitationId) {
    return;
  }
  runtime.elicitationVault.delete(matchedElicitationId);
  const route = cleanupElicitationRoute(runtime, matchedElicitationId);
  const state = runtime.commandQueue.getState();
  const elicitation = state.elicitations[matchedElicitationId];
  const projectId =
    (elicitation ? state.threads[elicitation.threadId]?.projectId : undefined) ?? route?.projectId;
  if (elicitation?.status === "pending" && projectId) {
    await runtime.commandQueue
      .enqueue({
        source: "runtime",
        command: {
          type: "CancelElicitation",
          projectId,
          elicitationId: matchedElicitationId,
          reason: event.reason,
        },
      })
      .catch(() => undefined);
  }
}
