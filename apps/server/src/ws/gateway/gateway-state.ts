import type { AttachmentStore } from "../../attachments.js";
import type { MainDb } from "../../db/main-db.js";
import type { ReviewGuideService } from "../../review-guide/service.js";
import type { AntigravityMcpProfileService } from "../../runtime/antigravity-mcp-profile.js";
import type { CommandQueue, ExecutedCommandResult } from "../../runtime/command-queue.js";
import type { EngineLoginService } from "../../runtime/engine-login.js";
import type { PrivilegedCommandService } from "../../runtime/privileged-command.js";
import type { FolderTurnLocks } from "../../runtime/session-manager.js";
import { AvatarStore } from "../../space/avatar-store.js";
import { generateEphemeralLocalWsToken, isValidLocalWsToken } from "../local-token.js";
import { type MediaGatewayBackend, MediaTicketSigner } from "../media-ticket.js";
import {
  pickNativeDirectories as defaultPickNativeDirectories,
  type NativeDirectoryPicker,
} from "../native-directory-picker.js";
import type { RemoteAuthenticator } from "../remote-auth.js";
import { SharedFileStore } from "../shared-file-store.js";
import type {
  ActiveHttpMediaStream,
  ClientSubscriptionState,
  DeltaHistoryEntry,
  LiveStreamEntry,
  SnapshotBroadcastCache,
} from "./client-state.js";
import {
  dirname,
  type HttpServer,
  resolve,
  type WebSocket,
  type WebSocketServer,
} from "./platform.js";
import {
  type ClientCommandPayload,
  type ClientFrame,
  type McpReadiness,
  MEDIA_TICKET_TTL_MS,
  type RemoteScope,
  type SafeModeState,
  type ServerFrame,
} from "./protocol.js";
import type {
  AdoptArenaWinnerHandler,
  AdoptWorktreeDecisionHandler,
  CommandAdmissionGuard,
  CoordinatorPromptHandler,
  CreatePullRequestHandler,
  DiscardArenaHandler,
  ResolveElicitationHandler,
  RunVerificationHandler,
  SnapshotExtrasProvider,
  StartArenaHandler,
  SubscriptionPollHandler,
  SyncAndRepairDecisionHandler,
  SystemCommandHandler,
  ThreadDiffHandler,
  UpdateRepositoryVerificationSpecHandler,
  WsGatewayOptions,
} from "./types.js";

const DEFAULT_FLUSH_INTERVAL_MS = 16;
const DEFAULT_HIGH_WATER_MARK_BYTES = 64 * 1024;
const DEFAULT_MAX_SOCKET_BUFFERED_BYTES = 8 * 1024 * 1024;
const DEFAULT_BACKPRESSURE_STALL_GRACE_MS = 15_000;
const DEFAULT_EXTREME_BUFFERED_MULTIPLIER = 8;
const DEFAULT_AUTH_SWEEP_INTERVAL_MS = 15_000;
const DEFAULT_REMOTE_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_MEDIA_STREAM_IDLE_TIMEOUT_MS = 60_000;

// コールバックの呼び出し元と、配信中に必要な公開操作だけを参照する。
interface GatewayOwner {
  readonly port: number;
  disconnectDevice(deviceId: string): number;
  flushAllStreams(forceIgnoreBackpressure?: boolean): void;
  getLiveTextMap(): ReadonlyMap<string, string>;
  registerLiveMessage(messageId: string, projectId: string, threadId: string, turnId: string): void;
}

