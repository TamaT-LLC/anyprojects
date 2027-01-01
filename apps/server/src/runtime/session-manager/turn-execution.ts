import {
  AcpEngineError,
  type AcpSessionClient,
  PermissionModeRecoveryError,
  ProcessCrashedError,
  QuotaExceededError,
} from "@anyprojects/acp-adapters";
import { runningGeneratedAudit } from "../../orchestrator/state-machine/review-baton.js";
import { canDispatchEngine, isTurnActive } from "../../orchestrator/state-machine.js";
import { waitForMcp } from "../mcp-readiness.js";
import { resolvedModel } from "../model-catalog.js";
import type { EngineId, OutboxEffect, ThreadWorktreeInfo } from "./contracts.js";
import { basename, existsSync } from "./filesystem.js";
import { flushActiveMessage, getActiveMessageText } from "./message-buffer.js";
import { writableFolders } from "./permission-policy.js";
import {
  clearPendingElicitationsForTurn,
  clearPendingPermissionsForTurn,
  syncTurnBudgetTimer,
} from "./permission-routing.js";
import type { SessionRuntime } from "./runtime.js";
import { ensureSession, recycleChangedAccount, sessionAccountId } from "./session-launch.js";
import {
  currentProfile,
  discardTurnSession,
  refreshIdleSessions,
  trackSessionDisposal,
} from "./session-pool.js";
import { recordStartup } from "./startup.js";
import { PausableBudgetTimer, resolveDefaultPromptTimeoutMs } from "./timers-and-locks.js";
import { composePromptForTurn } from "./turn-prompt.js";
import type { ActiveTurnContext } from "./types.js";
import { handleWorkerEndTurnFinishCheck } from "./worker-finish.js";
import { notifyLaunchFailure } from "./worker-launch.js";
import {
  assertLocalFolder,
  ensureWorkspace,
  LocalFolderUnavailableError,
  runReadOnlyGit,
} from "./workspace.js";
import { refreshLiveWorkspaceManifest } from "./workspace-manifest.js";
import { detectAndPublishConflicts } from "./worktree.js";

export function startTurnExecution(
  runtime: SessionRuntime,
  effect: Extract<OutboxEffect, { effectType: "START_TURN" }>,
): void {
  const { threadId, turnId, text, userMessageId } = effect.payload;
  const projectId = effect.projectId;

  runtime.mainDb.updateOutboxStatus(effect.id, "processing", null, runtime.now());

  const turnCtx: ActiveTurnContext = {
    projectId,
    threadId,
    turnId,
    outboxId: effect.id,
    folderWait: new AbortController(),
    folderPermissionTasks: new Set(),
    cancelled: false,
    finished: false,
    sessionHandle: null,
    activeMessage: null,
    toolCallIdMap: new Map(),
    toolCallMetaMap: new Map(),
    pendingPermissionIds: new Set(),
    pendingSyncElicitationIds: new Set(),
    waitingFolderLockCount: 0,
    budgetTimer: null,
    eventChain: Promise.resolve(),
    completedReplies: [],
    completionPromise: null,
  };

  // Worker は前の書き込み処理が終了してから起動する。専用領域で動く Chat は
  // 共有フォルダを対象にしたツールの許可時にだけロックを取得する。
  const state = runtime.commandQueue.getState();
  const thread = state.threads[threadId];
  const roots =
    thread && thread.role !== "chat"
      ? writableFolders(
          thread,
          runtime.commandQueue.getRepositoriesForProject(thread.projectId),
        ).map((folder) => folder.rootPath)
      : [];
  runtime.activeTurns.set(threadId, turnCtx);
  const current = runtime.sessions.get(threadId);
  if (current) {
    current.lastActiveAt = runtime.now();
    refreshIdleSessions(runtime);
  }
  const run = () => runTurn(runtime, turnCtx, text, userMessageId);
  const waiting =
    roots.length > 0 && roots.some((root) => runtime.folderWriters.snapshot().has(root));
  if (waiting) void recordStartup(runtime, threadId, { phase: "waiting_on_lock" });
  turnCtx.completionPromise = (
    roots.length
      ? runtime.folderWriters
          .acquire(turnId, roots, turnCtx.folderWait.signal, "start", threadId)
          .then(async () => {
            if (waiting && !turnCtx.cancelled) await recordStartup(runtime, threadId, null);
            return run();
          })
      : run()
  ).finally(async () => {
    turnCtx.folderWait.abort();
    await Promise.all(turnCtx.folderPermissionTasks);
    runtime.sessionUsers.delete(turnId);
    runtime.folderWriters.release(turnId);
    await runtime.transcripts
      .release(threadId, turnId)
      .catch((err) => console.warn("Transcript cleanup failed", err));
    turnCtx.finished = true;
    turnCtx.budgetTimer?.dispose();
    turnCtx.budgetTimer = null;
    if (runtime.activeTurns.get(threadId) === turnCtx) {
      runtime.activeTurns.delete(threadId);
    }
    clearPendingPermissionsForTurn(runtime, turnId);
    clearPendingElicitationsForTurn(runtime, turnId);
    if (runtime.deferredWorkerNudges.get(threadId)?.turnId !== turnId) {
      runtime.workerFinishCalledTurns.delete(turnId);
      runtime.workerFinishCalledThreads.delete(threadId);
    }
    const deferredHandles = runtime.deferredSessionDisposals.get(turnId);
    if (deferredHandles && deferredHandles.length > 0) {
      runtime.deferredSessionDisposals.delete(turnId);
      for (const handle of deferredHandles) {
        void trackSessionDisposal(runtime, handle);
      }
    }
    if (turnCtx.sessionHandle) turnCtx.sessionHandle.lastActiveAt = runtime.now();
    recycleChangedAccount(runtime, threadId);
    refreshIdleSessions(runtime);
    if (!runtime.shuttingDown) runtime.onTurnSettled?.();
  });
}

