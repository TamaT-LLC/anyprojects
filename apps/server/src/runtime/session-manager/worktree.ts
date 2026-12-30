import type { OutboxRow } from "../../db/main-db.js";
import {
  archiveDiffSubject,
  buildCheckpointRefName,
  CHECKPOINT_REF_PREFIX,
} from "../../git/checkpoint.js";
import { WorktreeBranchDeleteError } from "../../git/worktree.js";
import { resolveThreadTrustLevel } from "../../orchestrator/evidence.js";
import { OrchestratorError, type OrchestratorState } from "../../orchestrator/state-machine.js";
import type { ExecutedCommandResult } from "../command-queue.js";
import type {
  ClientCommandPayload,
  OutboxEffect,
  ProjectRepository,
  ThreadConflictInfo,
  ThreadDiffPayload,
  ThreadDiffScope,
  ThreadWorktreeInfo,
} from "./contracts.js";
import { isTrashExpired } from "./contracts.js";
import { existsSync, join } from "./filesystem.js";
import { clearPendingPermissionsForTurn } from "./permission-routing.js";
import type { SessionRuntime } from "./runtime.js";
import { trackSessionDisposal, waitForSessionDisposal } from "./session-pool.js";
import { recordStartup, startupReporter } from "./startup.js";
import { resolveVerificationGateContext } from "./verification-gate.js";
import { notifyLaunchFailure } from "./worker-launch.js";
import { removeManagedWorkspaces, runReadOnlyGit } from "./workspace.js";

function conflictsEqual(
  left: readonly ThreadConflictInfo[],
  right: readonly ThreadConflictInfo[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const sortKey = (c: ThreadConflictInfo): string =>
    `${c.threadId}|${c.conflictingThreadId}|${[...c.conflictingFiles].sort().join(",")}`;
  const leftKeys = left.map(sortKey).sort();
  const rightKeys = right.map(sortKey).sort();
  return leftKeys.every((val, idx) => val === rightKeys[idx]);
}

export function resumePendingOutboxEffects(
  runtime: SessionRuntime,
  rows: readonly OutboxRow[],
): void {
  if (runtime.shuttingDown) {
    return;
  }
  for (const row of rows) {
    if (row.effectType !== "REMOVE_WORKTREE") {
      continue;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.payloadJson) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      !parsed ||
      typeof parsed["threadId"] !== "string" ||
      !(parsed["repoId"] === null || typeof parsed["repoId"] === "string")
    ) {
      continue;
    }
    startWorktreeRemoval(runtime, {
      id: row.id,
      projectId: row.projectId,
      effectType: "REMOVE_WORKTREE",
      idempotencyClass: "idempotent",
      payload: {
        threadId: parsed["threadId"],
        repoId: parsed["repoId"],
        ...(typeof parsed["force"] === "boolean" ? { force: parsed["force"] } : {}),
        ...(typeof parsed["preserveBranch"] === "boolean"
          ? { preserveBranch: parsed["preserveBranch"] }
          : {}),
        ...(typeof parsed["branchName"] === "string" || parsed["branchName"] === null
          ? { branchName: parsed["branchName"] }
          : {}),
        ...(typeof parsed["worktreePath"] === "string" || parsed["worktreePath"] === null
          ? { worktreePath: parsed["worktreePath"] }
          : {}),
      },
    });
  }
}

function diffBaselines(state: OrchestratorState, threadId: string) {
  const thread = state.threads[threadId];
  const turn = Object.values(state.turns)
    .filter((t) => t.threadId === threadId && t.startCheckpointRef)
    .sort(
      (a, b) =>
        b.startedAt - a.startedAt ||
        (b.ordinal ?? 0) - (a.ordinal ?? 0) ||
        b.id.localeCompare(a.id),
    )[0];
  const review = Object.values(state.reviewVerdicts)
    .filter((v) => v.targetThreadId === threadId && v.projectId === thread?.projectId)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))[0];
  return { turn, review };
}

