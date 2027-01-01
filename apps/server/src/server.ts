import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, existsSync, constants as fsConstants, statSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  type AcpProcessSpawner,
  buildEngineSpawnSpec,
  type EngineSpawnOptions,
  type EngineSpawnSpec,
  EngineSpawnStagger,
  resolveWindowsCommand,
} from "@anyprojects/acp-adapters";
import {
  ALL_ENGINE_IDS,
  CHAT_SCOPE,
  CONTROL_SOCKET_FILE_NAME,
  type EngineBinaryStatus,
  type EngineId,
  type EngineUsageSnapshot,
  isHidden,
  isWindowsNamedPipePath,
  MCP_SOCKET_FILE_NAME,
  type ModelCatalog,
  resolveDaemonSocketPath,
  supportsEngineLogin,
  type TailscaleStatus,
} from "@anyprojects/contracts";
import {
  type FileLockHandle,
  PROCESS_SCOPE_ENV,
  reapOrphanProcesses,
  tryAcquireFileLock,
} from "@anyprojects/mcp-bridge";
import { ulid } from "ulid";
import { prepareLinuxEndpoints, prepareWindowsEndpoints } from "./daemon-endpoints.js";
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
  createMediaGatewayBackend,
  DiffBlobRegistry,
  MediaCasStore,
  MediaTranscoder,
} from "./media/index.js";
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
import { type CloudflaredReadinessFetchFn, CloudflaredService } from "./remote/cloudflared.js";
import { CompanionTransportManager } from "./remote/companion-manager.js";
import { type HostIdentity, loadOrCreateHostIdentity } from "./remote/e2ee-crypto.js";
import { E2eeCompanionGateway } from "./remote/e2ee-gateway.js";
import { MdnsAdvertiser } from "./remote/mdns.js";
import { DevicePairingService } from "./remote/pairing.js";
import { type PushFetchFn, PushNotificationDispatcher } from "./remote/push-dispatcher.js";
import { TailscaleService } from "./remote/tailscale.js";
import { runGuide } from "./review-guide/runner.js";
import { ReviewGuideService } from "./review-guide/service.js";
import { ReviewGuideStore } from "./review-guide/store.js";
import { AdapterBinaryUpdater, type UpdaterOptions } from "./runtime/adapter-binary-updater.js";
import { AntigravityMcpProfileService } from "./runtime/antigravity-mcp-profile.js";
import { CaffeinateService } from "./runtime/caffeinate.js";
import { createCommandCatalog, withSessionCommands } from "./runtime/command-catalog.js";
import { CommandQueue } from "./runtime/command-queue.js";
import { ControlSocketServer, DesktopNotificationHub } from "./runtime/control-socket.js";
import { DaemonLifecycle } from "./runtime/daemon-lifecycle.js";
import { logLifecycle } from "./runtime/daemon-log.js";
import { EngineAccountService } from "./runtime/engine-accounts.js";
import { EngineAuthTracker, probeEngineAuth } from "./runtime/engine-auth.js";
import { EngineBinaryResolver, type ResolverOptions } from "./runtime/engine-binary-resolver.js";
import { engineHome, probeResolvedQuota } from "./runtime/engine-launch.js";
import { EngineLoginService } from "./runtime/engine-login.js";
import { EngineUsageService } from "./runtime/engine-usage-service.js";
import { InboxScheduler } from "./runtime/inbox-scheduler.js";
import type { ChildProcessSpawner } from "./runtime/managed-child.js";
import { createModelCatalog, withSessionModels } from "./runtime/model-catalog.js";
import { pruneStoppedPrWatches } from "./runtime/pr-watch-cleanup.js";
import { PrivilegedCommandService } from "./runtime/privileged-command.js";
import { ReminderScheduler } from "./runtime/reminder-scheduler.js";
import { SessionManager } from "./runtime/session-manager.js";
import { loadOrCreateControlSecret } from "./security/control-secret.js";
import { defaultVerifyRoot, ensurePrivateDir } from "./security/private-dir.js";
import { SubscriptionRunner } from "./subscriptions/runner.js";
import type { SlackConnector } from "./subscriptions/slack.js";
import { VerificationRunner } from "./verification/runner.js";
import {
  assertVerificationRootOutsideDataDir,
  buildVerifyScopeRoot,
  cleanupStaleVerificationSandboxes,
  resolveSandboxBackend,
} from "./verification/sandbox.js";
import { WsGateway } from "./ws/gateway.js";
import { loadOrCreateLocalWsToken } from "./ws/local-token.js";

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
  if (process.platform === "win32")
    return resolveWindowsCommand(command, { PATH: pathDirs.join(delimiter) }) !== null;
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
  const pathEnv =
    options.env?.PATH ?? options.env?.Path ?? process.env.PATH ?? process.env.Path ?? "";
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
    try {
      const spec =
        options.engineSpecs?.[engine] ?? buildEngineSpawnSpec(engine, undefined, { PATH: pathEnv });
      availability[engine] = isCommandExecutable(spec.command, pathDirs);
    } catch (error) {
      if (process.platform !== "win32") throw error;
      availability[engine] = false;
    }
  }
  return availability;
}

