import type { MainDb } from "../../db/main-db.js";
import type { ReviewGuideService } from "../../review-guide/service.js";
import type { AntigravityMcpProfileService } from "../../runtime/antigravity-mcp-profile.js";
import type {
  ChatHandoff,
  CommandQueue,
  ExecutedCommandResult,
} from "../../runtime/command-queue.js";
import type { MediaGatewayBackend } from "../media-ticket.js";
import type { NativeDirectoryPicker } from "../native-directory-picker.js";
import type { RemoteAuthenticator } from "../remote-auth.js";
import type {
  ClientCommandPayload,
  CommandCatalog,
  CompanionTransportStatus,
  DaemonStatusSnapshot,
  Decision,
  EngineId,
  EngineUsageSnapshot,
  IssuedDeviceToken,
  MobilePairingTicketQrPayload,
  ModelCatalog,
  PairedDeviceRecord,
  RemoteAuthContext,
  SafeModeState,
  SystemClientCommandPayload,
  TailscaleStatus,
  ThreadDiffPayload,
  ThreadDiffScope,
} from "./protocol.js";

export type ThreadDiffHandler = (
  threadId: string,
  scope?: ThreadDiffScope,
) => Promise<ThreadDiffPayload>;

export type CreatePullRequestHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "CreatePullRequest" }>,
  decisionResolution?: {
    readonly decisionId: string;
    readonly optionId: string;
    readonly responseNote?: string | null;
    readonly recordToDecisionsDoc?: boolean;
  },
) => Promise<ExecutedCommandResult>;

export type CoordinatorPromptHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "SendPrompt" }>,
  handoff?: ChatHandoff,
) => Promise<ExecutedCommandResult>;

export type StartArenaHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "StartArena" }>,
) => Promise<ExecutedCommandResult>;

export type AdoptArenaWinnerHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "AdoptArenaWinner" }>,
) => Promise<ExecutedCommandResult>;

export type DiscardArenaHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "DiscardArena" }>,
) => Promise<ExecutedCommandResult>;

export type UpdateRepositoryVerificationSpecHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "UpdateRepositoryVerificationSpec" }>,
) => Promise<ExecutedCommandResult>;

export type RunVerificationHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "RunVerification" }>,
) => Promise<ExecutedCommandResult>;

export type AdoptWorktreeDecisionHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
) => Promise<ExecutedCommandResult>;

export type SyncAndRepairDecisionHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
) => Promise<ExecutedCommandResult>;

/** Outcome of a daemon-wide (system) command handled outside the orchestrator. */
export interface SystemCommandOutcome {
  /** Present for `IssueDeviceToken`: delivered ONLY to the issuing client before its ack. */
  readonly issued?: IssuedDeviceToken;
  /** Present for `IssueMobilePairingTicket`: delivered ONLY to the issuing client before its ack. */
  readonly pairingTicket?: MobilePairingTicketQrPayload;
}

export type SystemCommandHandler = (
  commandId: string,
  payload: SystemClientCommandPayload,
  authContext: RemoteAuthContext,
) => Promise<SystemCommandOutcome>;

export type SubscriptionPollHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "TriggerSubscriptionPoll" }>,
) => Promise<void>;

export type ResolveElicitationHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveElicitation" }>,
  authContext: RemoteAuthContext,
) => Promise<ExecutedCommandResult>;

/** Throws (e.g. `CommandQueueError("daemon_draining")`) to reject a client command up front. */
export type CommandAdmissionGuard = (payload: ClientCommandPayload) => void;

/** Daemon-wide snapshot extras merged into every `WorkspaceProjectionSnapshot`. */
export interface SnapshotExtras {
  readonly pairedDevices?: Readonly<Record<string, PairedDeviceRecord>>;
  readonly tailscaleStatus?: TailscaleStatus | null;
  readonly companionStatus?: CompanionTransportStatus | null;
  readonly daemonStatus?: DaemonStatusSnapshot | null;
  readonly liveManifestSha256ByThread?: Readonly<Record<string, string>>;
}

export type SnapshotExtrasProvider = () => SnapshotExtras;