export async function getThreadDiff(
  runtime: SessionRuntime,
  threadId: string,
  scope: ThreadDiffScope = "all",
): Promise<ThreadDiffPayload> {
  const pendingRemoval = runtime.pendingWorktreeRemovals.get(threadId);
  if (pendingRemoval) await pendingRemoval;
  const state = runtime.commandQueue.getState();
  const thread = state.threads[threadId];
  const { turn, review } = diffBaselines(state, threadId);
  const availableScopes: ThreadDiffScope[] = ["all"];
  if (turn) availableScopes.push("latest_turn");
  if (review) availableScopes.push("since_last_review");
  const meta = { scope, availableScopes, trustLevel: resolveThreadTrustLevel(state, threadId) };
  const empty: ThreadDiffPayload = {
    ...meta,
    threadId,
    baseCommit: "",
    headRef: thread?.latestCheckpointRef ?? "HEAD",
    files: [],
    truncated: false,
  };
  if (!thread) return empty;
  const repo = runtime.commandQueue.getRepositoryForThread(thread, state);
  const unavailable = { ...empty, repoId: repo?.id ?? thread.repoId ?? null };
  if (scope === "latest_turn" && !turn)
    return { ...unavailable, scopeUnavailableReason: "no_turn_checkpoint" };
  if (scope === "since_last_review" && !review)
    return { ...unavailable, scopeUnavailableReason: "no_review_baseline" };

  const worktree = runtime.mainDb.getThreadWorktree(threadId);
  if (worktree && worktree.repoId !== repo?.id) throw new Error("Mismatched worktree");
  if (!repo || repo.kind === "folder" || !existsSync(repo.rootPath)) {
    return scope === "all"
      ? { ...empty, baseCommit: worktree?.baseCommit ?? "" }
      : { ...unavailable, scopeUnavailableReason: "baseline_missing" };
  }

  // ref 整理後は安全用コミットの第2・第3親で直近ターンの差分を再現する。
  let archive: string | undefined;
  if (scope === "latest_turn" && thread.status === "archived" && turn?.startCheckpointRef) {
    const refs = await runReadOnlyGit(repo.rootPath, [
      "for-each-ref",
      "--format=%(refname)%00%(subject)",
      `${CHECKPOINT_REF_PREFIX}/${threadId}/archive-*`,
    ]);
    const subject = archiveDiffSubject(turn.startCheckpointRef, turn.endCheckpointRef);
    archive = refs
      ?.split("\n")
      .find((line) => line.endsWith(`\0${subject}`))
      ?.split("\0")[0];
  }
  const baseCommit =
    scope === "since_last_review"
      ? review?.targetTreeHash
      : scope === "latest_turn"
        ? archive
          ? `${archive}^2`
          : turn?.startCheckpointRef
        : (worktree?.baseCommit ??
          (await runReadOnlyGit(repo.rootPath, [
            "rev-parse",
            "--verify",
            `${repo.defaultBaseBranch}^{commit}`,
          ])) ??
          (await runReadOnlyGit(repo.rootPath, ["rev-parse", "--verify", "HEAD^{commit}"])));
  if (!baseCommit)
    return scope === "all" ? empty : { ...unavailable, scopeUnavailableReason: "baseline_missing" };

  const headRef =
    (scope === "latest_turn" ? turn?.endCheckpointRef : null) ??
    thread.latestCheckpointRef ??
    (thread.role === "worker" ? runtime.mainDb.getLatestEndCheckpointRefForThread(threadId) : null);
  const targetHeadRef =
    archive && turn?.endCheckpointRef && headRef !== thread.latestCheckpointRef
      ? `${archive}^3`
      : (headRef ?? worktree?.branchName ?? "HEAD");

  // 履歴には整理済みの ref 名も残る。確認後に ref が消えても差分を読めるよう先端を固定する。
  const resolveCheckpoint = (ref: string) =>
    ref.startsWith(`${CHECKPOINT_REF_PREFIX}/`)
      ? runReadOnlyGit(repo.rootPath, ["rev-parse", "--verify", `${ref}^{commit}`])
      : ref;
  const [resolvedBase, resolvedHead] = await Promise.all([
    resolveCheckpoint(baseCommit),
    resolveCheckpoint(targetHeadRef),
  ]);
  const fallback =
    (!resolvedBase || !resolvedHead) && worktree?.branchName
      ? await runReadOnlyGit(repo.rootPath, [
          "rev-parse",
          "--verify",
          `refs/heads/${worktree.branchName}^{commit}`,
        ])
      : null;
  const diffBase = resolvedBase ? baseCommit : fallback;
  const diffHead = resolvedHead ?? fallback;
  if (!diffBase || !diffHead) {
    return scope === "all"
      ? { ...empty, repoId: repo.id, baseCommit }
      : { ...unavailable, scopeUnavailableReason: "baseline_missing" };
  }
  const diff = await runtime.gitWorktree.extractDiff({
    repoPath: repo.rootPath,
    threadId,
    ...(worktree?.worktreePath && existsSync(worktree.worktreePath)
      ? { worktreePath: worktree.worktreePath, repoId: repo.id }
      : {}),
    baseCommit: diffBase,
    headRef: diffHead,
    // ターン開始 ref がない場合は検証済みのブランチ先端を直接比較元にする。
    scope: resolvedBase ? scope : "all",
  });
  runtime.diffBlobRegistry.registerFromDiff({
    threadId,
    repoId: repo.id,
    repoPath: repo.rootPath,
    files: diff.files,
  });
  return {
    ...diff,
    headRef: diff.headRef === resolvedHead ? targetHeadRef : diff.headRef,
    repoId: repo.id,
    ...meta,
  };
}