// WebSocket からの呼び出しと直接呼び出しが同じインスタンスメソッドを通るようにする。
export interface GatewayHooks {
  sendFrame(ws: WebSocket, frame: ServerFrame): void;
  removeClient(client: ClientSubscriptionState): void;
  handleSubscribe(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "subscribe" }>,
    options?: { readonly snapshotCache?: SnapshotBroadcastCache },
  ): void;
  handleClientCommand(
    client: ClientSubscriptionState,
    commandId: string,
    payload: ClientCommandPayload,
  ): Promise<void>;
  executeAdoptArenaWinner(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "AdoptArenaWinner" }>,
  ): Promise<ExecutedCommandResult>;
  executeDiscardArena(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "DiscardArena" }>,
  ): Promise<ExecutedCommandResult>;
  buildSerializedSnapshotFrame(
    client: ClientSubscriptionState,
    projectId: string,
    redirectedFrom: string | undefined,
    cache?: SnapshotBroadcastCache,
    requestId?: string,
    excludeArchivedHistory?: boolean,
    includeThreadIds?: ReadonlySet<string>,
  ): {
    readonly seq: number;
    readonly streamingLengths: readonly (readonly [string, number])[];
    readonly json: string;
  };
}

// 接続の索引、配信カーソル、認可キャッシュはゲートウェイごとに共有する。
export class GatewayState {
  readonly epoch: string;
  readonly localWsToken: string;
  readonly mainDb: MainDb;
  readonly reviewGuides: ReviewGuideService | undefined;
  readonly commandQueue: CommandQueue;
  readonly host: string;
  readonly requestedPort: number;
  readonly streamFlushIntervalMs: number;
  readonly bufferedAmountHighWaterMark: number;
  readonly maxSocketBufferedBytes: number;
  readonly backpressureStallGraceMs: number;
  readonly extremeSocketBufferedBytes: number;
  readonly maxStreamChunkChars: number | undefined;
  readonly authSweepIntervalMs: number;
  readonly remoteHeartbeatIntervalMs: number;

  safeMode: SafeModeState;
  getThreadDiffHandler: ThreadDiffHandler | undefined;
  createPullRequestHandler: CreatePullRequestHandler | undefined;
  coordinatorPromptHandler: CoordinatorPromptHandler | undefined;
  startArenaHandler: StartArenaHandler | undefined;
  adoptArenaWinnerHandler: AdoptArenaWinnerHandler | undefined;
  discardArenaHandler: DiscardArenaHandler | undefined;
  updateRepositoryVerificationSpecHandler: UpdateRepositoryVerificationSpecHandler | undefined;
  runVerificationHandler: RunVerificationHandler | undefined;
  adoptWorktreeHandler: AdoptWorktreeDecisionHandler | undefined;
  syncAndRepairDecisionHandler: SyncAndRepairDecisionHandler | undefined;
  rerunDecisionHandler: SyncAndRepairDecisionHandler | undefined;
  createIntegrationTrainPullRequestHandler: AdoptWorktreeDecisionHandler | undefined;
  createLinkedPullRequestsHandler: AdoptWorktreeDecisionHandler | undefined;
  resolveElicitationHandler: ResolveElicitationHandler | undefined;
  readonly activeDecisionOps = new Set<string>();
  privileged?: PrivilegedCommandService;
  engineLogin?: EngineLoginService;
  remoteAuthenticator: RemoteAuthenticator | null;
  systemCommandHandler: SystemCommandHandler | undefined;
  subscriptionPollHandler: SubscriptionPollHandler | undefined;
  commandAdmissionGuard: CommandAdmissionGuard | undefined;
  snapshotExtrasProvider: SnapshotExtrasProvider | undefined;
  subscribeRefreshHandler: ((projectId: string) => void) | undefined;
  mediaBackend: MediaGatewayBackend | undefined;
  readonly mediaTicketSigner: MediaTicketSigner;
  readonly mediaStreamIdleTimeoutMs: number;
  readonly mediaTransferTtlMs: number;
  readonly now: () => number;
  readonly sharedFiles: SharedFileStore;
  httpServer: HttpServer | null = null;
  wss: WebSocketServer | null = null;
  listeningPort: number | null = null;
  flushTimer: ReturnType<typeof setTimeout> | null = null;
  authSweepTimer: ReturnType<typeof setInterval> | null = null;
  heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  closed = false;

