import type { PendingWorkerLaunchRequest } from "../../mcp/uds-mcp-server.js";
import { findLatestTurnForThread, resolveThreadTrustLevel } from "../../orchestrator/evidence.js";
import {
  canDispatchEngine,
  countRunningWorkers,
  folderWriterBusy,
  OrchestratorError,
} from "../../orchestrator/state-machine.js";
import type { CommandQueue } from "../command-queue.js";
import { ActiveReviewTargetError, resolveReviewTarget } from "../review-target.js";
import type { ProjectRepository, Thread, ThreadWorktreeInfo, TrustLevel } from "./contracts.js";
import { existsSync } from "./filesystem.js";
import type { SessionRuntime } from "./runtime.js";
import { recordStartup, startupReporter } from "./startup.js";
import type { BtwLaunchMeta } from "./types.js";
import { resumeDeferredWorkerNudges } from "./worker-finish.js";

export function launchFailureNotice(
  threadId: string,
  exitCode: number | null,
  workerTrust: TrustLevel,
  sourceTrust?: TrustLevel,
) {
  const code =
    exitCode === null
      ? "worktree_creation_failed"
      : `setup_script_failed exitCode=${Number(exitCode)}`;
  return {
    kind: "worker_question",
    wakes: true,
    trustLevel: sourceTrust === "untrusted" ? "untrusted" : workerTrust,
    summary: `${code} workerThreadId=${threadId}`,
  } as const;
}

export function markWorkerFinishCalled(
  runtime: SessionRuntime,
  workerThreadId: string,
  turnId: string | null,
): void {
  if (turnId) {
    runtime.workerFinishCalledTurns.add(turnId);
  }
  runtime.workerFinishCalledThreads.add(workerThreadId);
}

export function registerPendingWorkerLaunch(
  runtime: SessionRuntime,
  request: PendingWorkerLaunchRequest,
  options?: { readonly persistToDb?: boolean },
): void {
  const btwMeta = runtime.btwLaunchMetaByThread.get(request.workerThreadId);
  if (options?.persistToDb !== false) {
    try {
      runtime.mainDb.upsertPendingWorkerLaunch({
        workerThreadId: request.workerThreadId,
        projectId: request.projectId,
        taskId: request.taskId,
        prompt: request.prompt,
        baseBranch: request.baseBranch,
        baseRemoteRef: request.baseRemoteRef ?? null,
        fromCommit: request.fromCommit ?? null,
        reason: request.reason,
        permissionId: request.permissionId,
        btwMetaJson: btwMeta ? JSON.stringify(btwMeta) : null,
        createdAt: runtime.now(),
      });
    } catch {
      // Ignore if DB closed during teardown
    }
  }

  if (request.reason === "untrusted_approval" && request.permissionId) {
    const existingList = runtime.untrustedWorkersByPermissionId.get(request.permissionId) ?? [];
    const filtered = existingList.filter((w) => w.workerThreadId !== request.workerThreadId);
    filtered.push(request);
    runtime.untrustedWorkersByPermissionId.set(request.permissionId, filtered);
    return;
  }
  if (!runtime.queuedWorkers.some((w) => w.workerThreadId === request.workerThreadId)) {
    runtime.queuedWorkers.push(request);
  }
}