export async function createPullRequest(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "CreatePullRequest" }>,
  decisionResolution?: {
    readonly decisionId: string;
    readonly optionId: string;
    readonly responseNote?: string | null;
    readonly recordToDecisionsDoc?: boolean;
  },
): Promise<ExecutedCommandResult> {
  const state = runtime.commandQueue.getState();
  const thread = state.threads[payload.threadId];
  if (!thread || thread.projectId !== payload.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${payload.threadId} not found in project ${payload.projectId}`,
    );
  }

  const pendingWorktree = runtime.pendingWorktrees.get(payload.threadId);
  if (pendingWorktree) {
    await pendingWorktree;
  }

  const worktree = runtime.mainDb.getThreadWorktree(payload.threadId);
  const repo = runtime.commandQueue.getRepositoryForThread(thread);
  if (repo?.kind === "folder")
    throw new OrchestratorError("INVALID_STATE", "Local folders do not support pull requests.");
  if (worktree && worktree.repoId !== repo?.id) throw new Error("Mismatched worktree");
  if (!repo) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Repository not found for project ${payload.projectId}`,
    );
  }

  if (
    thread.role !== "worker" ||
    thread.readOnly ||
    (!worktree && thread.requiresWorktree) ||
    (worktree && (!worktree.branchName || !existsSync(worktree.worktreePath)))
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "A writable checkout is required to create a pull request",
    );
  }
  const worktreePath = worktree?.worktreePath ?? repo.rootPath;
  const baseBranch = payload.baseBranch ?? worktree?.baseBranch ?? repo.defaultBaseBranch;
  const { verificationSpec, verificationRun } = resolveVerificationGateContext(
    runtime,
    payload.threadId,
    repo.id,
  );

  const prResult = await runtime.gitHubPr.createPullRequest({
    threadId: payload.threadId,
    repoId: repo.id,
    worktreePath,
    baseBranch,
    ...(worktree?.baseRemoteRef ? { baseRemoteRef: worktree.baseRemoteRef } : {}),
    title: payload.title,
    body: payload.body,
    ...(worktree?.branchName ? { branchName: worktree.branchName } : {}),
    ...(payload.draft !== undefined ? { draft: payload.draft } : {}),
    verificationSpec,
    verificationRun,
  });

  return runtime.commandQueue.enqueue({
    commandId,
    source: "external",
    command: {
      type: "RecordPullRequestCreated",
      projectId: payload.projectId,
      pr: {
        threadId: prResult.threadId,
        repoId: prResult.repoId,
        prUrl: prResult.prUrl,
        branchName: prResult.branchName,
        title: prResult.title,
        createdAt: prResult.createdAt,
      },
      ...(decisionResolution ? { decisionResolution } : {}),
    },
  });
}

