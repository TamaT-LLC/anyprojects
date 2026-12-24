import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CHAT_SCOPE, type SafeModeState } from "@anyprojects/contracts";
import { ulid } from "ulid";
import type { EventSink } from "../db/event-sink.js";
import type { JournalDb } from "../db/journal-db.js";
import type { MainDb, OutboxRow, ProcessRow } from "../db/main-db.js";
import { GitCheckpointService } from "../git/checkpoint.js";
import type { MediaCasStore, MediaCasSweepResult } from "../media/cas-store.js";
import type { DiffBlobRegistry } from "../media/diff-blobs.js";
import { decide, type OrchestratorState } from "./state-machine.js";

export const DEFAULT_CRASH_LOOP_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_CRASH_LOOP_THRESHOLD = 3;

export interface CrashLoopEvaluation {
  readonly safeMode: SafeModeState;
  readonly recentCrashCount: number;
  readonly recentCrashTimestamps: readonly number[];
}

export interface CrashHistoryStore {
  loadTimestamps(): Promise<readonly number[]>;
  saveTimestamps(timestamps: readonly number[]): Promise<void>;
}

export class MemoryCrashHistoryStore implements CrashHistoryStore {
  private timestamps: number[];

  constructor(initial: readonly number[] = []) {
    this.timestamps = [...initial];
  }

  async loadTimestamps(): Promise<readonly number[]> {
    return [...this.timestamps];
  }

  async saveTimestamps(timestamps: readonly number[]): Promise<void> {
    this.timestamps = [...timestamps];
  }
}