export function restorePendingWorkerLaunches(
  runtime: SessionRuntime,
  options?: { readonly promoteQueued?: boolean },
): void {
  if (runtime.shuttingDown) {
    return;
  }
  const rows = runtime.mainDb.listPendingWorkerLaunches();
  const state = runtime.commandQueue.getState();
  const projectIdsToPromote = new Set<string>();
  const approvedToResume: PendingWorkerLaunchRequest[] = [];
  const deniedToCancel: PendingWorkerLaunchRequest[] = [];

  for (const row of rows) {
    const thread = state.threads[row.workerThreadId];
    const arena = thread?.arenaGroupId ? state.arenas[thread.arenaGroupId] : undefined;
    if (
      !thread ||
      thread.status === "archived" ||
      thread.status === "completed" ||
      thread.status === "failed" ||
      arena?.status === "discarded"
    ) {
      try {
        runtime.mainDb.deletePendingWorkerLaunch(row.workerThreadId);
      } catch {
        // ignore
      }
      continue;
    }

    if (row.btwMetaJson && !runtime.btwLaunchMetaByThread.has(row.workerThreadId)) {
      try {
        const parsed = JSON.parse(row.btwMetaJson) as Partial<BtwLaunchMeta>;
        if (parsed && typeof parsed.coordinatorThreadId === "string") {
          const requiresStackedWorktree =
            typeof parsed.requiresStackedWorktree === "boolean"
              ? parsed.requiresStackedWorktree
              : Boolean(parsed.fromThreadId && row.fromCommit);
          runtime.btwLaunchMetaByThread.set(row.workerThreadId, {
            coordinatorThreadId: parsed.coordinatorThreadId,
            mentions: Array.isArray(parsed.mentions) ? parsed.mentions : [],
            selectedWorkerThreadId: parsed.selectedWorkerThreadId ?? null,
            fromThreadId: parsed.fromThreadId ?? null,
            readOnly: parsed.readOnly === true,
            requiresStackedWorktree,
          });
        }
      } catch {
        // ignore malformed persisted metadata
      }
    }

    const req: PendingWorkerLaunchRequest = {
      projectId: row.projectId,
      workerThreadId: row.workerThreadId,
      taskId: row.taskId,
      prompt: row.prompt,
      baseBranch: row.baseBranch,
      ...(row.baseRemoteRef ? { baseRemoteRef: row.baseRemoteRef } : {}),
      fromCommit: row.fromCommit,
      reason: row.reason === "untrusted_approval" ? "untrusted_approval" : "queued",
      permissionId: row.permissionId,
    };

    const perm = row.permissionId ? state.permissions[row.permissionId] : undefined;
    if (row.reason === "untrusted_approval" && row.permissionId) {
      if (perm?.status === "pending" && thread.status === "awaiting_permission") {
        const list = runtime.untrustedWorkersByPermissionId.get(row.permissionId) ?? [];
        if (!list.some((item) => item.workerThreadId === req.workerThreadId)) {
          list.push(req);
        }
        runtime.untrustedWorkersByPermissionId.set(row.permissionId, list);
        continue;
      }
      if (perm?.status === "approved") {
        approvedToResume.push(req);
        continue;
      }
      if (
        perm?.status === "denied" ||
        perm?.status === "cancelled" ||
        ((perm === undefined || perm.status === "expired") &&
          thread.status === "awaiting_permission")
      ) {
        deniedToCancel.push(req);
        continue;
      }
      try {
        runtime.mainDb.deletePendingWorkerLaunch(row.workerThreadId);
      } catch {
        // ignore
      }
      continue;
    }

    if (thread.status !== "queued") {
      try {
        runtime.mainDb.deletePendingWorkerLaunch(row.workerThreadId);
      } catch {
        // ignore
      }
      continue;
    }

    if (!runtime.queuedWorkers.some((item) => item.workerThreadId === req.workerThreadId)) {
      runtime.queuedWorkers.push(req);
      projectIdsToPromote.add(row.projectId);
    }
  }

  for (const [pendingTid, pending] of Object.entries(state.pendingHandoverByThread)) {
    const pendingThread = state.threads[pendingTid];
    if (
      pendingThread &&
      pendingThread.role === "worker" &&
      pendingThread.status !== "archived" &&
      pendingThread.preferredEngine === pending.targetEngine
    ) {
      projectIdsToPromote.add(pendingThread.projectId);
    }
  }

  if (options?.promoteQueued !== false) {
    if (deniedToCancel.length > 0) {
      void handleUntrustedWorkerApproval(runtime, deniedToCancel, "denied");
    }
    if (approvedToResume.length > 0) {
      void handleUntrustedWorkerApproval(runtime, approvedToResume, "approved");
    }
    for (const pid of projectIdsToPromote) {
      void tryPromoteQueuedWorkers(runtime, pid);
    }
  }
}

