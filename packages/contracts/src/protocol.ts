import type { ClientCommandPayload } from "./commands.js";
import type { CompanionTransportStatus, MobilePairingTicketQrPayload } from "./companion-e2ee.js";
import type { DaemonStatusSnapshot } from "./daemon.js";
import type {
  ArenaGroup,
  BtwChipItem,
  CoordinatorViolation,
  EngineCircuitStatus,
  FailoverSuggestion,
  MessageItem,
  Permission,
  Project,
  ProjectRepository,
  ProjectThreadSummary,
  PullRequestInfo,
  SharedContextCurationChange,
  SharedContextCurationProposal,
  SharedContextDoc,
  SharedContextEntry,
  SharedContextProposal,
  SharedContextState,
  TaskItem,
  Thread,
  ThreadConflictInfo,
  ThreadDiffPayload,
  ThreadDiffScope,
  ThreadWorktreeInfo,
  TimelineItem,
  ToolCallItem,
  Turn,
} from "./domain.js";
import type { Elicitation } from "./elicitation.js";
import type { EngineAuthAction, EngineAuthResult, EngineLoginView } from "./engine-login.js";
import type { CommandCatalog, EngineId, ModelCatalog } from "./engines.js";
import type { SystemEvent } from "./events.js";
import type {
  Decision,
  ExecutionPlan,
  ExecutionPlanNode,
  IntegrationTrain,
  RepositoryVerificationSpec,
  ReviewVerdict,
  VerificationRun,
  WorkspaceVerificationRun,
} from "./evidence.js";
import type { FilePreviewAction, FilePreviewResult } from "./file-preview.js";
import type { HtmlArtifactSummary } from "./html-artifact.js";
import type { LibraryItem } from "./library.js";
import type {
  MediaArtifact,
  MediaDeliveryMode,
  MediaErrorCode,
  MediaTicketTarget,
} from "./media.js";
import type {
  PrivilegedCommandSummary,
  PrivilegedRequestFrame,
  PrivilegedResultFrame,
  PrivilegedSessionFrame,
} from "./privileged-command.js";
import type {
  IssuedDeviceToken,
  PairedDeviceRecord,
  RemoteAuthContext,
  TailscaleStatus,
} from "./remote.js";
import type { RecentRoutingOutcomesSummary } from "./routing.js";
import type { SpaceArenaSummary, SpaceFolderLockEntry, SpaceRepositorySummary } from "./space.js";
import type { SubscriptionRecord } from "./subscriptions.js";
import type { EngineUsageSnapshot } from "./usage.js";