export class FileCrashHistoryStore implements CrashHistoryStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async loadTimestamps(): Promise<readonly number[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "crashTimestamps" in parsed &&
        Array.isArray((parsed as { crashTimestamps: unknown }).crashTimestamps)
      ) {
        return (parsed as { crashTimestamps: unknown[] }).crashTimestamps.filter(
          (v): v is number => typeof v === "number" && Number.isFinite(v),
        );
      }
      return [];
    } catch {
      return [];
    }
  }

  async saveTimestamps(timestamps: readonly number[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmpPath, JSON.stringify({ crashTimestamps: timestamps }, null, 2), "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export class CrashLoopDetector {
  private readonly store: CrashHistoryStore;
  private readonly windowMs: number;
  private readonly threshold: number;

  constructor(
    store: CrashHistoryStore,
    options: {
      readonly windowMs?: number;
      readonly threshold?: number;
    } = {},
  ) {
    this.store = store;
    this.windowMs = options.windowMs ?? DEFAULT_CRASH_LOOP_WINDOW_MS;
    this.threshold = options.threshold ?? DEFAULT_CRASH_LOOP_THRESHOLD;
  }

  async recordAbnormalExit(now = Date.now()): Promise<CrashLoopEvaluation> {
    const existing = await this.store.loadTimestamps();
    const cutoff = now - this.windowMs;
    const pruned = [...existing.filter((ts) => ts >= cutoff && ts <= now), now];
    await this.store.saveTimestamps(pruned);
    return this.buildEvaluation(pruned);
  }

  async evaluate(now = Date.now()): Promise<CrashLoopEvaluation> {
    const existing = await this.store.loadTimestamps();
    const cutoff = now - this.windowMs;
    const recent = existing.filter((ts) => ts >= cutoff && ts <= now);
    if (recent.length !== existing.length) {
      await this.store.saveTimestamps(recent);
    }
    return this.buildEvaluation(recent);
  }

  async reset(): Promise<void> {
    await this.store.saveTimestamps([]);
  }

  private buildEvaluation(recent: readonly number[]): CrashLoopEvaluation {
    const isSafeMode = recent.length >= this.threshold;
    const safeMode: SafeModeState = isSafeMode
      ? {
          active: true,
          reason: `Safe Mode enabled: ${recent.length} abnormal exits detected within the last ${Math.round(this.windowMs / 60_000)} minutes. Outbox workers and Subscriptions are paused.`,
        }
      : { active: false };
    return {
      safeMode,
      recentCrashCount: recent.length,
      recentCrashTimestamps: recent,
    };
  }
}

export interface LockHandle {
  readonly acquired: boolean;
  readonly release?: () => Promise<void> | void;
}

export interface ReaperResult {
  readonly reapedPids: readonly number[];
  readonly skippedPids?: readonly number[];
}

export interface StartupRecoveryDependencies {
  readonly mainDb: MainDb;
  readonly journalDb: JournalDb;
  readonly eventSink: EventSink;
  readonly gitCheckpoint?: GitCheckpointService;
  readonly crashLoopDetector?: CrashLoopDetector;
  /** Step 1: Acquire non-blocking exclusive flock on server.lock */
  readonly acquireServerLock: () => Promise<LockHandle> | LockHandle;
  /** Step 2: Reap orphan process groups verifying (pid, pgid, start_time) */
  readonly reapOrphanProcesses?: (
    processes: readonly ProcessRow[],
  ) => Promise<ReaperResult> | ReaperResult;
  /** Step 3: Clean up residual verification sandboxes outside dataDir */
  readonly cleanupVerificationSandboxes?: () => Promise<readonly string[]> | readonly string[];
  /** Step 3: Media CAS store used to sweep staging temp files, orphan blobs, and expired media-cache. */
  readonly mediaCasStore?: Pick<MediaCasStore, "sweepStartupOrphans">;
  /** Step 3: Diff blob registry used to sweep leftover media-diff-cache files from crashed runs. */
  readonly diffBlobRegistry?: Pick<DiffBlobRegistry, "sweepStartupCache">;
  /** Step 7: Start control.sock (0600) and 127.0.0.1:<port> listeners */
  readonly startListeners?: (context: {
    readonly safeMode: SafeModeState;
    readonly resumableOutbox: readonly OutboxRow[];
  }) => Promise<void> | void;
  /** True when the previous daemon run exited abnormally (records a crash before step 6). */
  readonly previousRunCrashed?: boolean;
  readonly now?: () => number;
  readonly nextId?: () => string;
}

export type RecoveryStepName =
  | "1_acquire_lock"
  | "2_reap_orphans"
  | "3_cleanup_git_locks"
  | "4_interrupt_inflight_turns"
  | "5_expire_pending_permissions"
  | "6_evaluate_safe_mode_and_outbox"
  | "7_start_listeners";

export interface StartupRecoveryReport {
  readonly abortedAlreadyRunning: boolean;
  readonly stepsExecuted: readonly RecoveryStepName[];
  readonly lockHandle: LockHandle;
  readonly reapedPids: readonly number[];
  readonly prunedRepoIds: readonly string[];
  readonly removedStaleLockPaths: readonly string[];
  readonly removedVerificationSandboxPaths: readonly string[];
  readonly mediaCasSweep?: MediaCasSweepResult;
  readonly removedDiffCacheFiles?: number;
  readonly interruptedTurnIds: readonly string[];
  readonly interruptedVerificationRunIds: readonly string[];
  readonly interruptedIntegrationTrainIds: readonly string[];
  readonly interruptedWorkspaceVerificationRunIds: readonly string[];
  readonly blockedPlanNodeIds: readonly string[];
  readonly promotedMessageIds: readonly string[];
  readonly abandonedAtMostOnceOutboxCount: number;
  readonly expiredPermissionIds: readonly string[];
  readonly expiredElicitationIds?: readonly string[];
  readonly unconfirmedElicitationIds?: readonly string[];
  readonly expiredDecisionIds: readonly string[];
  readonly safeMode: SafeModeState;
  readonly recentCrashCount: number;
  readonly resumableOutbox: readonly OutboxRow[];
  readonly listenersStarted: boolean;
}

/**
 * Executes the strict 7-step startup recovery sequence defined in docs/02-backend-and-data-spec.md §1.3:
 * 1. Acquire non-blocking flock(server.lock); abort immediately if already running.
 * 2. Reap orphan process groups recorded in `processes` (verifying pid/pgid/start_time).
 * 3. Run `git worktree prune` and clean stale `index.lock` inside managed worktrees only.
 * 4. Transition `requested`/`dispatched`/`streaming` turns to `TurnInterrupted` (never re-sent),
 *    promote `journal.db` text to `MessageInterrupted`, abandon `at-most-once` outbox rows,
 *    and clear `journal.db`.
 * 5. Expire all `pending` permissions to `PermissionExpired`.
 * 6. Detect crash-loop (>= 3 abnormal exits in 5 min) -> Safe Mode (pause Outbox/Subscriptions);
 *    otherwise collect only `idempotency_class = 'idempotent'` unfinished Outbox rows.
 * 7. Start `control.sock` (0600) and `127.0.0.1:<port>` listeners.
 */
export async function runStartupRecovery(
  deps: StartupRecoveryDependencies,
): Promise<StartupRecoveryReport> {
  const now = deps.now ?? (() => Date.now());
  const nextId = deps.nextId ?? (() => ulid());
  const gitService = deps.gitCheckpoint ?? new GitCheckpointService();
  const crashDetector =
    deps.crashLoopDetector ?? new CrashLoopDetector(new MemoryCrashHistoryStore());

  const stepsExecuted: RecoveryStepName[] = [];

  // Step 1: Acquire non-blocking exclusive server.lock
  stepsExecuted.push("1_acquire_lock");
  const lockHandle = await deps.acquireServerLock();
  if (!lockHandle.acquired) {
    return {
      abortedAlreadyRunning: true,
      stepsExecuted,
      lockHandle,
      reapedPids: [],
      prunedRepoIds: [],
      removedStaleLockPaths: [],
      removedVerificationSandboxPaths: [],
      interruptedTurnIds: [],
      interruptedVerificationRunIds: [],
      interruptedIntegrationTrainIds: [],
      interruptedWorkspaceVerificationRunIds: [],
      blockedPlanNodeIds: [],
      promotedMessageIds: [],
      abandonedAtMostOnceOutboxCount: 0,
      expiredPermissionIds: [],
      expiredElicitationIds: [],
      unconfirmedElicitationIds: [],
      expiredDecisionIds: [],
      safeMode: { active: false },
      recentCrashCount: 0,
      resumableOutbox: [],
      listenersStarted: false,
    };
  }

  // Step 2: Reap orphan processes verifying (pid, pgid, start_time)
  stepsExecuted.push("2_reap_orphans");
  const recordedProcesses = deps.mainDb.listProcesses();
  const reapedPids: number[] = [];
  if (deps.reapOrphanProcesses) {
    const reapRes = await deps.reapOrphanProcesses(recordedProcesses);
    reapedPids.push(...reapRes.reapedPids);
  }
  if (recordedProcesses.length > 0) {
    deps.mainDb.clearProcesses();
  }

  // Step 3: Prune managed worktrees and remove stale index.lock inside managed worktrees only
  stepsExecuted.push("3_cleanup_git_locks");
  // 非表示中は登録だけを残し、起動のたびに Git のロックや作業ツリーを操作しない。
  const repos = deps.mainDb.listActiveProjectRepositories();
  const prunedRepoIds: string[] = [];
  const removedStaleLockPaths: string[] = [];
  if (repos.length > 0) {
    const worktrees = deps.mainDb.listThreadWorktrees();
    const worktreesByRepo = new Map<string, string[]>();
    for (const wt of worktrees) {
      let list = worktreesByRepo.get(wt.repoId);
      if (!list) {
        list = [];
        worktreesByRepo.set(wt.repoId, list);
      }
      list.push(wt.worktreePath);
    }

    for (const repo of repos) {
      const managedPaths = worktreesByRepo.get(repo.id) ?? [];
      const cleanupRes = await gitService.cleanupStaleLocks({
        repoId: repo.id,
        repoPath: repo.rootPath,
        managedWorktreePaths: managedPaths,
      });
      if (cleanupRes.pruned) {
        prunedRepoIds.push(repo.id);
      }
      removedStaleLockPaths.push(...cleanupRes.removedLockPaths);
    }
  }
  const removedVerificationSandboxPaths: string[] = [];
  if (deps.cleanupVerificationSandboxes) {
    const cleaned = await deps.cleanupVerificationSandboxes();
    removedVerificationSandboxPaths.push(...cleaned);
  }
  let mediaCasSweep: MediaCasSweepResult | undefined;
  if (deps.mediaCasStore) {
    const referencedSha256s = new Set(deps.mainDb.listAllAvailableMediaSha256s());
    mediaCasSweep = await deps.mediaCasStore.sweepStartupOrphans(referencedSha256s);
  }
  let removedDiffCacheFiles: number | undefined;
  if (deps.diffBlobRegistry) {
    removedDiffCacheFiles = await deps.diffBlobRegistry.sweepStartupCache();
  }

  // Step 4: Interrupt dispatched/streaming turns & inflight verification runs/trains (NEVER re-send)
  stepsExecuted.push("4_interrupt_inflight_turns");
  const privileged = deps.mainDb.listActivePrivilegedCommands();
  const inflightTurns = deps.mainDb.listInflightTurns();
  const staleToolCalls = deps.mainDb.listRunningToolCallsOnClosedTurns();
  const inflightRuns = deps.mainDb.listInflightVerificationRuns();
  const inflightTrains = deps.mainDb.listInflightIntegrationTrains();
  const inflightWorkspaceRuns = deps.mainDb.listInflightWorkspaceVerificationRuns();
  const interruptedTurnIds: string[] = [];
  const interruptedVerificationRunIds: string[] = [];
  const interruptedIntegrationTrainIds: string[] = [];
  const interruptedWorkspaceVerificationRunIds: string[] = [];
  const blockedPlanNodeIds: string[] = [];
  const promotedMessageIds: string[] = [];
  let orchState: OrchestratorState | null = null;

  if (
    privileged.length > 0 ||
    inflightTurns.length > 0 ||
    staleToolCalls.length > 0 ||
    inflightRuns.length > 0 ||
    inflightTrains.length > 0 ||
    inflightWorkspaceRuns.length > 0
  ) {
    orchState = deps.mainDb.readOrchestratorState();
  }

  function recoverPrivileged(approval: boolean) {
    if (!orchState) return;
    for (const item of privileged) {
      if ((item.status === "awaiting_approval") !== approval) continue;
      const { projectId, operationId } = item;
      const commandId = `recovery:privileged:${operationId}`;
      const command: import("@anyprojects/contracts").PrivilegedCommand = approval
        ? {
            type: "ExpirePrivilegedCommand",
            projectId,
            operationId,
            stage: "approval",
            reason: "daemon_restart",
          }
        : {
            type: "InterruptPrivilegedCommand",
            projectId,
            operationId,
            outcome: item.status === "approved" ? "not_started" : "unknown",
            failure: "interrupted",
          };
      const timestamp = now();
      const decision = decide(orchState, command, { now: timestamp, commandId, nextId });
      deps.eventSink.commit({
        commandId,
        commandType: command.type,
        projectId,
        events: decision.events,
        outboxEffects: [],
        now: timestamp,
      });
      orchState = decision.nextState;
    }
  }
  recoverPrivileged(false);

  // 旧版で終了済みのターンにも補完イベントを残し、履歴の再投影と一致させる。
  if (orchState !== null) {
    for (const { toolCallId, turnId } of staleToolCalls) {
      const turn = orchState.turns[turnId];
      const thread = turn && orchState.threads[turn.threadId];
      const call = orchState.toolCalls[toolCallId];
      if (!turn || !thread || !call) continue;
      const commandId = `recovery:close-tool-call:${toolCallId}:${nextId()}`;
      const timestamp = now();
      const decision = decide(
        orchState,
        {
          type: "RecordToolCallCompleted",
          projectId: thread.projectId,
          threadId: thread.id,
          turnId,
          toolCallId,
          status: turn.status === "failed" ? "failed" : "cancelled",
          outputBlobSha256: call.outputBlobSha256,
        },
        { now: timestamp, commandId, nextId },
      );
      deps.eventSink.commit({
        commandId,
        commandType: "RecordToolCallCompleted",
        projectId: thread.projectId,
        events: decision.events,
        outboxEffects: decision.outboxEffects,
        now: timestamp,
      });
      orchState = decision.nextState;
    }
  }

  if (inflightTurns.length > 0 && orchState !== null) {
    const journalRows = deps.journalDb.listAll();
    const journalByTurn = new Map<string, Array<{ messageId: string; text: string }>>();
    for (const row of journalRows) {
      const list = journalByTurn.get(row.turnId) ?? [];
      list.push({ messageId: row.messageId, text: row.text });
      journalByTurn.set(row.turnId, list);
    }

    for (const { turn, projectId } of inflightTurns) {
      const inflightMessages = journalByTurn.get(turn.id) ?? [];
      const commandId = `recovery:interrupt-turn:${turn.id}:${nextId()}`;
      const decision = decide(
        orchState,
        {
          type: "InterruptTurn",
          projectId,
          threadId: turn.threadId,
          turnId: turn.id,
          reason: "daemon_restarted",
          inflightMessages,
        },
        { now: now(), commandId, nextId },
      );

      deps.eventSink.commit({
        commandId,
        commandType: "InterruptTurn",
        projectId,
        events: decision.events,
        outboxEffects: decision.outboxEffects,
        now: now(),
      });

      orchState = decision.nextState;
      interruptedTurnIds.push(turn.id);
      for (const ev of decision.events) {
        if (ev.eventType === "MessageInterrupted") {
          promotedMessageIds.push(ev.payload.messageId);
        } else if (
          ev.eventType === "ExecutionPlanNodeUpdated" &&
          ev.payload.node.status === "blocked"
        ) {
          blockedPlanNodeIds.push(ev.payload.node.nodeId);
        }
      }
    }
  }

  if (
    (inflightRuns.length > 0 || inflightTrains.length > 0 || inflightWorkspaceRuns.length > 0) &&
    orchState !== null
  ) {
    const bucketByProject = new Map<
      string,
      { runIds: string[]; trainIds: string[]; workspaceRunIds: string[] }
    >();
    const ensureBucket = (projectId: string) => {
      let bucket = bucketByProject.get(projectId);
      if (!bucket) {
        bucket = { runIds: [], trainIds: [], workspaceRunIds: [] };
        bucketByProject.set(projectId, bucket);
      }
      return bucket;
    };
    for (const run of inflightRuns) {
      ensureBucket(run.projectId).runIds.push(run.id);
    }
    for (const train of inflightTrains) {
      ensureBucket(train.projectId).trainIds.push(train.id);
    }
    for (const wRun of inflightWorkspaceRuns) {
      ensureBucket(wRun.projectId).workspaceRunIds.push(wRun.id);
    }
    for (const [projectId, bucket] of bucketByProject.entries()) {
      const commandId = `recovery:interrupt-verifications:${projectId}:${nextId()}`;
      const decision = decide(
        orchState,
        {
          type: "InterruptInflightVerifications",
          projectId,
          runIds: bucket.runIds,
          trainIds: bucket.trainIds,
          workspaceRunIds: bucket.workspaceRunIds,
          reason: "daemon_restarted",
          endedAt: now(),
        },
        { now: now(), commandId, nextId },
      );
      deps.eventSink.commit({
        commandId,
        commandType: "InterruptInflightVerifications",
        projectId,
        events: decision.events,
        outboxEffects: decision.outboxEffects,
        now: now(),
      });
      orchState = decision.nextState;
      for (const ev of decision.events) {
        if (ev.eventType === "VerificationInterrupted") {
          interruptedVerificationRunIds.push(ev.payload.runId);
        } else if (ev.eventType === "IntegrationTrainUpdated") {
          interruptedIntegrationTrainIds.push(ev.payload.train.id);
        } else if (ev.eventType === "WorkspaceVerificationRecorded") {
          interruptedWorkspaceVerificationRunIds.push(ev.payload.run.id);
        } else if (
          ev.eventType === "ExecutionPlanNodeUpdated" &&
          ev.payload.node.status === "blocked"
        ) {
          blockedPlanNodeIds.push(ev.payload.node.nodeId);
        }
      }
    }
  }

  // Never retry at-most-once START_TURN / RUN_VERIFICATION outbox rows left over from a previous run
  const abandonedAtMostOnceOutboxCount = deps.mainDb.abandonProcessingAtMostOnceOutbox(
    "abandoned_on_startup_recovery",
    now(),
  );

  // Empty journal.db once all inflight messages have been promoted to main.db
  deps.journalDb.clearAll();

  // Step 5: Expire all pending permissions, elicitations & pending decisions atomically per project (including CHAT_SCOPE)
  stepsExecuted.push("5_expire_pending_permissions");
  recoverPrivileged(true);
  const pendingPermissions = deps.mainDb.listPendingPermissions();
  const pendingPermissionDecisions = deps.mainDb.listPendingPermissionDecisions();
  const pendingElicitations = deps.mainDb.listPendingElicitations();
  const pendingElicitationDecisions = deps.mainDb.listPendingElicitationDecisions();
  const unconfirmedResolvedElicitations = deps.mainDb.listUnconfirmedResolvedElicitations();
  const expiredPermissionIds: string[] = [];
  const expiredElicitationIds: string[] = [];
  const unconfirmedElicitationIds: string[] = [];
  const expiredDecisionIds: string[] = [];

  if (
    pendingPermissions.length > 0 ||
    pendingPermissionDecisions.length > 0 ||
    pendingElicitations.length > 0 ||
    pendingElicitationDecisions.length > 0 ||
    unconfirmedResolvedElicitations.length > 0
  ) {
    const pendingByProject = new Map<
      string,
      {
        permissionIds: string[];
        elicitationIds: string[];
        unconfirmedElicitationIds: string[];
        decisionIds: string[];
      }
    >();
    const ensureBucket = (projectId: string) => {
      let bucket = pendingByProject.get(projectId);
      if (!bucket) {
        bucket = {
          permissionIds: [],
          elicitationIds: [],
          unconfirmedElicitationIds: [],
          decisionIds: [],
        };
        pendingByProject.set(projectId, bucket);
      }
      return bucket;
    };
    for (const record of pendingPermissions) {
      ensureBucket(record.projectId).permissionIds.push(record.permission.id);
    }
    for (const dec of pendingPermissionDecisions) {
      ensureBucket(dec.projectId ?? CHAT_SCOPE).decisionIds.push(dec.id);
    }
    for (const record of pendingElicitations) {
      ensureBucket(record.projectId).elicitationIds.push(record.elicitation.id);
    }
    for (const dec of pendingElicitationDecisions) {
      ensureBucket(dec.projectId ?? CHAT_SCOPE).decisionIds.push(dec.id);
    }
    for (const record of unconfirmedResolvedElicitations) {
      ensureBucket(record.projectId).unconfirmedElicitationIds.push(record.elicitation.id);
    }

    if (orchState === null) {
      orchState = deps.mainDb.readOrchestratorState();
    }
    for (const [projectId, bucket] of pendingByProject.entries()) {
      const commandId = `recovery:expire-permissions:${projectId}:${nextId()}`;
      const decision = decide(
        orchState,
        {
          type: "ExpirePendingPermissions",
          projectId,
          permissionIds: bucket.permissionIds,
          elicitationIds: bucket.elicitationIds,
          unconfirmedElicitationIds: bucket.unconfirmedElicitationIds,
          decisionIds: bucket.decisionIds,
          reason: "daemon_restart",
        },
        { now: now(), commandId, nextId },
      );
      deps.eventSink.commit({
        commandId,
        commandType: "ExpirePendingPermissions",
        projectId,
        events: decision.events,
        outboxEffects: decision.outboxEffects,
        now: now(),
      });
      orchState = decision.nextState;
      for (const ev of decision.events) {
        if (ev.eventType === "PermissionExpired") {
          expiredPermissionIds.push(ev.payload.permissionId);
        } else if (ev.eventType === "ElicitationExpired") {
          expiredElicitationIds.push(ev.payload.elicitationId);
        } else if (
          ev.eventType === "ElicitationDeliveryFailed" &&
          ev.payload.deliveryStatus === "unconfirmed"
        ) {
          unconfirmedElicitationIds.push(ev.payload.elicitationId);
        } else if (ev.eventType === "DecisionInvalidated") {
          expiredDecisionIds.push(ev.payload.decisionId);
        }
      }
    }
  }

  // Step 6: Crash-Loop Safe Mode detection & idempotent-only Outbox resume
  stepsExecuted.push("6_evaluate_safe_mode_and_outbox");
  const crashEval = deps.previousRunCrashed
    ? await crashDetector.recordAbnormalExit(now())
    : await crashDetector.evaluate(now());

  const resumableOutbox = crashEval.safeMode.active
    ? []
    : deps.mainDb.listResumableIdempotentOutbox();

  // Step 7: Start control.sock (0600) and 127.0.0.1:<port> listeners
  stepsExecuted.push("7_start_listeners");
  let listenersStarted = false;
  if (deps.startListeners) {
    await deps.startListeners({
      safeMode: crashEval.safeMode,
      resumableOutbox,
    });
    listenersStarted = true;
  }

  return {
    abortedAlreadyRunning: false,
    stepsExecuted,
    lockHandle,
    reapedPids,
    prunedRepoIds,
    removedStaleLockPaths,
    removedVerificationSandboxPaths,
    ...(mediaCasSweep !== undefined ? { mediaCasSweep } : {}),
    ...(removedDiffCacheFiles !== undefined ? { removedDiffCacheFiles } : {}),
    interruptedTurnIds,
    interruptedVerificationRunIds,
    interruptedIntegrationTrainIds,
    interruptedWorkspaceVerificationRunIds,
    blockedPlanNodeIds,
    promotedMessageIds,
    abandonedAtMostOnceOutboxCount,
    expiredPermissionIds,
    expiredElicitationIds,
    unconfirmedElicitationIds,
    expiredDecisionIds,
    safeMode: crashEval.safeMode,
    recentCrashCount: crashEval.recentCrashCount,
    resumableOutbox,
    listenersStarted,
  };
}