async function ensureApprovedWorkerWorktree(
  runtime: SessionRuntime,
  request: PendingWorkerLaunchRequest,
  worker: Thread,
  project:
    | {
        readonly worktreeCopyPaths?: readonly string[];
        readonly worktreeSetupScript?: string | null;
      }
    | undefined,
  repo: ProjectRepository,
): Promise<"ready" | "aborted" | "failed"> {
  const existingPending = runtime.pendingWorktrees.get(request.workerThreadId);
  if (existingPending) {
    await existingPending.catch(() => undefined);
  }

  const worktreePromise = (async (): Promise<{
    readonly worktree: ThreadWorktreeInfo | null;
    readonly outcome: "ready" | "aborted" | "failed";
  }> => {
    try {
      const reviewId = worker.routing?.slot === "review" ? worker.routing.reviewOfThreadId : null;
      const pin = reviewId
        ? await resolveReviewTarget(runtime.commandQueue, runtime.gitWorktree, repo, reviewId)
        : null;
      const baseBranch = request.baseBranch ?? repo.defaultBaseBranch;
      const created = worker.requiresDetachedWorktree
        ? await runtime.gitWorktree.createDetachedReadOnlyWorktree({
            onStartup: startupReporter(runtime, request.workerThreadId),
            repoPath: repo.rootPath,
            repoId: repo.id,
            worktreesRoot: runtime.worktreesRoot,
            projectId: request.projectId,
            threadId: request.workerThreadId,
            baseBranch,
            ...(pin
              ? { fromCommit: pin.reviewTargetSha, refresh: true }
              : request.fromCommit
                ? { fromCommit: request.fromCommit }
                : {}),
          })
        : await runtime.gitWorktree.createWorktree({
            onStartup: startupReporter(runtime, request.workerThreadId),
            repoPath: repo.rootPath,
            repoId: repo.id,
            worktreesRoot: runtime.worktreesRoot,
            projectId: request.projectId,
            threadId: request.workerThreadId,
            slug: worker.title || "worker",
            baseBranch,
            ...(request.baseRemoteRef ? { baseRemoteRef: request.baseRemoteRef } : {}),
            ...(request.fromCommit ? { fromCommit: request.fromCommit } : {}),
            worktreeCopyPaths: project?.worktreeCopyPaths ?? [],
            trustLevel:
              request.reason === "untrusted_approval" || request.trustLevel === "untrusted"
                ? "untrusted"
                : resolveThreadTrustLevel(runtime.commandQueue.getState(), worker.id),
            ...(project?.worktreeSetupScript ? { setupScript: project.worktreeSetupScript } : {}),
          });

      const latestState = runtime.commandQueue.getState();
      const latestWorker = latestState.threads[request.workerThreadId];
      const latestArena = latestWorker?.arenaGroupId
        ? latestState.arenas[latestWorker.arenaGroupId]
        : undefined;
      if (
        runtime.shuttingDown ||
        !latestWorker ||
        latestWorker.status === "archived" ||
        latestArena?.status === "discarded"
      ) {
        await runtime.gitWorktree
          .removeWorktree({
            repoPath: repo.rootPath,
            repoId: repo.id,
            worktreePath: created.worktreePath,
            branchName: created.branchName,
            force: true,
          })
          .catch(() => undefined);
        if (!runtime.shuttingDown) {
          try {
            runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
          } catch {
            // ignore
          }
        }
        return { worktree: null, outcome: "aborted" };
      }

      if (
        reviewId &&
        (runtime.commandQueue.hasActiveTurnForThread(reviewId) ||
          ["running", "queued", "awaiting_permission"].includes(
            latestState.threads[reviewId]?.status ?? "",
          ))
      )
        throw new ActiveReviewTargetError("INVALID_STATE", "Review target became active");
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
          projectId: request.projectId,
          ...(pin
            ? {
                reviewTargetTreeHash: pin.reviewTargetTreeHash,
                reviewTargetTurnId: pin.reviewTargetTurnId,
              }
            : {}),
          worktree,
        },
      });
      if (
        "setupExitCode" in created &&
        created.setupExitCode !== undefined &&
        created.setupExitCode !== 0
      ) {
        await notifyLaunchFailure(
          runtime,
          request.projectId,
          request.workerThreadId,
          created.setupExitCode,
          request.reason === "untrusted_approval" ? "untrusted" : request.trustLevel,
        );
      }
      if (runtime.commandQueue.getState().threads[worker.id]?.startup?.phase === "running_setup")
        await recordStartup(runtime, worker.id, null);
      return { worktree, outcome: "ready" };
    } catch (err) {
      if (err instanceof ActiveReviewTargetError) {
        runtime.queuedWorkers.push(request);
        scheduleQueuedWorkerRetry(runtime, request.projectId);
        return { worktree: null, outcome: "aborted" };
      }
      console.warn("Worktree creation failed", err);
      try {
        runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
      } catch {
        // ignore
      }
      await notifyLaunchFailure(
        runtime,
        request.projectId,
        request.workerThreadId,
        null,
        request.reason === "untrusted_approval" ? "untrusted" : request.trustLevel,
      );
      await markWorkerTaskFailed(runtime, request.projectId, request.taskId);
      return { worktree: null, outcome: "failed" };
    } finally {
      runtime.pendingWorktrees.delete(request.workerThreadId);
    }
  })();

  runtime.pendingWorktrees.set(
    request.workerThreadId,
    worktreePromise.then((res) => res.worktree),
  );
  const res = await worktreePromise;
  return res.outcome;
}

