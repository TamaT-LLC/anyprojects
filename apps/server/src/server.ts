import { createHash } from "node:crypto";
import { accessSync, existsSync, constants as fsConstants, statSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  type AcpProcessSpawner,
  buildEngineSpawnSpec,
  type EngineSpawnOptions,
  type EngineSpawnSpec,
  EngineSpawnStagger,
} from "@anyprojects/acp-adapters";
import {
  ALL_ENGINE_IDS,
  CONTROL_SOCKET_FILE_NAME,
  type EngineId,
  isHidden,
  MCP_SOCKET_FILE_NAME,
  resolveDaemonSocketPath,
  type TailscaleStatus,
} from "@anyprojects/contracts";
import {
  type FileLockHandle,
  PROCESS_SCOPE_ENV,
  reapOrphanProcesses,
  tryAcquireFileLock,
} from "@anyprojects/mcp-bridge";
import { ulid } from "ulid";
import { EventSink } from "./db/event-sink.js";
import { JournalDb } from "./db/journal-db.js";
import { MainDb } from "./db/main-db.js";
import { GitCheckpointService } from "./git/checkpoint.js";
import { type CommandRunner, GitHubPrService } from "./git/pr.js";
import { GitWorktreeService } from "./git/worktree.js";
import {
  ensureSecureFallbackSocketDir,
  UdsMcpServer,
  validateUdsSocketPathLength,
} from "./mcp/uds-mcp-server.js";
import {
  CrashLoopDetector,
  FileCrashHistoryStore,
  runStartupRecovery,
  type StartupRecoveryReport,
} from "./orchestrator/recovery.js";
import {
  buildSubscriptionRunnerCallbacks,
  wirePhase5GatewayAndLifecycle,
} from "./phase5-wiring.js";
import { DevicePairingService } from "./remote/pairing.js";
import { TailscaleService } from "./remote/tailscale.js";
import { CommandQueue } from "./runtime/command-queue.js";
import { ControlSocketServer, DesktopNotificationHub } from "./runtime/control-socket.js";
import { DaemonLifecycle } from "./runtime/daemon-lifecycle.js";
import { InboxScheduler } from "./runtime/inbox-scheduler.js";
import { createModelCatalog, withSessionModels } from "./runtime/model-catalog.js";
import { ReminderScheduler } from "./runtime/reminder-scheduler.js";
import { SessionManager } from "./runtime/session-manager.js";
import { SubscriptionRunner } from "./subscriptions/runner.js";
import type { SlackConnector } from "./subscriptions/slack.js";
import { WsGateway } from "./ws/gateway.js";

const INSTALLED_ENGINES_CACHE_TTL_MS = 10_000;

function checkExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) {
      return false;
    }
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isCommandExecutable(command: string, pathDirs: readonly string[]): boolean {
  if (command.includes("/") || command.includes("\\")) {
    return checkExecutableFile(command);
  }
  for (const dir of pathDirs) {
    if (checkExecutableFile(join(dir, command))) {
      return true;
    }
  }
  return false;
}

export function detectInstalledEngines(
  options: Pick<StartServerOptions, "createSpawner" | "engineSpecFactory" | "engineSpecs" | "env">,
): Partial<Record<EngineId, boolean>> {
  const availability: Partial<Record<EngineId, boolean>> = {};
  if (options.createSpawner || options.engineSpecFactory) {
    for (const engine of ALL_ENGINE_IDS) {
      availability[engine] = true;
    }
    return availability;
  }
  const pathEnv = options.env?.PATH ?? process.env.PATH ?? "";
  const seenDirs = new Set<string>();
  const pathDirs: string[] = [];
  if (pathEnv) {
    for (const dir of pathEnv.split(delimiter)) {
      if (dir && !seenDirs.has(dir)) {
        seenDirs.add(dir);
        pathDirs.push(dir);
      }
    }
  }
  for (const engine of ALL_ENGINE_IDS) {
    const spec = options.engineSpecs?.[engine] ?? buildEngineSpawnSpec(engine);
    availability[engine] = isCommandExecutable(spec.command, pathDirs);
  }
  return availability;
}