export interface GroupDetails {
  readonly closeProposals?: readonly string[];
  readonly coordinator?: {
    readonly busy: boolean;
    readonly activeTurnId: string | null;
    readonly latestTurn: {
      readonly status: Turn["status"];
      readonly errorKind: "quota" | "unknown" | null;
    } | null;
    readonly messages: readonly Pick<
      import("./domain.js").MessageItem,
      "id" | "role" | "text" | "status"
    >[];
  };
  readonly coordinatorChunk?: { readonly id: string; readonly off: number; readonly text: string };
  readonly architecture?: import("./domain.js").RepoGroupContextDoc;
  readonly discoveries?: import("./domain.js").RepoGroupContextDoc;
  readonly workers?: number;
  readonly project?: {
    readonly id: string;
    readonly repoGroupId: string | null;
    readonly blockers: Readonly<
      Record<
        | "intakes"
        | "heldIntakes"
        | "dependentReservations"
        | "workRequests"
        | "threads"
        | "decisions"
        | "permissions"
        | "elicitations"
        | "verifications"
        | "prWatches"
        | "plans"
        | "openArenas",
        number
      >
    >;
    readonly subscriptions: readonly { id: string; name: string; updatedAt: number }[];
    readonly decisions: readonly Pick<SharedContextEntry, "id" | "title" | "body">[];
  };
}
export interface GroupProjection {
  readonly groupClosedCounts?: Readonly<Record<string, number>>;
  /** 差分では指定したカードだけを更新し、指定したグループの台帳を入れ替える。 */
  readonly groupPatch?: true;
  readonly removedIntakeIds?: readonly string[];
  readonly repoGroups?: Readonly<
    Record<
      string,
      import("./domain.js").RepoGroup | Pick<import("./domain.js").RepoGroup, "id" | "name">
    >
  >;
  readonly repoGroupRepositories?: Readonly<
    Record<string, import("./domain.js").RepoGroupRepository>
  >;
  readonly projectIntakes?: Readonly<Record<string, import("./domain.js").ProjectIntakeCard>>;
}
export type ProjectionOp =
  | ({ readonly op: "repoGroups.changed" } & GroupProjection)
  | { readonly op: "message.modelUpdated"; readonly id: string; readonly model: string }
  | { readonly op: "privilegedCommand.upserted"; readonly command: PrivilegedCommandSummary }
  | { readonly op: "message.started"; readonly item: MessageItem }
  | {
      readonly op: "message.completed";
      readonly model?: string | null;
      readonly id: string;
      readonly len: number;
    }
  | { readonly op: "message.interrupted"; readonly id: string; readonly text: string }
  | { readonly op: "btw.spawned"; readonly chip: BtwChipItem }
  | { readonly op: "btw.updated"; readonly chip: BtwChipItem }
  | {
      readonly op: "project.upserted";
      readonly project: Project;
      readonly repository?: ProjectRepository;
    }
  | { readonly op: "thread.upserted"; readonly thread: Thread }
  | { readonly op: "turn.upserted"; readonly turn: Turn }
  | { readonly op: "htmlArtifact.presented"; readonly item: HtmlArtifactSummary }
  | { readonly op: "toolCall.upserted"; readonly item: ToolCallItem }
  | { readonly op: "permission.upserted"; readonly permission: Permission }
  | { readonly op: "elicitation.upserted"; readonly elicitation: Elicitation }
  | {
      readonly op: "safeMode.changed";
      readonly active: boolean;
      readonly reason?: string;
    }
  | {
      readonly op: "repositories.changed";
      readonly projectId: string;
      readonly repositories: readonly ProjectRepository[];
    }
  | { readonly op: "worktree.created"; readonly worktree: ThreadWorktreeInfo }
  | { readonly op: "worktree.removed"; readonly threadId: string; readonly repoId: string }
  | {
      readonly op: "conflicts.updated";
      readonly threadId: string;
      readonly conflicts: readonly ThreadConflictInfo[];
    }
  | { readonly op: "pr.created"; readonly pr: PullRequestInfo }
  | { readonly op: "task.upserted"; readonly task: TaskItem }
  | {
      readonly op: "context.curationProposalUpserted";
      readonly proposal: SharedContextCurationProposal;
    }
  | { readonly op: "context.curated"; readonly change: SharedContextCurationChange }
  | {
      readonly op: "context.docUpdated";
      readonly doc: SharedContextDoc;
      readonly overallVersion: number;
    }
  | {
      readonly op: "context.entryAppended";
      readonly entry: SharedContextEntry;
      readonly docVersion: number;
      readonly overallVersion: number;
    }
  | {
      readonly op: "context.proposalUpserted";
      readonly proposal: SharedContextProposal;
    }
  | {
      readonly op: "inbox.summaryUpdated";
      readonly threadId: string;
      readonly pendingCount: number;
    }
  | {
      readonly op: "autonomous.changed";
      readonly paused: boolean;
      readonly consecutiveTurns: number;
      readonly maxAutonomousTurns?: number;
      readonly reason?: string;
    }
  | {
      readonly op: "coordinator.violationRecorded";
      readonly violation: CoordinatorViolation;
    }
  | { readonly op: "arena.upserted"; readonly arena: ArenaGroup }
  | { readonly op: "circuit.updated"; readonly circuit: EngineCircuitStatus }
  | { readonly op: "failover.upserted"; readonly suggestion: FailoverSuggestion }
  | { readonly op: "subscription.upserted"; readonly subscription: SubscriptionRecord }
  | { readonly op: "subscription.removed"; readonly subscriptionId: string }
  | { readonly op: "verificationSpec.upserted"; readonly spec: RepositoryVerificationSpec }
  | { readonly op: "verificationRun.upserted"; readonly run: VerificationRun }
  | { readonly op: "reviewVerdict.recorded"; readonly verdict: ReviewVerdict }
  | {
      readonly op: "workRequest.upserted";
      readonly workRequest: import("./domain.js").WorkRequestView;
    }
  | { readonly op: "decision.upserted"; readonly decision: Decision }
  | {
      readonly op: "plan.upserted";
      readonly plan: ExecutionPlan;
      readonly nodes: readonly ExecutionPlanNode[];
    }
  | { readonly op: "integrationTrain.upserted"; readonly train: IntegrationTrain }
  | {
      readonly op: "workspaceVerificationRun.upserted";
      readonly run: WorkspaceVerificationRun;
    }
  | {
      readonly op: "mediaArtifact.recorded";
      readonly projectId: string | null;
      readonly threadId: string;
      readonly artifacts: readonly MediaArtifact[];
    }
  | {
      readonly op: "mediaArtifact.evicted";
      readonly projectId: string | null;
      readonly artifactIds: readonly string[];
      readonly evictedAt: number;
      readonly reason: "quota" | "retention";
    };