function isWorkerLaunchStillEligible(
  state: ReturnType<CommandQueue["getState"]>,
  request: { readonly workerThreadId: string; readonly taskId: string },
): boolean {
  const worker = state.threads[request.workerThreadId];
  const arena = worker?.arenaGroupId ? state.arenas[worker.arenaGroupId] : undefined;
  const taskStatus = state.tasks[request.taskId]?.status;
  return (
    worker !== undefined &&
    worker.status !== "archived" &&
    worker.status !== "failed" &&
    worker.status !== "completed" &&
    arena?.status !== "discarded" &&
    taskStatus !== "cancelled"
  );
}

export async function handleUntrustedWorkerApproval(
  runtime: SessionRuntime,
  requests: readonly PendingWorkerLaunchRequest[],
  decision: "approved" | "denied",
): Promise<void> {
  if (runtime.shuttingDown) {
    return;
  }
  if (decision === "denied") {
    for (const request of requests) {
      try {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "UpdateTaskStatus",
            projectId: request.projectId,
            taskId: request.taskId,
            status: "cancelled",
          },
          beforeCommitHook: () => {
            runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
          },
        });
      } catch (err) {
        if (err instanceof OrchestratorError && err.code === "NOT_FOUND") {
          try {
            runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
          } catch {
            // ignore
          }
        }
      }
    }
    return;
  }

  for (const request of requests) {
    if (runtime.shuttingDown) {
      return;
    }
    const state = runtime.commandQueue.getState();
    const worker = state.threads[request.workerThreadId];
    if (!worker || !isWorkerLaunchStillEligible(state, request)) {
      try {
        runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
      } catch {
        // ignore
      }
      continue;
    }

    const project = state.projects[request.projectId];
    const repo = runtime.commandQueue.getRepositoryForThread(worker, state);
    const existingWt = runtime.mainDb.getThreadWorktree(request.workerThreadId);
    if (
      repo &&
      repo.kind !== "folder" &&
      !(worker.routing?.slot === "review" && worker.routing.reviewOfThreadId) &&
      (!existingWt || !existsSync(existingWt.worktreePath))
    ) {
      const outcome = await ensureApprovedWorkerWorktree(runtime, request, worker, project, repo);
      if (outcome !== "ready") continue;
    }

    const postWtState = runtime.commandQueue.getState();
    if (!isWorkerLaunchStillEligible(postWtState, request)) {
      try {
        runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
      } catch {
        // ignore
      }
      continue;
    }

    const runningCount = countRunningWorkers(postWtState, request.projectId);
    if (
      !runtime.isDaemonAcceptingNewTurns() ||
      folderWriterBusy(postWtState, worker) ||
      (project && runningCount >= project.maxConcurrentWorkers)
    ) {
      // Keep the approved permissionId intact in SQLite so restart recovery still resumes cleanly
      if (!runtime.queuedWorkers.some((w) => w.workerThreadId === request.workerThreadId)) {
        runtime.queuedWorkers.push({
          ...request,
          reason: "queued",
          trustLevel: request.trustLevel ?? "untrusted",
        });
      }
      continue;
    }

    await launchQueuedWorker(runtime, request);
  }
}