export function createCachedInstalledEnginesDetector(
  options: Pick<StartServerOptions, "createSpawner" | "engineSpecFactory" | "engineSpecs" | "env">,
): () => Partial<Record<EngineId, boolean>> {
  let cached: {
    readonly pathEnv: string;
    readonly expiresAtMonotonic: number;
    readonly expiresAtWall: number;
    readonly value: Partial<Record<EngineId, boolean>>;
  } | null = null;
  return () => {
    const nowMonotonic = performance.now();
    const nowWall = Date.now();
    const pathEnv = options.env?.PATH ?? process.env.PATH ?? "";
    if (
      cached &&
      cached.pathEnv === pathEnv &&
      nowMonotonic < cached.expiresAtMonotonic &&
      nowWall < cached.expiresAtWall
    ) {
      return cached.value;
    }
    const value = detectInstalledEngines(options);
    cached = {
      pathEnv,
      expiresAtMonotonic: nowMonotonic + INSTALLED_ENGINES_CACHE_TTL_MS,
      expiresAtWall: nowWall + INSTALLED_ENGINES_CACHE_TTL_MS,
      value,
    };
    return value;
  };
}

export class ServerAlreadyRunningError extends Error {
  readonly lockPath: string;

  constructor(lockPath: string) {
    super(`Another AnyProjects server instance already holds ${lockPath}`);
    this.name = "ServerAlreadyRunningError";
    this.lockPath = lockPath;
  }
}

export interface StartServerOptions {
  /** Base directory for main.db, journal.db, server.lock, control.sock, crash-history.json. */
  readonly dataDir?: string;
  readonly host?: string;
  /** Port for WebSocket RPC (default 43120; pass 0 for ephemeral port in tests). */
  readonly port?: number;
  /** Override path to native process-shim binary. */
  readonly shimPath?: string;
  /** 起動時に同じデータディレクトリの孤児プロセスを探す。既定は有効。 */
  readonly scanThreadMarkersOnStartup?: boolean;
  /** Whether to bind the local Unix Domain Socket control.sock with mode 0600 (default true). */
  readonly enableControlSocket?: boolean;
  /** Optional override for CrashLoopDetector window/threshold. */
  readonly crashLoopWindowMs?: number;
  readonly crashLoopThreshold?: number;
  /** Optional explicit override of whether the previous run crashed. */
  readonly previousRunCrashed?: boolean;
  /** Optional per-engine spawn spec overrides (e.g., mock ACP in integration tests). */
  readonly engineSpecs?: Partial<Record<EngineId, EngineSpawnSpec>>;
  /** Optional dynamic spawn spec builder (for testing spawn-arg model/effort switching). */
  readonly engineSpecFactory?: (
    engine: EngineId,
    spawnOptions: EngineSpawnOptions,
  ) => EngineSpawnSpec | undefined;
  /** Optional custom spawner factory (defaults to native process-shim). */
  readonly createSpawner?: (threadId: string, engine: EngineId) => AcpProcessSpawner;
  /** Optional override for reporting which engines are installed on this host. */
  readonly installedEngines?: () => Partial<Record<EngineId, boolean>>;
  /** Optional override for managed worktrees root directory (default `<dataDir>/worktrees`). */
  readonly worktreesRoot?: string;
  /** Optional injectable command runner for `GitHubPrService` (deterministic PR tests). */
  readonly prRunner?: CommandRunner;
  /** Optional shared engine spawn stagger (defaults to 250-500ms per engine). */
  readonly spawnStagger?: EngineSpawnStagger;
  readonly contractVersion?: number;
  readonly contractReinjectInterval?: number;
  readonly maxDigestChars?: number;
  /** Extra environment variables passed to spawned ACP processes. */
  readonly env?: NodeJS.ProcessEnv;
  readonly journalFlushIntervalMs?: number;
  readonly streamFlushIntervalMs?: number;
  readonly bufferedAmountHighWaterMark?: number;
  readonly maxStreamChunkChars?: number;
  readonly promptTimeoutMs?: number;
  readonly initTimeoutMs?: number;
  /** Coordinator Durable Inbox debounce window in ms (default 500ms). */
  readonly inboxDebounceMs?: number;
  /** Wall-clock ReminderScheduler evaluation interval in ms (default 10,000ms). */
  readonly reminderPollIntervalMs?: number;
  /** Coordinator Layer 4 turn wall-clock budget in ms (default 90,000ms). */
  readonly coordinatorTurnBudgetMs?: number;
  /** Enable Worker automatic single finish nudge on end_turn without finish (default true). */
  readonly enableWorkerFinishNudge?: boolean;
  /** Phase 5: injectable `gh` runner for SubscriptionRunner (falls back to `prRunner`). */
  readonly subscriptionGhRunner?: CommandRunner;
  /** Phase 5: injectable Slack Socket Mode connector for SubscriptionRunner. */
  readonly slackConnector?: SlackConnector;
  /** Phase 5: subscription tick interval in ms (default 15,000ms). */
  readonly subscriptionTickIntervalMs?: number;
  /** Phase 5: injectable `tailscale` CLI runner. */
  readonly tailscaleRunner?: CommandRunner;
  /** Phase 5: daemon version reported on `control.sock` status (default "0.1.0"). */
  readonly version?: string;
  /** Phase 5 test hook: invoked once `DaemonLifecycle` is created during startup. */
  readonly onDaemonLifecycleReady?: (lifecycle: DaemonLifecycle) => void;
}