  readonly antigravityMcp: AntigravityMcpProfileService | undefined;
  readonly getModelCatalog: WsGatewayOptions["getModelCatalog"];
  readonly getCommandCatalog: WsGatewayOptions["getCommandCatalog"];
  readonly requestEngineBinaryUpdate: WsGatewayOptions["requestEngineBinaryUpdate"];
  readonly getEngineUsageSnapshot: WsGatewayOptions["getEngineUsageSnapshot"];
  readonly refreshEngineUsage: WsGatewayOptions["refreshEngineUsage"];
  readonly pickNativeDirectoriesHandler: NativeDirectoryPicker;
  pickingNativeDirectories = false;
  readonly localProjectsPath: string | undefined;
  readonly localChatsPath: string | undefined;
  readonly clients = new Map<WebSocket, ClientSubscriptionState>();
  readonly clientsByDeviceId = new Map<string, Set<ClientSubscriptionState>>();
  readonly subscribedClients = new Set<ClientSubscriptionState>();
  readonly clientsByProject = new Map<string, Set<ClientSubscriptionState>>();
  readonly clientsByLiveThread = new Map<string, Set<ClientSubscriptionState>>();
  readonly previewClients = new Set<ClientSubscriptionState>();
  readonly activeMediaStreams = new Set<ActiveHttpMediaStream>();
  readonly mediaStreamsByDeviceId = new Map<string, Set<ActiveHttpMediaStream>>();
  readonly mediaStreamsByProjectId = new Map<string, Set<ActiveHttpMediaStream>>();
  readonly mediaStreamsByThreadId = new Map<string, Set<ActiveHttpMediaStream>>();
  readonly liveBuffers = new Map<string, LiveStreamEntry>();
  readonly dirtyLiveBuffers = new Set<LiveStreamEntry>();
  readonly completedMessages = new Set<string>();
  readonly deltaHistory = new Map<string, DeltaHistoryEntry[]>();
  readonly lastSeqByProject = new Map<string, number>();
  readonly deviceContextCache = new Map<
    string,
    {
      readonly scope: RemoteScope;
      readonly deviceName: string;
      readonly expiresAt: number | null;
      readonly cachedAt: number;
    }
  >();
  unsubscribeQueue: (() => void) | null = null;

  readonly attachments?: AttachmentStore;
  readonly attachmentTimer?: ReturnType<typeof setInterval>;
  readonly dataDir: string | undefined;
  readonly disallowedRoots: readonly string[];

  readonly readiness = new Map<
    string,
    {
      projectId: string;
      frame: McpReadiness;
      choose?: (action: "retry" | "continue") => void;
    }
  >();

  readonly avatars?: AvatarStore;
  folderLocks?: FolderTurnLocks;
  folderLocksRevision = 1;