export async function tryPromoteQueuedWorkers(
  runtime: SessionRuntime,
  projectId: string,
): Promise<void> {
  if (runtime.shuttingDown || !runtime.isDaemonAcceptingNewTurns()) {
    return;
  }
  resumeDeferredWorkerNudges(runtime, projectId);
  const state = runtime.commandQueue.getState();
  const project = state.projects[projectId];
  if (!project) {
    return;
  }
  const hasQueuedForProject = runtime.queuedWorkers.some((w) => w.projectId === projectId);
  let hasPendingHandovers = false;
  for (const _ in state.pendingHandoverByThread) {
    hasPendingHandovers = true;
    break;
  }
  if (!hasQueuedForProject && !hasPendingHandovers) {
    return;
  }
  let runningCount = countRunningWorkers(state, projectId);
  if (hasQueuedForProject) {
    const attemptedInPass = new Set<string>();

    while (
      !runtime.shuttingDown &&
      runtime.isDaemonAcceptingNewTurns() &&
      runningCount < project.maxConcurrentWorkers
    ) {
      const latest = runtime.commandQueue.getState();
      const idx = runtime.queuedWorkers.findIndex((w) => {
        if (w.projectId !== projectId || attemptedInPass.has(w.workerThreadId)) return false;
        const worker = latest.threads[w.workerThreadId];
        return !worker || !folderWriterBusy(latest, worker);
      });
      if (idx === -1) {
        break;
      }
      const nextWorker = runtime.queuedWorkers.splice(idx, 1)[0];
      if (!nextWorker) {
        break;
      }
      attemptedInPass.add(nextWorker.workerThreadId);
      const launched = await launchQueuedWorker(runtime, nextWorker);
      if (launched) {
        runningCount += 1;
      }
    }
  }
  if (!runtime.shuttingDown && runtime.isDaemonAcceptingNewTurns()) {
    const latestState = runtime.commandQueue.getState();
    const latestProject = latestState.projects[projectId];
    if (latestProject) {
      let latestHasPending = false;
      for (const _ in latestState.pendingHandoverByThread) {
        latestHasPending = true;
        break;
      }
      if (!latestHasPending) {
        return;
      }
      runningCount = hasQueuedForProject
        ? countRunningWorkers(latestState, projectId)
        : runningCount;
      const nowMs = runtime.now();
      for (const [pendingThreadId, pending] of Object.entries(
        latestState.pendingHandoverByThread,
      )) {
        if (
          runtime.shuttingDown ||
          !runtime.isDaemonAcceptingNewTurns() ||
          runningCount >= latestProject.maxConcurrentWorkers
        ) {
          break;
        }
        const thread = latestState.threads[pendingThreadId];
        if (
          !thread ||
          thread.projectId !== projectId ||
          thread.role !== "worker" ||
          thread.status === "archived" ||
          thread.preferredEngine !== pending.targetEngine ||
          runtime.activeTurns.has(pendingThreadId) ||
          runtime.commandQueue.hasActiveTurnForThread(pendingThreadId) ||
          !canDispatchEngine(latestState.engineCircuits, pending.targetEngine, nowMs)
        ) {
          continue;
        }
        await runtime.commandQueue
          .enqueue({
            source: "runtime",
            command: {
              type: "FlushPendingFailoverHandover",
              projectId,
              threadId: pendingThreadId,
            },
          })
          .catch(() => undefined);
        runningCount = countRunningWorkers(runtime.commandQueue.getState(), projectId);
      }
    }
  }
  if (!runtime.queuedWorkers.some((w) => w.projectId === projectId)) {
    clearQueuedPromotionRetry(runtime, projectId);
  }
}