export function startWorktreeCreation(
  runtime: SessionRuntime,
  effect: Extract<OutboxEffect, { effectType: "CREATE_WORKTREE" }>,
): void {
  const { threadId, repoId, baseBranch, baseRemoteRef, detached, fromCommit, setupScript } =
    effect.payload;
  const projectId = effect.projectId;
  runtime.safeUpdateOutboxStatus(effect.id, "processing", null);

  const promise = (async (): Promise<ThreadWorktreeInfo | null> => {
    try {
      if (runtime.shuttingDown) {
        return null;
      }
      const state = runtime.commandQueue.getState();
      const project = state.projects[projectId];
      const repo = state.repositories[repoId];
      const thread = state.threads[threadId];
      if (
        !repo ||
        repo.kind === "folder" ||
        !thread ||
        thread.projectId !== projectId ||
        runtime.commandQueue.getRepositoryForThread(thread, state)?.id !== repoId ||
        !existsSync(repo.rootPath)
      ) {
        runtime.safeUpdateOutboxStatus(
          effect.id,
          "failed",
          `Repository ${repoId} or thread ${threadId} unavailable`,
        );
        await notifyLaunchFailure(runtime, projectId, threadId, null);
        return null;
      }

      const effectiveSetupScript =
        setupScript !== undefined ? setupScript : (project?.worktreeSetupScript ?? null);

      const created =
        thread.role === "coordinator"
          ? await runtime.gitWorktree.createCoordinatorReadOnlyWorktree({
              directoryName: `coordinator-ro-${repo.id}`,
              repoPath: repo.rootPath,
              repoId: repo.id,
              worktreesRoot: runtime.worktreesRoot,
              projectId,
              threadId,
              baseBranch,
            })
          : detached
            ? await runtime.gitWorktree.createDetachedReadOnlyWorktree({
                onStartup: startupReporter(runtime, threadId),
                repoPath: repo.rootPath,
                repoId: repo.id,
                worktreesRoot: runtime.worktreesRoot,
                projectId,
                threadId,
                baseBranch,
                ...(thread.routing?.reviewTargetSha
                  ? { fromCommit: thread.routing.reviewTargetSha, refresh: true }
                  : fromCommit
                    ? { fromCommit }
                    : {}),
              })
            : await runtime.gitWorktree.createWorktree({
                onStartup: startupReporter(runtime, threadId),
                repoPath: repo.rootPath,
                repoId: repo.id,
                worktreesRoot: runtime.worktreesRoot,
                projectId,
                threadId,
                slug: thread.title,
                baseBranch,
                ...(baseRemoteRef ? { baseRemoteRef } : {}),
                ...(fromCommit ? { fromCommit } : {}),
                worktreeCopyPaths: project?.worktreeCopyPaths ?? [],
                trustLevel: resolveThreadTrustLevel(state, threadId),
                ...(effectiveSetupScript !== null ? { setupScript: effectiveSetupScript } : {}),
              });

      if (runtime.shuttingDown) {
        return null;
      }

      const worktree: ThreadWorktreeInfo = {
        threadId: created.threadId,
        repoId: created.repoId,
        worktreePath: created.worktreePath,
        branchName: created.branchName,
        baseBranch: created.baseBranch,
        ...("baseRemoteRef" in created && created.baseRemoteRef
          ? { baseRemoteRef: created.baseRemoteRef }
          : {}),
        baseCommit: created.baseCommit,
      };

      await runtime.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorktreeCreated",
          projectId,
          worktree,
        },
      });
      if (
        "setupExitCode" in created &&
        created.setupExitCode !== undefined &&
        created.setupExitCode !== 0
      ) {
        const setupDetail = `worktree setup script exited with code ${created.setupExitCode}`;
        runtime.safeUpdateOutboxStatus(effect.id, "failed", setupDetail);
        await notifyLaunchFailure(runtime, projectId, threadId, created.setupExitCode);
        return worktree;
      }
      if (runtime.commandQueue.getState().threads[threadId]?.startup?.phase === "running_setup")
        await recordStartup(runtime, threadId, null);
      runtime.safeUpdateOutboxStatus(effect.id, "done", null);
      return worktree;
    } catch (err) {
      if (err instanceof WorktreeBranchDeleteError && err.worktreeRemoved) {
        await runtime.commandQueue
          .enqueue({
            source: "runtime",
            command: {
              type: "RecordWorktreeRemoved",
              projectId,
              threadId,
              repoId,
            },
          })
          .catch(() => undefined);
      }
      const detail = err instanceof Error ? err.message : String(err);
      runtime.safeUpdateOutboxStatus(effect.id, "failed", detail);
      await notifyLaunchFailure(runtime, projectId, threadId, null);
      return null;
    } finally {
      runtime.pendingWorktrees.delete(threadId);
    }
  })();

  runtime.pendingWorktrees.set(threadId, promise);
}