  constructor(
    options: WsGatewayOptions,
    readonly owner: GatewayOwner,
    readonly hooks: GatewayHooks,
  ) {
    this.antigravityMcp = options.antigravityMcp;
    this.dataDir = options.dataDir;
    this.disallowedRoots = options.dataDir ? [options.dataDir] : [];
    if (options.dataDir) {
      const store = options.commandQueue.getAttachmentStore(options.dataDir);
      const html = options.commandQueue.getHtmlArtifactStore(options.dataDir);
      this.attachments = store;
      const runCollect = () => {
        void html
          .collect((hash) => options.mainDb.referencesHtmlArtifact(hash))
          .catch((error) => {
            if (!this.closed) console.error("HTML の回収に失敗しました", error);
          });
        void store.collect().catch((error) => {
          if (!this.closed) {
            console.error("添付の回収に失敗しました", error);
          }
        });
      };
      runCollect();
      this.attachmentTimer = setInterval(runCollect, 300000);
      this.attachmentTimer.unref();
    }
    this.getModelCatalog = options.getModelCatalog;
    this.getCommandCatalog = options.getCommandCatalog;
    this.requestEngineBinaryUpdate = options.requestEngineBinaryUpdate;
    this.getEngineUsageSnapshot = options.getEngineUsageSnapshot;
    this.refreshEngineUsage = options.refreshEngineUsage;
    this.pickNativeDirectoriesHandler =
      options.pickNativeDirectories ?? defaultPickNativeDirectories;
    this.epoch = options.epoch;
    this.mainDb = options.mainDb;
    if (options.dataDir) this.avatars = new AvatarStore(options.dataDir, this.mainDb);
    if (options.mainDb.dbPath && options.mainDb.dbPath !== ":memory:") {
      const dbDir = dirname(options.mainDb.dbPath);
      this.localProjectsPath = resolve(dbDir, "projects");
      this.localChatsPath = resolve(dbDir, "chats");
    }
    this.reviewGuides = options.reviewGuides;
    this.commandQueue = options.commandQueue;
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 43120;
    this.safeMode = options.safeMode ?? { active: false };
    this.streamFlushIntervalMs = options.streamFlushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.bufferedAmountHighWaterMark =
      options.bufferedAmountHighWaterMark ?? DEFAULT_HIGH_WATER_MARK_BYTES;
    this.maxSocketBufferedBytes =
      options.maxSocketBufferedBytes ?? DEFAULT_MAX_SOCKET_BUFFERED_BYTES;
    this.backpressureStallGraceMs =
      options.backpressureStallGraceMs ?? DEFAULT_BACKPRESSURE_STALL_GRACE_MS;
    this.extremeSocketBufferedBytes =
      options.extremeSocketBufferedBytes ??
      this.maxSocketBufferedBytes * DEFAULT_EXTREME_BUFFERED_MULTIPLIER;
    this.maxStreamChunkChars = options.maxStreamChunkChars;
    this.getThreadDiffHandler = options.getThreadDiff;
    this.createPullRequestHandler = options.createPullRequest;
    this.coordinatorPromptHandler = options.coordinatorPrompt;
    this.startArenaHandler = options.startArena;
    this.adoptArenaWinnerHandler = options.adoptArenaWinner;
    this.discardArenaHandler = options.discardArena;
    this.updateRepositoryVerificationSpecHandler = options.updateRepositoryVerificationSpec;
    this.runVerificationHandler = options.runVerification;
    this.adoptWorktreeHandler = options.adoptWorktree;
    this.syncAndRepairDecisionHandler = options.syncAndRepairDecision;
    this.createIntegrationTrainPullRequestHandler = options.createIntegrationTrainPullRequest;
    this.createLinkedPullRequestsHandler = options.createLinkedPullRequests;
    this.resolveElicitationHandler = options.resolveElicitation;
    if (options.localWsToken !== undefined && !isValidLocalWsToken(options.localWsToken)) {
      throw new Error("Invalid localWsToken: expected apl_ prefix token");
    }
    this.localWsToken = options.localWsToken ?? generateEphemeralLocalWsToken();
    this.remoteAuthenticator = options.remoteAuthenticator ?? null;
    this.authSweepIntervalMs = options.authSweepIntervalMs ?? DEFAULT_AUTH_SWEEP_INTERVAL_MS;
    this.remoteHeartbeatIntervalMs =
      options.remoteHeartbeatIntervalMs ?? DEFAULT_REMOTE_HEARTBEAT_INTERVAL_MS;
    this.mediaBackend = options.mediaBackend;
    this.mediaStreamIdleTimeoutMs =
      options.mediaStreamIdleTimeoutMs ?? DEFAULT_MEDIA_STREAM_IDLE_TIMEOUT_MS;
    this.mediaTransferTtlMs = options.mediaTransferTtlMs ?? MEDIA_TICKET_TTL_MS;
    this.now = options.now ?? Date.now;
    this.sharedFiles = new SharedFileStore(this.now);
    this.mediaTicketSigner = new MediaTicketSigner({ now: this.now });
  }
}
