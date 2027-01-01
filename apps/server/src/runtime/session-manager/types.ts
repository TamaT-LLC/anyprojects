import type {
  AcpProcessSpawner,
  AcpSessionClient,
  EngineSpawnOptions,
  EngineSpawnSpec,
  EngineSpawnStagger,
} from "@anyprojects/acp-adapters";
import type { McpCatalogRole, ShimmedProcess } from "@anyprojects/mcp-bridge";
import type { JournalDb } from "../../db/journal-db.js";
import type { MainDb } from "../../db/main-db.js";
import type { GitCheckpointService } from "../../git/checkpoint.js";
import type { IntegrationTrainService } from "../../git/integration-train.js";
import type { GitHubPrService } from "../../git/pr.js";
import type { GitWorktreeService } from "../../git/worktree.js";
import type { UdsMcpServer } from "../../mcp/uds-mcp-server.js";
import type { DiffBlobRegistry, MediaCasStore, MediaTranscoder } from "../../media/index.js";
import type { RehydrationReason } from "../../prompt/composer.js";
import type { VerificationRunner } from "../../verification/runner.js";
import type { WsGateway } from "../../ws/gateway.js";
import type { AntigravityMcpProfileService } from "../antigravity-mcp-profile.js";
import type { CommandQueue } from "../command-queue.js";
import type { EngineAuthTracker } from "../engine-auth.js";
import type { BinaryLease, EngineBinaryResolver } from "../engine-binary-resolver.js";
import type { EngineUsageService } from "../engine-usage-service.js";
import type { InboxScheduler } from "../inbox-scheduler.js";
import type {
  ElicitationAction,
  ElicitationDeliveryMode,
  ElicitationResponseContent,
  EngineCaps,
  EngineId,
  ProjectRepository,
  ToolAutoDenyReason,
  ToolFailureAttribution,
} from "./contracts.js";
import type { PausableBudgetTimer } from "./timers-and-locks.js";

export interface SessionHandle {
  readonly catalogRole: McpCatalogRole;
  readonly binary: BinaryLease | undefined;
  lastContextHygieneHintVersion: number | null;
  lastActiveAt: number;
  readonly sessionDefaultModel: string | null;
  automaticModel: boolean;
  readonly threadId: string;
  readonly engine: EngineId;
  model: string | null;
  persistedModel: string | null;
  effort: string | null;
  readonly cwd: string;
  readonly client: AcpSessionClient;
  readonly engineSessionId: string;
  readonly generation: number;
  caps: EngineCaps | null;
  shimmed: ShimmedProcess | null;
  initialized: boolean;
  acpSessionId: string | null;
  syncedThroughSeq: number;
  contractVersionInjected: number | null;
  contextVersionInjected: number | null;
  turnsSinceContractInjection: number;
  needsRehydration: boolean;
  rehydrationReason: RehydrationReason | null;
  needsParentHistory: boolean;
  previousEngine: EngineId | null;
  unsubscribeEvents: (() => void) | null;
  unsubscribeExit: (() => void) | null;
  capabilityToken: string | null;
}

export interface ActiveMessageBuffer {
  readonly messageId: string;
  readonly role: "assistant" | "thought";
  readonly chunks: string[];
  joinedText: string | null;
}

export interface ToolCallMetaEntry {
  mcpServerConflict?: true;
  display?: ToolCallDisplay;
  denial?: ToolFailureAttribution;
  ran?: boolean;
}

interface ToolCallDisplay {
  // 更新・完了イベントが接続先を省略しても、外部ツールを内蔵の表示に短縮しない。
  displayServer?: string | undefined;
  toolName: string;
  toolKind: string;
  persistedToolKind: string;
  title: string;
  rawInput?: unknown;
  normalizedToolName: string;
  normalizedSummary: string;
  lastRawOutput?: unknown;
  lastContent?: readonly unknown[];
  updatedCount: number;
}

export interface ActiveTurnContext {
  abortReadiness?: (reason: "user_cancel" | "session_switched" | "process_exited") => void;
  reportedTokens?: number;
  usageModel?: string | null;
  readonly completedReplies: { readonly id: string; readonly model: string | null }[];
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly outboxId: string;
  readonly folderWait: AbortController;
  readonly folderPermissionTasks: Set<Promise<void>>;
  cancelled: boolean;
  finished: boolean;
  sessionHandle: SessionHandle | null;
  activeMessage: ActiveMessageBuffer | null;
  readonly toolCallIdMap: Map<string, string>;
  readonly toolCallMetaMap: Map<string, ToolCallMetaEntry>;
  readonly pendingPermissionIds: Set<string>;
  readonly pendingSyncElicitationIds: Set<string>;
  waitingFolderLockCount: number;
  budgetTimer: PausableBudgetTimer | null;
  eventChain: Promise<void>;
  completionPromise: Promise<void> | null;
}

