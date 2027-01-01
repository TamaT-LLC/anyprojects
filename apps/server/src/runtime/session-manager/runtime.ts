import { createHash } from "node:crypto";
import {
  type AcpProcessSpawner,
  type AcpSessionClient,
  type AcpSessionEvent,
  type EngineSpawnOptions,
  type EngineSpawnSpec,
  EngineSpawnStagger,
} from "@anyprojects/acp-adapters";
import { ulid } from "ulid";
import type { JournalDb } from "../../db/journal-db.js";
import type { MainDb } from "../../db/main-db.js";
import type { GitCheckpointService } from "../../git/checkpoint.js";
import { IntegrationTrainService } from "../../git/integration-train.js";
import { GitHubPrService } from "../../git/pr.js";
import { GitWorktreeService } from "../../git/worktree.js";
import type { PendingWorkerLaunchRequest, UdsMcpServer } from "../../mcp/uds-mcp-server.js";
import { DiffBlobRegistry, MediaCasStore, MediaTranscoder } from "../../media/index.js";
import { DEFAULT_CONTRACT_REINJECT_INTERVAL } from "../../prompt/composer.js";
import { VerificationRunner } from "../../verification/runner.js";
import { resolveRealpathOrAncestor } from "../../verification/sandbox.js";
import type { WsGateway } from "../../ws/gateway.js";
import type { AntigravityMcpProfileService } from "../antigravity-mcp-profile.js";
import type { CommandQueue, ExecutedCommandResult } from "../command-queue.js";
import type { EngineAuthTracker } from "../engine-auth.js";
import type { EngineBinaryResolver } from "../engine-binary-resolver.js";
import type { EngineUsageService } from "../engine-usage-service.js";
import type { InboxScheduler } from "../inbox-scheduler.js";
import type { Target } from "../mcp-readiness.js";
import { RehydrationFiles } from "../rehydration-files.js";
import {
  CHAT_SCOPE,
  type EngineId,
  isTrashExpired,
  type ThreadWorktreeInfo,
  type TurnTriggerKind,
} from "./contracts.js";
import { dirname, join, mkdtempSync, rm, tmpdir } from "./filesystem.js";
import { FolderTurnLocks } from "./timers-and-locks.js";
import type {
  ActiveTurnContext,
  BtwLaunchMeta,
  PendingElicitationRoute,
  PendingElicitationVaultEntry,
  PendingPermissionRoute,
  SessionHandle,
  SessionManagerOptions,
} from "./types.js";

const DEFAULT_INIT_TIMEOUT_MS = 30_000;

const DEFAULT_CONTRACT_VERSION = 2;

const DEFAULT_COORDINATOR_TURN_BUDGET_MS = 90_000;

export const DEFAULT_WORKER_IDLE_SESSION_TTL_MS = 60_000;

export const DEFAULT_INTERACTIVE_IDLE_SESSION_TTL_MS = 10 * 60_000;

export const DEFAULT_MAX_IDLE_SESSIONS = 2;

export const DEFAULT_DB_MAINTENANCE_INTERVAL_MS = 15 * 60_000;

interface SessionEventHandlers {
  readonly handleAcpEvent: (
    turn: ActiveTurnContext,
    session: SessionHandle,
    event: AcpSessionEvent,
  ) => Promise<void>;
  readonly handleAcpCancellationEvent: (
    session: SessionHandle,
    event: Extract<AcpSessionEvent, { type: "PermissionCancelled" | "ElicitationCancelled" }>,
  ) => Promise<void>;
  readonly updateLiveManifestSha256: (threadId: string, hash: string) => void;
}

