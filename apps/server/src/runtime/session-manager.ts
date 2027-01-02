import type { AcpSessionEvent } from "@anyprojects/acp-adapters";
import type { OutboxRow } from "../db/main-db.js";
import type { PendingWorkerLaunchRequest, UdsMcpServer } from "../mcp/uds-mcp-server.js";
import type { DiffBlobRegistry, MediaCasStore, MediaTranscoder } from "../media/index.js";
import { OrchestratorError } from "../orchestrator/state-machine.js";
import type { ExecutedCommandResult } from "./command-queue.js";
import type { InboxScheduler } from "./inbox-scheduler.js";
import { handleAcpCancellationEvent, handleAcpEvent } from "./session-manager/acp-events.js";
import { adoptArenaWinner, discardArena, startArena } from "./session-manager/arena.js";
import {
  CHAT_SCOPE,
  type ClientCommandPayload,
  type Decision,
  type EngineId,
  type EngineQuotaPool,
  type ExecutionPlan,
  type IntegrationTrain,
  isHidden,
  type ProjectRepository,
  type RemoteAuthContext,
  type ThreadDiffPayload,
  type ThreadDiffScope,
  type ToolFailureAttribution,
} from "./session-manager/contracts.js";
import {
  adoptCrossRepoPlanFromDecision,
  createLinkedPullRequestsFromDecision,
} from "./session-manager/cross-repo-adoption.js";
import { existsSync } from "./session-manager/filesystem.js";
import {
  adoptIntegrationTrainFromDecision,
  createIntegrationTrainPullRequestFromDecision,
  enqueueIntegrationTrainExecution,
} from "./session-manager/integration-train.js";
import { getActiveMessageText } from "./session-manager/message-buffer.js";
import {
  claimPermissionsBeforeCommit,
  cleanupElicitationRoute,
  clearAllPendingElicitationsAndVault,
  clearPendingElicitationsForTurn,
  clearPendingPermissionsForTurn,
  deliverPermission,
  resolveElicitationFromClient,
  syncTurnBudgetTimer,
} from "./session-manager/permission-routing.js";
import { SessionRuntime } from "./session-manager/runtime.js";
import { resetsRuntimeOverrides } from "./session-manager/session-config.js";
import { recycleChangedAccount, sessionAccountId } from "./session-manager/session-launch.js";
import {
  clearIdleTimer,
  closeAllSessions,
  currentProfile,
  recycleIdleSessions,
  refreshIdleSessions,
  trackSessionDisposal,
} from "./session-manager/session-pool.js";
import type { FolderTurnLocks } from "./session-manager/timers-and-locks.js";
import { startTurnExecution } from "./session-manager/turn-execution.js";
import type {
  ActiveTurnContext,
  SessionHandle,
  SessionManagerOptions,
} from "./session-manager/types.js";
import {
  enqueueVerificationExecution,
  evaluateRoutingRecommendationsForProjects,
  rerunVerificationFromDecision,
  runManualVerification,
  syncAndRepairFromDecision,
} from "./session-manager/verification-and-repair.js";
import {
  observeRepositoryLocalBase,
  resolveVerificationGateContext,
} from "./session-manager/verification-gate.js";
import { resumeDeferredWorkerNudges } from "./session-manager/worker-finish.js";
import {
  handleUntrustedWorkerApproval,
  markWorkerFinishCalled,
  registerPendingWorkerLaunch,
  restorePendingWorkerLaunches,
  tryPromoteQueuedWorkers,
} from "./session-manager/worker-launch.js";
import { refreshNonGitManifestsForProject } from "./session-manager/workspace-manifest.js";
import { enqueueWorkspaceVerificationExecution } from "./session-manager/workspace-verification.js";
import {
  createPullRequest,
  detectAndPublishConflicts,
  getThreadDiff,
  resumePendingOutboxEffects,
  startWorktreeCreation,
  startWorktreeRemoval,
  sweepArchivedWorkerWorkspaces,
} from "./session-manager/worktree.js";

export { buildContextHygieneHint, uncachedTurnTokens } from "./session-manager/context-hygiene.js";
export {
  allowsImmediateMcpInput,
  allowsStagedAttachmentAccess,
  describeWriteScope,
  evaluatePermissionPolicy,
  evaluatePermissionPolicyDetailed,
  formatPermissionInputSummary,
  type PermissionPolicyOutcome,
  type PermissionPolicyParams,
  type PermissionPolicyResult,
  privilegedInputSummary,
  resolveFolderTargets,
} from "./session-manager/permission-policy.js";
export {
  DEFAULT_DB_MAINTENANCE_INTERVAL_MS,
  DEFAULT_INTERACTIVE_IDLE_SESSION_TTL_MS,
  DEFAULT_MAX_IDLE_SESSIONS,
  DEFAULT_WORKER_IDLE_SESSION_TTL_MS,
} from "./session-manager/runtime.js";
export {
  applyInitialSessionConfig,
  binaryStartupFailure,
  resolveAppliedRuntimeConfig,
} from "./session-manager/session-config.js";
export {
  FolderTurnLocks,
  PausableBudgetTimer,
  resolveDefaultPromptTimeoutMs,
} from "./session-manager/timers-and-locks.js";
export type { SessionManagerOptions } from "./session-manager/types.js";
export { launchFailureNotice } from "./session-manager/worker-launch.js";
export { ensureWorkspace } from "./session-manager/workspace.js";

/** 公開 API と、CommandQueue が確定したイベント・副作用の振り分けを担う。 */
export class SessionManager {
  private readonly runtime: SessionRuntime;
  private readonly unsubscribeQueue: () => void;
  private readonly isolatedJobs = new Set<{ readonly engine: EngineId }>();
  // アーカイブ・終了処理と各モジュールで同じレジストリを参照する。
  private readonly sessions: SessionRuntime["sessions"];
  private readonly activeTurns: SessionRuntime["activeTurns"];
  private readonly pendingPermissions: SessionRuntime["pendingPermissions"];
  private readonly conflictDetectionGen: SessionRuntime["conflictDetectionGen"];
  private readonly inFlightConflictDetections: SessionRuntime["inFlightConflictDetections"];
  private readonly btwLaunchMetaByThread: SessionRuntime["btwLaunchMetaByThread"];
  private readonly workerFinishCalledThreads: SessionRuntime["workerFinishCalledThreads"];
  private readonly liveManifestSha256ByThread: SessionRuntime["liveManifestSha256ByThread"];
  readonly folderWriters: FolderTurnLocks;

  constructor(options: SessionManagerOptions) {
    const runtime = new SessionRuntime(options, {
      handleAcpEvent: (turn, session, event) => this.handleAcpEvent(turn, session, event),
      handleAcpCancellationEvent: (session, event) =>
        handleAcpCancellationEvent(this.runtime, session, event),
      updateLiveManifestSha256: (threadId, hash) => this.updateLiveManifestSha256(threadId, hash),
    });
    this.runtime = runtime;
    this.sessions = runtime.sessions;
    this.activeTurns = runtime.activeTurns;
    this.pendingPermissions = runtime.pendingPermissions;
    this.conflictDetectionGen = runtime.conflictDetectionGen;
    this.inFlightConflictDetections = runtime.inFlightConflictDetections;
    this.btwLaunchMetaByThread = runtime.btwLaunchMetaByThread;
    this.workerFinishCalledThreads = runtime.workerFinishCalledThreads;
    this.liveManifestSha256ByThread = runtime.liveManifestSha256ByThread;
    this.folderWriters = runtime.folderWriters;

    if (options.udsMcpServer) this.setUdsMcpServer(options.udsMcpServer);

    this.runtime.commandQueue.setCheckpointServices(
      this.runtime.gitCheckpoint,
      this.runtime.gitWorktree,
    );
    this.unsubscribeQueue = this.runtime.commandQueue.onCommitted((result) => {
      this.handleCommittedCommand(result);
    });
    // 強制終了も通常の完了と同じ拒否理由を使う。ACP ID はターン内でのみ一意。
    this.runtime.commandQueue.setToolDenialsProvider(() => {
      const denials = new Map<string, ToolFailureAttribution>();
      for (const turn of this.activeTurns.values()) {
        for (const [acpId, meta] of turn.toolCallMetaMap) {
          if (!meta.denial) continue;
          const id = turn.toolCallIdMap.get(acpId);
          if (id) denials.set(id, meta.denial);
        }
      }
      return denials;
    });
    this.runtime.commandQueue.setBeforeCommitValidator((events) =>
      claimPermissionsBeforeCommit(this.runtime, events),
    );
    this.runtime.scheduleDbMaintenance();
  }