export interface PendingPermissionRoute {
  readonly folders: readonly ProjectRepository[];
  readonly resolveFolders: () => readonly ProjectRepository[];
  readonly requestSignal: AbortSignal;
  readonly recordDecision: (decision: "approved" | "denied", reason?: ToolAutoDenyReason) => void;
  readonly permissionId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly acpRequestId: string;
  readonly sessionHandle: SessionHandle;
}

export interface PendingElicitationRoute {
  readonly elicitationId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly delivery: ElicitationDeliveryMode;
  readonly acpRequestId: string;
  readonly sessionHandle: SessionHandle;
  autoResolutionTimer: ReturnType<typeof setTimeout> | null;
}

export interface PendingElicitationVaultEntry {
  readonly action: ElicitationAction;
  readonly rawContent?: ElicitationResponseContent;
}

export interface BtwLaunchMeta {
  readonly coordinatorThreadId: string;
  readonly mentions: readonly string[];
  readonly selectedWorkerThreadId: string | null;
  readonly fromThreadId: string | null;
  readonly readOnly: boolean;
  readonly requiresStackedWorktree: boolean;
}

export interface SessionManagerOptions {
  readonly onTurnSettled?: () => void;
  readonly antigravityMcp?: AntigravityMcpProfileService;
  readonly binaryResolver?: EngineBinaryResolver;
  readonly mainDb: MainDb;
  readonly journalDb: JournalDb;
  readonly commandQueue: CommandQueue;
  readonly wsGateway: WsGateway;
  readonly gitCheckpoint: GitCheckpointService;
  readonly gitWorktree?: GitWorktreeService;
  readonly gitHubPr?: GitHubPrService;
  readonly integrationTrainService?: IntegrationTrainService;
  readonly accounts?: import("../engine-accounts.js").EngineAccountService;
  readonly engineAuth?: EngineAuthTracker;
  readonly engineUsageService?: EngineUsageService;
  readonly dataDir?: string;
  readonly worktreesRoot?: string;
  readonly spawnStagger?: EngineSpawnStagger;
  readonly contractVersion?: number;
  readonly contractReinjectInterval?: number;
  readonly maxDigestChars?: number;
  readonly shimPath?: string;
  /** Optional per-engine spawn spec overrides (useful for mock ACP integration tests). */
  readonly engineSpecs?: Partial<Record<EngineId, EngineSpawnSpec>>;
  /** Optional dynamic spawn spec builder (receives model/effort spawnOptions for Grok respawn tests). */
  readonly engineSpecFactory?: (
    engine: EngineId,
    spawnOptions: EngineSpawnOptions,
  ) => EngineSpawnSpec | undefined;
  /** Optional custom spawner factory; defaults to native `spawnWithShim`. */
  readonly createSpawner?: (threadId: string, engine: EngineId) => AcpProcessSpawner;
  /** Extra environment variables injected into spawned ACP processes. */
  readonly env?: NodeJS.ProcessEnv;
  readonly promptTimeoutMs?: number;
  readonly mcpReadinessTimeoutMs?: number;
  readonly initTimeoutMs?: number;
  /** Coordinator Layer 4 turn wall-clock budget in ms (default: 90,000ms). */
  readonly coordinatorTurnBudgetMs?: number;
  /** Built-in UDS MCP server injected into session/new & session/load for both roles. */
  readonly udsMcpServer?: UdsMcpServer;
  /** Coordinator Durable Inbox Scheduler for delivered inbox lines & priority directives. */
  readonly inboxScheduler?: InboxScheduler;
  /** Enable Worker automatic single finish nudge when ending turn without calling finish (default: true). */
  readonly enableWorkerFinishNudge?: boolean;
  /** Optional turn-admission guard (pauses queued worker promotions while daemon is draining). */
  readonly canAcceptNewTurns?: () => boolean;
  /** Phase 7: sandboxed VerificationRunner instance and scope configuration. */
  readonly verificationRunner?: VerificationRunner;
  readonly verifyRoot?: string;
  readonly workerIdleSessionTtlMs?: number;
  readonly interactiveIdleSessionTtlMs?: number;
  readonly maxIdleSessions?: number;
  readonly dbMaintenanceIntervalMs?: number;
  readonly processScope?: string;
  readonly getDaemonPorts?: () => readonly number[];
  readonly getBlockedSocketPaths?: () => readonly string[];
  readonly osSandboxAvailableOverride?: boolean;
  readonly mediaCasStore?: MediaCasStore;
  readonly diffBlobRegistry?: DiffBlobRegistry;
  readonly mediaTranscoder?: MediaTranscoder;
  readonly now?: () => number;
  readonly nextId?: () => string;
}