function isThreadIdle(runtime: SessionRuntime, threadId: string): boolean {
  return (
    !runtime.activeTurns.has(threadId) &&
    !runtime.sessions.has(threadId) &&
    !runtime.disposingSessionByThread.has(threadId) &&
    ![...runtime.deferredSessionDisposals.values()].some((handles) =>
      handles.some((handle) => handle.threadId === threadId),
    ) &&
    !runtime.commandQueue.hasActiveTurnForThread(threadId) &&
    !runtime.pendingWorktrees.has(threadId) &&
    !runtime.verificationQueueByRepo.has(`workspace:${threadId}`)
  );
}

// 起動時の回収、アーカイブ、完全削除が同じスレッドで重なる場合も順番に処理する。
function queueRemoval(runtime: SessionRuntime, threadId: string, run: () => Promise<void>) {
  const pending = runtime.pendingWorktreeRemovals;
  const previous = pending.get(threadId);
  const promise = (previous ? previous.then(run, run) : run()).finally(() => {
    if (pending.get(threadId) === promise) pending.delete(threadId);
  });
  pending.set(threadId, promise);
  return promise;
}

export async function sweepArchivedWorkerWorkspaces(runtime: SessionRuntime): Promise<void> {
  for (const thread of Object.values(runtime.commandQueue.getState().threads)) {
    if (runtime.shuttingDown) return;
    if (
      thread.role !== "worker" ||
      thread.status !== "archived" ||
      runtime.pendingWorktreeRemovals.has(thread.id)
    )
      continue;
    await queueRemoval(runtime, thread.id, () =>
      removeManagedWorkspaces(
        runtime.dataDir,
        thread,
        () =>
          !runtime.shuttingDown &&
          runtime.commandQueue.getState().threads[thread.id]?.status === "archived" &&
          isThreadIdle(runtime, thread.id),
      ),
    ).catch((error) => console.warn("Archived workspace cleanup failed", thread.id, error));
  }
}