export interface AnyProjectsServerHandle {
  readonly epoch: string;
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly wsUrl: string;
  readonly controlSockPath: string | null;
  readonly mcpSockPath: string | null;
  readonly recoveryReport: StartupRecoveryReport;
  readonly mainDb: MainDb;
  readonly journalDb: JournalDb;
  readonly eventSink: EventSink;
  readonly gitCheckpoint: GitCheckpointService;
  readonly gitWorktree: GitWorktreeService;
  readonly gitHubPr: GitHubPrService;
  readonly commandQueue: CommandQueue;
  readonly inboxScheduler: InboxScheduler;
  readonly reminderScheduler: ReminderScheduler;
  readonly udsMcpServer: UdsMcpServer | null;
  readonly wsGateway: WsGateway;
  readonly sessionManager: SessionManager;
  readonly devicePairing: DevicePairingService;
  readonly tailscale: TailscaleService;
  readonly notificationHub: DesktopNotificationHub;
  readonly daemonLifecycle: DaemonLifecycle;
  readonly controlSocketServer: ControlSocketServer;
  readonly subscriptionRunner: SubscriptionRunner;
  /** Runs docs/02 §1.4 Graceful Shutdown sequence cleanly and releases server.lock. */
  shutdown(): Promise<void>;
  /**
   * Simulates an abrupt daemon crash (drops listeners, kills shims, closes DBs and lock
   * WITHOUT cancelling turns, clearing journal, or writing the clean-shutdown marker).
   */
  simulateCrashForTest(): Promise<void>;
}

/**
 * Starts the AnyProjects daemon executing the full 7-step startup recovery sequence
 * (docs/02-backend-and-data-spec.md §1.3) and exposing the WebSocket gateway (`127.0.0.1:<port>/ws`)
 * and `0600` Unix Domain Socket (`control.sock`).
 */