async function runTurn(
  runtime: SessionRuntime,
  turnCtx: ActiveTurnContext,
  promptText: string,
  userMessageId: string,
): Promise<void> {
  const { projectId, threadId, turnId, outboxId } = turnCtx;
  let initialSnapshot: string | undefined;
  let dispatchedEngine: EngineId | null = null;
  let coordinatorWorktreePath: string | null = null;
  let existingUntracked: readonly string[] = [];

  const abandonBeforeDispatch = () => {
    const thread = runtime.commandQueue.getState().threads[threadId];
    const reason =
      !thread || thread.status === "archived"
        ? "thread_archived_before_dispatch"
        : runtime.shuttingDown
          ? "shutdown_before_dispatch"
          : "turn_cancelled_before_dispatch";
    runtime.safeUpdateOutboxStatus(outboxId, "abandoned", reason);
  };

  const requeueDeferredInbox = async (): Promise<boolean> => {
    // TurnInterrupted は CommandQueue の配送索引を破棄する。中断後だけ状態本体を参照する。
    const delivered = turnCtx.cancelled
      ? Object.values(runtime.commandQueue.getState().inboxItems).some(
          (item) =>
            item.threadId === threadId &&
            item.status === "delivered" &&
            item.deliveredTurnId === turnId,
        )
      : runtime.commandQueue.getDeliveredInboxItemsForTurn(threadId, turnId).length > 0;
    if (!delivered) {
      return false;
    }
    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "RequeueInboxBatch",
        projectId,
        threadId,
        deliveredTurnId: turnId,
      },
    });
    return true;
  };

  try {
    // Wait for any in-flight worktree creation before computing cwd & checkpoint
    const pendingWorktree = runtime.pendingWorktrees.get(threadId);
    if (pendingWorktree) {
      await pendingWorktree;
    }

    const state = runtime.commandQueue.getState();
    const thread = state.threads[threadId];
    if (!thread) {
      runtime.safeDeleteJournalByTurn(turnId);
      abandonBeforeDispatch();
      return;
    }
    dispatchedEngine = thread.preferredEngine;
    if (thread.status === "archived" || turnCtx.cancelled || runtime.shuttingDown) {
      const isShutdown = runtime.shuttingDown && thread.status !== "archived";
      const currentTurn = state.turns[turnId];
      if (currentTurn && isTurnActive(currentTurn.status)) {
        try {
          await runtime.commandQueue.enqueue({
            source: isShutdown ? "shutdown" : "runtime",
            command: {
              type: "InterruptTurn",
              projectId,
              threadId,
              turnId,
              reason:
                thread.status === "archived"
                  ? "thread_archived"
                  : isShutdown
                    ? "graceful_shutdown"
                    : "cancelled",
              ...(isShutdown ? { preservePendingHandover: true } : {}),
              inflightMessages: [],
            },
          });
        } catch {
          // Turn may have settled concurrently
        }
      }
      runtime.safeDeleteJournalByTurn(turnId);
      abandonBeforeDispatch();
      return;
    }

    if (thread.startup?.phase === "launch_failed" && thread.startup.reason === "worktree") {
      const detail = "Worktree creation failed";
      await runtime.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "FailTurn",
          projectId,
          threadId,
          turnId,
          errorKind: "UnknownEngineError",
          errorDetail: detail,
        },
      });
      runtime.safeUpdateOutboxStatus(outboxId, "failed", detail);
      return;
    }
    // Circuit Breaker gate: never dispatch turns to an engine whose circuit breaker is open!
    if (!canDispatchEngine(state.engineCircuits, thread.preferredEngine, runtime.now())) {
      const circuit = state.engineCircuits[thread.preferredEngine];
      const reason = `Engine "${thread.preferredEngine}" circuit breaker is open${circuit?.lastError ? ` (${circuit.lastError})` : ""}`;
      const currentTurn = state.turns[turnId];
      if (
        currentTurn &&
        (currentTurn.status === "requested" ||
          currentTurn.status === "dispatched" ||
          currentTurn.status === "streaming")
      ) {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId,
            threadId,
            turnId,
            errorKind: "QuotaExceededError",
            errorDetail: reason,
          },
        });
      }
      runtime.safeDeleteJournalByTurn(turnId);
      runtime.safeUpdateOutboxStatus(outboxId, "failed", reason);
      return;
    }

    const currentTurnRecord = state.turns[turnId];
    let worktree = runtime.mainDb.getThreadWorktree(threadId);
    const btwMeta = runtime.btwLaunchMetaByThread.get(threadId);
    const requiresDetachedWorktree =
      thread.requiresDetachedWorktree === true ||
      (btwMeta !== undefined
        ? btwMeta.requiresStackedWorktree
        : Boolean(worktree && worktree.branchName === null));
    if (
      thread.origin === "btw" &&
      thread.readOnly === true &&
      requiresDetachedWorktree &&
      (!worktree || !existsSync(worktree.worktreePath))
    ) {
      const reason = `Detached read-only worktree for /btw --from ${btwMeta?.fromThreadId ?? threadId} is unavailable`;
      if (
        currentTurnRecord &&
        (currentTurnRecord.status === "requested" ||
          currentTurnRecord.status === "dispatched" ||
          currentTurnRecord.status === "streaming")
      ) {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId,
            threadId,
            turnId,
            errorKind: "UnknownEngineError",
            errorDetail: reason,
          },
        });
      }
      runtime.safeDeleteJournalByTurn(turnId);
      runtime.safeUpdateOutboxStatus(outboxId, "failed", reason);
      return;
    }

    if (
      (thread.origin === "arena" || thread.arenaGroupId !== null) &&
      !(
        thread.arenaGroupId &&
        state.arenas[thread.arenaGroupId]?.repoId === null &&
        thread.repoId === null &&
        !thread.requiresWorktree
      ) &&
      (!worktree?.branchName || !existsSync(worktree.worktreePath))
    ) {
      const reason = `Isolated worktree for Arena worker ${threadId} is unavailable`;
      if (
        currentTurnRecord &&
        (currentTurnRecord.status === "requested" ||
          currentTurnRecord.status === "dispatched" ||
          currentTurnRecord.status === "streaming")
      ) {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId,
            threadId,
            turnId,
            errorKind: "UnknownEngineError",
            errorDetail: reason,
          },
        });
      }
      await notifyLaunchFailure(runtime, projectId, threadId, null);
      runtime.safeDeleteJournalByTurn(turnId);
      runtime.safeUpdateOutboxStatus(outboxId, "failed", reason);
      return;
    }
    const target = runtime.commandQueue.getRepositoryForThread(thread, state);
    const folder = target?.kind === "folder" && thread.role === "worker" ? target : undefined;
    const repo = target?.kind === "folder" ? undefined : target;
    if (folder) assertLocalFolder(folder);
    if (worktree && worktree.repoId !== repo?.id)
      throw new Error("Worktree belongs to a different repository");
    if (repo && !existsSync(repo.rootPath))
      throw new Error("The connected repository is unavailable");
    if (
      thread.role === "worker" &&
      repo &&
      !worktree &&
      (thread.requiresDetachedWorktree || thread.requiresWorktree)
    ) {
      throw new Error(
        "The assigned worktree is unavailable. Refusing to run on the main checkout.",
      );
    }

    // Coordinator Layer 2: ensure isolated detached-HEAD `coordinator-ro` worktree so main checkout is never touched
    if (thread.role === "coordinator" && repo && existsSync(repo.rootPath)) {
      try {
        const isGitRepo =
          (await runReadOnlyGit(repo.rootPath, ["rev-parse", "--is-inside-work-tree"])) === "true";
        if (isGitRepo) {
          const createdRo = await runtime.gitWorktree.createCoordinatorReadOnlyWorktree({
            directoryName: `coordinator-ro-${repo.id}`,
            repoPath: repo.rootPath,
            repoId: repo.id,
            worktreesRoot: runtime.worktreesRoot,
            projectId,
            threadId,
            baseBranch: repo.defaultBaseBranch,
          });
          const wtInfo: ThreadWorktreeInfo = {
            threadId: createdRo.threadId,
            repoId: createdRo.repoId,
            worktreePath: createdRo.worktreePath,
            branchName: null,
            baseBranch: createdRo.baseBranch,
            baseCommit: createdRo.baseCommit,
          };
          if (
            worktree?.baseCommit !== wtInfo.baseCommit ||
            worktree.worktreePath !== wtInfo.worktreePath
          )
            await runtime.commandQueue.enqueue({
              source: "runtime",
              command: {
                type: "RecordWorktreeCreated",
                projectId,
                worktree: wtInfo,
              },
            });
          worktree = wtInfo;
        }
      } catch (error) {
        // 初回作成の失敗時は主 checkout に退避しない。更新できない場合だけ前回の隔離先を使う。
        if (
          !worktree ||
          !existsSync(worktree.worktreePath) ||
          worktree.branchName !== null ||
          basename(worktree.worktreePath) !== `coordinator-ro-${repo.id}`
        )
          throw error;
        await runtime.gitWorktree.verifyCoordinatorIsolation(
          repo,
          runtime.worktreesRoot,
          projectId,
          worktree.worktreePath,
        );
      }
    }

    if (repo && thread.role === "coordinator" && !worktree)
      throw new Error("Coordinator requires an isolated Git worktree");
    if (worktree && !existsSync(worktree.worktreePath))
      throw new Error("The assigned worktree is unavailable");
    const cwd =
      worktree?.worktreePath ??
      repo?.rootPath ??
      folder?.rootPath ??
      (await ensureWorkspace(runtime.dataDir, thread));
    if (thread.role === "coordinator" && repo && worktree && cwd === worktree.worktreePath) {
      existingUntracked = await runtime.gitWorktree.existingUntrackedPaths(cwd);
      coordinatorWorktreePath = cwd;
    }

    // Clear any previous finish marker on this worker thread at start of a new turn
    if (thread.role === "worker") {
      runtime.workerFinishCalledThreads.delete(threadId);
    }

    // Pre-turn invisible Git checkpoint (non-fatal if directory is not a git repo)
    let startCheckpointRef: string | null = null;

    if (repo && existsSync(cwd)) {
      try {
        const cp = await runtime.gitCheckpoint.createCheckpoint({
          repoId: repo.id,
          worktreePath: cwd,
          threadId,
          turnId: `${turnId}-start`,
          message: `anyprojects turn start thread=${threadId} turn=${turnId}`,
        });
        startCheckpointRef = cp.refName;
        initialSnapshot = JSON.stringify([cp.treeSha, cp.parentSha]);
      } catch {
        startCheckpointRef = null;
      }
    }

    // 待機後も再取得を確認し、利用登録まで await を挟まない。
    for (;;) {
      const change = runtime.authChanges.get(thread.preferredEngine);
      if (!change) break;
      await change;
    }
    if (
      turnCtx.cancelled ||
      runtime.shuttingDown ||
      runtime.commandQueue.getState().turns[turnId]?.status !== "requested" ||
      runtime.commandQueue.getState().threads[threadId]?.status === "archived"
    ) {
      abandonBeforeDispatch();
      return;
    }

    runtime.sessionUsers.set(turnId, thread.preferredEngine);
    const session = await ensureSession(runtime, thread, cwd, turnId);
    const targets =
      session.engine === "antigravity" ? runtime.startupTargets.get(session.client) : undefined;
    if (
      targets?.length &&
      !runtime.checkedSessions.has(session) &&
      !turnCtx.cancelled &&
      !runtime.shuttingDown
    ) {
      const controller = new AbortController();
      turnCtx.abortReadiness = (reason) => controller.abort(reason);
      try {
        await waitForMcp(
          targets,
          cwd,
          threadId,
          turnId,
          currentTurnRecord?.triggerKind !== "user" ||
            (thread.role !== "chat" && thread.role !== "coordinator"),
          controller.signal,
          (frame, choose) => runtime.wsGateway.broadcastMcpReadiness(projectId, frame, choose),
          runtime.mcpReadinessTimeoutMs,
        );
      } finally {
        delete turnCtx.abortReadiness;
      }
      if (
        controller.signal.aborted ||
        runtime.sessions.get(threadId) !== session ||
        session.client.isClosed()
      ) {
        const reason =
          controller.signal.reason ??
          (session.client.isClosed() ? "process_exited" : "session_switched");
        if (thread.role === "coordinator") {
          // 未送信の通知を戻す。キャンセル済みなら TurnInterrupted 後なので再評価する。
          await runtime.inboxScheduler?.waitForTurnDelivery(turnId);
          const requeued = await requeueDeferredInbox();
          if (
            requeued &&
            !runtime.shuttingDown &&
            !runtime.commandQueue.getActiveTurnForThread(threadId)
          )
            runtime.inboxScheduler?.resumePendingInboxes();
        }
        if (reason === "process_exited")
          throw new ProcessCrashedError({
            engine: session.engine,
            message: "ACP process exited during MCP readiness",
          });
        if (
          !turnCtx.cancelled &&
          !runtime.shuttingDown &&
          runtime.commandQueue.getState().turns[turnId]?.status === "requested"
        ) {
          await runtime.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "InterruptTurn",
              projectId,
              threadId,
              turnId,
              reason: "cancelled",
              inflightMessages: [],
            },
          });
        }
        abandonBeforeDispatch();
        return;
      }

      runtime.checkedSessions.add(session);
      runtime.startupTargets.delete(session.client);
    }
    turnCtx.sessionHandle = session;
    dispatchedEngine = session.engine;
    if (session.capabilityToken) {
      runtime.udsMcpServer?.updateTokenTurnContext(session.capabilityToken, {
        turnId,
        trustLevel: currentTurnRecord?.trustLevel ?? "trusted",
      });
    }

    if (turnCtx.cancelled || runtime.shuttingDown) {
      abandonBeforeDispatch();
      return;
    }

    // Ensure any pending DeliverInboxBatch for this turn commits before composing prompt
    if (runtime.inboxScheduler) {
      await runtime.inboxScheduler.waitForTurnDelivery(turnId);
    }

    // Compose prompt (normal turn OR mandatory deterministic Rehydration Handoff Packet)
    const composed = await composePromptForTurn(
      runtime,
      thread,
      session,
      turnId,
      promptText,
      cwd,
      worktree,
    );

    // Requeue delivered inbox items BEFORE DispatchTurn / prompt() whenever preamble is deferred
    // so pending Coordinator notifications cannot be lost if the daemon crashes mid-command.
    if (composed.preambleDeferred) {
      const requeued = await requeueDeferredInbox().catch(() => false);
      if (
        requeued &&
        !runtime.shuttingDown &&
        !runtime.commandQueue.getActiveTurnForThread(threadId)
      ) {
        runtime.inboxScheduler?.resumePendingInboxes();
      }
    }

    let preambleBlobSha256: string | null = null;
    if (composed.preamble !== null && composed.preamble.length > 0) {
      preambleBlobSha256 = runtime.mainDb.putBlob(
        composed.preamble,
        "text/markdown",
        runtime.now(),
      ).sha256;
    }

    if (turnCtx.cancelled || runtime.shuttingDown) {
      abandonBeforeDispatch();
      return;
    }
    // Transition Turn: requested -> dispatched
    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "DispatchTurn",
        projectId,
        threadId,
        turnId,
        engineSessionId: session.engineSessionId,
        ...(repo ? { repoId: repo.id } : {}),
        startCheckpointRef,
        preambleBlobSha256,
        // 起動の準備中に設定が変わっても、実際に使うセッションの値を残す。
        executionEngine: session.engine,
        executionModel: resolvedModel(session.model),
        executionEffort: session.effort,
      },
    });

    // Coordinator Layer 4: Activity-aware turn budget monitor (default 90s inactivity, 240s hard cap; paused while sync form elicitations/permissions await user answers)
    if (thread.role === "coordinator" && runtime.coordinatorTurnBudgetMs > 0) {
      const hardCapMs = Math.max(
        Math.round((runtime.coordinatorTurnBudgetMs * 8) / 3),
        runtime.coordinatorTurnBudgetMs,
      );
      turnCtx.budgetTimer = new PausableBudgetTimer(
        runtime.coordinatorTurnBudgetMs,
        runtime.now,
        (subReason) => {
          if (turnCtx.cancelled || turnCtx.finished || runtime.shuttingDown) {
            return;
          }
          void runtime.commandQueue
            .enqueue({
              source: "runtime",
              command: {
                type: "RecordCoordinatorViolation",
                projectId,
                violationId: runtime.nextId(),
                threadId,
                turnId,
                kind: "wall_clock_exceeded",
                detail: `subReason=${subReason} Coordinator turn ${turnId} exceeded ${subReason === "idle_90s" ? runtime.coordinatorTurnBudgetMs : hardCapMs}ms; delegate heavy work to Workers.`,
              },
            })
            .catch(() => undefined);
        },
        hardCapMs,
      );
      syncTurnBudgetTimer(turnCtx);
    }

    // Re-verify Circuit Breaker for actual `session.engine` immediately before ACP dispatch
    const latestBeforePrompt = runtime.commandQueue.getState();
    if (!canDispatchEngine(latestBeforePrompt.engineCircuits, session.engine, runtime.now())) {
      const openCircuit = latestBeforePrompt.engineCircuits[session.engine];
      const reason = `Engine "${session.engine}" circuit breaker is open${openCircuit?.lastError ? ` (${openCircuit.lastError})` : ""}`;
      const activeTurnRow = latestBeforePrompt.turns[turnId];
      if (
        activeTurnRow &&
        (activeTurnRow.status === "requested" ||
          activeTurnRow.status === "dispatched" ||
          activeTurnRow.status === "streaming")
      ) {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId,
            threadId,
            turnId,
            errorKind: "QuotaExceededError",
            errorDetail: reason,
          },
        });
      }
      runtime.safeDeleteJournalByTurn(turnId);
      runtime.safeUpdateOutboxStatus(outboxId, "failed", reason);
      return;
    }

    const dispatchCircuit = latestBeforePrompt.engineCircuits[session.engine];

    // Execute ACP session/prompt (streaming events are handled via handleAcpEvent)
    let promptRes: Awaited<ReturnType<AcpSessionClient["prompt"]>>;
    try {
      const items = latestBeforePrompt.messages[userMessageId]?.attachments;
      const extra = items?.length
        ? runtime.wsGateway.attachments?.blocks(items, session.caps?.promptCapabilities)
        : [];
      if (!extra) throw new Error("添付を配信できません");
      if (turnCtx.cancelled || runtime.shuttingDown) {
        runtime.safeUpdateOutboxStatus(outboxId, "abandoned", "cancelled_before_prompt");
        return;
      }
      promptRes = await session.client.prompt({
        prompt: extra.length
          ? [
              ...(composed.promptBlocks ??
                (composed.body ? [{ type: "text" as const, text: composed.body }] : [])),
              ...extra,
            ]
          : (composed.promptBlocks ?? composed.body),
        timeoutMs:
          runtime.promptTimeoutMs ??
          resolveDefaultPromptTimeoutMs(session.effort ?? thread.preferredEffort),
      });
    } finally {
      // ターン終了後に遅れて権限を配信しないよう、残ったロック待ちを中断する。
      turnCtx.folderWait.abort();
      turnCtx.budgetTimer?.dispose();
      turnCtx.budgetTimer = null;
    }

    // Wait for all queued stream / tool / permission event commits to settle
    await turnCtx.eventChain;
    await Promise.all(turnCtx.folderPermissionTasks);

    if (runtime.abortedForCrashTest) {
      return;
    }

    const usageModel = turnCtx.usageModel;
    const messageIds = usageModel
      ? turnCtx.completedReplies
          .filter((reply) => reply.model !== usageModel)
          .map((reply) => reply.id)
      : [];
    if (usageModel && messageIds.length) {
      await runtime.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "ResolveReplyModels",
          projectId,
          threadId,
          turnId,
          messageIds,
          model: usageModel,
        },
      });
    }

    // Coordinator Layer 2 post-turn defense: inspect & auto-revert any dirty edits in coordinator-ro only (never main checkout)
    if (coordinatorWorktreePath && existsSync(coordinatorWorktreePath)) {
      await enforceCoordinatorCleanWorktree(
        runtime,
        projectId,
        threadId,
        turnId,
        coordinatorWorktreePath,
        existingUntracked,
      );
    }

    const wasCancelled =
      turnCtx.cancelled ||
      runtime.shuttingDown ||
      promptRes.stopReason === "cancelled" ||
      promptRes.rewound;

    if (wasCancelled) {
      const cancelSemantics = promptRes.cancelSemantics ?? session.client.getCancelSemantics();
      // Respect Grok `cancelSemantics === "rewind"`: do NOT advance `synced_through_seq`
      // or contract/context injection markers because the engine rewound its history.
      // 送信前に中断したプロンプトも、エンジンが受け取っていないため同じ扱いにする。
      if (
        promptRes.promptSent &&
        !composed.preambleDeferred &&
        !promptRes.rewound &&
        cancelSemantics !== "rewind"
      ) {
        const latestSeq = runtime.mainDb.readLatestSeq(projectId);
        session.syncedThroughSeq = latestSeq;
        session.contractVersionInjected = composed.injectedContractVersion;
        session.contextVersionInjected = composed.injectedContextVersion;
        session.needsRehydration = false;
        runtime.mainDb.updateEngineSessionSync(session.engineSessionId, {
          syncedThroughSeq: latestSeq,
          contractVersionInjected: composed.injectedContractVersion,
          contextVersionInjected: composed.injectedContextVersion,
        });
      }

      // If the engine returned stopReason=cancelled without a prior CancelTurn command,
      // ensure the turn is cleanly transitioned to interrupted.
      const currentTurn = runtime.commandQueue.getState().turns[turnId];
      if (
        currentTurn &&
        (currentTurn.status === "requested" ||
          currentTurn.status === "dispatched" ||
          currentTurn.status === "streaming")
      ) {
        try {
          await runtime.commandQueue.enqueue({
            source: runtime.shuttingDown ? "shutdown" : "runtime",
            command: {
              type: "InterruptTurn",
              projectId,
              threadId,
              turnId,
              reason: runtime.shuttingDown
                ? "graceful_shutdown"
                : promptRes.rewound
                  ? "cancelled_rewound"
                  : "cancelled_by_engine",
              ...(runtime.shuttingDown ? { preservePendingHandover: true } : {}),
              inflightMessages: turnCtx.activeMessage
                ? [
                    {
                      messageId: turnCtx.activeMessage.messageId,
                      text: getActiveMessageText(turnCtx.activeMessage),
                    },
                  ]
                : [],
            },
          });
        } catch {
          // Turn may already have been interrupted by CancelTurn
        }
      }

      runtime.safeDeleteJournalByTurn(turnId);
      runtime.safeUpdateOutboxStatus(outboxId, "done", null);
      return;
    }

    // Close half-open / open circuit ONLY if this turn started with a non-closed circuit,
    // finished normally, and no newer quota failure changed the circuit episode since dispatch.
    const circuitAfterPrompt = runtime.commandQueue.getState().engineCircuits[session.engine];
    if (
      dispatchCircuit &&
      dispatchCircuit.state !== "closed" &&
      circuitAfterPrompt &&
      circuitAfterPrompt.state !== "closed" &&
      circuitAfterPrompt.openedAt === dispatchCircuit.openedAt &&
      circuitAfterPrompt.consecutiveQuotaErrors === dispatchCircuit.consecutiveQuotaErrors &&
      !runtime.shuttingDown
    ) {
      await runtime.commandQueue
        .enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId,
            engine: session.engine,
            state: "closed",
            expectedOpenedAt: dispatchCircuit.openedAt,
            expectedConsecutiveQuotaErrors: dispatchCircuit.consecutiveQuotaErrors,
          },
        })
        .catch(() => undefined);
    }

    // Complete any active streaming message (Invariant I3 & I5)
    await flushActiveMessage(runtime, turnCtx);

    // Post-turn invisible Git checkpoint -> refs/anyprojects/checkpoints/<threadId>/<turnId>
    let endCheckpointRef: string | null = null;
    let checkpointChanged = false;
    let unresolvedMergeConflicts: readonly string[] | undefined;
    if (repo && existsSync(cwd)) {
      try {
        const cpRes = await runtime.gitCheckpoint.createCheckpointChecked({
          repoId: repo.id,
          worktreePath: cwd,
          threadId,
          turnId,
          message: `anyprojects turn end thread=${threadId} turn=${turnId}`,
        });
        if (cpRes.ok) {
          endCheckpointRef = cpRes.refName;
          checkpointChanged =
            initialSnapshot !== undefined &&
            initialSnapshot !== JSON.stringify([cpRes.treeSha, cpRes.parentSha]);
          if (cpRes.secondParentSha && worktree) {
            await runtime.commandQueue
              .enqueue({
                source: "runtime",
                command: {
                  type: "RecordWorktreeCreated",
                  projectId,
                  worktree: {
                    ...worktree,
                    baseCommit: cpRes.commitSha,
                  },
                },
              })
              .catch(() => undefined);
          }
        } else {
          endCheckpointRef = null;
          unresolvedMergeConflicts = cpRes.conflictedPaths;
        }
      } catch {
        endCheckpointRef = null;
      }
    } else if (!repo && existsSync(cwd)) {
      await refreshLiveWorkspaceManifest(runtime, threadId, cwd);
    }

    const completeRes = await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "CompleteTurn",
        checkpointChanged,
        ...(turnCtx.reportedTokens !== undefined ? { reportedTokens: turnCtx.reportedTokens } : {}),
        projectId,
        threadId,
        turnId,
        ...(repo ? { repoId: repo.id } : {}),
        endCheckpointRef,
        ...(unresolvedMergeConflicts !== undefined ? { unresolvedMergeConflicts } : {}),
      },
    });

    // ローカル専用コマンドはモデル認証なしでも完了できる。
    if (!composed.skipFinishNudge && currentProfile(runtime, session)) {
      runtime.engineAuth?.record(
        session.engine,
        "turn_completed",
        runtime.profileGenerations.get(session.client),
        sessionAccountId(session),
      );
    }

    // Advance engine_sessions sync cursor & injected versions on clean completion
    // (preserve injection/rehydration state when an engine-local slash command deferred the preamble)
    session.syncedThroughSeq = completeRes.seq;
    if (!composed.preambleDeferred) {
      session.contractVersionInjected = composed.injectedContractVersion;
      session.contextVersionInjected = composed.injectedContextVersion;
      session.turnsSinceContractInjection = composed.roleContractInjected
        ? 1
        : session.turnsSinceContractInjection + 1;
      session.needsRehydration = false;
      session.rehydrationReason = null;
      session.needsParentHistory = false;
      runtime.btwLaunchMetaByThread.delete(threadId);

      runtime.mainDb.updateEngineSessionSync(session.engineSessionId, {
        syncedThroughSeq: completeRes.seq,
        contractVersionInjected: composed.injectedContractVersion,
        contextVersionInjected: composed.injectedContextVersion,
      });
    } else {
      runtime.mainDb.updateEngineSessionSync(session.engineSessionId, {
        syncedThroughSeq: completeRes.seq,
        contractVersionInjected: session.contractVersionInjected,
        contextVersionInjected: session.contextVersionInjected,
      });
    }

    // Run automatic cross-worktree conflict detection only for writable branch-backed workers
    if (
      repo &&
      endCheckpointRef &&
      thread.role === "worker" &&
      thread.readOnly !== true &&
      worktree &&
      worktree.branchName !== null &&
      existsSync(repo.rootPath)
    ) {
      await detectAndPublishConflicts(runtime, projectId, repo);
    }

    runtime.safeDeleteJournalByTurn(turnId);
    runtime.safeUpdateOutboxStatus(outboxId, "done", null);
    runtime.engineUsageService?.notifyConsumptionChanged();

    // 読み取り専用 Worker では、未判定の合成監査だけが再通知を必要とする。
    if (
      thread.role === "worker" &&
      (thread.readOnly !== true ||
        runningGeneratedAudit(runtime.commandQueue.getState(), threadId)) &&
      !composed.skipFinishNudge &&
      runtime.udsMcpServer !== undefined &&
      runtime.enableWorkerFinishNudge &&
      promptRes.stopReason === "end_turn" &&
      !runtime.shuttingDown
    ) {
      await handleWorkerEndTurnFinishCheck(
        runtime,
        projectId,
        threadId,
        turnId,
        currentTurnRecord?.triggerKind ?? "user",
        currentTurnRecord?.trustLevel ?? "trusted",
      );
    }
  } catch (err) {
    // 応答しない、または危険な権限モードのまま動きうるプロセスは再利用せずに止める。
    const discardSession =
      err instanceof PermissionModeRecoveryError || (err instanceof AcpEngineError && err.timedOut);
    const disposal =
      discardSession && !runtime.abortedForCrashTest && turnCtx.sessionHandle
        ? discardTurnSession(runtime, turnCtx, turnCtx.sessionHandle)
        : undefined;
    // Drain already-queued events before settling the turn.
    turnCtx.folderWait.abort();
    await turnCtx.eventChain.catch(() => undefined);
    await Promise.all(turnCtx.folderPermissionTasks);
    if (disposal) {
      turnCtx.finished = true;
      clearPendingPermissionsForTurn(runtime, turnId, true);
      clearPendingElicitationsForTurn(runtime, turnId, true);
      // 停止前に FailTurn を確定すると、同じ作業領域で次のターンが並行して始まりうる。
      await disposal;
    }

    if (runtime.abortedForCrashTest) {
      return;
    }

    // 別の権限モードで変更した可能性があるため、停止後に成功時と同じ検査と復元を行う。
    if (
      err instanceof PermissionModeRecoveryError &&
      disposal &&
      coordinatorWorktreePath &&
      existsSync(coordinatorWorktreePath)
    ) {
      await enforceCoordinatorCleanWorktree(
        runtime,
        projectId,
        threadId,
        turnId,
        coordinatorWorktreePath,
        existingUntracked,
      );
    }

    if (
      turnCtx.cancelled ||
      runtime.shuttingDown ||
      runtime.commandQueue.getState().threads[threadId]?.status === "archived"
    ) {
      runtime.safeDeleteJournalByTurn(turnId);
      // セッション初期化中のキャンセルは ensureSession から例外で戻ることがある。
      if (runtime.commandQueue.getState().turns[turnId]?.engineSessionId === null)
        abandonBeforeDispatch();
      else runtime.safeUpdateOutboxStatus(outboxId, "done", null);
      return;
    }

    const errorKind =
      err instanceof LocalFolderUnavailableError
        ? "LocalFolderUnavailableError"
        : err instanceof AcpEngineError
          ? err.kind
          : "UnknownEngineError";
    const errorDetail = err instanceof Error ? err.message : String(err);

    let quotaChanged = false;
    // On QuotaExceededError, capture a best-effort checkpoint so Handoff preserves filesystem state
    let endCheckpointRef: string | null = null;
    const latestState = runtime.commandQueue.getState();
    const failedThread = latestState.threads[threadId];
    if (errorKind === "QuotaExceededError" && failedThread) {
      const wt = runtime.mainDb.getThreadWorktree(threadId);
      const repo = runtime.commandQueue.getRepositoryForThread(failedThread, latestState);
      const cpCwd =
        wt && wt.repoId === repo?.id
          ? wt.worktreePath
          : failedThread.role === "worker" && !wt && !failedThread.requiresWorktree
            ? repo?.rootPath
            : undefined;
      if (repo && repo.kind !== "folder" && cpCwd && existsSync(cpCwd)) {
        try {
          const cp = await runtime.gitCheckpoint.createCheckpoint({
            repoId: repo.id,
            worktreePath: cpCwd,
            threadId,
            turnId: `${turnId}-quota`,
            message: `anyprojects quota failover checkpoint thread=${threadId} turn=${turnId}`,
          });
          endCheckpointRef = cp.refName;
          quotaChanged =
            initialSnapshot !== undefined &&
            initialSnapshot !== JSON.stringify([cp.treeSha, cp.parentSha]);
        } catch {
          endCheckpointRef = null;
        }
      }
    }

    const inflightOnFail = turnCtx.activeMessage
      ? [
          {
            messageId: turnCtx.activeMessage.messageId,
            text: getActiveMessageText(turnCtx.activeMessage),
          },
        ]
      : [];
    turnCtx.activeMessage = null;

    const currentTurn = runtime.commandQueue.getState().turns[turnId];
    if (
      currentTurn &&
      (currentTurn.status === "requested" ||
        currentTurn.status === "dispatched" ||
        currentTurn.status === "streaming")
    ) {
      try {
        const wtForRepo = runtime.mainDb.getThreadWorktree(threadId);
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId,
            threadId,
            turnId,
            errorKind,
            errorDetail,
            checkpointChanged: quotaChanged,
            ...(wtForRepo?.repoId ? { repoId: wtForRepo.repoId } : {}),
            ...(endCheckpointRef !== null ? { endCheckpointRef } : {}),
            ...(inflightOnFail.length > 0 ? { inflightMessages: inflightOnFail } : {}),
          },
        });
      } catch {
        // Ignore if turn was concurrently transitioned
      }
    }

    runtime.safeDeleteJournalByTurn(turnId);
    runtime.safeUpdateOutboxStatus(outboxId, "failed", errorDetail);
    runtime.engineUsageService?.notifyConsumptionChanged();

    // Phase 4: On QuotaExceededError, open Engine Circuit Breaker and emit FailoverSuggested (or auto-failover if opted in)
    if (errorKind === "QuotaExceededError" && failedThread && !runtime.shuttingDown) {
      const failedEngine = dispatchedEngine ?? failedThread.preferredEngine;
      const limitKind = err instanceof QuotaExceededError ? err.limitKind : "quota";
      const providerResetsAt = err instanceof QuotaExceededError ? err.providerResetsAt : null;
      try {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId,
            threadId,
            engine: failedEngine,
            errorDetail,
            suggestionId: runtime.nextId(),
            limitKind,
            providerResetsAt,
            turnId,
            failoverTurnId: runtime.nextId(),
            failoverUserMessageId: runtime.nextId(),
          },
        });
      } catch {
        // Ignore if project/thread was concurrently removed
      }
    }
  }
}

async function enforceCoordinatorCleanWorktree(
  runtime: SessionRuntime,
  projectId: string,
  threadId: string,
  turnId: string,
  cwd: string,
  existingUntracked: readonly string[],
): Promise<void> {
  try {
    const check = await runtime.gitWorktree.inspectAndRevertDirtyWorktree(cwd, existingUntracked);
    if (check.dirty) {
      const detail = check.reverted
        ? `Coordinator left dirty changes in read-only worktree (${check.dirtyPaths.join(", ")}); changes were reverted via git reset --hard HEAD && git clean -fd.`
        : `Coordinator left dirty changes in read-only worktree (${check.dirtyPaths.join(", ")}); automatic revert via git reset --hard HEAD && git clean -fd failed or left residual changes.`;
      await runtime.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordCoordinatorViolation",
          projectId,
          violationId: runtime.nextId(),
          threadId,
          turnId,
          kind: "dirty_worktree",
          detail,
          revertedFiles: check.reverted ? check.dirtyPaths : [],
        },
      });
    }
  } catch {
    // Best-effort if cwd is not a git worktree
  }
}