export function startWorktreeRemoval(
  runtime: SessionRuntime,
  effect: Extract<OutboxEffect, { effectType: "REMOVE_WORKTREE" }>,
): void {
  const { threadId, repoId, force } = effect.payload;
  const projectId = effect.projectId;
  runtime.safeUpdateOutboxStatus(effect.id, "processing", null);

  void queueRemoval(runtime, threadId, async () => {
    try {
      const current = runtime.commandQueue.getState();
      const thread = current.threads[threadId];
      const projectLibrary = current.projects[projectId]?.library;
      const deleted =
        (thread?.library && isTrashExpired(thread.library, runtime.now())) ||
        (projectLibrary && isTrashExpired(projectLibrary, runtime.now()));
      const cleanupWorkspace =
        deleted || (thread?.role === "worker" && thread.status === "archived");
      if (
        !thread ||
        thread.projectId !== projectId ||
        thread.role === "coordinator" ||
        (repoId === null ? !cleanupWorkspace : thread.role !== "worker")
      ) {
        throw new Error("Invalid worktree removal target");
      }
      // Cancel any active turn first so ensureSession / completion cannot outlive removal
      const activeTurn = runtime.activeTurns.get(threadId);
      if (activeTurn) {
        activeTurn.cancelled = true;
        activeTurn.folderWait.abort();
        activeTurn.abortReadiness?.("user_cancel");
        clearPendingPermissionsForTurn(runtime, activeTurn.turnId, true);
        const activeSess = activeTurn.sessionHandle ?? runtime.sessions.get(threadId);
        if (activeSess) {
          void activeSess.client.cancel().catch(() => undefined);
        }
        if (activeTurn.completionPromise) {
          await activeTurn.completionPromise.catch(() => undefined);
        }
      }

      // Wait for any in-flight worktree creation for this thread first
      const pendingCreate = runtime.pendingWorktrees.get(threadId);
      if (pendingCreate) {
        await pendingCreate.catch(() => undefined);
      }

      await waitForSessionDisposal(runtime, threadId);
      // Dispose any active ACP session bound to the archived thread before deleting its worktree
      const activeSession = runtime.sessions.get(threadId);
      if (activeSession) {
        runtime.sessions.delete(threadId);
        await trackSessionDisposal(runtime, activeSession);
      }

      // Interrupt any active turn record for the thread before returning or removing its worktree
      const activeTurnRecords = runtime.commandQueue.getActiveTurnsForThread(threadId);
      for (const turnRec of activeTurnRecords) {
        try {
          await runtime.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "InterruptTurn",
              projectId,
              threadId,
              turnId: turnRec.id,
              reason: "worktree_removed",
              inflightMessages: [],
            },
          });
        } catch {
          // Turn may have settled concurrently
        }
      }

      const isIdle = () => isThreadIdle(runtime, threadId);
      if (cleanupWorkspace) {
        await runtime.verificationQueueByRepo.get(`workspace:${threadId}`);
        await removeManagedWorkspaces(runtime.dataDir, thread, isIdle);
      }
      if (repoId === null) {
        runtime.safeUpdateOutboxStatus(effect.id, "done", null);
        return;
      }
      const state = runtime.commandQueue.getState();
      const repo = state.repositories[repoId];
      const worktree = runtime.mainDb.getThreadWorktree(threadId, repoId);
      const fallbackBranchName = effect.payload.branchName ?? null;
      const fallbackWorktreePath = effect.payload.worktreePath ?? null;

      const preserveBranch = effect.payload.preserveBranch === true;
      const refsOnly = !worktree && !fallbackBranchName;
      if (refsOnly && (preserveBranch || thread.repoId !== repoId)) {
        runtime.safeUpdateOutboxStatus(effect.id, "done", null);
        return;
      }
      if (!repo || repo.kind === "folder" || !existsSync(repo.rootPath)) {
        runtime.safeUpdateOutboxStatus(
          effect.id,
          "failed",
          `Repository ${repoId} unavailable for worktree removal`,
        );
        return;
      }
      const targetWorktreePath =
        worktree?.worktreePath ??
        fallbackWorktreePath ??
        join(repo.rootPath, ".anyprojects-removed-worktree");
      const candidateBranchName = worktree?.branchName ?? fallbackBranchName;
      // Library 完全削除で復旧用 ref を破棄しても、未マージブランチの強制削除は認可しない。
      const protectBranch = preserveBranch || deleted;
      try {
        // 削除直後に停止しても、同じ Outbox の再開時に安全用の ref を特定できる。
        const archiveTurnId = `archive-${effect.id}`;
        let checkpointSafe = !preserveBranch;
        if (preserveBranch && existsSync(targetWorktreePath)) {
          const cp = await runtime.gitCheckpoint.createCheckpointChecked({
            repoId: repo.id,
            threadId,
            turnId: archiveTurnId,
            worktreePath: targetWorktreePath,
            message: `anyprojects: pre-archive safety checkpoint for ${threadId}`,
          });
          checkpointSafe = cp.ok;
          if (!cp.ok) {
            runtime.safeUpdateOutboxStatus(
              effect.id,
              "failed",
              `Refused to remove unmerged worktree with unresolved merge conflicts: ${cp.conflictedPaths.join(", ")}`,
            );
            return;
          }
        }
        if (!refsOnly) {
          await runtime.gitWorktree.removeWorktree({
            repoPath: repo.rootPath,
            repoId: repo.id,
            worktreePath: targetWorktreePath,
            branchName: protectBranch ? null : candidateBranchName,
            cleanup: {
              checkpointSafe,
              root: runtime.worktreesRoot,
              projectId,
              isIdle,
            },
            pruneMergedBranchName: protectBranch ? candidateBranchName : null,
            force: force ?? true,
          });
        }
        // 空の ap/* ブランチは剪定されても、未コミット編集の復旧には ref が必要。
        const latest =
          state.threads[threadId]?.latestCheckpointRef ??
          (preserveBranch ? runtime.mainDb.getLatestEndCheckpointRefForThread(threadId) : null);
        const { turn, review } = preserveBranch ? diffBaselines(state, threadId) : {};
        try {
          const safetyRef = preserveBranch ? buildCheckpointRefName(threadId, archiveTurnId) : null;
          await runtime.gitCheckpoint.cleanupThreadVerificationRefs({
            repoPath: repo.rootPath,
            repoId: repo.id,
            threadId,
            includeCheckpoints: true,
            ...(safetyRef
              ? {
                  keepCheckpointRefs: [...(latest ? [latest] : []), safetyRef],
                  archiveDiff: {
                    safetyRef,
                    startRef: turn?.startCheckpointRef ?? null,
                    endRef: turn?.endCheckpointRef ?? null,
                    reviewTree: review?.targetTreeHash,
                  },
                }
              : {}),
            maintenance: {
              isIdle: () =>
                !runtime.shuttingDown &&
                runtime.activeTurns.size === 0 &&
                runtime.commandQueue.getActiveTurnCount() === 0,
            },
          });
        } finally {
          // ref の整理に失敗しても、既に撤去した Worktree を DB に残さない。
          if (worktree) {
            await runtime.commandQueue.enqueue({
              source: "runtime",
              command: {
                type: "RecordWorktreeRemoved",
                projectId,
                threadId,
                repoId,
              },
            });
          }
        }
        runtime.safeUpdateOutboxStatus(effect.id, "done", null);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        if (err instanceof WorktreeBranchDeleteError && err.worktreeRemoved) {
          if (worktree) {
            await runtime.commandQueue
              .enqueue({
                source: "runtime",
                command: {
                  type: "RecordWorktreeRemoved",
                  projectId,
                  threadId,
                  repoId,
                },
              })
              .catch(() => undefined);
          }
          const persistedPayload = JSON.stringify({
            threadId,
            repoId,
            ...(force !== undefined ? { force } : {}),
            branchName: err.branchName,
            worktreePath: targetWorktreePath,
          });
          try {
            runtime.mainDb.updateOutboxPayloadAndStatus(
              effect.id,
              persistedPayload,
              "pending",
              detail,
              runtime.now(),
            );
          } catch {
            // Ignore if DB closed concurrently during shutdown
          }
          return;
        }
        runtime.safeUpdateOutboxStatus(effect.id, "failed", detail);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      runtime.safeUpdateOutboxStatus(effect.id, "failed", detail);
    }
  });
}