export async function startAnyProjectsServer(
  options: StartServerOptions = {},
): Promise<AnyProjectsServerHandle> {
  const dataDir = options.dataDir ?? join(homedir(), ".anyprojects");
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const resolvedControlSock =
    options.enableControlSocket === false
      ? null
      : resolveDaemonSocketPath({
          dataDir,
          fileName: CONTROL_SOCKET_FILE_NAME,
          platform: process.platform,
          ...(uid !== undefined ? { uid } : {}),
        });
  const resolvedMcpSock =
    options.enableControlSocket === false
      ? null
      : resolveDaemonSocketPath({
          dataDir,
          fileName: MCP_SOCKET_FILE_NAME,
          platform: process.platform,
          ...(uid !== undefined ? { uid } : {}),
        });
  const controlSockPath = resolvedControlSock?.socketPath ?? null;
  const mcpSockPath = resolvedMcpSock?.socketPath ?? null;
  if (controlSockPath !== null) {
    // Fail fast before opening DBs, acquiring server.lock, or scanning/reaping orphan processes
    validateUdsSocketPathLength(controlSockPath);
  }
  if (mcpSockPath !== null) {
    validateUdsSocketPathLength(mcpSockPath);
  }
  await mkdir(dataDir, { recursive: true });
  // server.lock と同じ範囲で所有者を識別する。再起動やパスの別名で変化させない。
  const [canonicalDataDir] = await Promise.all([
    realpath(dataDir),
    resolvedControlSock ? ensureSecureFallbackSocketDir(resolvedControlSock) : Promise.resolve(),
    resolvedMcpSock &&
    (!resolvedControlSock?.usedShortFallback ||
      resolvedMcpSock.socketDir !== resolvedControlSock.socketDir)
      ? ensureSecureFallbackSocketDir(resolvedMcpSock)
      : Promise.resolve(),
  ]);
  const processScope = createHash("sha256").update(canonicalDataDir).digest("hex");

  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 43120;
  const mainDbPath = join(dataDir, "main.db");
  const journalDbPath = join(dataDir, "journal.db");
  const lockPath = join(dataDir, "server.lock");
  const cleanShutdownFlagPath = join(dataDir, "clean-shutdown.flag");
  const crashHistoryPath = join(dataDir, "crash-history.json");

  const hadExistingDb = existsSync(mainDbPath);
  const hadCleanShutdownFlag = existsSync(cleanShutdownFlagPath);
  const previousRunCrashed = options.previousRunCrashed ?? (hadExistingDb && !hadCleanShutdownFlag);

  const epoch = ulid();
  const mainDb = new MainDb(mainDbPath);
  const journalDb = new JournalDb(journalDbPath, {
    ...(options.journalFlushIntervalMs !== undefined
      ? { flushIntervalMs: options.journalFlushIntervalMs }
      : {}),
  });
  const eventSink = new EventSink(mainDb);
  const gitCheckpoint = new GitCheckpointService();
  const gitWorktree = new GitWorktreeService({ semaphores: gitCheckpoint.semaphores });
  const gitHubPr = new GitHubPrService({
    semaphores: gitCheckpoint.semaphores,
    ...(options.prRunner !== undefined ? { runner: options.prRunner } : {}),
  });
  const spawnStagger = options.spawnStagger ?? new EngineSpawnStagger();
  const crashLoopDetector = new CrashLoopDetector(new FileCrashHistoryStore(crashHistoryPath), {
    ...(options.crashLoopWindowMs !== undefined ? { windowMs: options.crashLoopWindowMs } : {}),
    ...(options.crashLoopThreshold !== undefined ? { threshold: options.crashLoopThreshold } : {}),
  });

  const runtimeRefs: {
    fileLock: FileLockHandle | null;
    udsMcpServer: UdsMcpServer | null;
    commandQueue: CommandQueue | null;
    inboxScheduler: InboxScheduler | null;
    reminderScheduler: ReminderScheduler | null;
    wsGateway: WsGateway | null;
    sessionManager: SessionManager | null;
    devicePairing: DevicePairingService | null;
    tailscale: TailscaleService | null;
    notificationHub: DesktopNotificationHub | null;
    daemonLifecycle: DaemonLifecycle | null;
    controlSocketServer: ControlSocketServer | null;
    subscriptionRunner: SubscriptionRunner | null;
    unwirePhase5: (() => void) | null;
  } = {
    fileLock: null,
    udsMcpServer: null,
    commandQueue: null,
    inboxScheduler: null,
    reminderScheduler: null,
    wsGateway: null,
    sessionManager: null,
    devicePairing: null,
    tailscale: null,
    notificationHub: null,
    daemonLifecycle: null,
    controlSocketServer: null,
    subscriptionRunner: null,
    unwirePhase5: null,
  };
  let shutdownImpl: (() => Promise<void>) | null = null;
  let pendingShutdownRequested = false;
  const startedAt = Date.now();
  let cachedTailscaleStatus: TailscaleStatus | null = null;

  // Keep the Node event loop ref'd across the entire startup recovery and error teardown
  // sequence (which awaits unref'd flock/reaper handles) so startup never drains with exit 0.
  const startupKeepAlive = setInterval(() => {}, 60_000);
  try {
    const recoveryReport = await runStartupRecovery({
      mainDb,
      journalDb,
      eventSink,
      gitCheckpoint,
      crashLoopDetector,
      previousRunCrashed,
      acquireServerLock: async () => {
        const acquired = await tryAcquireFileLock(lockPath, {
          ...(options.shimPath !== undefined ? { shimPath: options.shimPath } : {}),
        });
        if (!acquired) {
          return { acquired: false };
        }
        runtimeRefs.fileLock = acquired;
        return {
          acquired: true,
          release: () => acquired.release(),
        };
      },
      reapOrphanProcesses: async (recorded) => {
        const reapReport = await reapOrphanProcesses({
          recorded: recorded.map((row) => ({
            pid: row.pid,
            pgid: row.pgid,
            startTime: row.startTime,
            threadId: row.threadId,
            engine: row.engine,
          })),
          scanThreadMarkers: options.scanThreadMarkersOnStartup ?? true,
          processScope,
        });
        const reapedPids: number[] = [];
        for (const r of reapReport.recorded) {
          if (r.status === "killed") {
            reapedPids.push(r.record.pid);
          }
        }
        for (const m of reapReport.markers) {
          if (m.status === "killed") {
            reapedPids.push(m.process.pid);
          }
        }
        return { reapedPids };
      },
      startListeners: async ({ safeMode, resumableOutbox }) => {
        const commandQueue = new CommandQueue({ mainDb, eventSink });
        const catalog = createModelCatalog();
        const wsGateway = new WsGateway({
          getModelCatalog: async (engine, threadId) => {
            const base = await catalog(engine);
            const live = threadId ? sessionManager.getSessionModelOptions(threadId) : undefined;
            return live?.engine === engine ? withSessionModels(base, live) : base;
          },
          epoch,
          mainDb,
          commandQueue,
          host,
          port: requestedPort,
          safeMode,
          ...(options.streamFlushIntervalMs !== undefined
            ? { streamFlushIntervalMs: options.streamFlushIntervalMs }
            : {}),
          ...(options.bufferedAmountHighWaterMark !== undefined
            ? { bufferedAmountHighWaterMark: options.bufferedAmountHighWaterMark }
            : {}),
          ...(options.maxStreamChunkChars !== undefined
            ? { maxStreamChunkChars: options.maxStreamChunkChars }
            : {}),
        });
        commandQueue.setInflightMessagesProvider((turnId) =>
          wsGateway.getInflightMessagesForTurn(turnId),
        );

        const inboxScheduler = new InboxScheduler({
          mainDb,
          commandQueue,
          ...(options.inboxDebounceMs !== undefined ? { debounceMs: options.inboxDebounceMs } : {}),
        });

        const reminderScheduler = new ReminderScheduler({
          commandQueue,
          ...(options.reminderPollIntervalMs !== undefined
            ? { pollIntervalMs: options.reminderPollIntervalMs }
            : {}),
        });

        const devicePairing = new DevicePairingService({ store: mainDb });
        const tailscale = new TailscaleService(
          options.tailscaleRunner !== undefined ? { runner: options.tailscaleRunner } : {},
        );
        const notificationHub = new DesktopNotificationHub();
        const daemonLifecycle: DaemonLifecycle = new DaemonLifecycle({
          commandQueue,
          notifications: notificationHub,
          version: options.version ?? "0.1.0",
          startedAt,
          getWsPort: () => wsGateway.port,
          isSafeMode: () => safeMode.active,
          interruptActiveTurns: (reason): Promise<number> =>
            sessionManager.interruptAllActiveTurns(reason),
          onShutdownRequested: () => {
            if (shutdownImpl) {
              void shutdownImpl().catch(() => undefined);
            } else {
              pendingShutdownRequested = true;
            }
          },
        });
        const controlSocketServer: ControlSocketServer = new ControlSocketServer({
          controller: daemonLifecycle,
          notifications: notificationHub,
        });
        options.onDaemonLifecycleReady?.(daemonLifecycle);

        const subscriptionCallbacks = buildSubscriptionRunnerCallbacks(commandQueue);
        const ghRunner = options.subscriptionGhRunner ?? options.prRunner;
        const subscriptionRunner = new SubscriptionRunner({
          listSubscriptions: () => {
            const projects = commandQueue.getState().projects;
            return mainDb.listSubscriptions().filter((sub) => !isHidden(projects[sub.projectId]));
          },
          getSubscription: (id) => {
            const sub = mainDb.getSubscription(id);
            return sub && !isHidden(commandQueue.getState().projects[sub.projectId]) ? sub : null;
          },
          recordTrigger: subscriptionCallbacks.recordTrigger,
          recordPollState: subscriptionCallbacks.recordPollState,
          isSafeMode: () => safeMode.active,
          getDaemonPhase: () => daemonLifecycle.getPhase(),
          ...(ghRunner !== undefined ? { ghRunner } : {}),
          ...(options.slackConnector !== undefined
            ? { slackConnector: options.slackConnector }
            : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.subscriptionTickIntervalMs !== undefined
            ? { tickIntervalMs: options.subscriptionTickIntervalMs }
            : {}),
        });

        inboxScheduler.setCanDispatchAutonomousTurn(() => daemonLifecycle.canAcceptNewTurns());

        let udsMcpServer: UdsMcpServer | null = null;
        if (mcpSockPath !== null) {
          udsMcpServer = new UdsMcpServer({
            sockPath: mcpSockPath,
            mainDb,
            commandQueue,
            gitWorktree,
            canSpawnWorker: () => daemonLifecycle.canAcceptNewTurns(),
            installedEngines:
              options.installedEngines ?? createCachedInstalledEnginesDetector(options),
            getHealth: () => ({
              ok: true,
              epoch,
              port: wsGateway.port,
              safeMode,
            }),
            getPendingNotifications: (threadId) =>
              inboxScheduler.getPendingNotificationPointers(threadId),
          });
        }

        const sessionManager: SessionManager = new SessionManager({
          mainDb,
          journalDb,
          commandQueue,
          wsGateway,
          gitCheckpoint,
          gitWorktree,
          gitHubPr,
          dataDir,
          spawnStagger,
          inboxScheduler,
          canAcceptNewTurns: () => daemonLifecycle.canAcceptNewTurns(),
          ...(udsMcpServer !== null ? { udsMcpServer } : {}),
          ...(options.worktreesRoot !== undefined ? { worktreesRoot: options.worktreesRoot } : {}),
          ...(options.contractVersion !== undefined
            ? { contractVersion: options.contractVersion }
            : {}),
          ...(options.contractReinjectInterval !== undefined
            ? { contractReinjectInterval: options.contractReinjectInterval }
            : {}),
          ...(options.maxDigestChars !== undefined
            ? { maxDigestChars: options.maxDigestChars }
            : {}),
          ...(options.shimPath !== undefined ? { shimPath: options.shimPath } : {}),
          ...(options.engineSpecs !== undefined ? { engineSpecs: options.engineSpecs } : {}),
          ...(options.engineSpecFactory !== undefined
            ? { engineSpecFactory: options.engineSpecFactory }
            : {}),
          ...(options.createSpawner !== undefined ? { createSpawner: options.createSpawner } : {}),
          env: { ...options.env, [PROCESS_SCOPE_ENV]: processScope },
          ...(options.promptTimeoutMs !== undefined
            ? { promptTimeoutMs: options.promptTimeoutMs }
            : {}),
          ...(options.initTimeoutMs !== undefined ? { initTimeoutMs: options.initTimeoutMs } : {}),
          ...(options.coordinatorTurnBudgetMs !== undefined
            ? { coordinatorTurnBudgetMs: options.coordinatorTurnBudgetMs }
            : {}),
          ...(options.enableWorkerFinishNudge !== undefined
            ? { enableWorkerFinishNudge: options.enableWorkerFinishNudge }
            : {}),
        });

        inboxScheduler.setWaitForTurnSettled((threadId, timeoutMs) =>
          sessionManager.waitForTurnSettled(threadId, timeoutMs),
        );
        if (udsMcpServer) {
          udsMcpServer.setWorkerFinishCallback((workerThreadId, turnId) => {
            sessionManager.markWorkerFinishCalled(workerThreadId, turnId);
          });
          udsMcpServer.setWorkerPendingLaunchCallback((req) => {
            sessionManager.registerPendingWorkerLaunch(req, { persistToDb: false });
          });
        }

        wsGateway.setThreadDiffHandler((threadId) => sessionManager.getThreadDiff(threadId));
        wsGateway.setCreatePullRequestHandler((commandId, payload) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.createPullRequest(commandId, payload),
          ),
        );
        wsGateway.setCoordinatorPromptHandler((commandId, payload) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            inboxScheduler.handleCoordinatorUserPrompt(commandId, payload),
          ),
        );
        wsGateway.setStartArenaHandler((commandId, payload) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.startArena(commandId, payload),
          ),
        );
        wsGateway.setAdoptArenaWinnerHandler((commandId, payload) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.adoptArenaWinner(commandId, payload),
          ),
        );
        wsGateway.setDiscardArenaHandler((commandId, payload) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.discardArena(commandId, payload),
          ),
        );

        const unwirePhase5 = wirePhase5GatewayAndLifecycle({
          mainDb,
          commandQueue,
          wsGateway,
          inboxScheduler,
          sessionManager,
          devicePairing,
          tailscale,
          daemonLifecycle,
          controlSocketServer,
          subscriptionRunner,
          getCachedTailscaleStatus: () => cachedTailscaleStatus,
          setCachedTailscaleStatus: (status) => {
            cachedTailscaleStatus = status;
          },
        });

        runtimeRefs.commandQueue = commandQueue;
        runtimeRefs.inboxScheduler = inboxScheduler;
        runtimeRefs.reminderScheduler = reminderScheduler;
        runtimeRefs.udsMcpServer = udsMcpServer;
        runtimeRefs.wsGateway = wsGateway;
        runtimeRefs.sessionManager = sessionManager;
        runtimeRefs.devicePairing = devicePairing;
        runtimeRefs.tailscale = tailscale;
        runtimeRefs.notificationHub = notificationHub;
        runtimeRefs.daemonLifecycle = daemonLifecycle;
        runtimeRefs.controlSocketServer = controlSocketServer;
        runtimeRefs.subscriptionRunner = subscriptionRunner;
        runtimeRefs.unwirePhase5 = unwirePhase5;

        await wsGateway.start();

        if (udsMcpServer !== null) {
          await udsMcpServer.start();
        }

        const refreshTailscale = async (): Promise<void> => {
          const status = await tailscale.getStatus();
          cachedTailscaleStatus = status;
          wsGateway.broadcastSystemEvent({
            type: "TailscaleStatusUpdated",
            status,
            at: Date.now(),
          });
        };
        if (options.tailscaleRunner !== undefined) {
          await refreshTailscale();
        } else {
          void refreshTailscale().catch(() => undefined);
        }

        // Restore persisted worker queue / untrusted-approval waits only after listeners have bound cleanly
        sessionManager.restorePendingWorkerLaunches({ promoteQueued: !safeMode.active });
        if (!safeMode.active && resumableOutbox.length > 0) {
          sessionManager.resumePendingOutboxEffects(resumableOutbox);
        }

        // Start wall-clock reminder evaluation and subscription runner immediately on boot
        reminderScheduler.start();
        subscriptionRunner.start();
      },
    });

    if (recoveryReport.abortedAlreadyRunning) {
      journalDb.close();
      mainDb.close();
      throw new ServerAlreadyRunningError(lockPath);
    }

    // Clear the clean-shutdown flag while daemon is running so an abrupt SIGKILL is detected next boot
    await rm(cleanShutdownFlagPath, { force: true });

    const finalQueue = runtimeRefs.commandQueue;
    const finalInboxScheduler = runtimeRefs.inboxScheduler;
    const finalReminderScheduler = runtimeRefs.reminderScheduler;
    const finalWs = runtimeRefs.wsGateway;
    const finalSessionManager = runtimeRefs.sessionManager;
    const finalDevicePairing = runtimeRefs.devicePairing;
    const finalTailscale = runtimeRefs.tailscale;
    const finalNotificationHub = runtimeRefs.notificationHub;
    const finalDaemonLifecycle = runtimeRefs.daemonLifecycle;
    const finalControlSocketServer = runtimeRefs.controlSocketServer;
    const finalSubscriptionRunner = runtimeRefs.subscriptionRunner;
    if (
      !finalQueue ||
      !finalInboxScheduler ||
      !finalReminderScheduler ||
      !finalWs ||
      !finalSessionManager ||
      !finalDevicePairing ||
      !finalTailscale ||
      !finalNotificationHub ||
      !finalDaemonLifecycle ||
      !finalControlSocketServer ||
      !finalSubscriptionRunner
    ) {
      throw new Error("Server listeners failed to initialize");
    }

    let stopPromise: Promise<void> | undefined;

    const cleanupSocketsAndLock = async (): Promise<void> => {
      // Keep the Node event loop ref'd while waiting on unref'd native lock/shim teardown promises
      const keepAlive = setInterval(() => {}, 60_000);
      try {
        runtimeRefs.unwirePhase5?.();
        runtimeRefs.unwirePhase5 = null;
        await finalSubscriptionRunner.stop();
        finalReminderScheduler.close();
        finalInboxScheduler.close();
        await finalControlSocketServer.close();
        finalDaemonLifecycle.close();
        if (runtimeRefs.udsMcpServer) {
          const srv = runtimeRefs.udsMcpServer;
          runtimeRefs.udsMcpServer = null;
          await srv.close();
        }
        if (controlSockPath && existsSync(controlSockPath)) {
          await rm(controlSockPath, { force: true });
        }
        if (mcpSockPath && existsSync(mcpSockPath)) {
          await rm(mcpSockPath, { force: true });
        }
        await finalWs.close();
        journalDb.close();
        mainDb.close();
        if (runtimeRefs.fileLock) {
          const lock = runtimeRefs.fileLock;
          runtimeRefs.fileLock = null;
          await lock.release();
        }
      } finally {
        clearInterval(keepAlive);
      }
    };

    const stop = async (mode: "shutdown" | "crash"): Promise<void> => {
      if (mode === "shutdown") finalDaemonLifecycle.markShuttingDown();
      await finalSubscriptionRunner.stop();
      finalReminderScheduler.close();
      finalInboxScheduler.close();
      if (mode === "shutdown") {
        await finalSessionManager.gracefulShutdown();
        await writeFile(cleanShutdownFlagPath, `${Date.now()}\n`, "utf8");
      } else {
        await finalSessionManager.abortAllSessionsForTest();
      }
      await cleanupSocketsAndLock();
    };

    // 制御ソケットと呼び出し元からの同時終了では、後続の要求もロック解放まで待つ。
    const shutdown = (): Promise<void> => {
      stopPromise ??= stop("shutdown");
      return stopPromise;
    };
    shutdownImpl = shutdown;
    if (pendingShutdownRequested) {
      await shutdown();
    } else if (controlSockPath !== null) {
      await finalControlSocketServer.listen(controlSockPath);
    }

    const simulateCrashForTest = (): Promise<void> => {
      stopPromise ??= stop("crash");
      return stopPromise;
    };

    return {
      epoch,
      dataDir,
      host,
      port: finalWs.port,
      wsUrl: finalWs.wsUrl,
      controlSockPath,
      mcpSockPath,
      recoveryReport,
      mainDb,
      journalDb,
      eventSink,
      gitCheckpoint,
      gitWorktree,
      gitHubPr,
      commandQueue: finalQueue,
      inboxScheduler: finalInboxScheduler,
      reminderScheduler: finalReminderScheduler,
      udsMcpServer: runtimeRefs.udsMcpServer,
      wsGateway: finalWs,
      sessionManager: finalSessionManager,
      devicePairing: finalDevicePairing,
      tailscale: finalTailscale,
      notificationHub: finalNotificationHub,
      daemonLifecycle: finalDaemonLifecycle,
      controlSocketServer: finalControlSocketServer,
      subscriptionRunner: finalSubscriptionRunner,
      shutdown,
      simulateCrashForTest,
    };
  } catch (err) {
    runtimeRefs.unwirePhase5?.();
    runtimeRefs.daemonLifecycle?.markShuttingDown();
    await runtimeRefs.subscriptionRunner?.stop().catch(() => undefined);
    runtimeRefs.reminderScheduler?.close();
    runtimeRefs.inboxScheduler?.close();
    await runtimeRefs.sessionManager?.gracefulShutdown().catch(() => undefined);
    await runtimeRefs.controlSocketServer?.close().catch(() => undefined);
    runtimeRefs.daemonLifecycle?.close();
    if (runtimeRefs.udsMcpServer) {
      const srv = runtimeRefs.udsMcpServer;
      runtimeRefs.udsMcpServer = null;
      await srv.close().catch(() => undefined);
    }
    if (runtimeRefs.wsGateway) {
      await runtimeRefs.wsGateway.close().catch(() => undefined);
    }
    try {
      journalDb.close();
    } catch {
      // ignore
    }
    try {
      mainDb.close();
    } catch {
      // ignore
    }
    if (runtimeRefs.fileLock) {
      await runtimeRefs.fileLock.release().catch(() => undefined);
    }
    throw err;
  } finally {
    clearInterval(startupKeepAlive);
  }
}