/** SessionManager ごとに生成し、セッションと進行中の処理が参照する状態を一箇所に保つ。 */
export class SessionRuntime {
  readonly startupTargets = new WeakMap<AcpSessionClient, readonly Target[]>();
  readonly checkedSessions = new WeakSet<SessionHandle>();
  readonly onTurnSettled: SessionManagerOptions["onTurnSettled"];
  readonly binaryResolver: EngineBinaryResolver | undefined;
  readonly mainDb: MainDb;
  readonly journalDb: JournalDb;
  readonly commandQueue: CommandQueue;
  readonly wsGateway: WsGateway;
  readonly gitCheckpoint: GitCheckpointService;
  readonly gitWorktree: GitWorktreeService;
  readonly gitHubPr: GitHubPrService;
  readonly integrationTrainService: IntegrationTrainService;
  readonly accounts: import("../engine-accounts.js").EngineAccountService | undefined;
  readonly engineAuth: EngineAuthTracker | undefined;
  readonly engineUsageService: EngineUsageService | undefined;
  readonly temporaryRoots: string[] = [];
  readonly dataDir: string;
  readonly worktreesRoot: string;
  readonly spawnStagger: EngineSpawnStagger;
  readonly contractVersion: number;
  readonly contractReinjectInterval: number;
  readonly maxDigestChars: number | undefined;
  readonly shimPath: string | undefined;
  readonly antigravityMcp: AntigravityMcpProfileService | undefined;
  readonly engineSpecs: Partial<Record<EngineId, EngineSpawnSpec>>;
  readonly engineSpecFactory:
    | ((engine: EngineId, spawnOptions: EngineSpawnOptions) => EngineSpawnSpec | undefined)
    | undefined;
  readonly createSpawnerOverride:
    | ((threadId: string, engine: EngineId) => AcpProcessSpawner)
    | undefined;
  readonly extraEnv: NodeJS.ProcessEnv | undefined;
  readonly mcpReadinessTimeoutMs: number | undefined;
  readonly promptTimeoutMs: number | undefined;
  readonly initTimeoutMs: number;
  readonly coordinatorTurnBudgetMs: number;
  readonly enableWorkerFinishNudge: boolean;
  udsMcpServer: UdsMcpServer | undefined;
  inboxScheduler: InboxScheduler | undefined;
  canAcceptNewTurns: (() => boolean) | undefined;
  readonly verificationRunner: VerificationRunner;
  readonly verifyRoot: string;
  readonly processScope: string;
  readonly getDaemonPorts: (() => readonly number[]) | undefined;
  readonly getBlockedSocketPaths: (() => readonly string[]) | undefined;
  readonly osSandboxAvailableOverride: boolean | undefined;
  readonly mediaCasStore: MediaCasStore;
  readonly diffBlobRegistry: DiffBlobRegistry;
  readonly mediaTranscoder: MediaTranscoder;
  readonly now: () => number;
  readonly nextId: () => string;
  readonly sessions = new Map<string, SessionHandle>();
  readonly folderWriters = new FolderTurnLocks();
  readonly authChanges = new Map<EngineId, Promise<void>>();
  readonly sessionUsers = new Map<string, EngineId>();
  readonly transcripts: RehydrationFiles;
  readonly activeTurns = new Map<string, ActiveTurnContext>();
  readonly conflictDetectionGen = new Map<string, number>();
  conflictDetectionSeq = 0;
  readonly inFlightConflictDetections = new Set<string>();
  readonly pendingPermissions = new Map<string, PendingPermissionRoute>();
  readonly pendingElicitations = new Map<string, PendingElicitationRoute>();
  readonly elicitationVault = new Map<string, PendingElicitationVaultEntry>();
  readonly pendingWorktrees = new Map<string, Promise<ThreadWorktreeInfo | null>>();
  readonly pendingWorktreeRemovals = new Map<string, Promise<void>>();
  readonly verificationQueueByRepo = new Map<string, Promise<void>>();
  readonly activeVerificationControllers = new Map<string, AbortController>();
  readonly activeVerificationPromises = new Set<Promise<void>>();
  readonly activeArenaOps = new Set<string>();
  readonly inFlightArenaCommandTargets = new Map<
    string,
    {
      readonly kind: "adopt" | "discard";
      readonly targetKey: string;
      readonly promise: Promise<ExecutedCommandResult>;
    }
  >();
  readonly disposingSessionsByEngine = new Map<EngineId, Set<Promise<void>>>();
  readonly disposingSessionByThread = new Map<string, Promise<void>>();
  readonly activeLocalArenaPromises = new Set<Promise<unknown>>();
  readonly activeExternalArenaPromises = new Set<Promise<unknown>>();
  readonly queuedPromotionRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly queuedPromotionRetryAttempts = new Map<string, number>();
  readonly btwLaunchMetaByThread = new Map<string, BtwLaunchMeta>();
  readonly workerFinishCalledTurns = new Set<string>();
  readonly workerFinishCalledThreads = new Set<string>();
  readonly deferredWorkerNudges = new Map<
    string,
    {
      readonly projectId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly triggerKind: TurnTriggerKind;
      readonly trustLevel: "trusted" | "untrusted";
    }
  >();
  readonly queuedWorkers: PendingWorkerLaunchRequest[] = [];
  readonly untrustedWorkersByPermissionId = new Map<string, PendingWorkerLaunchRequest[]>();
  readonly deferredSessionDisposals = new Map<string, SessionHandle[]>();
  readonly liveManifestSha256ByThread = new Map<string, string>();
  readonly shutdownAbortController = new AbortController();
  idleTimer: NodeJS.Timeout | undefined;
  dbMaintenanceTimer: NodeJS.Timeout | undefined;
  readonly workerIdleSessionTtlMs: number;
  readonly interactiveIdleSessionTtlMs: number;
  readonly maxIdleSessions: number;
  readonly dbMaintenanceIntervalMs: number;
  shuttingDown = false;
  abortedForCrashTest = false;
  profileGeneration(engine: EngineId) {
    return engine === "antigravity"
      ? this.antigravityMcp?.generation
      : this.accounts?.generation(engine);
  }