export async function detectAndPublishConflicts(
  runtime: SessionRuntime,
  projectId: string,
  repo: ProjectRepository,
): Promise<void> {
  const genKey = `${projectId}\0${repo.id}`;
  const gen = ++runtime.conflictDetectionSeq;
  runtime.conflictDetectionGen.set(genKey, gen);
  runtime.inFlightConflictDetections.add(genKey);
  try {
    const state = runtime.commandQueue.getState();
    const eligibleThreadIds: string[] = [];
    const checkpoints: Array<{ readonly threadId: string; readonly checkpointRef: string }> = [];
    let baseCommit: string | null = null;

    for (const tid of runtime.commandQueue.getThreadIdsForProject(projectId)) {
      const th = state.threads[tid];
      if (th?.role !== "worker" || th.status === "archived") {
        continue;
      }
      const wt = state.worktrees[tid];
      const threadRepoId = th.repoId ?? wt?.repoId ?? null;
      if (threadRepoId !== repo.id) {
        continue;
      }
      const hasWritableWorktree =
        th.readOnly !== true && wt !== undefined && wt.repoId === repo.id && wt.branchName !== null;
      if (hasWritableWorktree) {
        eligibleThreadIds.push(th.id);
        if (!baseCommit && wt.baseCommit) {
          baseCommit = wt.baseCommit;
        }
        if (th.latestCheckpointRef) {
          checkpoints.push({
            threadId: th.id,
            checkpointRef: th.latestCheckpointRef,
          });
        }
      } else if ((state.conflicts[th.id]?.length ?? 0) > 0) {
        eligibleThreadIds.push(th.id);
      }
    }

    if (eligibleThreadIds.length === 0) {
      return;
    }

    const conflictsByThread: Record<string, readonly ThreadConflictInfo[]> = {};
    for (const tid of eligibleThreadIds) {
      conflictsByThread[tid] = [];
    }
    if (checkpoints.length >= 2) {
      if (!baseCommit || !existsSync(repo.rootPath)) {
        // Repository is temporarily inaccessible (e.g. unmounted/moved): do not wipe existing
        // conflict warnings when we cannot run `git merge-tree` against the remaining checkpoints.
        return;
      }
      const result = await runtime.gitWorktree.detectAllWorktreeConflicts({
        repoPath: repo.rootPath,
        repoId: repo.id,
        baseCommit,
        checkpoints,
      });
      if (runtime.conflictDetectionGen.get(genKey) !== gen || runtime.shuttingDown) {
        return;
      }
      for (const [tid, nextConflicts] of Object.entries(result.conflictsByThread)) {
        conflictsByThread[tid] = nextConflicts;
      }
    }

    for (const [tid, nextConflicts] of Object.entries(conflictsByThread)) {
      if (runtime.conflictDetectionGen.get(genKey) !== gen || runtime.shuttingDown) {
        return;
      }
      const latestState = runtime.commandQueue.getState();
      if (latestState.threads[tid]?.status === "archived") {
        continue;
      }
      const prevConflicts = latestState.conflicts[tid] ?? [];
      if (conflictsEqual(prevConflicts, nextConflicts)) {
        continue;
      }
      await runtime.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "UpdateConflicts",
          projectId,
          threadId: tid,
          conflicts: nextConflicts,
        },
      });
    }
  } catch {
    // Conflict detection is best-effort and must never fail a completed turn
  } finally {
    if (runtime.conflictDetectionGen.get(genKey) === gen) {
      runtime.inFlightConflictDetections.delete(genKey);
      runtime.conflictDetectionGen.delete(genKey);
    }
  }
}