function clearQueuedPromotionRetry(runtime: SessionRuntime, projectId: string): void {
  const existing = runtime.queuedPromotionRetryTimers.get(projectId);
  if (existing !== undefined) {
    clearTimeout(existing);
    runtime.queuedPromotionRetryTimers.delete(projectId);
  }
  runtime.queuedPromotionRetryAttempts.delete(projectId);
}

function scheduleQueuedWorkerRetry(runtime: SessionRuntime, projectId: string): void {
  if (runtime.shuttingDown || runtime.queuedPromotionRetryTimers.has(projectId)) {
    return;
  }
  const attempts = runtime.queuedPromotionRetryAttempts.get(projectId) ?? 0;
  const delayMs = Math.min(250 * 2 ** attempts, 5_000);
  runtime.queuedPromotionRetryAttempts.set(projectId, attempts + 1);
  const timer = setTimeout(() => {
    runtime.queuedPromotionRetryTimers.delete(projectId);
    void tryPromoteQueuedWorkers(runtime, projectId);
  }, delayMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  runtime.queuedPromotionRetryTimers.set(projectId, timer);
}

async function launchQueuedWorker(
  runtime: SessionRuntime,
  request: PendingWorkerLaunchRequest,
): Promise<boolean> {
  const pendingWt = runtime.pendingWorktrees.get(request.workerThreadId);
  if (pendingWt) {
    await pendingWt.catch(() => undefined);
  }
  if (runtime.shuttingDown) {
    return false;
  }
  if (!runtime.isDaemonAcceptingNewTurns()) {
    if (!runtime.queuedWorkers.some((w) => w.workerThreadId === request.workerThreadId)) {
      runtime.queuedWorkers.push(request);
    }
    return false;
  }

  const state = runtime.commandQueue.getState();
  const worker = state.threads[request.workerThreadId];
  const arena = worker?.arenaGroupId ? state.arenas[worker.arenaGroupId] : undefined;
  const taskStatus = state.tasks[request.taskId]?.status;
  if (
    !worker ||
    worker.status === "archived" ||
    worker.status === "failed" ||
    worker.status === "completed" ||
    arena?.status === "discarded" ||
    taskStatus === "cancelled"
  ) {
    try {
      runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
    } catch {
      // ignore
    }
    return false;
  }

  if (
    (worker.origin === "arena" || worker.arenaGroupId !== null) &&
    !(arena?.repoId === null && worker.repoId === null && !worker.requiresWorktree)
  ) {
    const wt = runtime.mainDb.getThreadWorktree(request.workerThreadId);
    if (!wt?.branchName || !existsSync(wt.worktreePath)) {
      try {
        runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
      } catch {
        // ignore
      }

      await notifyLaunchFailure(
        runtime,
        request.projectId,
        request.workerThreadId,
        null,
        request.reason === "untrusted_approval" ? "untrusted" : request.trustLevel,
      );
      await markWorkerTaskFailed(runtime, request.projectId, request.taskId);
      return false;
    }
  }

  const targetId = worker.routing?.slot === "review" ? worker.routing.reviewOfThreadId : null;
  const repo = runtime.commandQueue.getRepositoryForThread(worker, state);
  if (targetId && repo && repo.kind !== "folder") {
    if (
      (await ensureApprovedWorkerWorktree(
        runtime,
        request,
        worker,
        state.projects[request.projectId],
        repo,
      )) !== "ready"
    )
      return false;
  }
  const hasTask = Boolean(state.tasks[request.taskId]);
  if (!runtime.isDaemonAcceptingNewTurns()) {
    if (!runtime.queuedWorkers.some((w) => w.workerThreadId === request.workerThreadId)) {
      runtime.queuedWorkers.push(request);
    }
    return false;
  }
  try {
    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        projectId: request.projectId,
        threadId: request.workerThreadId,
        turnId: runtime.nextId(),
        userMessageId: runtime.nextId(),
        text: request.prompt,
        triggerKind: "user",
        trustLevel:
          request.trustLevel ?? (request.reason === "untrusted_approval" ? "untrusted" : "trusted"),
        promoteQueued: true,
        ...(targetId && repo && repo.kind !== "folder"
          ? {
              reviewGeneration: {
                turnId: findLatestTurnForThread(state, targetId)?.id ?? null,
                checkpoint: state.threads[targetId]?.latestCheckpointRef ?? null,
              },
            }
          : {}),
        ...(hasTask ? { promoteTaskId: request.taskId } : {}),
      },
      beforeCommitHook: () => {
        runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
      },
    });
    if (!runtime.queuedWorkers.some((w) => w.projectId === request.projectId)) {
      clearQueuedPromotionRetry(runtime, request.projectId);
    }
    return true;
  } catch (err) {
    const isPermanent =
      err instanceof OrchestratorError &&
      (err.code === "NOT_FOUND" || err.code === "INVALID_STATE");
    if (isPermanent) {
      try {
        runtime.mainDb.deletePendingWorkerLaunch(request.workerThreadId);
      } catch {
        // ignore
      }
      return false;
    }
    if (!runtime.shuttingDown) {
      const latestState = runtime.commandQueue.getState();
      const latestWorker = latestState.threads[request.workerThreadId];
      const latestArena = latestWorker?.arenaGroupId
        ? latestState.arenas[latestWorker.arenaGroupId]
        : undefined;
      const latestTaskStatus = latestState.tasks[request.taskId]?.status;
      const hasActiveTurn = runtime.commandQueue.hasActiveTurnForThread(request.workerThreadId);
      if (
        latestWorker &&
        latestWorker.status !== "archived" &&
        latestWorker.status !== "completed" &&
        latestWorker.status !== "failed" &&
        latestArena?.status !== "discarded" &&
        latestTaskStatus !== "cancelled" &&
        !hasActiveTurn &&
        !runtime.queuedWorkers.some((w) => w.workerThreadId === request.workerThreadId)
      ) {
        runtime.queuedWorkers.unshift(request);
        const proj = latestState.projects[request.projectId];
        const runningNow = countRunningWorkers(latestState, request.projectId);
        if (!proj || runningNow < proj.maxConcurrentWorkers) {
          scheduleQueuedWorkerRetry(runtime, request.projectId);
        }
      }
    }
    // Pending launch row stays intact on rollback while capacity/reservation clears
    return false;
  }
}