  getMediaCasStore(): MediaCasStore {
    return this.runtime.mediaCasStore;
  }

  getDiffBlobRegistry(): DiffBlobRegistry {
    return this.runtime.diffBlobRegistry;
  }

  getMediaTranscoder(): MediaTranscoder {
    return this.runtime.mediaTranscoder;
  }

  setUdsMcpServer(server: UdsMcpServer): void {
    this.runtime.udsMcpServer = server;
    server.setMediaCasStore(this.runtime.mediaCasStore);
    server.setToolActivityCallback((threadId) => {
      const handle = this.sessions.get(threadId);
      handle?.client.recordExternalActivity(handle.acpSessionId ?? undefined);
    });
    server.setWorkspaceDirResolver((tid) => this.sessions.get(tid)?.cwd);
  }

  setInboxScheduler(scheduler: InboxScheduler): void {
    this.runtime.inboxScheduler = scheduler;
  }

  setCanAcceptNewTurns(guard: () => boolean): void {
    this.runtime.canAcceptNewTurns = guard;
  }

  getLiveManifestSha256ByThread(): Readonly<Record<string, string>> {
    return Object.fromEntries(this.liveManifestSha256ByThread);
  }

  private updateLiveManifestSha256(threadId: string, manifestSha256: string): void {
    const state = this.runtime.commandQueue.getState();
    const thread = state.threads[threadId];
    if (
      !thread ||
      thread.status === "archived" ||
      isHidden(thread) ||
      (thread.projectId !== CHAT_SCOPE && isHidden(state.projects[thread.projectId]))
    ) {
      this.liveManifestSha256ByThread.delete(threadId);
      return;
    }
    const prev = this.liveManifestSha256ByThread.get(threadId);
    this.liveManifestSha256ByThread.set(threadId, manifestSha256);
    if (prev !== manifestSha256) {
      this.runtime.wsGateway.broadcastSystemEvent({
        type: "LiveWorkspaceManifestUpdated",
        threadId,
        manifestSha256,
        at: this.runtime.now(),
      });
    }
  }

  refreshNonGitManifestsForProject(projectId: string): Promise<void> {
    return refreshNonGitManifestsForProject(this.runtime, projectId);
  }

  /** Re-evaluates queued workers & pending handovers (used when daemon drain is cancelled). */
  resumeQueuedWorkers(): void {
    if (this.runtime.shuttingDown || !this.runtime.isDaemonAcceptingNewTurns()) {
      return;
    }
    void this.refreshNonGitManifestsForProject("");
    resumeDeferredWorkerNudges(this.runtime);
    const projectIds = new Set<string>();
    for (const worker of this.runtime.queuedWorkers) {
      projectIds.add(worker.projectId);
    }
    const state = this.runtime.commandQueue.getState();
    for (const [pendingTid, pending] of Object.entries(state.pendingHandoverByThread)) {
      const thread = state.threads[pendingTid];
      if (
        thread &&
        thread.role === "worker" &&
        thread.status !== "archived" &&
        thread.preferredEngine === pending.targetEngine
      ) {
        projectIds.add(thread.projectId);
      }
    }
    for (const projectId of projectIds) {
      void this.tryPromoteQueuedWorkers(projectId);
    }
  }

  markWorkerFinishCalled(workerThreadId: string, turnId: string | null): void {
    markWorkerFinishCalled(this.runtime, workerThreadId, turnId);
  }

  registerPendingWorkerLaunch(
    request: PendingWorkerLaunchRequest,
    options?: { readonly persistToDb?: boolean },
  ): void {
    registerPendingWorkerLaunch(this.runtime, request, options);
  }

  restorePendingWorkerLaunches(options?: { readonly promoteQueued?: boolean }): void {
    restorePendingWorkerLaunches(this.runtime, options);
  }

  resumePendingOutboxEffects(rows: readonly OutboxRow[]): void {
    resumePendingOutboxEffects(this.runtime, rows);
  }

  sweepArchivedWorkerWorkspaces(): void {
    void sweepArchivedWorkerWorkspaces(this.runtime).catch((error) =>
      console.warn("Archived workspace sweep failed", error),
    );
  }

  async waitForTurnSettled(threadId: string, timeoutMs = 1_500): Promise<void> {
    const active = this.activeTurns.get(threadId);
    if (!active?.completionPromise) {
      return;
    }
    await Promise.race([
      active.completionPromise.catch(() => undefined),
      new Promise<void>((resolveTimer) => {
        const timer = setTimeout(resolveTimer, timeoutMs);
        timer.unref();
      }),
    ]);
  }

  getActiveTurnCount(): number {
    return this.activeTurns.size;
  }