  readonly profileGenerations = new WeakMap<AcpSessionClient, number>();

  constructor(
    options: SessionManagerOptions,
    readonly events: SessionEventHandlers,
  ) {
    this.antigravityMcp = options.antigravityMcp;
    this.workerIdleSessionTtlMs =
      options.workerIdleSessionTtlMs ?? DEFAULT_WORKER_IDLE_SESSION_TTL_MS;
    this.interactiveIdleSessionTtlMs =
      options.interactiveIdleSessionTtlMs ?? DEFAULT_INTERACTIVE_IDLE_SESSION_TTL_MS;
    this.maxIdleSessions = Math.max(
      0,
      Math.floor(options.maxIdleSessions ?? DEFAULT_MAX_IDLE_SESSIONS),
    );
    this.dbMaintenanceIntervalMs = Math.max(
      0,
      Math.floor(options.dbMaintenanceIntervalMs ?? DEFAULT_DB_MAINTENANCE_INTERVAL_MS),
    );
    this.mainDb = options.mainDb;
    this.onTurnSettled = options.onTurnSettled;
    this.binaryResolver = options.binaryResolver;
    this.journalDb = options.journalDb;
    this.commandQueue = options.commandQueue;
    this.wsGateway = options.wsGateway;
    this.gitCheckpoint = options.gitCheckpoint;
    this.gitWorktree =
      options.gitWorktree ??
      new GitWorktreeService({ semaphores: options.gitCheckpoint.semaphores });
    this.gitHubPr =
      options.gitHubPr ??
      new GitHubPrService({
        semaphores: options.gitCheckpoint.semaphores,
        ...(options.now ? { now: options.now } : {}),
      });
    this.integrationTrainService =
      options.integrationTrainService ??
      new IntegrationTrainService({
        semaphores: options.gitCheckpoint.semaphores,
        runner: this.gitHubPr.runner,
        prs: this.gitHubPr,
        ...(options.now ? { now: options.now } : {}),
      });
    this.accounts = options.accounts;
    this.engineAuth = options.engineAuth;
    this.engineUsageService = options.engineUsageService;
    this.dataDir =
      options.dataDir ??
      (options.mainDb.dbPath !== ":memory:"
        ? dirname(options.mainDb.dbPath)
        : this.temporaryRoot("anyprojects-runtime-"));
    this.worktreesRoot = options.worktreesRoot ?? join(this.dataDir, "worktrees");
    this.spawnStagger = options.spawnStagger ?? new EngineSpawnStagger();
    this.contractVersion = options.contractVersion ?? DEFAULT_CONTRACT_VERSION;
    this.contractReinjectInterval =
      options.contractReinjectInterval ?? DEFAULT_CONTRACT_REINJECT_INTERVAL;
    this.maxDigestChars = options.maxDigestChars;
    this.shimPath = options.shimPath;
    this.engineSpecs = options.engineSpecs ?? {};
    this.engineSpecFactory = options.engineSpecFactory;
    this.createSpawnerOverride = options.createSpawner;
    this.extraEnv = options.env;
    this.promptTimeoutMs = options.promptTimeoutMs;
    const cap = options.mcpReadinessTimeoutMs;
    this.mcpReadinessTimeoutMs =
      cap !== undefined && Number.isSafeInteger(cap) && cap > 0 ? Math.min(cap, 60_000) : undefined;
    this.initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this.coordinatorTurnBudgetMs =
      options.coordinatorTurnBudgetMs ?? DEFAULT_COORDINATOR_TURN_BUDGET_MS;
    this.enableWorkerFinishNudge = options.enableWorkerFinishNudge ?? true;
    this.inboxScheduler = options.inboxScheduler;
    this.canAcceptNewTurns = options.canAcceptNewTurns;
    this.verificationRunner =
      options.verificationRunner ??
      new VerificationRunner({
        semaphores: options.gitCheckpoint.semaphores,
        checkpoints: this.gitCheckpoint,
        prs: this.gitHubPr,
        ...(options.now ? { now: options.now } : {}),
      });
    this.verifyRoot = options.verifyRoot ?? this.temporaryRoot("anyprojects-verify-");
    this.processScope =
      options.processScope ??
      createHash("sha256").update(resolveRealpathOrAncestor(this.dataDir)).digest("hex");
    this.getDaemonPorts = options.getDaemonPorts;
    this.getBlockedSocketPaths = options.getBlockedSocketPaths;
    this.osSandboxAvailableOverride = options.osSandboxAvailableOverride;
    this.now = options.now ?? (() => Date.now());
    this.nextId = options.nextId ?? (() => ulid());
    this.mediaCasStore =
      options.mediaCasStore ??
      new MediaCasStore({
        dataDir: this.dataDir,
        mainDb: this.mainDb,
        now: this.now,
        onEvictArtifacts: async (artifactIds, reason, artifacts) => {
          const idsByProject = new Map<string, string[]>();
          for (const art of artifacts) {
            const pid = art.projectId ?? CHAT_SCOPE;
            const list = idsByProject.get(pid) ?? [];
            list.push(art.id);
            idsByProject.set(pid, list);
          }
          if (idsByProject.size === 0 && artifactIds.length > 0) {
            return;
          }
          const evictedAt = this.now();
          for (const [projectId, ids] of idsByProject) {
            await this.commandQueue
              .enqueue({
                source: "runtime",
                command: {
                  type: "EvictMediaArtifacts",
                  projectId,
                  artifactIds: ids,
                  evictedAt,
                  reason,
                },
              })
              .catch(() => undefined);
          }
        },
      });
    this.transcripts = new RehydrationFiles(join(this.dataDir, "rehydration"));
    this.diffBlobRegistry =
      options.diffBlobRegistry ??
      new DiffBlobRegistry({
        dataDir: this.dataDir,
        now: this.now,
      });
    this.mediaTranscoder =
      options.mediaTranscoder ??
      new MediaTranscoder({
        dataDir: this.dataDir,
        casStore: this.mediaCasStore,
        ...(this.shimPath ? { shimPath: this.shimPath } : {}),
        ...(this.extraEnv ? { hostEnv: this.extraEnv } : {}),
        ...(this.osSandboxAvailableOverride !== undefined
          ? { osSandboxAvailableOverride: this.osSandboxAvailableOverride }
          : {}),
      });
  }