export type McpUdsMethod = "initialize" | "tools/list" | "tools/call";

export type McpJsonRpcId = string | number | null;

export interface McpUdsRequest {
  readonly id: McpJsonRpcId;
  readonly token: string;
  readonly method: McpUdsMethod;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface McpUdsError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface McpUdsResponse {
  readonly id: McpJsonRpcId;
  readonly result?: unknown;
  readonly error?: McpUdsError;
}

export interface SafeModeState {
  readonly active: boolean;
  readonly reason?: string;
}

/** Default number of trailing timeline items per thread included in workspace snapshots. */
export const DEFAULT_SNAPSHOT_TIMELINE_LIMIT = 80;
/** Default number of timeline items returned per `requestTimelinePage` call when `limit` is omitted. */
export const DEFAULT_TIMELINE_PAGE_LIMIT = 80;
/** Hard upper bound on items returned by a single `requestTimelinePage` call. */
export const MAX_TIMELINE_PAGE_LIMIT = 200;

export interface ThreadTimelinePagination {
  readonly hasMore: boolean;
  readonly oldestOrdinal: number | null;
  readonly totalItems?: number;
  /**
   * Recent user message IDs below `oldestOrdinal` (only included when `hasMore` is true)
   * so reconnecting clients can confirm delivery of user prompts that scrolled out of the
   * bounded snapshot window during disconnection.
   */
  readonly olderUserMessageIds?: readonly string[];
  /** `true` when additional user messages exist older than `olderUserMessageIds`. */
  readonly hasMoreUserMessages?: boolean;
}

export interface WorkspaceProjectionSnapshot extends GroupProjection {
  readonly privilegedCommands?: readonly PrivilegedCommandSummary[];
  readonly privilegedCommandsSupported?: boolean;
  /** ローカル画面にだけ返す、Git なしの作業先の親ディレクトリ。 */
  readonly localProjectsPath?: string;
  /** チャットごとの作業先の親ディレクトリ。リモートには送信しない。 */
  readonly localChatsPath?: string;
  readonly projectId: string;
  readonly projects: Readonly<Record<string, Project>>;
  readonly repositories: Readonly<Record<string, ProjectRepository>>;
  readonly threads: Readonly<Record<string, Thread>>;
  /** 順序番号と開始時刻が同じ場合に SQLite の挿入順で選んだ最新ターン。 */
  readonly latestTurnTieBreaks?: Readonly<Record<string, string>>;
  readonly threadSummaries?: Readonly<Record<string, ProjectThreadSummary>>;
  readonly libraryItems?: readonly LibraryItem[];
  readonly turns: Readonly<Record<string, Turn>>;
  readonly permissions: Readonly<Record<string, Permission>>;
  readonly elicitations?: Readonly<Record<string, Elicitation>>;
  readonly timeline: Readonly<Record<string, readonly string[]>>;
  readonly items: Readonly<Record<string, TimelineItem>>;
  /** Per-thread pagination cursors when timeline items in this snapshot were bounded to a trailing window. */
  readonly timelinePagination?: Readonly<Record<string, ThreadTimelinePagination>>;
  /** Thread IDs whose timeline items were omitted from this snapshot (e.g. archived threads) and can be loaded on demand via `requestThreadHistory`. */
  readonly omittedHistoryThreadIds?: readonly string[];
  readonly worktrees?: Readonly<Record<string, ThreadWorktreeInfo>>;
  readonly conflicts?: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly prs?: Readonly<Record<string, readonly PullRequestInfo[]>>;
  readonly workRequests?: Readonly<Record<string, import("./domain.js").WorkRequestView>>;
  readonly tasks?: Readonly<Record<string, TaskItem>>;
  readonly sharedContext?: SharedContextState;
  readonly inboxPendingCount?: number;
  readonly autonomousPaused?: boolean;
  readonly autonomousTurnsSinceUser?: number;
  readonly safeMode?: SafeModeState;
  readonly arenas?: Readonly<Record<string, ArenaGroup>>;
  readonly engineCircuits?: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly engineUsage?: EngineUsageSnapshot;
  readonly failoverSuggestions?: Readonly<Record<string, FailoverSuggestion>>;
  /** Phase 5: subscriptions of `projectId`, keyed by subscription id. */
  readonly subscriptions?: Readonly<Record<string, SubscriptionRecord>>;
  /** Phase 7: repository verification specs keyed by `repoId`. */
  readonly verificationSpecs?: Readonly<Record<string, RepositoryVerificationSpec>>;
  /** Phase 7: verification runs keyed by `run.id`. */
  readonly verificationRuns?: Readonly<Record<string, VerificationRun>>;
  /** Phase 7: structured review verdicts keyed by `verdict.id`. */
  readonly reviewVerdicts?: Readonly<Record<string, ReviewVerdict>>;
  /** Phase 7 / 7.5: unified human decisions keyed by `decision.id`. */
  readonly decisions?: Readonly<Record<string, Decision>>;
  /** Phase 7.5: static execution plans keyed by `plan.id`. */
  readonly executionPlans?: Readonly<Record<string, ExecutionPlan>>;
  /** Phase 7.5: execution plan nodes grouped by `planId`. */
  readonly executionPlanNodes?: Readonly<Record<string, readonly ExecutionPlanNode[]>>;
  /** Phase 8: ephemeral integration trains keyed by `train.id`. */
  readonly integrationTrains?: Readonly<Record<string, IntegrationTrain>>;
  /** Phase 8: Non-Git workspace verification runs keyed by `run.id`. */
  readonly workspaceVerificationRuns?: Readonly<Record<string, WorkspaceVerificationRun>>;
  /** Phase 8: Current live SHA-256 workspace manifest per Non-Git thread ID. */
  readonly liveManifestSha256ByThread?: Readonly<Record<string, string>>;
  /** Phase 9: Media artifacts bounded per thread/run scope, keyed by `artifact.id`. */
  readonly mediaArtifacts?: Readonly<Record<string, MediaArtifact>>;
  /** Phase 9: Server-determined media delivery mode for this connection. */
  readonly mediaDeliveryMode?: MediaDeliveryMode;
  /** Phase 5 (daemon-wide): paired remote devices keyed by device id. Never includes tokens. */
  readonly pairedDevices?: Readonly<Record<string, PairedDeviceRecord>>;
  readonly tailscaleStatus?: TailscaleStatus | null;
  readonly companionStatus?: CompanionTransportStatus | null;
  readonly daemonStatus?: DaemonStatusSnapshot | null;
  /** How THIS connection is authenticated; omitted = local (Phase 1-4 behavior). */
  readonly authContext?: RemoteAuthContext;
}

/** Ephemeral, connection-scoped capabilities. Never part of the workspace projection. */
export type ArenaPreviewResult =
  | ({
      readonly threadId: string;
      readonly entry: string;
      readonly modifiedAt: number;
    } & (
      | {
          readonly kind: "site" | "image" | "video" | "audio";
          readonly url: string;
          readonly srcdoc?: never;
          readonly dataUrl?: never;
          readonly text?: never;
        }
      | {
          readonly kind: "site";
          readonly url?: never;
          readonly srcdoc: string;
          readonly dataUrl?: never;
          readonly text?: never;
        }
      | {
          readonly kind: "image" | "video" | "audio";
          readonly url?: never;
          readonly srcdoc?: never;
          readonly dataUrl: string;
          readonly text?: never;
        }
      | {
          readonly kind: "model3d";
          readonly format: "glb" | "gltf";
          readonly url: string;
          readonly srcdoc?: never;
          readonly dataUrl?: never;
          readonly text?: never;
        }
      | {
          readonly kind: "model3d";
          readonly format: "glb" | "gltf";
          readonly url?: never;
          readonly srcdoc?: never;
          readonly dataUrl: string;
          readonly text?: never;
        }
      | {
          readonly kind: "markdown" | "diagram";
          readonly text: string;
          readonly url?: never;
          readonly srcdoc?: never;
          readonly dataUrl?: never;
        }
      | {
          readonly kind: "table";
          readonly format: "csv" | "tsv";
          readonly text: string;
          readonly url?: never;
          readonly srcdoc?: never;
          readonly dataUrl?: never;
        }
      | {
          readonly kind: "data";
          readonly language: "json" | "yaml" | "toml" | "xml" | "sql" | "text";
          readonly text: string;
          readonly url?: never;
          readonly srcdoc?: never;
          readonly dataUrl?: never;
        }
    ))
  | {
      readonly threadId: string;
      readonly kind: "unavailable";
      readonly reason: "no-worktree" | "build" | "missing" | "unreadable" | "too-large";
    };

export interface RepositoryDirectory {
  readonly path: string;
  readonly parent: string | null;
  readonly folders: readonly { name: string; path: string }[];
  readonly isRepository: boolean;
}

export interface VerificationItem {
  readonly titleJa?: string;
  readonly reportJaPath?: string;
  readonly id: string;
  readonly title: string;
  readonly sourcePath?: string;
  readonly reportPath?: string;
  readonly chartPath?: string;
  readonly cfgPath?: string;
  readonly specPath?: string;
  readonly proofChartPath?: string;
  readonly lemmasChartPath?: string;
  readonly states?: number;
  readonly steps?: number;
  readonly invariants?: readonly string[];
  readonly clean?: boolean;
  readonly axioms?: readonly string[];
  readonly lemmaCount?: number;
  readonly proofBlockCount?: number;
  readonly ruleCount?: number;
  readonly properties?: readonly string[];
}
export interface FormalVerificationCatalog {
  readonly repoId: string;
  readonly threadId?: string;
  readonly source: "main" | "worker";
  readonly hasHarness: boolean;
  readonly boundaries: readonly VerificationItem[];
  readonly tla: readonly VerificationItem[];
  readonly lean: readonly VerificationItem[];
  readonly ui: readonly VerificationItem[];
}
export interface VerificationTarget {
  readonly repoId?: string;
  readonly threadId?: string;
}
export type VerificationReply =
  | {
      readonly t: "verificationCatalog";
      readonly requestId: string;
      readonly catalog: FormalVerificationCatalog;
    }
  | {
      readonly t: "verificationArtifact";
      readonly requestId: string;
      readonly path: string;
      readonly content: string | null;
      readonly truncated?: boolean;
      readonly error?: string;
    };
/** 新規起票の照合には採番された Project ID を要求しない。 */
export type GroupDispatchQuery =
  | (Omit<import("./domain.js").RepoGroupDispatchReceipt, "deliveries"> & {
      readonly originKind: "human_direct";
    })
  | {
      readonly dispatchId: string;
      readonly repoGroupId: string;
      readonly route: "create" | "existing";
      readonly originKind: "group_coordinator";
      readonly originMessageId: string;
      readonly allocation: {
        readonly sharedEndOffset: number;
        readonly spans: readonly (import("./domain.js").IntakeRange & {
          readonly projectId: string | null;
          readonly wireBodySha256: string;
          readonly after?: readonly import("./domain.js").IntakeRange[];
          readonly releaseGate?: import("./domain.js").IntakeReleaseGate;
        })[];
      };
    };

export type ServerFrame =
  | ({ readonly t: "groupDispatchReceipt"; readonly requestId: string } & (
      | {
          readonly ok: true;
          readonly deliveries: import("./domain.js").RepoGroupDispatchReceipt["deliveries"] | null;
        }
      | { readonly ok: false; readonly code: "DISPATCH_ID_CONFLICT" | "REMOTE_SCOPE_FORBIDDEN" }
    ))
  | { readonly t: "groupDetails"; readonly requestId: string; readonly details: GroupDetails }
  | {
      readonly t: "space.folderLocks";
      readonly epoch: string;
      readonly revision: number;
      readonly byRepoId: Readonly<Record<string, SpaceFolderLockEntry>>;
    }
  | import("./antigravity-mcp.js").McpReadiness
  | import("./antigravity-mcp.js").AntigravityMcpResponse
  | PrivilegedResultFrame
  | PrivilegedSessionFrame
  | import("./surface.js").SurfaceDraftReply
  | import("./review-guide.js").ReviewGuideFrame
  | import("./project-instructions.js").ProjectInstructionsReply
  | ({ readonly t: "engineAuth.result"; readonly requestId: string } & EngineAuthResult)
  | { readonly t: "engineAuth.session"; readonly session: EngineLoginView }
  | VerificationReply
  | import("./attachments.js").AttachmentReply
  | {
      readonly t: "htmlArtifact";
      readonly requestId: string;
      readonly ok: true;
      readonly artifact: HtmlArtifactSummary;
      readonly schema?: import("./elicitation.js").ElicitationFormSchema;
      readonly html: string;
    }
  | {
      readonly t: "htmlArtifact";
      readonly requestId: string;
      readonly ok: false;
      readonly code: "NOT_FOUND" | "BUSY";
    }
  | {
      readonly t: "filePreview.result";
      readonly requestId: string;
      readonly result: FilePreviewResult;
    }
  | { readonly t: "filePreview.revoked"; readonly id: string }
  | {
      readonly t: "repositoryDirectory";
      readonly requestId: string;
      readonly directory: RepositoryDirectory | null;
    }
  | {
      readonly t: "repositoryDirectoryPickResult";
      readonly requestId: string;
      readonly supported: boolean;
      readonly cancelled: boolean;
      readonly paths: readonly string[];
      readonly reason?: "busy" | "timeout" | "error";
    }
  | { readonly t: "modelCatalog"; readonly requestId: string; readonly catalog: ModelCatalog }
  | { readonly t: "commandCatalog"; readonly requestId: string; readonly catalog: CommandCatalog }
  | {
      readonly t: "engineBinaryUpdateResult";
      readonly requestId?: string;
      readonly ok: boolean;
      readonly error?: "forbidden" | "safe_mode" | "unsupported";
    }
  | { readonly t: "engineUsage"; readonly requestId: string; readonly usage: EngineUsageSnapshot }
  | {
      readonly t: "routingOutcomes";
      readonly requestId: string;
      readonly projectId: string;
      /** 購読中の表示可能なプロジェクトでなければ `null`。 */
      readonly summary: RecentRoutingOutcomesSummary | null;
    }
  | {
      readonly t: "arenaPreview";
      readonly requestId: string;
      readonly arenaId: string;
      readonly previews: readonly ArenaPreviewResult[];
    }
  | {
      readonly t: "snapshot";
      readonly requestId?: string;
      /** 購読先の非表示に伴う未所属への移動。古い購読への応答は無視できる。 */
      readonly redirectedFrom?: string;
      readonly epoch: string;
      readonly seq: number;
      readonly state: WorkspaceProjectionSnapshot;
    }
  | {
      readonly t: "delta";
      readonly prevSeq: number;
      readonly seq: number;
      readonly ops: readonly ProjectionOp[];
    }
  | {
      readonly t: "stream";
      readonly mid: string;
      readonly off: number;
      readonly text: string;
    }
  | {
      readonly t: "stream.reset";
      readonly mid: string;
      readonly text: string;
    }
  | {
      readonly t: "body";
      readonly mid: string;
      readonly text: string;
    }
  | {
      readonly t: "threadHistory";
      readonly requestId: string;
      readonly threadId: string;
      readonly timeline: readonly string[];
      readonly items: Readonly<Record<string, TimelineItem>>;
      readonly turns?: Readonly<Record<string, Turn>>;
      readonly elicitations?: Readonly<Record<string, Elicitation>>;
      readonly permissions?: Readonly<Record<string, Permission>>;
      readonly hasMore?: boolean;
      readonly oldestOrdinal?: number | null;
    }
  | {
      readonly t: "timelinePage";
      readonly requestId: string;
      readonly threadId: string;
      readonly itemIds: readonly string[];
      readonly items: Readonly<Record<string, TimelineItem>>;
      readonly turns: Readonly<Record<string, Turn>>;
      readonly elicitations?: Readonly<Record<string, Elicitation>>;
      readonly permissions?: Readonly<Record<string, Permission>>;
      readonly hasMore: boolean;
      readonly oldestOrdinal: number | null;
      readonly error?: string;
    }
  | {
      readonly t: "diff";
      readonly diff: ThreadDiffPayload;
      readonly requestId?: string;
    }
  | {
      readonly t: "command.ack";
      readonly deliveries?: import("./domain.js").RepoGroupDispatchReceipt["deliveries"];
      readonly commandId: string;
      readonly seq: number;
      readonly ok: true;
    }
  | {
      readonly t: "command.error";
      readonly details?: Readonly<Record<string, unknown>>;
      readonly closeBlockers?: readonly string[];
      readonly commandId: string;
      readonly code: string;
      readonly message: string;
    }
  | (GroupProjection & {
      readonly t: "threadSummaries";
      readonly repositorySummaries?: readonly SpaceRepositorySummary[];
      readonly arenaSummaries?: readonly SpaceArenaSummary[];
      readonly summaries: readonly ProjectThreadSummary[];
      readonly projects?: readonly Project[];
      /** 指定時は projects、summaries、libraryItems をまとめて置き換える。 */
      readonly libraryItems?: readonly LibraryItem[];
    })
  | {
      /** Daemon-wide event broadcast; independent of project `seq` gap detection. */
      readonly t: "system";
      readonly event: SystemEvent;
    }
  | {
      /** Sent ONLY to the client that issued `IssueDeviceToken`, before its `command.ack`. */
      readonly t: "device.tokenIssued";
      readonly commandId: string;
      readonly issued: IssuedDeviceToken;
    }
  | {
      /** Sent ONLY to the client that issued `IssueMobilePairingTicket`, before its `command.ack`. */
      readonly t: "mobile.pairingTicketIssued";
      readonly commandId: string;
      readonly qrPayload: MobilePairingTicketQrPayload;
    }
  | {
      readonly t: "mediaTicket";
      readonly requestId: string;
      readonly url: string;
      readonly expiresAt: number;
      readonly mimeType?: string;
      readonly byteLength?: number;
      readonly sha256?: string;
      readonly transcodeStatus?: "native" | "transcoded" | "transcode_unavailable";
    }
  | {
      readonly t: "mediaOpened";
      readonly requestId: string;
      readonly transferId: string;
      readonly mimeType: string;
      readonly totalBytes: number;
      readonly sha256: string;
      readonly transcodeStatus?: "native" | "transcoded" | "transcode_unavailable";
    }
  | {
      readonly t: "mediaChunk";
      readonly requestId: string;
      readonly transferId: string;
      readonly offset: number;
      readonly dataBase64Url: string;
      readonly eof: boolean;
    }
  | {
      readonly t: "mediaHistory";
      readonly requestId: string;
      readonly threadId: string;
      readonly artifacts: readonly MediaArtifact[];
      readonly hasMore: boolean;
    }
  | {
      readonly t: "mediaError";
      readonly requestId: string;
      readonly code: MediaErrorCode;
      readonly message: string;
    };

export type ClientFrame =
  | {
      readonly t: "requestGroupDispatchReceipt";
      readonly requestId: string;
      readonly request: GroupDispatchQuery;
    }
  | {
      readonly t: "requestGroupDetails";
      readonly requestId: string;
      readonly view: "group" | "project";
      readonly coordinator?: boolean;
      readonly id: string | null;
      readonly discoveries: boolean;
    }
  | import("./antigravity-mcp.js").ResolveMcpReadiness
  | import("./antigravity-mcp.js").AntigravityMcpRequest
  | PrivilegedRequestFrame
  | import("./surface.js").SurfaceDraftRequest
  | import("./review-guide.js").ReviewGuideRequest
  | import("./project-instructions.js").ProjectInstructionsRequest
  | {
      readonly t: "engineAuth.request";
      readonly requestId: string;
      readonly action: EngineAuthAction;
    }
  | (VerificationTarget & { readonly t: "requestVerificationCatalog"; readonly requestId: string })
  | (VerificationTarget & {
      readonly t: "requestVerificationArtifact";
      readonly requestId: string;
      readonly path: string;
    })
  | import("./attachments.js").AttachmentRequest
  | {
      readonly t: "requestHtmlArtifact";
      readonly requestId: string;
      readonly projectId: string;
      readonly threadId: string;
      readonly artifactId: string;
    }
  | {
      readonly t: "filePreview.request";
      readonly requestId: string;
      readonly action: FilePreviewAction;
    }
  | { readonly t: "requestRepositoryDirectory"; readonly requestId: string; readonly path: string }
  | {
      readonly t: "requestPickRepositoryDirectories";
      readonly requestId: string;
      readonly defaultPath?: string;
      readonly multiple?: boolean;
    }
  | {
      readonly t: "requestModelCatalog";
      readonly forceRefresh?: boolean;
      readonly engine: EngineId;
      readonly requestId: string;
      readonly threadId?: string;
    }
  | {
      readonly t: "requestCommandCatalog";
      readonly engine: EngineId;
      readonly requestId: string;
      readonly threadId?: string;
    }
  | {
      readonly t: "requestEngineBinaryUpdate";
      readonly requestId?: string;
      readonly engine?: EngineId;
    }
  | {
      readonly t: "requestEngineUsage";
      readonly requestId: string;
      readonly refresh?: boolean;
      readonly force?: boolean;
      readonly engine?: EngineId;
    }
  | {
      readonly t: "requestRoutingOutcomes";
      readonly requestId: string;
      readonly projectId: string;
    }
  | {
      readonly t: "requestArenaPreview";
      readonly requestId: string;
      readonly arenaId: string;
    }
  | {
      readonly t: "releaseArenaPreview";
      readonly requestId: string;
    }
  | {
      readonly t: "subscribe";
      readonly projectId: string;
      readonly epoch?: string;
      readonly lastSeq?: number;
      readonly liveThreads: readonly string[];
      readonly requestId?: string;
      /** When `true`, omits timeline items for archived threads not listed in `liveThreads`; clients load them on demand via `requestThreadHistory`. */
      readonly excludeArchivedHistory?: boolean;
    }
  | {
      readonly t: "requestBody";
      readonly mid: string;
    }
  | {
      readonly t: "requestThreadHistory";
      readonly requestId: string;
      readonly threadId: string;
    }
  | {
      readonly t: "requestTimelinePage";
      readonly requestId: string;
      readonly threadId: string;
      readonly beforeOrdinal: number;
      readonly limit?: number;
    }
  | {
      readonly t: "requestDiff";
      readonly scope?: ThreadDiffScope;
      readonly threadId: string;
      readonly requestId?: string;
    }
  | {
      readonly t: "clientPresence";
      readonly foreground: boolean;
    }
  | {
      readonly t: "media.issueTicket";
      readonly requestId: string;
      readonly target: MediaTicketTarget;
    }
  | {
      readonly t: "media.open";
      readonly requestId: string;
      readonly artifactId?: string;
      readonly target?: MediaTicketTarget;
      readonly preferMp4?: boolean;
    }
  | {
      readonly t: "media.readChunk";
      readonly requestId: string;
      readonly transferId: string;
      readonly offset: number;
      readonly length: number;
    }
  | {
      readonly t: "media.close";
      readonly transferId: string;
      readonly requestId?: string;
    }
  | {
      readonly t: "media.listHistory";
      readonly requestId: string;
      readonly threadId: string;
      readonly beforeCreatedAt?: number;
      readonly limit?: number;
    }
  | {
      readonly t: "command";
      readonly commandId: string;
      readonly payload: ClientCommandPayload;
    };