  /**
   * Cancels every active turn cleanly without shutting down the daemon (`ForceInterruptAndDrain`).
   */
  async interruptAllActiveTurns(reason = "daemon_drain_force_interrupt"): Promise<number> {
    const state = this.runtime.commandQueue.getState();
    const activeTurns = this.runtime.commandQueue.getActiveTurns();
    let interrupted = 0;
    for (const turn of activeTurns) {
      const thread = state.threads[turn.threadId];
      if (!thread) {
        continue;
      }
      const inflight = this.runtime.wsGateway.getInflightMessagesForTurn(turn.id);
      try {
        await this.runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "CancelTurn",
            projectId: thread.projectId,
            threadId: turn.threadId,
            turnId: turn.id,
            reason,
            ...(inflight.length > 0 ? { inflightMessages: inflight } : {}),
          },
        });
        interrupted += 1;
      } catch {
        // Turn may have transitioned concurrently; ignore.
      }
    }
    return interrupted;
  }

  getActiveSessionEngines(): ReadonlyMap<string, EngineId> {
    const out = new Map<string, EngineId>();
    for (const [threadId, handle] of this.sessions.entries()) {
      out.set(threadId, handle.engine);
    }
    return out;
  }

  // 通常ターンと同様に、排他の再確認から利用登録まで await を挟まない。
  async withIsolatedEngine<T>(
    engine: EngineId,
    signal: AbortSignal,
    run: () => Promise<T>,
  ): Promise<T> {
    for (;;) {
      signal.throwIfAborted();
      const change = this.runtime.authChanges.get(engine);
      if (!change) break;
      let abort!: () => void;
      const cancelled = new Promise<void>((resolve) => {
        abort = resolve;
      });
      signal.addEventListener("abort", abort, { once: true });
      try {
        await Promise.race([change, cancelled]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
    const job = { engine };
    this.isolatedJobs.add(job);
    try {
      return await run();
    } finally {
      this.isolatedJobs.delete(job);
    }
  }

  isEngineAuthBusy(engine: EngineId): boolean {
    for (const job of this.isolatedJobs) if (job.engine === engine) return true;
    return this.hasActiveTurnForEngine(engine);
  }

  // 判定と予約は同期的に行う。予約後のターンは既存ハンドルの再利用も含めて待機する。
  tryBeginAuthChange(engine: EngineId): (() => void) | undefined {
    if (this.runtime.authChanges.has(engine) || this.isEngineAuthBusy(engine)) return;
    for (const route of this.pendingPermissions.values()) {
      if (route.sessionHandle.engine === engine) return;
    }
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.runtime.authChanges.set(engine, promise);
    return () => {
      if (this.runtime.authChanges.get(engine) !== promise) return;
      this.runtime.authChanges.delete(engine);
      release();
    };
  }

  hasActiveTurnForEngine(engine: EngineId): boolean {
    for (const used of this.runtime.sessionUsers.values()) if (used === engine) return true;
    const state = this.runtime.commandQueue.getState();
    for (const [threadId, turnCtx] of this.activeTurns.entries()) {
      if (turnCtx.finished) {
        continue;
      }
      const handleEngine = turnCtx.sessionHandle?.engine ?? this.sessions.get(threadId)?.engine;
      if (handleEngine === engine || state.threads[threadId]?.preferredEngine === engine) {
        return true;
      }
    }
    for (const turn of this.runtime.commandQueue.getActiveTurns()) {
      const handleEngine = this.sessions.get(turn.threadId)?.engine;
      if (handleEngine === engine || state.threads[turn.threadId]?.preferredEngine === engine) {
        return true;
      }
    }
    return false;
  }

  async requestLiveQuotaForEngine(engine: EngineId): Promise<readonly EngineQuotaPool[] | null> {
    for (const handle of this.sessions.values()) {
      if (
        handle.engine !== engine ||
        !currentProfile(this.runtime, handle) ||
        sessionAccountId(handle) !== (this.runtime.accounts?.activeId(engine) ?? "default") ||
        handle.client.isClosed()
      ) {
        continue;
      }
      const pools = await handle.client.requestQuotaStatus().catch(() => null);
      if (pools && pools.length > 0) {
        return pools;
      }
    }
    return null;
  }

  getSessionModelOptions(threadId: string, key?: string, accountId?: string) {
    const session = this.sessions.get(threadId);
    if (!session || session.client.isClosed()) return;
    if (accountId !== undefined && sessionAccountId(session) !== accountId) return;
    if (key !== undefined && session.binary?.generationKey !== key) return;
    const options = session.client.getModelOptions();
    return {
      engine: session.engine,
      ...options,
      currentModel: session.model ?? options.currentModel,
      sessionDefaultModel: session.sessionDefaultModel,
    };
  }

  getAnySessionModelOptionsForEngine(engine: EngineId, key?: string, accountId?: string) {
    for (const session of this.sessions.values()) {
      if (
        session.engine !== engine ||
        (accountId !== undefined && sessionAccountId(session) !== accountId) ||
        session.client.isClosed() ||
        (key !== undefined && session.binary?.generationKey !== key)
      ) {
        continue;
      }
      const options = session.client.getModelOptions();
      if (Array.isArray(options.models) && options.models.length > 0) {
        return {
          engine: session.engine,
          ...options,
          currentModel: session.model ?? options.currentModel,
        };
      }
    }
    return undefined;
  }

  getSessionAvailableCommands(threadId: string) {
    const session = this.sessions.get(threadId);
    if (!session || session.client.isClosed()) return;
    return {
      engine: session.engine,
      commands: session.client.getAvailableCommands(),
    };
  }

  getActiveSessionGeneration(threadId: string): number | null {
    return this.sessions.get(threadId)?.generation ?? null;
  }

  /**
   * Computes a structured diff for a thread against its base commit and latest checkpoint ref
   * without mutating any working tree.
   */
  getThreadDiff(threadId: string, scope?: ThreadDiffScope): Promise<ThreadDiffPayload> {
    return getThreadDiff(this.runtime, threadId, scope);
  }

  /**
   * Handles the async `CreatePullRequest` client command via `GitHubPrService`,
   * persisting `task_prs` and emitting `PullRequestCreated` through the pure `CommandQueue`.
   */
  createPullRequest(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "CreatePullRequest" }>,
    decisionResolution?: {
      readonly decisionId: string;
      readonly optionId: string;
      readonly responseNote?: string | null;
      readonly recordToDecisionsDoc?: boolean;
    },
  ): Promise<ExecutedCommandResult> {
    return createPullRequest(this.runtime, commandId, payload, decisionResolution);
  }

  /**
   * Resolves a shared `baseCommit` SHA + `contextVersion` + `sourceSeq` and launches
   * all competing Arena engines in parallel with identical snapshot inputs (fairness invariant).
   */
  startArena(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "StartArena" }>,
  ): Promise<ExecutedCommandResult> {
    return startArena(this.runtime, commandId, payload);
  }

  /**
   * Adopts the winning Arena worker branch (via `adoptWorktreeBranch` merge or `GitHubPrService.createPullRequest`)
   * and commits `FinalizeArenaAdoption` (archiving all losing workers and queueing `REMOVE_WORKTREE` cleanup).
   * Strictly rejects double adoption before mutating Git.
   */
  adoptArenaWinner(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "AdoptArenaWinner" }>,
  ): Promise<ExecutedCommandResult> {
    return adoptArenaWinner(this.runtime, commandId, payload);
  }

  discardArena(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "DiscardArena" }>,
  ): Promise<ExecutedCommandResult> {
    return discardArena(this.runtime, commandId, payload);
  }

  /**
   * Executes Graceful Shutdown steps 1–4 (docs/02-backend-and-data-spec.md §1.4):
   * 1. Reject new external commands.
   * 2. Send `session/cancel` to all active ACP sessions (auto-cancelling pending permissions).
   * 3. Flush `journal.db` and record `InterruptTurn` / `MessageInterrupted` for active turns.
   * 4. Terminate shimmed process groups and close lifeline pipes.
   */
  async gracefulShutdown(): Promise<void> {
    if (this.runtime.shuttingDown) {
      return;
    }
    this.runtime.shuttingDown = true;
    clearIdleTimer(this.runtime);
    this.runtime.clearDbMaintenanceTimer();

    for (const timer of this.runtime.queuedPromotionRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.runtime.queuedPromotionRetryTimers.clear();
    this.runtime.queuedPromotionRetryAttempts.clear();
    this.runtime.deferredWorkerNudges.clear();
    for (const controller of this.runtime.activeVerificationControllers.values()) {
      controller.abort();
    }
    this.runtime.activeVerificationControllers.clear();

    // Step 1: Reject new external commands
    this.runtime.commandQueue.setRejectingExternalCommands(true);

    // Wait briefly for any in-flight external PR or local Git Arena adoptions/discards to settle,
    // aborting hung `gh` / Git subprocesses on timeout so shutdown never hangs.
    const pendingArenaPromises = [
      ...this.runtime.activeExternalArenaPromises,
      ...this.runtime.activeLocalArenaPromises,
    ];
    if (pendingArenaPromises.length > 0) {
      const settleArenas = Promise.allSettled(pendingArenaPromises);
      let firstTimer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        settleArenas.then(() => false),
        new Promise<true>((resolve) => {
          firstTimer = setTimeout(() => resolve(true), 5_000);
        }),
      ]).finally(() => {
        if (firstTimer !== undefined) {
          clearTimeout(firstTimer);
        }
      });
      if (timedOut) {
        this.runtime.shutdownAbortController.abort();
        let secondTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          settleArenas,
          new Promise<void>((resolve) => {
            secondTimer = setTimeout(resolve, 2_000);
          }),
        ]).finally(() => {
          if (secondTimer !== undefined) {
            clearTimeout(secondTimer);
          }
        });
      }
    }

    // Step 2: Send session/cancel + auto-cancel all pending permissions on every active session
    const cancelPromises: Promise<unknown>[] = [];
    for (const handle of this.sessions.values()) {
      cancelPromises.push(
        handle.client.cancel().catch(() => {
          // ignore transport errors during shutdown
        }),
      );
    }
    await Promise.all(cancelPromises);

    // Step 3: Final flush of journal.db (best-effort so SQLite errors never abort InterruptTurn/closeAllSessions)
    const journalByTurn = new Map<string, Array<{ messageId: string; text: string }>>();
    try {
      this.runtime.journalDb.flushNow();
      for (const row of this.runtime.journalDb.listAll()) {
        const list = journalByTurn.get(row.turnId) ?? [];
        list.push({ messageId: row.messageId, text: row.text });
        journalByTurn.set(row.turnId, list);
      }
    } catch {
      // Fall back to in-memory activeMessage buffers below when journal.db is full or unavailable.
    }

    const inFlightTurnPromises = [...this.activeTurns.values()]
      .map((turnCtx) => turnCtx.completionPromise)
      .filter((p): p is Promise<void> => p !== null);

    for (const turnCtx of [...this.activeTurns.values()]) {
      turnCtx.cancelled = true;
      turnCtx.folderWait.abort();
      turnCtx.abortReadiness?.("user_cancel");
      turnCtx.budgetTimer?.dispose();
      turnCtx.budgetTimer = null;
      const inflight = journalByTurn.get(turnCtx.turnId) ?? [];
      if (
        turnCtx.activeMessage &&
        !inflight.some((m) => m.messageId === turnCtx.activeMessage?.messageId)
      ) {
        inflight.push({
          messageId: turnCtx.activeMessage.messageId,
          text: getActiveMessageText(turnCtx.activeMessage),
        });
      }

      const currentTurn = this.runtime.commandQueue.getState().turns[turnCtx.turnId];
      if (
        currentTurn &&
        (currentTurn.status === "requested" ||
          currentTurn.status === "dispatched" ||
          currentTurn.status === "streaming")
      ) {
        try {
          await this.runtime.commandQueue.enqueue({
            source: "shutdown",
            command: {
              type: "InterruptTurn",
              projectId: turnCtx.projectId,
              threadId: turnCtx.threadId,
              turnId: turnCtx.turnId,
              reason: "graceful_shutdown",
              preservePendingHandover: true,
              inflightMessages: inflight,
            },
          });
        } catch {
          // Turn may have just finished concurrently
        }
      }
      this.runtime.safeDeleteJournalByTurn(turnCtx.turnId);
    }
    this.activeTurns.clear();
    this.pendingPermissions.clear();
    clearAllPendingElicitationsAndVault(this.runtime);
    this.runtime.commandQueue.setToolDenialsProvider(undefined);
    this.runtime.commandQueue.setBeforeCommitValidator(undefined);
    for (const controller of this.runtime.activeVerificationControllers.values()) {
      controller.abort();
    }
    this.runtime.activeVerificationControllers.clear();

    // Step 4: Stop all process groups & close lifeline pipes, then drain in-flight
    // git worktree operations and turn teardowns before DBs & locks are released.
    await closeAllSessions(this.runtime);

    const inFlightWorktrees = [...this.runtime.pendingWorktrees.values()];
    const inFlightRemovals = [...this.runtime.pendingWorktreeRemovals.values()];
    const inFlightVerifications = [...this.runtime.activeVerificationPromises];
    const settleTargets: Promise<unknown>[] = [
      ...inFlightWorktrees,
      ...inFlightRemovals,
      ...inFlightVerifications,
      ...inFlightTurnPromises,
      ...this.runtime.disposingSessionByThread.values(),
    ];
    if (settleTargets.length > 0) {
      await Promise.race([
        Promise.allSettled(settleTargets),
        new Promise<void>((resolveTimer) => {
          const timer = setTimeout(resolveTimer, 5_000);
          timer.unref();
        }),
      ]);
    }
    if (this.runtime.disposingSessionByThread.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.runtime.disposingSessionByThread.values()]),
        new Promise<void>((resolveTimer) => {
          const timer = setTimeout(resolveTimer, 2_000);
          timer.unref();
        }),
      ]);
    }
    await this.runtime.commandQueue.drain().catch(() => undefined);
    this.conflictDetectionGen.clear();
    this.inFlightConflictDetections.clear();
    this.liveManifestSha256ByThread.clear();
    this.btwLaunchMetaByThread.clear();
    this.workerFinishCalledThreads.clear();
    this.runtime.workerFinishCalledTurns.clear();
    try {
      this.runtime.mainDb.checkpointWal("TRUNCATE");
    } catch {
      // Best-effort WAL truncate on clean shutdown
    }
    try {
      if (this.runtime.journalDb.isIdle()) {
        this.runtime.journalDb.checkpointWal("TRUNCATE");
      }
    } catch {
      // Best-effort journal WAL truncate on clean shutdown
    }
    await this.runtime.mediaTranscoder.close().catch(() => undefined);
    await this.runtime.diffBlobRegistry.close().catch(() => undefined);
    this.unsubscribeQueue();
    await this.runtime.removeTemporaryRoots();
  }

  /**
   * Abruptly kills all spawned ACP sessions WITHOUT cancelling turns or flushing journal.db.
   * Used exclusively by integration tests simulating SIGKILL / daemon crash recovery.
   */
  async abortAllSessionsForTest(): Promise<void> {
    this.runtime.shuttingDown = true;
    clearIdleTimer(this.runtime);
    this.runtime.clearDbMaintenanceTimer();
    this.runtime.abortedForCrashTest = true;
    this.unsubscribeQueue();
    this.conflictDetectionGen.clear();
    this.inFlightConflictDetections.clear();
    this.liveManifestSha256ByThread.clear();
    this.btwLaunchMetaByThread.clear();
    this.workerFinishCalledThreads.clear();
    this.runtime.workerFinishCalledTurns.clear();
    this.runtime.commandQueue.setToolDenialsProvider(undefined);
    this.runtime.commandQueue.setBeforeCommitValidator(undefined);
    for (const turnCtx of this.activeTurns.values()) {
      turnCtx.cancelled = true;
      turnCtx.folderWait.abort();
      turnCtx.abortReadiness?.("user_cancel");
      turnCtx.budgetTimer?.dispose();
      turnCtx.budgetTimer = null;
    }
    this.activeTurns.clear();
    this.pendingPermissions.clear();
    clearAllPendingElicitationsAndVault(this.runtime);
    for (const controller of this.runtime.activeVerificationControllers.values()) {
      controller.abort();
    }
    this.runtime.activeVerificationControllers.clear();

    const stopPromises: Promise<void>[] = [];
    for (const handle of this.sessions.values()) {
      if (handle.unsubscribeEvents) {
        handle.unsubscribeEvents();
      }
      if (handle.unsubscribeExit) {
        handle.unsubscribeExit();
      }
      if (handle.shimmed) {
        stopPromises.push(
          handle.shimmed
            .stop(1_000)
            .then(() => undefined)
            .catch(() => undefined),
        );
      } else {
        stopPromises.push(handle.client.close({ timeoutMs: 500 }).catch(() => undefined));
      }
    }
    const stopping = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(stopPromises);
    for (const handle of stopping) handle.binary?.release();
    await this.runtime.mediaTranscoder.close().catch(() => undefined);
    await this.runtime.diffBlobRegistry.close().catch(() => undefined);
    const inFlightWorktrees = [...this.runtime.pendingWorktrees.values()];
    if (inFlightWorktrees.length > 0) {
      await Promise.race([
        Promise.allSettled(inFlightWorktrees),
        new Promise<void>((resolveTimer) => {
          const timer = setTimeout(resolveTimer, 2_000);
          timer.unref();
        }),
      ]);
    }
    await this.runtime.removeTemporaryRoots();
  }

  // EngineLoginService がエンジンを排他中に、削除対象に固定したプロセスだけを終了する。
  async retireAccount(engine: EngineId, accountId: string): Promise<void> {
    if (!this.runtime.authChanges.has(engine)) throw new Error("Account change lock required");
    const disposals = [];
    for (const [threadId, handle] of this.sessions) {
      if (handle.engine !== engine || sessionAccountId(handle) !== accountId) continue;
      this.sessions.delete(threadId);
      disposals.push(trackSessionDisposal(this.runtime, handle));
    }
    await Promise.all(disposals);
  }

  isBinarySwapBusy(engine: EngineId) {
    if (this.runtime.authChanges.has(engine) || this.isEngineAuthBusy(engine)) return true;
    for (const route of this.pendingPermissions.values()) {
      if (route.sessionHandle.engine === engine) return true;
    }
    for (const id of this.runtime.deferredWorkerNudges.keys()) {
      if (this.sessions.get(id)?.engine === engine) return true;
    }
    return false;
  }

  async disposeIdleSessionsForEngine(engine: EngineId): Promise<void> {
    if (this.runtime.authChanges.has(engine) || this.hasActiveTurnForEngine(engine)) return;
    await recycleIdleSessions(this.runtime, engine);
    // LRU / TTL 回収で sessions から外れたものも shim の停止まで待つ。
    while (this.runtime.disposingSessionsByEngine.has(engine)) {
      await Promise.allSettled(this.runtime.disposingSessionsByEngine.get(engine) ?? []);
    }
  }
  tryBeginBinarySwap(engine: EngineId) {
    if (this.runtime.disposingSessionsByEngine.has(engine)) return;
    // 権限待ちや保留中の通知で回収しなかったプロセスが残る間は延期する。
    for (const handle of this.sessions.values()) if (handle.engine === engine) return;
    return this.tryBeginAuthChange(engine);
  }

  recycleIdleSessions(engine: EngineId): Promise<void> {
    return recycleIdleSessions(this.runtime, engine);
  }

  private handleCommittedCommand(result: ExecutedCommandResult): void {
    if (this.runtime.shuttingDown) {
      return;
    }

    // Record `/btw` launch context metadata before START_TURN executes so Brief Packet has full inputs
    if (result.command.type === "BtwRequested") {
      const cmd = result.command;
      const requiresStackedWorktree = result.outboxEffects.some(
        (effect) =>
          effect.effectType === "CREATE_WORKTREE" &&
          effect.payload.threadId === cmd.workerThreadId &&
          effect.payload.detached === true,
      );
      this.btwLaunchMetaByThread.set(cmd.workerThreadId, {
        coordinatorThreadId: cmd.coordinatorThreadId,
        mentions: cmd.mentions ?? [],
        selectedWorkerThreadId: cmd.selectedWorkerThreadId ?? null,
        fromThreadId: cmd.fromThreadId ?? null,
        readOnly: cmd.readOnly === true,
        requiresStackedWorktree,
      });
      const createdWorker = result.state.threads[cmd.workerThreadId];
      if (createdWorker?.status === "queued") {
        const assignedTask = this.runtime.commandQueue.getAssignedTaskForThread(cmd.workerThreadId);
        this.registerPendingWorkerLaunch(
          {
            projectId: cmd.projectId,
            workerThreadId: cmd.workerThreadId,
            taskId: assignedTask?.id ?? cmd.taskId ?? cmd.workerThreadId,
            prompt: cmd.text,
            baseBranch: cmd.baseBranch ?? null,
            fromCommit: cmd.fromCommit ?? null,
            reason: "queued",
            permissionId: null,
          },
          { persistToDb: false },
        );
      }
    }

    if (result.command.type === "StartArena" && result.events.length > 0) {
      const cmd = result.command;
      const permEvent = result.events.find((e) => e.eventType === "PermissionRequested");
      const arenaPermId =
        permEvent?.eventType === "PermissionRequested" ? permEvent.payload.permission.id : null;
      for (let i = 0; i < cmd.workerThreadIds.length; i += 1) {
        const wid = cmd.workerThreadIds[i] as string;
        const wThread = result.state.threads[wid];
        if (wThread?.status === "queued") {
          const assignedTask = this.runtime.commandQueue.getAssignedTaskForThread(wid);
          this.registerPendingWorkerLaunch(
            {
              projectId: cmd.projectId,
              workerThreadId: wid,
              taskId: assignedTask?.id ?? cmd.taskIds?.[i] ?? wid,
              prompt: cmd.prompt,
              baseBranch: cmd.baseBranch ?? null,
              ...(cmd.baseRemoteRef ? { baseRemoteRef: cmd.baseRemoteRef } : {}),
              fromCommit: cmd.baseCommit || null,
              reason: "queued",
              permissionId: null,
            },
            { persistToDb: false },
          );
        } else if (wThread?.status === "awaiting_permission" && arenaPermId) {
          const assignedTask = this.runtime.commandQueue.getAssignedTaskForThread(wid);
          this.registerPendingWorkerLaunch(
            {
              projectId: cmd.projectId,
              workerThreadId: wid,
              taskId: assignedTask?.id ?? cmd.taskIds?.[i] ?? wid,
              prompt: cmd.prompt,
              baseBranch: cmd.baseBranch ?? null,
              ...(cmd.baseRemoteRef ? { baseRemoteRef: cmd.baseRemoteRef } : {}),
              fromCommit: cmd.baseCommit || null,
              reason: "untrusted_approval",
              permissionId: arenaPermId,
            },
            { persistToDb: false },
          );
        }
      }
    }

    for (const event of result.events) {
      if (event.eventType === "RepoGroupUpdated") {
        for (const project of Object.values(result.state.projects))
          if (project.repoGroupId === event.payload.group.id)
            void tryPromoteQueuedWorkers(this.runtime, project.id);
      }
      if (event.eventType === "ProjectSettingsUpdated") {
        for (const threadId of this.sessions.keys()) {
          if (result.state.threads[threadId]?.projectId === event.projectId)
            recycleChangedAccount(this.runtime, threadId);
        }
      }
      if (
        event.eventType === "ChatMoved" ||
        event.eventType === "ProjectGroupAssigned" ||
        (event.eventType === "LibraryItemChanged" && isHidden(event.payload))
      ) {
        const ids =
          event.eventType === "ChatMoved"
            ? [event.payload.threadId]
            : event.eventType === "ProjectGroupAssigned" || event.payload.target.kind === "project"
              ? this.runtime.commandQueue.getThreadIdsForProject(event.projectId)
              : event.payload.target.kind === "arena"
                ? event.payload.operation === "delete"
                  ? (result.state.arenas[event.payload.target.arenaGroupId]?.workerThreadIds ?? [])
                  : []
                : [event.payload.target.threadId];
        for (const id of ids) {
          if (event.eventType === "LibraryItemChanged" && event.payload.operation === "delete") {
            void this.runtime.transcripts
              .remove(id)
              .catch((err) => console.warn("Transcript cleanup failed", err));
          }
          this.runtime.udsMcpServer?.revokeThreadTokens(id);
          if (event.eventType === "LibraryItemChanged") {
            this.workerFinishCalledThreads.delete(id);
            this.btwLaunchMetaByThread.delete(id);
            this.liveManifestSha256ByThread.delete(id);
            this.runtime.deferredWorkerNudges.delete(id);
          }
          const previous = this.sessions.get(id);
          if (previous) {
            this.sessions.delete(id);
            void trackSessionDisposal(this.runtime, previous);
          }
        }
        if (event.eventType === "LibraryItemChanged" && event.payload.target.kind === "project") {
          const prefix = `${event.projectId}\0`;
          for (const key of this.conflictDetectionGen.keys()) {
            if (key.startsWith(prefix)) {
              this.conflictDetectionGen.delete(key);
              this.inFlightConflictDetections.delete(key);
            }
          }
        }
        continue;
      }
      if (
        event.eventType !== "RepositoryAttached" &&
        event.eventType !== "RepositoryDetached" &&
        event.eventType !== "PrimaryRepositoryChanged"
      )
        continue;
      if (event.eventType === "RepositoryDetached") {
        const genKey = `${event.projectId}\0${event.payload.repository.id}`;
        this.conflictDetectionGen.delete(genKey);
        this.inFlightConflictDetections.delete(genKey);
      }
      const ids = new Set(event.payload.resetCoordinatorIds);
      if (event.eventType === "RepositoryDetached") {
        // Only live sessions need disposal/token revocation
        for (const id of this.sessions.keys()) {
          if (result.state.threads[id]?.repoId === event.repoId) ids.add(id);
        }
      }
      for (const id of ids) {
        const session = this.sessions.get(id);
        if (!session) continue;
        this.sessions.delete(id);
        if (session.capabilityToken)
          this.runtime.udsMcpServer?.revokeToken(session.capabilityToken);
        void trackSessionDisposal(this.runtime, session);
      }
    }

    // Process ThreadEngineSwitched BEFORE START_TURN so failover/switch immediately supersedes old sessions
    for (const event of result.events) {
      if (event.eventType === "ThreadEngineSwitched") {
        const { threadId, engine, model, effort } = event.payload;
        const existing = this.sessions.get(threadId);
        if (existing) {
          const engineChanged = existing.engine !== engine;
          const configChanged =
            (existing.automaticModel ? null : existing.model) !== model ||
            existing.effort !== effort;
          const requiresRespawn =
            configChanged &&
            (existing.client.getModelSwitchMode() === "spawn-arg" ||
              resetsRuntimeOverrides(existing, model, effort));

          if (engineChanged || configChanged)
            this.activeTurns.get(threadId)?.abortReadiness?.("session_switched");
          if (engineChanged || requiresRespawn) {
            this.sessions.delete(threadId);
            this.runtime.mainDb.updateEngineSessionStatus(existing.engineSessionId, "superseded");
            const activeTurn = this.activeTurns.get(threadId);
            if (activeTurn && !activeTurn.finished) {
              if (activeTurn.sessionHandle !== existing && existing.capabilityToken) {
                this.runtime.udsMcpServer?.revokeToken(existing.capabilityToken);
                existing.capabilityToken = null;
              }
              const deferred = this.runtime.deferredSessionDisposals.get(activeTurn.turnId) ?? [];
              deferred.push(existing);
              this.runtime.deferredSessionDisposals.set(activeTurn.turnId, deferred);
            } else {
              if (existing.capabilityToken) {
                this.runtime.udsMcpServer?.revokeToken(existing.capabilityToken);
                existing.capabilityToken = null;
              }
              void trackSessionDisposal(this.runtime, existing);
            }
          }
        } else {
          // Even when no live in-memory handle exists (e.g., after restart), mark incompatible
          // active DB sessions as superseded so the next turn rehydrates cleanly.
          const activeDb = this.runtime.mainDb.getActiveEngineSession(threadId);
          if (
            activeDb &&
            (activeDb.engine !== engine ||
              engine === "grok" ||
              resetsRuntimeOverrides(
                {
                  model: activeDb.model ?? null,
                  effort: result.previousThreads?.[threadId]?.preferredEffort ?? null,
                },
                model,
                effort,
              ))
          ) {
            this.runtime.mainDb.updateEngineSessionStatus(activeDb.id, "superseded");
          }
        }
      }
    }

    // Cancel active turns and deny pending permissions BEFORE dispatching any handover START_TURN
    let archivedSession = false;
    for (const event of result.events) {
      if (event.eventType === "ThreadStatusChanged" && event.payload.status === "archived") {
        const tid = event.payload.threadId;
        this.runtime.udsMcpServer?.revokeThreadTokens(tid);
        const active = this.activeTurns.get(tid);
        const session = this.sessions.get(tid);
        if (active) {
          active.cancelled = true;
          active.folderWait.abort();
          active.abortReadiness?.("user_cancel");
          clearPendingPermissionsForTurn(this.runtime, active.turnId, true);
          void (active.sessionHandle ?? session)?.client.cancel().catch(() => undefined);
        }
        if (session) {
          this.sessions.delete(tid);
          void trackSessionDisposal(this.runtime, session);
          archivedSession = true;
        }
      }
      if (
        event.eventType === "TurnInterrupted" &&
        (result.command.type === "CancelTurn" || result.command.type === "InterruptTurn")
      ) {
        const turnCtx = this.activeTurns.get(event.payload.threadId);
        if (turnCtx && turnCtx.turnId === event.payload.turnId) {
          turnCtx.cancelled = true;
          turnCtx.folderWait.abort();
          turnCtx.abortReadiness?.("user_cancel");
          turnCtx.budgetTimer?.dispose();
          turnCtx.budgetTimer = null;
          this.runtime.safeDeleteJournalByTurn(turnCtx.turnId);
          clearPendingPermissionsForTurn(this.runtime, turnCtx.turnId, true);
          clearPendingElicitationsForTurn(this.runtime, turnCtx.turnId, true);
          const cancelTarget =
            turnCtx.sessionHandle ??
            this.runtime.deferredSessionDisposals.get(turnCtx.turnId)?.at(-1) ??
            this.sessions.get(turnCtx.threadId);
          if (cancelTarget) {
            void cancelTarget.client.cancel().catch(() => undefined);
          }
        }
      }
    }

    if (archivedSession) refreshIdleSessions(this.runtime);

    // Dispatch outbox effects (CREATE_WORKTREE / REMOVE_WORKTREE are idempotent; START_TURN / RUN_VERIFICATION are strictly at-most-once)
    for (const effect of result.outboxEffects) {
      if (effect.effectType === "CREATE_WORKTREE") {
        startWorktreeCreation(this.runtime, effect);
      } else if (effect.effectType === "REMOVE_WORKTREE") {
        startWorktreeRemoval(this.runtime, effect);
      } else if (effect.effectType === "START_TURN") {
        startTurnExecution(this.runtime, effect);
      } else if (effect.effectType === "RUN_VERIFICATION") {
        enqueueVerificationExecution(this.runtime, effect);
      } else if (effect.effectType === "RUN_INTEGRATION_TRAIN") {
        enqueueIntegrationTrainExecution(this.runtime, effect);
      } else if (effect.effectType === "RUN_WORKSPACE_VERIFICATION") {
        enqueueWorkspaceVerificationExecution(this.runtime, effect);
      }
    }

    const routingOutcomeProjectIds = new Set<string>();
    for (const event of result.events) {
      if (event.eventType === "RoutingOutcomeRecorded" && event.projectId !== CHAT_SCOPE) {
        routingOutcomeProjectIds.add(event.projectId);
      }
    }
    if (routingOutcomeProjectIds.size > 0) {
      evaluateRoutingRecommendationsForProjects(this.runtime, result, routingOutcomeProjectIds);
    }

    let conflictRefreshTargets: Map<
      string,
      { readonly projectId: string; readonly repoId: string }
    > | null = null;
    for (const event of result.events) {
      if (event.eventType === "PermissionRequested") {
        const { id: permId, threadId: permThreadId, turnId: permTurnId } = event.payload.permission;
        const turnCtx = this.activeTurns.get(permThreadId);
        if (turnCtx && permTurnId && turnCtx.turnId === permTurnId) {
          turnCtx.pendingPermissionIds.add(permId);
          syncTurnBudgetTimer(turnCtx);
        }
      } else if (event.eventType === "PermissionResolved") {
        const perm = result.state.permissions[event.payload.permissionId];
        const route = this.pendingPermissions.get(event.payload.permissionId);
        if (route) {
          this.pendingPermissions.delete(event.payload.permissionId);
          deliverPermission(this.runtime, route, event.payload.decision);
        }
        const targetThreadId = perm?.threadId ?? route?.threadId;
        const targetTurnId = perm?.turnId ?? route?.turnId;
        if (targetThreadId && targetTurnId) {
          const turnCtx = this.activeTurns.get(targetThreadId);
          if (turnCtx && turnCtx.turnId === targetTurnId) {
            turnCtx.pendingPermissionIds.delete(event.payload.permissionId);
            syncTurnBudgetTimer(turnCtx);
          }
        }
        const pendingUntrusted = this.runtime.untrustedWorkersByPermissionId.get(
          event.payload.permissionId,
        );
        if (pendingUntrusted && pendingUntrusted.length > 0) {
          this.runtime.untrustedWorkersByPermissionId.delete(event.payload.permissionId);
          void handleUntrustedWorkerApproval(
            this.runtime,
            pendingUntrusted,
            event.payload.decision,
          );
        }
      } else if (
        event.eventType === "PermissionCancelled" ||
        event.eventType === "PermissionExpired"
      ) {
        const perm = result.state.permissions[event.payload.permissionId];
        const route = this.pendingPermissions.get(event.payload.permissionId);
        if (route) {
          this.pendingPermissions.delete(event.payload.permissionId);
          route.sessionHandle.lastActiveAt = this.runtime.now();
          if (!route.requestSignal.aborted)
            route.sessionHandle.client.resolvePermission(route.acpRequestId, {
              outcome: "cancelled",
            });
        }
        const targetThreadId = perm?.threadId ?? route?.threadId;
        const targetTurnId = perm?.turnId ?? route?.turnId;
        if (targetThreadId && targetTurnId) {
          const turnCtx = this.activeTurns.get(targetThreadId);
          if (turnCtx && turnCtx.turnId === targetTurnId) {
            turnCtx.pendingPermissionIds.delete(event.payload.permissionId);
            syncTurnBudgetTimer(turnCtx);
          }
        }
        const pendingUntrusted = this.runtime.untrustedWorkersByPermissionId.get(
          event.payload.permissionId,
        );
        if (pendingUntrusted && pendingUntrusted.length > 0) {
          this.runtime.untrustedWorkersByPermissionId.delete(event.payload.permissionId);
          void handleUntrustedWorkerApproval(this.runtime, pendingUntrusted, "denied");
        }
      } else if (event.eventType === "ElicitationResolved") {
        const { elicitationId } = event.payload;
        const vaultEntry = this.runtime.elicitationVault.get(elicitationId);
        this.runtime.elicitationVault.delete(elicitationId);
        const route = cleanupElicitationRoute(this.runtime, elicitationId);
        if (!route || !vaultEntry) {
          if (route) {
            route.sessionHandle.client.resolveElicitation(route.acpRequestId, {
              action: "cancel",
            });
          }
          if (!this.runtime.shuttingDown) {
            void this.runtime.commandQueue
              .enqueue({
                source: "runtime",
                command: {
                  type: "RecordElicitationDeliveryFailed",
                  projectId: event.projectId,
                  elicitationId,
                },
              })
              .catch(() => undefined);
          }
        } else {
          route.sessionHandle.client.resolveElicitation(
            route.acpRequestId,
            vaultEntry.action === "accept"
              ? { action: "accept", content: vaultEntry.rawContent ?? {} }
              : { action: vaultEntry.action },
            (flushedOk) => {
              if (this.runtime.shuttingDown) {
                return;
              }
              void this.runtime.commandQueue
                .enqueue({
                  source: "runtime",
                  command: flushedOk
                    ? {
                        type: "RecordElicitationDelivered",
                        projectId: event.projectId,
                        elicitationId,
                      }
                    : {
                        type: "RecordElicitationDeliveryFailed",
                        projectId: event.projectId,
                        elicitationId,
                      },
                })
                .catch(() => undefined);
            },
          );
        }
      } else if (
        event.eventType === "ElicitationCancelled" ||
        event.eventType === "ElicitationExpired"
      ) {
        const { elicitationId } = event.payload;
        this.runtime.elicitationVault.delete(elicitationId);
        const route = cleanupElicitationRoute(this.runtime, elicitationId);
        if (route) {
          route.sessionHandle.client.resolveElicitation(route.acpRequestId, {
            action: "cancel",
          });
        }
      } else if (event.eventType === "ThreadStatusChanged") {
        const st = event.payload.status;
        if (st === "archived" || st === "completed" || st === "failed") {
          const tid = event.payload.threadId;
          this.btwLaunchMetaByThread.delete(tid);
          if (st === "archived") {
            this.workerFinishCalledThreads.delete(tid);
            this.liveManifestSha256ByThread.delete(tid);
            this.runtime.deferredWorkerNudges.delete(tid);
          } else if (st === "failed" || !this.activeTurns.has(tid)) {
            this.workerFinishCalledThreads.delete(tid);
            if (st === "failed") {
              this.runtime.deferredWorkerNudges.delete(tid);
            }
          }
          const qIdx = this.runtime.queuedWorkers.findIndex((w) => w.workerThreadId === tid);
          if (qIdx !== -1) {
            this.runtime.queuedWorkers.splice(qIdx, 1);
          }
          for (const [
            permId,
            pendingList,
          ] of this.runtime.untrustedWorkersByPermissionId.entries()) {
            const filtered = pendingList.filter((w) => w.workerThreadId !== tid);
            if (filtered.length === 0) {
              this.runtime.untrustedWorkersByPermissionId.delete(permId);
            } else if (filtered.length !== pendingList.length) {
              this.runtime.untrustedWorkersByPermissionId.set(permId, filtered);
            }
          }
          try {
            this.runtime.mainDb.deletePendingWorkerLaunch(tid);
          } catch {
            // ignore
          }
          const th = result.state.threads[tid];
          if (th?.role === "worker") {
            void this.tryPromoteQueuedWorkers(event.projectId);
            const repoId = th.repoId ?? result.state.worktrees[tid]?.repoId ?? null;
            if (st === "archived" && event.projectId && repoId) {
              conflictRefreshTargets ??= new Map();
              conflictRefreshTargets.set(`${event.projectId}\0${repoId}`, {
                projectId: event.projectId,
                repoId,
              });
            }
          }
        } else if (st === "idle" || st === "blocked" || st === "needs_input" || st === "reminded") {
          const th = result.state.threads[event.payload.threadId];
          if (th?.role === "worker") {
            void this.tryPromoteQueuedWorkers(event.projectId);
          }
        }
      } else if (event.eventType === "WorktreeRemoved") {
        const repoId = event.payload.repoId;
        if (event.projectId && repoId) {
          conflictRefreshTargets ??= new Map();
          conflictRefreshTargets.set(`${event.projectId}\0${repoId}`, {
            projectId: event.projectId,
            repoId,
          });
        }
      } else if (event.eventType === "WorkerFinished") {
        this.markWorkerFinishCalled(event.payload.threadId, event.payload.turnId);
        void this.tryPromoteQueuedWorkers(event.projectId);
      } else if (event.eventType === "TurnCompleted" || event.eventType === "TurnFailed") {
        const th = result.state.threads[event.payload.threadId];
        if (th?.role === "worker") {
          void this.tryPromoteQueuedWorkers(event.projectId);
        }
      } else if (
        event.eventType === "TurnInterrupted" &&
        (result.command.type === "CancelTurn" || result.command.type === "InterruptTurn")
      ) {
        const th = result.state.threads[event.payload.threadId];
        if (th?.role === "worker") {
          void this.tryPromoteQueuedWorkers(event.projectId);
        }
      } else if (
        event.eventType === "ProjectSettingsUpdated" ||
        event.eventType === "RepositoryAttached"
      ) {
        void this.tryPromoteQueuedWorkers(event.projectId);
      }
    }

    if (conflictRefreshTargets && !this.runtime.shuttingDown) {
      for (const [genKey, { projectId, repoId }] of conflictRefreshTargets.entries()) {
        const repo = result.state.repositories[repoId];
        if (!repo || repo.projectId !== projectId) {
          continue;
        }
        let hasStaleConflicts = this.inFlightConflictDetections.has(genKey);
        if (!hasStaleConflicts) {
          for (const tid of this.runtime.commandQueue.getThreadIdsForProject(projectId)) {
            const th = result.state.threads[tid];
            const threadRepoId = th?.repoId ?? result.state.worktrees[tid]?.repoId ?? null;
            if (
              th?.role === "worker" &&
              threadRepoId === repoId &&
              th.status !== "archived" &&
              (result.state.conflicts[tid]?.length ?? 0) > 0
            ) {
              hasStaleConflicts = true;
              break;
            }
          }
        }
        if (hasStaleConflicts) {
          void this.detectAndPublishConflicts(projectId, repo);
        }
      }
    }
  }

  private tryPromoteQueuedWorkers(projectId: string): Promise<void> {
    const state = this.runtime.commandQueue.getState();
    const group = state.projects[projectId]?.repoGroupId;
    if (group)
      for (const p of Object.values(state.projects))
        if (p.id !== projectId && p.repoGroupId === group && !isHidden(p))
          void tryPromoteQueuedWorkers(this.runtime, p.id);
    return tryPromoteQueuedWorkers(this.runtime, projectId);
  }

  resolveElicitationFromClient(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "ResolveElicitation" }>,
    authContext: RemoteAuthContext,
  ): Promise<ExecutedCommandResult> {
    return resolveElicitationFromClient(this.runtime, commandId, payload, authContext);
  }

  private detectAndPublishConflicts(projectId: string, repo: ProjectRepository): Promise<void> {
    return detectAndPublishConflicts(this.runtime, projectId, repo);
  }

  private handleAcpEvent(
    turnCtx: ActiveTurnContext,
    session: SessionHandle,
    event: AcpSessionEvent,
  ): Promise<void> {
    return handleAcpEvent(this.runtime, turnCtx, session, event);
  }

  /**
   * Handles manual `RunVerification` commands, capturing `manual-<runId>` checkpoint when
   * no turn is active and the live worktree tree differs from `latestCheckpointRef`.
   */
  runManualVerification(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "RunVerification" }>,
  ): Promise<ExecutedCommandResult> {
    return runManualVerification(this.runtime, commandId, payload);
  }

  /**
   * Executes §2.4 `adoptWorktreeBranch` for a non-Arena `adopt` Decision resolution (`merge_local` / `merge`),
   * commits `ResolveDecision`, and triggers `ObserveRepositoryBase` for sibling auto-reverification.
   */
  async adoptWorktreeFromDecision(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
    decision: Decision,
  ): Promise<ExecutedCommandResult> {
    const preState = this.runtime.commandQueue.getState();
    const train =
      preState.integrationTrains[decision.sourceRefId] ??
      this.runtime.mainDb.getIntegrationTrain(decision.sourceRefId);
    if (train) {
      return this.adoptIntegrationTrainFromDecision(commandId, payload, decision, train);
    }
    const crossRepoPlan =
      decision.reason === "cross_repo_plan_verified"
        ? (preState.executionPlans[decision.sourceRefId] ??
          this.runtime.mainDb.getExecutionPlan(decision.sourceRefId))
        : null;
    if (crossRepoPlan) {
      return this.adoptCrossRepoPlanFromDecision(commandId, payload, decision, crossRepoPlan);
    }
    if (!decision.threadId) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Decision ${decision.id} is missing target threadId for adoption`,
      );
    }
    const { release } = await this.runtime.commandQueue.reserveDecisionOperation(
      payload.projectId,
      decision.id,
      payload.optionId,
      decision.threadId,
    );
    try {
      const state = this.runtime.commandQueue.getState();
      const thread = state.threads[decision.threadId];
      if (!thread || thread.projectId !== payload.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${decision.threadId} not found in project ${payload.projectId}`,
        );
      }
      const pendingWorktree = this.runtime.pendingWorktrees.get(thread.id);
      if (pendingWorktree) {
        await pendingWorktree;
      }
      const worktree = this.runtime.mainDb.getThreadWorktree(thread.id);
      const repo = this.runtime.commandQueue.getRepositoryForThread(
        thread,
        this.runtime.commandQueue.getState(),
      );
      if (!repo || !worktree?.branchName || !existsSync(repo.rootPath)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot adopt thread ${thread.id}: repository or writable branch worktree is unavailable`,
        );
      }
      const preferredRunId = decision.evidence?.verificationRunId ?? decision.sourceRefId;
      const { verificationSpec, verificationRun } = resolveVerificationGateContext(
        this.runtime,
        thread.id,
        repo.id,
        preferredRunId,
      );
      const adoptRes = await this.runtime.gitWorktree.adoptWorktreeBranch({
        adoptionId: commandId,
        repoPath: repo.rootPath,
        repoId: repo.id,
        baseBranch: worktree.baseBranch,
        ...(worktree.baseRemoteRef ? { baseRemoteRef: worktree.baseRemoteRef } : {}),
        winnerBranch: worktree.branchName,
        ...(thread.latestCheckpointRef ? { winnerCheckpointRef: thread.latestCheckpointRef } : {}),
        worktreePath: worktree.worktreePath,
        commitMessage: payload.responseNote?.trim() || `Adopt verified changes: ${thread.title}`,
        verificationSpec,
        verificationRun,
        signal: this.runtime.shutdownAbortController.signal,
      });

      // Commit with source: "runtime" so an in-flight daemon shutdown never drops the DB update
      // after the Git base branch was already updated.
      const result = await this.runtime.commandQueue.enqueue({
        commandId,
        source: "runtime",
        command: {
          type: "ResolveDecision",
          projectId: payload.projectId,
          decisionId: payload.decisionId,
          optionId: payload.optionId,
          ...(payload.responseNote !== undefined ? { responseNote: payload.responseNote } : {}),
          ...(payload.recordToDecisionsDoc !== undefined
            ? { recordToDecisionsDoc: payload.recordToDecisionsDoc }
            : {}),
          gitActionCompleted: true,
          ...(adoptRes.verificationRunId
            ? {
                verifiedAdoption: {
                  repoId: repo.id,
                  verificationRunId: adoptRes.verificationRunId,
                  adoptedCommit: adoptRes.adoptedCommit,
                },
              }
            : {}),
        },
      });
      await observeRepositoryLocalBase(
        this.runtime,
        payload.projectId,
        repo.id,
        adoptRes.mergedIntoBranch,
        adoptRes.adoptedCommit,
      );
      return result;
    } finally {
      release();
    }
  }

  /**
   * Executes `prepareWorktreeBaseMerge` under `Semaphore(1)` before dispatching the repair turn
   * for `ResolveDecision(kind="repair_exhausted", action="sync_and_repair")`.
   */
  syncAndRepairFromDecision(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
    decision: Decision,
  ): Promise<ExecutedCommandResult> {
    return syncAndRepairFromDecision(this.runtime, commandId, payload, decision);
  }

  /**
   * Captures a manual checkpoint if needed (e.g. after `checkpoint_unavailable` or user edits)
   * and atomically resolves `repair_exhausted` (`rerun`) inside a reserved decision operation.
   */
  rerunVerificationFromDecision(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
    decision: Decision,
  ): Promise<ExecutedCommandResult> {
    return rerunVerificationFromDecision(this.runtime, commandId, payload, decision);
  }

  adoptIntegrationTrainFromDecision(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
    decision: Decision,
    train: IntegrationTrain,
  ): Promise<ExecutedCommandResult> {
    return adoptIntegrationTrainFromDecision(this.runtime, commandId, payload, decision, train);
  }

  createIntegrationTrainPullRequestFromDecision(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
    decision: Decision,
  ): Promise<ExecutedCommandResult> {
    return createIntegrationTrainPullRequestFromDecision(
      this.runtime,
      commandId,
      payload,
      decision,
    );
  }

  createLinkedPullRequestsFromDecision(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
    decision: Decision,
  ): Promise<ExecutedCommandResult> {
    return createLinkedPullRequestsFromDecision(this.runtime, commandId, payload, decision);
  }

  adoptCrossRepoPlanFromDecision(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
    decision: Decision,
    plan: ExecutionPlan,
  ): Promise<ExecutedCommandResult> {
    return adoptCrossRepoPlanFromDecision(this.runtime, commandId, payload, decision, plan);
  }
}