  clearDbMaintenanceTimer(): void {
    if (this.dbMaintenanceTimer !== undefined) {
      clearTimeout(this.dbMaintenanceTimer);
      this.dbMaintenanceTimer = undefined;
    }
  }

  scheduleDbMaintenance(): void {
    this.clearDbMaintenanceTimer();
    if (this.shuttingDown || this.dbMaintenanceIntervalMs <= 0) {
      return;
    }
    this.dbMaintenanceTimer = setTimeout(() => {
      this.dbMaintenanceTimer = undefined;
      if (this.shuttingDown) {
        return;
      }
      if (this.activeTurns.size === 0 && this.commandQueue.getActiveTurnCount() === 0) {
        try {
          const now = this.now();
          this.mainDb.runPeriodicMaintenance({ now });
          void this.transcripts
            .maintain((id) => {
              const state = this.commandQueue.getState();
              const thread = state.threads[id];
              if (!thread) return false;
              return [
                thread.library,
                state.projects[thread.projectId]?.library,
                thread.arenaGroupId ? state.arenas[thread.arenaGroupId]?.library : undefined,
              ].some((lib) => lib && isTrashExpired(lib, now));
            })
            .catch((err) => console.warn("Transcript maintenance failed", err));
        } catch (err) {
          console.warn("Database maintenance failed", err);
        }
        try {
          if (this.journalDb.isIdle()) {
            this.journalDb.checkpointWal("TRUNCATE");
          }
        } catch (err) {
          console.warn("Journal checkpoint failed", err);
        }
      }
      this.scheduleDbMaintenance();
    }, this.dbMaintenanceIntervalMs).unref();
  }

  isDaemonAcceptingNewTurns(): boolean {
    return this.canAcceptNewTurns ? this.canAcceptNewTurns() : true;
  }

  private temporaryRoot(prefix: string): string {
    const path = mkdtempSync(join(tmpdir(), prefix));
    this.temporaryRoots.push(path);
    return path;
  }

  async removeTemporaryRoots(): Promise<void> {
    for (const path of this.temporaryRoots.splice(0)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  safeUpdateOutboxStatus(
    id: string,
    status: "pending" | "processing" | "done" | "failed" | "abandoned",
    lastError: string | null = null,
  ): void {
    try {
      this.mainDb.updateOutboxStatus(id, status, lastError, this.now());
    } catch {
      // Ignore if DB already closed during shutdown/crash-test teardown
    }
  }

  safeDeleteJournalByTurn(turnId: string): void {
    try {
      this.journalDb.deleteByTurn(turnId);
    } catch {
      // Ignore if DB already closed during shutdown/crash-test teardown
    }
  }
}