export interface WsGatewayOptions {
  readonly antigravityMcp?: AntigravityMcpProfileService;
  readonly reviewGuides?: ReviewGuideService;
  readonly dataDir?: string;
  readonly getModelCatalog?: (
    engine: EngineId,
    threadId?: string,
    forceRefresh?: boolean,
  ) => Promise<ModelCatalog>;
  readonly getCommandCatalog?: (
    engine: EngineId,
    projectId: string,
    threadId?: string,
  ) => Promise<CommandCatalog>;
  readonly requestEngineBinaryUpdate?: (engine?: EngineId) => void;
  readonly getEngineUsageSnapshot?: () => EngineUsageSnapshot;
  readonly refreshEngineUsage?: (options: {
    readonly refresh: boolean;
    readonly force?: boolean;
    readonly engine?: EngineId;
    readonly allowSubprocessProbe: boolean;
  }) => Promise<EngineUsageSnapshot>;
  readonly epoch: string;
  readonly mainDb: MainDb;
  readonly commandQueue: CommandQueue;
  readonly host?: string;
  readonly port?: number;
  readonly safeMode?: SafeModeState;
  /** Pull-flush cadence in ms for ephemeral stream frames (default: 16ms). */
  readonly streamFlushIntervalMs?: number;
  /** Backpressure threshold on ws.bufferedAmount for pull-conflation (default: 64KB). */
  readonly bufferedAmountHighWaterMark?: number;
  /** Soft stall threshold on ws.bufferedAmount before tracking sustained drain stall (default: 8MB). */
  readonly maxSocketBufferedBytes?: number;
  /** Grace window in ms a socket may remain above maxSocketBufferedBytes without draining (default: 15_000ms). */
  readonly backpressureStallGraceMs?: number;
  /** Hard OOM fuse on ws.bufferedAmount closing immediately regardless of grace window (default: 8x maxSocketBufferedBytes = 64MB). */
  readonly extremeSocketBufferedBytes?: number;
  /** Optional max UTF-16 code units per stream frame (used to test I4 surrogate boundary safety). */
  readonly maxStreamChunkChars?: number;
  /** Optional handler serving `{ t: "requestDiff" }` frames via `GitWorktreeService.extractDiff`. */
  readonly getThreadDiff?: ThreadDiffHandler;
  /** Optional handler serving `CreatePullRequest` commands via `GitHubPrService`. */
  readonly createPullRequest?: CreatePullRequestHandler;
  /** Optional handler routing Coordinator user `SendPrompt` through `InboxScheduler`. */
  readonly coordinatorPrompt?: CoordinatorPromptHandler;
  /** Optional handler resolving shared `baseCommit` + launching Arena via `SessionManager`. */
  readonly startArena?: StartArenaHandler;
  /** Optional handler adopting an Arena winner branch/PR and cleaning up losers via `SessionManager`. */
  readonly adoptArenaWinner?: AdoptArenaWinnerHandler;
  /** Optional handler discarding an Arena with mutual exclusion against active adoption. */
  readonly discardArena?: DiscardArenaHandler;
  /** Phase 5: validates remote device tokens. `null`/omitted = every remote connection is rejected. */
  readonly remoteAuthenticator?: RemoteAuthenticator | null;
  /** Phase 7: local loopback WS token (`apl_...`). Defaults to an ephemeral token so auth is always active. */
  readonly localWsToken?: string;
  /** Optional handler routing `UpdateRepositoryVerificationSpec` commands. */
  readonly updateRepositoryVerificationSpec?: UpdateRepositoryVerificationSpecHandler;
  /** Optional handler routing `RunVerification` commands (e.g. capturing manual checkpoints first). */
  readonly runVerification?: RunVerificationHandler;
  /** Optional handler routing `adopt` Decision `merge_local` resolutions through worktree adoption. */
  readonly adoptWorktree?: AdoptWorktreeDecisionHandler;
  /** Optional handler running `prepareWorktreeBaseMerge` before `sync_and_repair` resolution. */
  readonly syncAndRepairDecision?: SyncAndRepairDecisionHandler;
  /** Optional handler creating an integrated PR for an `IntegrationTrain` adopt decision. */
  readonly createIntegrationTrainPullRequest?: AdoptWorktreeDecisionHandler;
  /** Optional handler creating linked PRs across repositories for a cross-repo `ExecutionPlan`. */
  readonly createLinkedPullRequests?: AdoptWorktreeDecisionHandler;
  /** Optional handler validating, redacting, and flushing structured ACP form elicitation responses. */
  readonly resolveElicitation?: ResolveElicitationHandler;
  /** Interval in ms between periodic device-token expiry sweeps (default: 15_000ms). */
  readonly authSweepIntervalMs?: number;
  /** Interval in ms for remote WebSocket ping/pong heartbeat probes (default: 30_000ms; 0 disables). */
  readonly remoteHeartbeatIntervalMs?: number;
  /** Phase 9: Media CAS / Diff Blob / Transcoder backend for HTTP and E2EE chunk delivery. */
  readonly mediaBackend?: MediaGatewayBackend;
  /** Phase 9: Idle timeout in ms for active HTTP media streams (default: 60_000ms). */
  readonly mediaStreamIdleTimeoutMs?: number;
  /** Phase 9: Inactivity TTL in ms for open E2EE media transfers (default: MEDIA_TICKET_TTL_MS). */
  readonly mediaTransferTtlMs?: number;
  /** Optional clock override for media ticket expiry and transfer TTLs. */
  readonly now?: () => number;
  /** Optional native folder picker override for local WS clients (defaults to macOS osascript). */
  readonly pickNativeDirectories?: NativeDirectoryPicker;
}