async function markWorkerTaskFailed(
  runtime: SessionRuntime,
  projectId: string,
  taskId: string | null | undefined,
): Promise<void> {
  if (
    runtime.shuttingDown ||
    !taskId ||
    runtime.commandQueue.getState().tasks[taskId]?.status === "cancelled"
  ) {
    return;
  }
  try {
    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "UpdateTaskStatus",
        projectId,
        taskId,
        status: "cancelled",
      },
    });
  } catch {
    // Ignore if task/project unavailable
  }
}

export async function notifyLaunchFailure(
  runtime: SessionRuntime,
  projectId: string,
  threadId: string,
  exitCode: number | null,
  sourceTrust?: TrustLevel,
): Promise<void> {
  if (runtime.shuttingDown) {
    return;
  }
  const state = runtime.commandQueue.getState();
  const worker = state.threads[threadId];
  if (worker?.role !== "worker" || worker.projectId !== projectId) return;
  await recordStartup(
    runtime,
    threadId,
    exitCode === null
      ? { phase: "launch_failed", reason: "worktree" }
      : { phase: "launch_failed", reason: "setup", exitCode },
  );
  if (exitCode === null && worker.status === "queued") {
    const task = Object.values(state.tasks).find(
      (t) => t.assignedThreadId === threadId && t.status === "queued",
    );
    await markWorkerTaskFailed(runtime, projectId, task?.id);
  }
  const coord = runtime.commandQueue.getCoordinatorThreadForProject(projectId);
  if (!coord) {
    return;
  }
  try {
    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "EnqueueInboxItem",
        projectId,
        threadId: coord.id,
        itemId: runtime.nextId(),
        refId: threadId,
        refRev: worker.revision,
        ...launchFailureNotice(
          threadId,
          exitCode,
          resolveThreadTrustLevel(state, threadId),
          sourceTrust,
        ),
      },
    });
  } catch {
    // Ignore if coordinator/project unavailable
  }
}