export function createCachedInstalledEnginesDetector(
  options: Pick<StartServerOptions, "createSpawner" | "engineSpecFactory" | "engineSpecs" | "env">,
  resolver?: EngineBinaryResolver,
): () => Partial<Record<EngineId, boolean>> {
  let cached: {
    readonly pathEnv: string;
    readonly expiresAtMonotonic: number;
    readonly expiresAtWall: number;
    readonly value: Partial<Record<EngineId, boolean>>;
  } | null = null;
  return () => {
    const available = (value: Partial<Record<EngineId, boolean>>) => {
      if (!resolver || options.createSpawner || options.engineSpecFactory) return value;
      const live = { ...value };
      for (const id of ["antigravity", "grok"] as const)
        if (!options.engineSpecs?.[id]) live[id] = resolver.hostInstalled(id);
      return live;
    };
    const nowMonotonic = performance.now();
    const nowWall = Date.now();
    const pathEnv =
      options.env?.PATH ?? options.env?.Path ?? process.env.PATH ?? process.env.Path ?? "";
    if (
      cached &&
      cached.pathEnv === pathEnv &&
      nowMonotonic < cached.expiresAtMonotonic &&
      nowWall < cached.expiresAtWall
    ) {
      return available(cached.value);
    }
    const value = detectInstalledEngines(options);
    cached = {
      pathEnv,
      expiresAtMonotonic: nowMonotonic + INSTALLED_ENGINES_CACHE_TTL_MS,
      expiresAtWall: nowWall + INSTALLED_ENGINES_CACHE_TTL_MS,
      value,
    };
    return available(value);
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
  readonly enableEvergreenAdapters?: boolean;
  readonly evergreenAdapters?: UpdaterOptions & ResolverOptions;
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
  readonly mcpReadinessTimeoutMs?: number;
  readonly initTimeoutMs?: number;
  /** Coordinator Durable Inbox debounce window in ms (default 500ms). */
  readonly inboxDebounceMs?: number;
  /** Wall-clock ReminderScheduler evaluation interval in ms (default 10,000ms). */
  readonly reminderPollIntervalMs?: number;
  readonly workerIdleSessionTtlMs?: number;
  readonly interactiveIdleSessionTtlMs?: number;
  readonly maxIdleSessions?: number;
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
  /** Phase 5: allow invoking the real `tailscale` CLI when `tailscaleRunner` is omitted (defaults to false under Vitest/test env). */
  readonly enableTailscale?: boolean;
  /** Phase 5: daemon version reported on `control.sock` status (default "0.6.2"). */
  readonly version?: string;
  readonly buildId?: string;
  /** Phase 5 test hook: invoked once `DaemonLifecycle` is created during startup. */
  readonly onDaemonLifecycleReady?: (lifecycle: DaemonLifecycle) => void;
  /** Phase 6: display name for host identity in QR pairing / mobile UI. */
  readonly hostName?: string;
  /** Phase 6: LAN port for `E2eeCompanionGateway` (default 43121; 0 for ephemeral in tests). */
  readonly e2eeLanPort?: number;
  /** Phase 6: fixed loopback port for `E2eeCompanionGateway` tunnel listener (default 43122; 0 for ephemeral in tests). */
  readonly e2eeTunnelPort?: number;
  /** Phase 6: injectable spawners and push fetch for deterministic tests. */
  readonly cloudflaredSpawner?: ChildProcessSpawner;
  readonly cloudflaredFetch?: CloudflaredReadinessFetchFn;
  readonly mdnsSpawner?: ChildProcessSpawner;
  readonly mdnsRegistrationTimeoutMs?: number;
  readonly caffeinateSpawner?: ChildProcessSpawner;
  readonly enableCaffeinate?: boolean;
  readonly pushRelayUrl?: string;
  readonly allowedPushRelayUrls?: readonly string[];
  readonly pushFetch?: PushFetchFn;
  /** Phase 7: root directory for verification sandboxes (MUST be physically outside `dataDir`). */
  readonly verifyRoot?: string;
  /** Phase 7 test hook: override OS sandbox availability detection. */
  readonly osSandboxAvailableOverride?: boolean;
  /** Phase 9 test hook: override Media CAS quota ceiling in bytes. */
  readonly mediaQuotaBytes?: number;
  /** Phase 9 test hook: override minimum free disk floor in bytes. */
  readonly mediaMinFreeDiskBytes?: number;
}

export interface AnyProjectsServerHandle {
  readonly epoch: string;
  readonly dataDir: string;
  readonly verifyRoot: string;
  readonly host: string;
  readonly port: number;
  readonly baseWsUrl: string;
  readonly wsUrl: string;
  readonly localWsToken: string;
  readonly controlSockPath: string | null;
  readonly mcpSockPath: string | null;
  readonly recoveryReport: StartupRecoveryReport;
  readonly mainDb: MainDb;
  readonly journalDb: JournalDb;
  readonly eventSink: EventSink;
  readonly gitCheckpoint: GitCheckpointService;
  readonly gitWorktree: GitWorktreeService;
  readonly gitHubPr: GitHubPrService;
  readonly verificationRunner: VerificationRunner;
  readonly mediaCasStore: MediaCasStore;
  readonly diffBlobRegistry: DiffBlobRegistry;
  readonly mediaTranscoder: MediaTranscoder;
  readonly commandQueue: CommandQueue;
  readonly inboxScheduler: InboxScheduler;
  readonly reminderScheduler: ReminderScheduler;
  readonly udsMcpServer: UdsMcpServer | null;
  readonly wsGateway: WsGateway;
  readonly sessionManager: SessionManager;
  readonly devicePairing: DevicePairingService;
  readonly tailscale: TailscaleService;
  readonly hostIdentity: HostIdentity;
  readonly e2eeGateway: E2eeCompanionGateway;
  readonly cloudflared: CloudflaredService;
  readonly mdns: MdnsAdvertiser;
  readonly caffeinate: CaffeinateService;
  readonly companionManager: CompanionTransportManager;
  readonly pushDispatcher: PushNotificationDispatcher;
  readonly notificationHub: DesktopNotificationHub;
  readonly daemonLifecycle: DaemonLifecycle;
  readonly controlSocketServer: ControlSocketServer;
  readonly subscriptionRunner: SubscriptionRunner;
  /** Runs docs/02 §1.4 Graceful Shutdown sequence cleanly and releases server.lock. */
  shutdown(reason?: string): Promise<void>;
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
  const dataDir = resolve(options.dataDir ?? join(homedir(), ".anyprojects"));
  const env = { ...process.env, ...options.env };
  const windows = process.platform === "win32";
  const linux = process.platform === "linux";
  let endpoints: Awaited<ReturnType<typeof prepareLinuxEndpoints>> | undefined;
  let controlSockPath: string | null = null;
  let mcpSockPath: string | null = null;
  if (linux || windows) {
    await ensurePrivateDir(dataDir, { allowTrustedSymlinkLeaf: true });
  } else {
    await mkdir(dataDir, { recursive: true });
    if (options.enableControlSocket !== false) {
      const uid = process.getuid?.();
      const paths = { dataDir, platform: process.platform, ...(uid !== undefined ? { uid } : {}) };
      const control = resolveDaemonSocketPath({ ...paths, fileName: CONTROL_SOCKET_FILE_NAME });
      const mcp = resolveDaemonSocketPath({ ...paths, fileName: MCP_SOCKET_FILE_NAME });
      await ensureSecureFallbackSocketDir(control);
      if (mcp.socketDir !== control.socketDir) await ensureSecureFallbackSocketDir(mcp);
      controlSockPath = control.socketPath;
      mcpSockPath = mcp.socketPath;
      validateUdsSocketPathLength(controlSockPath);
      validateUdsSocketPathLength(mcpSockPath);
    }
  }
  const canonicalDataDir = await realpath(dataDir);
  const test = process.env["VITEST"] !== undefined || process.env["NODE_ENV"] === "test";
  const binaryResolver =
    !test || options.evergreenAdapters
      ? new EngineBinaryResolver(canonicalDataDir, { env, ...options.evergreenAdapters })
      : undefined;
  let adapterUpdater: AdapterBinaryUpdater | undefined;
  let stopBinaryRefresh = false;
  const resolverOptions = binaryResolver ? { binaryResolver } : {};
  await resolveSandboxBackend(options.osSandboxAvailableOverride);
  const controlSecret = await loadOrCreateControlSecret(canonicalDataDir);
  const processScope = createHash("sha256").update(canonicalDataDir).digest("hex");
  const verifyRoot = resolve(options.verifyRoot ?? defaultVerifyRoot(processScope, env));
  assertVerificationRootOutsideDataDir(canonicalDataDir, verifyRoot);
  await ensurePrivateDir(verifyRoot);
  const { realVerifyRoot } = assertVerificationRootOutsideDataDir(canonicalDataDir, verifyRoot);
  const verifyScopeRoot = buildVerifyScopeRoot(realVerifyRoot, processScope);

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

  let privilegedCommands: PrivilegedCommandService | undefined;
  let engineLogin: EngineLoginService | undefined;
  const runtimeRefs: {
    fileLock: FileLockHandle | null;
    udsMcpServer: UdsMcpServer | null;
    commandQueue: CommandQueue | null;
    inboxScheduler: InboxScheduler | null;
    reminderScheduler: ReminderScheduler | null;
    wsGateway: WsGateway | null;
    sessionManager: SessionManager | null;
    diffBlobRegistry: DiffBlobRegistry | null;
    mediaTranscoder: MediaTranscoder | null;
    devicePairing: DevicePairingService | null;
    tailscale: TailscaleService | null;
    hostIdentity: HostIdentity | null;
    e2eeGateway: E2eeCompanionGateway | null;
    cloudflared: CloudflaredService | null;
    mdns: MdnsAdvertiser | null;
    caffeinate: CaffeinateService | null;
    companionManager: CompanionTransportManager | null;
    pushDispatcher: PushNotificationDispatcher | null;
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
    diffBlobRegistry: null,
    mediaTranscoder: null,
    devicePairing: null,
    tailscale: null,
    hostIdentity: null,
    e2eeGateway: null,
    cloudflared: null,
    mdns: null,
    caffeinate: null,
    companionManager: null,
    pushDispatcher: null,
    notificationHub: null,
    daemonLifecycle: null,
    controlSocketServer: null,
    subscriptionRunner: null,
    unwirePhase5: null,
  };
  let shutdownReason = "server";
  let shutdownImpl: (() => Promise<void>) | null = null;
  let pendingShutdownRequested = false;
  const startedAt = Date.now();
  let cachedTailscaleStatus: TailscaleStatus | null = null;

  const mediaCasStore = new MediaCasStore({
    dataDir,
    mainDb,
    ...(options.mediaQuotaBytes !== undefined ? { quotaBytes: options.mediaQuotaBytes } : {}),
    ...(options.mediaMinFreeDiskBytes !== undefined
      ? { minFreeDiskBytes: options.mediaMinFreeDiskBytes }
      : {}),
    onEvictArtifacts: async (artifactIds, reason, artifacts) => {
      const queue = runtimeRefs.commandQueue;
      if (!queue) {
        return;
      }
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
      const evictedAt = Date.now();
      for (const [projectId, ids] of idsByProject) {
        await queue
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
  const diffBlobRegistry = new DiffBlobRegistry({ dataDir });
  runtimeRefs.diffBlobRegistry = diffBlobRegistry;
  const verificationRunnerWithCas = new VerificationRunner({
    semaphores: gitCheckpoint.semaphores,
    checkpoints: gitCheckpoint,
    prs: gitHubPr,
    casStore: mediaCasStore,
  });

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
        if ((linux || windows) && options.enableControlSocket !== false) {
          endpoints = windows
            ? await prepareWindowsEndpoints(dataDir, epoch, acquired, processScope)
            : await prepareLinuxEndpoints(
                dataDir,
                epoch,
                acquired,
                env.XDG_RUNTIME_DIR,
                options.shimPath,
              );
          controlSockPath = endpoints.controlSocketPath;
          mcpSockPath = endpoints.mcpSocketPath;
        }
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
      cleanupVerificationSandboxes: () => cleanupStaleVerificationSandboxes(verifyScopeRoot),
      mediaCasStore,
      diffBlobRegistry,
      startListeners: async ({ safeMode, resumableOutbox }) => {
        const commandQueue = new CommandQueue({ mainDb, eventSink });
        await pruneStoppedPrWatches(commandQueue);
        let wsGatewayRef: WsGateway | null = null;
        let sessionManagerRef: SessionManager | null = null;
        const isEngineBusy = (engine: EngineId): boolean =>
          sessionManagerRef?.hasActiveTurnForEngine(engine) ?? false;
        const accounts = new EngineAccountService(canonicalDataDir, async (engine, accountId) => {
          await sessionManagerRef?.retireAccount(engine, accountId);
          mainDb.supersedeDeletedAccountSessions(engine, accountId);
        });
        for (const engine of ALL_ENGINE_IDS) await accounts.prepare(engine);
        const catalog = createModelCatalog(undefined, {
          accounts,
          isEngineBusy,
          ...resolverOptions,
        });
        const commandCatalog = createCommandCatalog();
        const localWsToken = await loadOrCreateLocalWsToken(dataDir);
        const antigravityMcp = new AntigravityMcpProfileService(
          dataDir,
          engineHome(binaryResolver?.env ?? env),
          (managed) => {
            engineAuth.changeAntigravityProfile(managed);
            engineUsageService.changeAntigravityProfile();
          },
        );
        const probeContext = binaryResolver
          ? {
              accounts,
              antigravityMcp,
              resolver: binaryResolver,
              stagger: spawnStagger,
              shimPath: options.shimPath,
              cwd: join(canonicalDataDir, "engine-probes"),
            }
          : undefined;
        if (probeContext) await ensurePrivateDir(probeContext.cwd);
        let binaries: EngineUsageSnapshot["binaries"];
        let refreshPending = false;
        let refreshing = false;
        const refreshBinaries = async () => {
          if (stopBinaryRefresh || !binaryResolver || !adapterUpdater) return;
          if (refreshing) {
            refreshPending = true;
            return;
          }
          refreshing = true;
          try {
            do {
              refreshPending = false;
              const updater = adapterUpdater;
              const inspected = await Promise.all(
                ALL_ENGINE_IDS.map(async (engine) => {
                  const info =
                    binaries?.[engine] && updater.getStatusSnapshot()[engine].updating
                      ? binaries[engine]
                      : await binaryResolver.inspectBinaryStatus(engine);
                  return [engine, info] as const;
                }),
              );
              if (stopBinaryRefresh) return;
              // 並行したプローブの完了待ちに開始した更新を古い進捗で上書きしない。
              const latest = updater.getStatusSnapshot();
              const next = {} as Record<EngineId, EngineBinaryStatus>;
              for (const [engine, info] of inspected) next[engine] = { ...info, ...latest[engine] };
              if (!refreshPending && !isDeepStrictEqual(next, binaries)) {
                binaries = next;
                broadcastUsage(engineUsageService.getSnapshot());
              }
            } while (refreshPending);
          } finally {
            refreshing = false;
          }
        };
        const authSnapshot = (usage: EngineUsageSnapshot): EngineUsageSnapshot => ({
          ...engineAuth.snapshot(usage),
          ...(binaries ? { binaries } : {}),
          ...(engineLogin
            ? {
                authActions: {
                  login: ALL_ENGINE_IDS.filter(supportsEngineLogin),
                  logout: ALL_ENGINE_IDS,
                },
              }
            : {}),
        });
        const broadcastUsage = (usage: EngineUsageSnapshot) => {
          wsGatewayRef?.broadcastSystemEvent({
            type: "EngineUsageUpdated",
            usage: authSnapshot(usage),
            at: Date.now(),
          });
        };
        const publishAuthChange = () => {
          broadcastUsage(engineUsageService.getSnapshot());
          void refreshBinaries();
        };
        const engineAuth: EngineAuthTracker = new EngineAuthTracker(
          binaryResolver?.env ?? env,
          (engine, signal) =>
            probeContext
              ? probeEngineAuth(engine, probeContext, signal)
              : Promise.resolve(undefined),
          publishAuthChange,
          antigravityMcp.managedForDisplay,
          accounts,
        );
        const engineUsageService = new EngineUsageService({
          mainDb,
          requestLiveQuota: (engine) =>
            sessionManagerRef?.requestLiveQuotaForEngine(engine) ?? Promise.resolve(null),
          isEngineBusy,
          ...(probeContext
            ? {
                probeQuota: (engine: EngineId) =>
                  probeResolvedQuota(engine, probeContext, () => isEngineBusy(engine)),
              }
            : {}),
          onUpdated: broadcastUsage,
        });
        if (binaryResolver && (options.enableEvergreenAdapters ?? !test)) {
          adapterUpdater = new AdapterBinaryUpdater(binaryResolver, {
            ...options.evergreenAdapters,
            isEngineBusy: (engine) => sessionManagerRef?.isBinarySwapBusy(engine) ?? false,
            prepareEngineForBinarySwap: async (engine) =>
              sessionManagerRef?.disposeIdleSessionsForEngine(engine),
            tryBeginBinarySwap: (engine) => sessionManagerRef?.tryBeginBinarySwap(engine),
            onStatusChanged: () => {
              if (stopBinaryRefresh) return;
              const status = adapterUpdater?.getStatusSnapshot();
              if (!status || !binaries) return;
              const next = { ...binaries };
              let completed = false;
              for (const engine of ALL_ENGINE_IDS) {
                if (
                  binaries[engine].updating &&
                  !status[engine].updating &&
                  !status[engine].pendingIdle
                )
                  completed = true;
                next[engine] = { ...next[engine], ...status[engine] };
              }
              if (isDeepStrictEqual(next, binaries)) return;
              binaries = next;
              broadcastUsage(engineUsageService.getSnapshot());
              if (completed) void refreshBinaries();
            },
            onBinaryUpdated: (engine) => {
              if (stopBinaryRefresh) return;
              catalog.invalidate(engine);
              engineAuth.refresh(engine, true);
              void engineUsageService.refresh({ engine, force: true, allowSubprocessProbe: true });
            },
          });
          // 自動更新を無効にしていても、検証待ちの世代は初回プローブより先に確認する。
          await adapterUpdater.recoverHostUpdates();
          // 初回の非同期プローブ中にも、同期の購読応答と進行通知には全社の状態を含める。
          const initial = {} as Record<EngineId, EngineBinaryStatus>;
          for (const engine of ALL_ENGINE_IDS) {
            initial[engine] = {
              version: null,
              source: "unresolved",
              selfUpdateSupported: false,
              selfUpdateBlockedReason: null,
              ...adapterUpdater.getStatusSnapshot()[engine],
            };
          }
          binaries = initial;
          void refreshBinaries();
        }
        const accountFor = (engine: EngineId, projectId?: string) =>
          accounts.effectiveId(
            engine,
            projectId && projectId !== CHAT_SCOPE
              ? commandQueue.getState().projects[projectId]?.engineAccountOverrides?.[engine]
              : undefined,
          );
        const runIsolated = (
          job: Parameters<typeof runGuide>[1] & { readonly projectId?: string },
        ) =>
          sessionManager.withIsolatedEngine("claude", job.signal, async () => {
            // GuideJob の attemptId は、トリアージではターン ID、ガイドでは生成中の試行 ID。
            const state = commandQueue.getState();
            const turn = job.triage ? state.turns[job.attemptId] : undefined;
            const projectId =
              job.projectId ??
              (job.triage
                ? turn && state.threads[turn.threadId]?.projectId
                : mainDb.reader
                    .prepare(
                      "SELECT project_id FROM pr_review_guides WHERE attempt_id=? AND attempt_status='generating'",
                    )
                    .pluck()
                    .get(job.attemptId));
            const accountId = accountFor(
              "claude",
              typeof projectId === "string" ? projectId : undefined,
            );
            await accounts.prepare("claude", accountId);
            job.signal.throwIfAborted();
            return runGuide(
              {
                resolver: binaryResolver ?? new EngineBinaryResolver(canonicalDataDir, { env }),
                db: mainDb,
                scope: processScope,
                env: accounts.resolveProfile("claude", binaryResolver?.env ?? env, accountId).env,
                ...(options.shimPath ? { shimPath: options.shimPath } : {}),
              },
              job,
            );
          });
        const reviewGuides = new ReviewGuideService({
          store: new ReviewGuideStore(mainDb),
          pool: gitCheckpoint.semaphores,
          state: () => commandQueue.getState(),
          changed: (t) => wsGatewayRef?.broadcastReviewGuide(t),
          generate: runIsolated,
        });

        const wsGateway = new WsGateway({
          antigravityMcp,
          reviewGuides,
          dataDir,
          ...(adapterUpdater
            ? {
                requestEngineBinaryUpdate: (engine?: EngineId) => {
                  void adapterUpdater?.checkForUpdates(engine ? { engine } : {});
                },
              }
            : {}),
          getEngineUsageSnapshot: () => authSnapshot(engineUsageService.getSnapshot()),
          refreshEngineUsage: async ({ force, engine, allowSubprocessProbe }) => {
            const usage = engineUsageService.refresh({
              force: force === true,
              ...(engine ? { engine } : {}),
              allowSubprocessProbe,
            });
            if (allowSubprocessProbe && probeContext) {
              if (force) void refreshBinaries();
              engineAuth.refresh(engine, force === true);
            }
            return authSnapshot(await usage);
          },
          getModelCatalog: async (engine, threadId, forceRefresh) => {
            if (!safeMode.active) adapterUpdater?.triggerIfStale(30 * 60_000);
            const lease = await binaryResolver?.resolveForSession(engine);
            const generation = accounts.generation(engine);
            const resolveAccount = () =>
              accountFor(
                engine,
                threadId ? commandQueue.getState().threads[threadId]?.projectId : undefined,
              );
            const accountId = resolveAccount();
            let base: ModelCatalog;
            try {
              base = await catalog(engine, lease, forceRefresh, accountId);
            } finally {
              lease?.release();
            }
            if (generation !== accounts.generation(engine) || accountId !== resolveAccount())
              return {};
            const ownLive = threadId
              ? sessionManager.getSessionModelOptions(threadId, lease?.generationKey, accountId)
              : undefined;
            if (ownLive?.engine === engine) {
              return withSessionModels(base, ownLive);
            }
            if ((base[engine]?.models.length ?? 0) === 0 && isEngineBusy(engine)) {
              const fallbackLive = sessionManager.getAnySessionModelOptionsForEngine(
                engine,
                lease?.generationKey,
                accountId,
              );
              if (fallbackLive?.engine === engine) {
                return withSessionModels(base, {
                  engine: fallbackLive.engine,
                  models: fallbackLive.models,
                  efforts: undefined,
                  currentModel: null,
                });
              }
            }
            return base;
          },
          getCommandCatalog: async (engine, projectId, threadId) => {
            const repoRoots: string[] = [];
            const seenRoots = new Set<string>();
            const pushRoot = (path: string | undefined) => {
              if (!path || seenRoots.has(path)) return;
              seenRoots.add(path);
              repoRoots.push(path);
            };
            if (projectId !== CHAT_SCOPE) {
              const state = commandQueue.getState();
              if (threadId) {
                const worktree = mainDb.getThreadWorktree(threadId);
                const thread = state.threads[threadId];
                const threadRepoRoot = thread
                  ? commandQueue.getRepositoryForThread(thread, state)?.rootPath
                  : undefined;
                pushRoot(worktree?.worktreePath ?? threadRepoRoot);
              } else {
                const projectRepos = Object.values(state.repositories)
                  .filter((repo) => repo.kind !== "folder" && repo.projectId === projectId)
                  .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
                for (const repo of projectRepos) {
                  pushRoot(repo.rootPath);
                }
              }
            }
            const base = await commandCatalog(engine, repoRoots);
            const live = threadId
              ? sessionManager.getSessionAvailableCommands(threadId)
              : undefined;
            return live?.engine === engine ? withSessionCommands(base, live) : base;
          },
          epoch,
          mainDb,
          commandQueue,
          host,
          port: requestedPort,
          safeMode,
          localWsToken,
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
        wsGatewayRef = wsGateway;

        const inboxScheduler = new InboxScheduler({
          triage: runIsolated,
          commentCoalesceMs: 90000,
          failureCoalesceMs: 120000,
          isSafeMode: () => safeMode.active,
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
        const isTestProcess =
          Boolean(process.env["VITEST"]) ||
          process.env["NODE_ENV"] === "test" ||
          options.env?.["NODE_ENV"] === "test";
        const tailscaleCliEnabled =
          options.enableTailscale ?? (options.tailscaleRunner !== undefined || !isTestProcess);
        const disabledTailscaleRunner: CommandRunner = async () => ({
          stdout: "",
          stderr: "tailscale CLI disabled in test environment",
          exitCode: 127,
          executionError: true,
        });
        const tailscale = new TailscaleService(
          options.tailscaleRunner !== undefined
            ? { runner: options.tailscaleRunner }
            : tailscaleCliEnabled
              ? {}
              : { runner: disabledTailscaleRunner },
        );
        const hostIdentity = await loadOrCreateHostIdentity(dataDir);
        const cloudflared = new CloudflaredService({
          ...(options.cloudflaredSpawner !== undefined
            ? { spawner: options.cloudflaredSpawner }
            : {}),
          ...(options.cloudflaredFetch !== undefined ? { fetchFn: options.cloudflaredFetch } : {}),
        });
        const mdns = new MdnsAdvertiser({
          ...(options.mdnsSpawner !== undefined ? { spawner: options.mdnsSpawner } : {}),
          ...(options.mdnsRegistrationTimeoutMs !== undefined
            ? { registrationTimeoutMs: options.mdnsRegistrationTimeoutMs }
            : {}),
        });
        const caffeinateEnabled =
          options.enableCaffeinate ?? options.caffeinateSpawner !== undefined;
        const caffeinate = new CaffeinateService({
          platform: caffeinateEnabled ? process.platform : "linux",
          ...(options.caffeinateSpawner !== undefined
            ? { spawner: options.caffeinateSpawner }
            : {}),
        });

        let companionManagerRef: CompanionTransportManager | null = null;
        const e2eeGateway = new E2eeCompanionGateway({
          hostIdentity,
          getHostName: () => companionManagerRef?.getHostName() ?? "AnyProjects Mac",
          getActiveRoutes: () => companionManagerRef?.getActiveRoutes() ?? [],
          devicePairing,
          attachClient: (ws, authContext) =>
            wsGateway.attachExternalAuthenticatedClient(ws, authContext),
          onDevicePaired: (device, consumedTicketId) => {
            wsGateway.broadcastSystemEvent({
              type: "DeviceTokenIssued",
              device,
              consumedTicketId,
              at: Date.now(),
            });
          },
          ...(options.e2eeLanPort !== undefined ? { defaultLanPort: options.e2eeLanPort } : {}),
          ...(options.e2eeTunnelPort !== undefined ? { tunnelPort: options.e2eeTunnelPort } : {}),
        });

        const notificationHub = new DesktopNotificationHub();
        const companionManager = new CompanionTransportManager({
          mainDb,
          hostIdentity,
          ...(options.hostName !== undefined ? { hostName: options.hostName } : {}),
          e2eeGateway,
          cloudflared,
          mdns,
          tailscale,
          caffeinate,
          getCachedTailscaleStatus: () => cachedTailscaleStatus,
          setCachedTailscaleStatus: (status) => {
            cachedTailscaleStatus = status;
          },
          getActiveTurnCount: () => commandQueue.getActiveTurnCount(),
          ...(options.e2eeLanPort !== undefined ? { lanPort: options.e2eeLanPort } : {}),
          ...(options.e2eeTunnelPort !== undefined ? { tunnelPort: options.e2eeTunnelPort } : {}),
          onStatusUpdated: (status) => {
            wsGateway.broadcastSystemEvent({
              type: "CompanionTransportStatusUpdated",
              status,
              at: Date.now(),
            });
          },
          onRoutesUpdated: (routes) => {
            wsGateway.broadcastSystemEvent({
              type: "CompanionRoutesUpdated",
              hostId: hostIdentity.hostId,
              routes,
              at: Date.now(),
            });
          },
        });
        companionManagerRef = companionManager;

        const effectivePushRelayUrl =
          options.pushRelayUrl ??
          options.env?.["ANYPROJECTS_PUSH_RELAY_URL"] ??
          process.env["ANYPROJECTS_PUSH_RELAY_URL"];

        const pushDispatcher = new PushNotificationDispatcher({
          hostId: hostIdentity.hostId,
          notificationHub,
          listActiveSubscriptions: (nowMs) => mainDb.listActivePushSubscriptions(nowMs),
          getActiveSubscription: (deviceId, pushToken, nowMs) =>
            mainDb.getActivePushSubscription(deviceId, pushToken, nowMs),
          deleteSubscription: (deviceId, pushToken, expectedRelayUrl, expectedUpdatedAt) => {
            mainDb.deletePushSubscription(deviceId, pushToken, expectedRelayUrl, expectedUpdatedAt);
          },
          isDeviceForeground: (deviceId) => wsGateway.isDeviceForeground(deviceId),
          getActiveRoutes: () => companionManager.getActiveRoutes(),
          maxConcurrency: 4,
          ...(effectivePushRelayUrl !== undefined ? { relayUrl: effectivePushRelayUrl } : {}),
          ...(options.allowedPushRelayUrls !== undefined
            ? { allowedRelayUrls: options.allowedPushRelayUrls }
            : {}),
          ...(options.pushFetch !== undefined ? { fetchFn: options.pushFetch } : {}),
        });
        // 復旧と終了管理は全環境で行い、対応 OS のみ MCP と WS に公開する。
        privilegedCommands = new PrivilegedCommandService({
          notify: (owner, session) => wsGateway.notifyPrivileged(owner, session),
          queue: commandQueue,
          isSafeMode: () => safeMode.active,
          db: mainDb,
          dataDir,
          hostId: hostIdentity.hostId,
        });
        const daemonLifecycle: DaemonLifecycle = new DaemonLifecycle({
          privilegedCommands,
          reviewGuides,
          commandQueue,
          notifications: notificationHub,
          ...(options.buildId ? { buildId: options.buildId } : {}),
          version: options.version ?? "0.6.2",
          startedAt,
          getWsPort: () => wsGateway.port,
          isSafeMode: () => safeMode.active,
          interruptActiveTurns: (reason): Promise<number> =>
            sessionManager.interruptAllActiveTurns(reason),
          onDrainChange: (status, event, reason) =>
            logLifecycle(dataDir, epoch, status, event, `control.sock: ${reason}`),
          onShutdownRequested: (force) => {
            shutdownReason =
              `control.sock: ${force ? "force shutdown" : "shutdown"} ${daemonLifecycle.getStatus().drainReason ?? ""}`.trimEnd();
            if (shutdownImpl) {
              void shutdownImpl().catch(() => undefined);
            } else {
              pendingShutdownRequested = true;
            }
          },
        });
        const controlSocketServer: ControlSocketServer = new ControlSocketServer({
          secret: controlSecret,
          controller: daemonLifecycle,
          notifications: notificationHub,
        });
        options.onDaemonLifecycleReady?.(daemonLifecycle);

        const subscriptionCallbacks = buildSubscriptionRunnerCallbacks(commandQueue);
        const ghRunner = options.subscriptionGhRunner ?? options.prRunner;
        const subscriptionRunner = new SubscriptionRunner({
          getProjectStateDigest: async (projectId) => {
            const state = commandQueue.getState();
            const heads = await Promise.all(
              Object.values(state.repositories)
                .filter((r) => r.projectId === projectId && r.kind !== "folder")
                .map(async (r) => [
                  r.id,
                  await promisify(execFile)("git", ["rev-parse", "HEAD"], {
                    cwd: r.rootPath,
                    timeout: 5000,
                  }).then(
                    (v) => v.stdout.trim(),
                    () => "unavailable",
                  ),
                ]),
            );
            const rows = <T extends { projectId: string | null; id: string; status: string }>(
              map: Readonly<Record<string, T>>,
            ) =>
              Object.values(map)
                .filter((t) => t.projectId === projectId)
                .map((t) => [t.id, t.status])
                .sort();
            return createHash("sha256")
              .update(
                JSON.stringify([
                  heads.sort(),
                  rows(state.threads),
                  rows(state.tasks),
                  rows(state.verificationRuns),
                  rows(state.decisions),
                  state.sharedContextByProject[projectId],
                ]),
              )
              .digest("hex");
          },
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

        const mediaTranscoder = new MediaTranscoder({
          dataDir,
          casStore: mediaCasStore,
          ...(options.shimPath !== undefined ? { shimPath: options.shimPath } : {}),
          ...(options.env !== undefined ? { hostEnv: options.env } : {}),
          ...(options.osSandboxAvailableOverride !== undefined
            ? { osSandboxAvailableOverride: options.osSandboxAvailableOverride }
            : {}),
        });
        const mediaBackend = createMediaGatewayBackend({
          dataDir,
          mainDb,
          casStore: mediaCasStore,
          transcoder: mediaTranscoder,
          diffBlobRegistry,
          getState: () => commandQueue.getState(),
        });

        const installedEngines =
          options.installedEngines ?? createCachedInstalledEnginesDetector(options, binaryResolver);
        const advertisedModels = () => catalog.getCachedAdvertisedModels();
        commandQueue.setRoutingAvailabilityProvider(() => ({
          installedEngines: installedEngines(),
          advertisedModels: advertisedModels(),
        }));

        let udsMcpServer: UdsMcpServer | null = null;
        if (mcpSockPath !== null) {
          udsMcpServer = new UdsMcpServer({
            sockPath: mcpSockPath,
            mainDb,
            commandQueue,
            gitWorktree,
            mediaCasStore,
            canSpawnWorker: () => daemonLifecycle.canAcceptNewTurns(),
            installedEngines,
            advertisedModels,
            modelCatalog: () => catalog.getCachedCatalog(),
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

        if (privilegedCommands.supported) {
          udsMcpServer?.setPrivilegedCommandService(privilegedCommands);
          wsGateway.setPrivilegedCommandService(privilegedCommands);
        }
        const sessionManager: SessionManager = new SessionManager({
          antigravityMcp,
          ...resolverOptions,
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
          accounts,
          engineUsageService,
          engineAuth,
          onTurnSettled: () => {
            adapterUpdater?.notifyEngineIdle("antigravity");
            adapterUpdater?.notifyEngineIdle("grok");
          },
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
          ...(options.mcpReadinessTimeoutMs !== undefined
            ? { mcpReadinessTimeoutMs: options.mcpReadinessTimeoutMs }
            : {}),
          ...(options.promptTimeoutMs !== undefined
            ? { promptTimeoutMs: options.promptTimeoutMs }
            : {}),
          ...(options.initTimeoutMs !== undefined ? { initTimeoutMs: options.initTimeoutMs } : {}),
          ...(options.workerIdleSessionTtlMs !== undefined
            ? { workerIdleSessionTtlMs: options.workerIdleSessionTtlMs }
            : {}),
          ...(options.interactiveIdleSessionTtlMs !== undefined
            ? { interactiveIdleSessionTtlMs: options.interactiveIdleSessionTtlMs }
            : {}),
          ...(options.maxIdleSessions !== undefined
            ? { maxIdleSessions: options.maxIdleSessions }
            : {}),
          ...(options.coordinatorTurnBudgetMs !== undefined
            ? { coordinatorTurnBudgetMs: options.coordinatorTurnBudgetMs }
            : {}),
          ...(options.enableWorkerFinishNudge !== undefined
            ? { enableWorkerFinishNudge: options.enableWorkerFinishNudge }
            : {}),
          verificationRunner: verificationRunnerWithCas,
          verifyRoot: realVerifyRoot,
          processScope,
          mediaCasStore,
          diffBlobRegistry,
          mediaTranscoder,
          getDaemonPorts: () =>
            [
              wsGateway.port,
              e2eeGateway.getLanPort(),
              e2eeGateway.getTunnelPort(),
              ...wsGateway.getActivePreviewPorts(),
            ].filter((p): p is number => typeof p === "number" && Number.isInteger(p) && p > 0),
          getBlockedSocketPaths: () =>
            [controlSockPath, mcpSockPath].filter(
              (p): p is string => typeof p === "string" && p.length > 0,
            ),
          ...(options.osSandboxAvailableOverride !== undefined
            ? { osSandboxAvailableOverride: options.osSandboxAvailableOverride }
            : {}),
        });
        sessionManagerRef = sessionManager;
        if (probeContext) {
          engineLogin = new EngineLoginService({
            ...probeContext,
            hostId: hostIdentity.hostId,
            hostName: options.hostName ?? hostname(),
            processScope,
            db: mainDb,
            tracker: engineAuth,
            beforeSwitch(engine) {
              mainDb.supersedeUnpinnedEngineSessions(engine);
              engineAuth.remember(engine);
            },
            accountsUpdated(engine, switched) {
              if (switched) {
                catalog.invalidate(engine);
                engineAuth.changeAccount(engine);
                engineUsageService.changeAccount(engine);
              } else publishAuthChange();
            },
            busy: (engine) => sessionManager.isEngineAuthBusy(engine),
            beginChange: (engine) => {
              const release = sessionManager.tryBeginAuthChange(engine);
              if (!release) return;
              return () => {
                release();
                adapterUpdater?.notifyEngineIdle(engine);
              };
            },
            running: () => daemonLifecycle.getPhase() === "running",
            recycle: (engine) => sessionManager.recycleIdleSessions(engine),
            notify: (owner, view) => wsGateway.notifyEngineLogin(owner, view),
          });
          wsGateway.setEngineLogin(engineLogin);
          daemonLifecycle.onStatusChanged((status) => {
            if (status.phase !== "running") engineLogin?.drain();
          });
        }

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

        wsGateway.bindFolderLocks(sessionManager.folderWriters);
        wsGateway.setThreadDiffHandler((threadId, scope) =>
          sessionManager.getThreadDiff(threadId, scope),
        );
        wsGateway.setCreatePullRequestHandler((commandId, payload, decisionResolution) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.createPullRequest(commandId, payload, decisionResolution),
          ),
        );
        wsGateway.setCoordinatorPromptHandler((commandId, payload, handoff) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            inboxScheduler.handleCoordinatorUserPrompt(commandId, payload, handoff),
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
        wsGateway.setUpdateRepositoryVerificationSpecHandler((commandId, payload) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            commandQueue.enqueueClientCommand(commandId, payload),
          ),
        );
        wsGateway.setRunVerificationHandler((commandId, payload) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.runManualVerification(commandId, payload),
          ),
        );
        wsGateway.setAdoptWorktreeHandler((commandId, payload, decision) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.adoptWorktreeFromDecision(commandId, payload, decision),
          ),
        );
        wsGateway.setResolveElicitationHandler((commandId, payload, authContext) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.resolveElicitationFromClient(commandId, payload, authContext),
          ),
        );
        wsGateway.setSyncAndRepairDecisionHandler((commandId, payload, decision) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.syncAndRepairFromDecision(commandId, payload, decision),
          ),
        );
        wsGateway.setRerunDecisionHandler((commandId, payload, decision) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.rerunVerificationFromDecision(commandId, payload, decision),
          ),
        );
        wsGateway.setCreateIntegrationTrainPullRequestHandler((commandId, payload, decision) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.createIntegrationTrainPullRequestFromDecision(
              commandId,
              payload,
              decision,
            ),
          ),
        );
        wsGateway.setCreateLinkedPullRequestsHandler((commandId, payload, decision) =>
          commandQueue.withProjectOperation(payload.projectId, () =>
            sessionManager.createLinkedPullRequestsFromDecision(commandId, payload, decision),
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
          hostIdentity,
          companionManager,
          mediaBackend,
          ...(effectivePushRelayUrl !== undefined ? { pushRelayUrl: effectivePushRelayUrl } : {}),
          ...(options.allowedPushRelayUrls !== undefined
            ? { allowedPushRelayUrls: options.allowedPushRelayUrls }
            : {}),
        });

        runtimeRefs.commandQueue = commandQueue;
        runtimeRefs.inboxScheduler = inboxScheduler;
        runtimeRefs.reminderScheduler = reminderScheduler;
        runtimeRefs.udsMcpServer = udsMcpServer;
        runtimeRefs.wsGateway = wsGateway;
        runtimeRefs.sessionManager = sessionManager;
        runtimeRefs.diffBlobRegistry = diffBlobRegistry;
        runtimeRefs.mediaTranscoder = mediaTranscoder;
        runtimeRefs.devicePairing = devicePairing;
        runtimeRefs.tailscale = tailscale;
        runtimeRefs.hostIdentity = hostIdentity;
        runtimeRefs.e2eeGateway = e2eeGateway;
        runtimeRefs.cloudflared = cloudflared;
        runtimeRefs.mdns = mdns;
        runtimeRefs.caffeinate = caffeinate;
        runtimeRefs.companionManager = companionManager;
        runtimeRefs.pushDispatcher = pushDispatcher;
        runtimeRefs.notificationHub = notificationHub;
        runtimeRefs.daemonLifecycle = daemonLifecycle;
        runtimeRefs.controlSocketServer = controlSocketServer;
        runtimeRefs.subscriptionRunner = subscriptionRunner;
        runtimeRefs.unwirePhase5 = unwirePhase5;

        await wsGateway.start();
        await companionManager.initialize();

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
        } else if (tailscaleCliEnabled) {
          void refreshTailscale().catch(() => undefined);
        }

        // Restore persisted worker queue / untrusted-approval waits only after listeners have bound cleanly
        sessionManager.restorePendingWorkerLaunches({ promoteQueued: !safeMode.active });
        if (!safeMode.active && resumableOutbox.length > 0) {
          sessionManager.resumePendingOutboxEffects(resumableOutbox);
        }

        // 移行で停止が解除された場合も、新しい通知を待たずに未配信分を再評価する。
        if (!safeMode.active) {
          const pending = mainDb.listPendingV21Wakeups();
          inboxScheduler.resumeMigratedInboxes(pending);
          inboxScheduler.resumePendingIntakeInboxes();
          eventSink.trackEvaluatedV21Wakeups(pending);
        }

        // Start wall-clock reminder evaluation and subscription runner immediately on boot
        inboxScheduler.resumeSubscriptionWindows();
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
    const finalDiffBlobRegistry = runtimeRefs.diffBlobRegistry;
    const finalMediaTranscoder = runtimeRefs.mediaTranscoder;
    const finalDevicePairing = runtimeRefs.devicePairing;
    const finalTailscale = runtimeRefs.tailscale;
    const finalHostIdentity = runtimeRefs.hostIdentity;
    const finalE2eeGateway = runtimeRefs.e2eeGateway;
    const finalCloudflared = runtimeRefs.cloudflared;
    const finalMdns = runtimeRefs.mdns;
    const finalCaffeinate = runtimeRefs.caffeinate;
    const finalCompanionManager = runtimeRefs.companionManager;
    const finalPushDispatcher = runtimeRefs.pushDispatcher;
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
      !finalDiffBlobRegistry ||
      !finalMediaTranscoder ||
      !finalDevicePairing ||
      !finalTailscale ||
      !finalHostIdentity ||
      !finalE2eeGateway ||
      !finalCloudflared ||
      !finalMdns ||
      !finalCaffeinate ||
      !finalCompanionManager ||
      !finalPushDispatcher ||
      !finalNotificationHub ||
      !finalDaemonLifecycle ||
      !finalControlSocketServer ||
      !finalSubscriptionRunner
    ) {
      throw new Error("Server listeners failed to initialize");
    }

    let stopPromise: Promise<void> | undefined;

    const cleanupSocketsAndLock = async (crash: boolean): Promise<void> => {
      // Keep the Node event loop ref'd while waiting on unref'd native lock/shim teardown promises
      const keepAlive = setInterval(() => {}, 60_000);
      try {
        runtimeRefs.unwirePhase5?.();
        runtimeRefs.unwirePhase5 = null;
        finalPushDispatcher.close();
        await finalCompanionManager.close();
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
        if (
          controlSockPath &&
          !isWindowsNamedPipePath(controlSockPath) &&
          existsSync(controlSockPath)
        ) {
          await rm(controlSockPath, { force: true });
        }
        if (mcpSockPath && !isWindowsNamedPipePath(mcpSockPath) && existsSync(mcpSockPath)) {
          await rm(mcpSockPath, { force: true });
        }
        await finalWs.close();
        journalDb.close();
        mainDb.close();
        if (runtimeRefs.fileLock) {
          const lock = runtimeRefs.fileLock;
          runtimeRefs.fileLock = null;
          try {
            await endpoints?.cleanup(crash);
          } finally {
            await lock.release();
          }
        }
      } finally {
        clearInterval(keepAlive);
      }
    };

    const stop = async (mode: "shutdown" | "crash"): Promise<void> => {
      if (mode === "shutdown") finalDaemonLifecycle.markShuttingDown();
      await Promise.all([
        finalDaemonLifecycle.interruptReviewGuides(),
        engineLogin?.shutdown(),
        privilegedCommands?.shutdown(mode === "crash"),
      ]);
      stopBinaryRefresh = true;
      await adapterUpdater?.shutdown();
      await finalSubscriptionRunner.stop();
      finalReminderScheduler.close();
      finalInboxScheduler.close();
      await finalInboxScheduler.settleTriage();
      if (mode === "shutdown") {
        await finalSessionManager.gracefulShutdown();
        await writeFile(cleanShutdownFlagPath, `${Date.now()}\n`, "utf8");
      } else {
        await finalSessionManager.abortAllSessionsForTest();
      }
      await cleanupSocketsAndLock(mode === "crash");
    };

    // 制御ソケットと呼び出し元からの同時終了では、後続の要求もロック解放まで待つ。
    const shutdown = (reason = shutdownReason): Promise<void> => {
      if (!stopPromise) {
        const status = finalDaemonLifecycle.getStatus();
        logLifecycle(dataDir, epoch, status, "daemon_shutdown", reason, "started");
        stopPromise = stop("shutdown").then(() =>
          logLifecycle(dataDir, epoch, status, "daemon_shutdown", reason, "completed"),
        );
      }
      return stopPromise;
    };
    shutdownImpl = shutdown;
    if (pendingShutdownRequested) {
      await shutdown();
    } else if (controlSockPath !== null) {
      await finalControlSocketServer.listen(controlSockPath);
      await endpoints?.publish();
    }

    if (!stopPromise) {
      logLifecycle(dataDir, epoch, finalDaemonLifecycle.getStatus(), "daemon_started", "startup");
      if (!recoveryReport.safeMode.active) {
        finalSessionManager.sweepArchivedWorkerWorkspaces();
        adapterUpdater?.start();
      } else void adapterUpdater?.loadVerifiedDates();
    }
    const simulateCrashForTest = (): Promise<void> => {
      stopPromise ??= stop("crash");
      return stopPromise;
    };

    return {
      epoch,
      dataDir,
      verifyRoot: realVerifyRoot,
      host,
      port: finalWs.port,
      baseWsUrl: finalWs.baseWsUrl,
      wsUrl: finalWs.wsUrl,
      localWsToken: finalWs.localWsToken,
      controlSockPath,
      mcpSockPath,
      recoveryReport,
      mainDb,
      journalDb,
      eventSink,
      gitCheckpoint,
      gitWorktree,
      gitHubPr,
      verificationRunner: verificationRunnerWithCas,
      mediaCasStore,
      diffBlobRegistry: finalDiffBlobRegistry,
      mediaTranscoder: finalMediaTranscoder,
      commandQueue: finalQueue,
      inboxScheduler: finalInboxScheduler,
      reminderScheduler: finalReminderScheduler,
      udsMcpServer: runtimeRefs.udsMcpServer,
      wsGateway: finalWs,
      sessionManager: finalSessionManager,
      devicePairing: finalDevicePairing,
      tailscale: finalTailscale,
      hostIdentity: finalHostIdentity,
      e2eeGateway: finalE2eeGateway,
      cloudflared: finalCloudflared,
      mdns: finalMdns,
      caffeinate: finalCaffeinate,
      companionManager: finalCompanionManager,
      pushDispatcher: finalPushDispatcher,
      notificationHub: finalNotificationHub,
      daemonLifecycle: finalDaemonLifecycle,
      controlSocketServer: finalControlSocketServer,
      subscriptionRunner: finalSubscriptionRunner,
      shutdown,
      simulateCrashForTest,
    };
  } catch (err) {
    runtimeRefs.daemonLifecycle?.markShuttingDown();
    await runtimeRefs.daemonLifecycle?.interruptReviewGuides();
    stopBinaryRefresh = true;
    await adapterUpdater?.shutdown();
    runtimeRefs.unwirePhase5?.();
    runtimeRefs.pushDispatcher?.close();
    await runtimeRefs.companionManager?.close().catch(() => undefined);
    runtimeRefs.daemonLifecycle?.markShuttingDown();
    await runtimeRefs.subscriptionRunner?.stop().catch(() => undefined);
    runtimeRefs.reminderScheduler?.close();
    runtimeRefs.inboxScheduler?.close();
    await privilegedCommands?.shutdown().catch(() => undefined);
    await engineLogin?.shutdown().catch(() => undefined);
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
    await runtimeRefs.mediaTranscoder?.close().catch(() => undefined);
    await runtimeRefs.diffBlobRegistry?.close().catch(() => undefined);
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
      await endpoints?.cleanup().catch(() => undefined);
      await runtimeRefs.fileLock.release().catch(() => undefined);
    }
    throw err;
  } finally {
    clearInterval(startupKeepAlive);
  }
}
