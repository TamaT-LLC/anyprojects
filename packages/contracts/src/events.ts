import type { CompanionRouteEndpoint, CompanionTransportStatus } from "./companion-e2ee.js";
import type { DaemonStatusSnapshot } from "./daemon.js";
import type {
  AggregateKind,
  ArenaGroup,
  BtwChipItem,
  CoordinatorInboxItem,
  CoordinatorViolation,
  EngineCircuitStatus,
  FailoverSuggestion,
  MessageItem,
  Permission,
  PermissionDecision,
  PermissionMode,
  Project,
  ProjectRepository,
  PullRequestInfo,
  SharedContextCurationChange,
  SharedContextCurationProposal,
  SharedContextDoc,
  SharedContextEntry,
  SharedContextProposal,
  TaskItem,
  Thread,
  ThreadConflictInfo,
  ThreadStatus,
  ThreadWorktreeInfo,
  ToolCallItem,
  Turn,
  TurnAttention,
  TurnExecutionRoute,
  WorkerFinishStatus,
} from "./domain.js";
import type { Elicitation, ElicitationAction, ElicitationResponseContent } from "./elicitation.js";
import type { EngineErrorKind, EngineId } from "./engines.js";
import type {
  Decision,
  ExecutionPlan,
  ExecutionPlanNode,
  ExecutionPlanStatus,
  IntegrationTrain,
  PermissionEnvelope,
  ProofMode,
  RepositoryVerificationSpec,
  ReviewVerdict,
  RoutingOutcome,
  TestDeltaSummary,
  VerificationCommandSpec,
  VerificationRequestedScope,
  VerificationRun,
  VerificationSandboxMode,
  WorkspaceVerificationRun,
} from "./evidence.js";
import type { HtmlArtifactSummary } from "./html-artifact.js";
import type { LibraryAction, LibraryState, LibraryTarget } from "./library.js";
import type { MediaArtifact } from "./media.js";
import type { PrivilegedCommandSummary } from "./privileged-command.js";
import type { PairedDeviceRecord, TailscaleStatus } from "./remote.js";
import type { WorkerRoutingMetadata } from "./routing.js";
import type { SubscriptionRecord, SubscriptionTriggerPayload } from "./subscriptions.js";
import type { ToolFailureAttribution } from "./tool-diagnostics.js";
import type { EngineUsageSnapshot } from "./usage.js";

export interface DomainEventBase<TType extends string, TPayload> {
  readonly eventId: string;
  readonly projectId: string;
  readonly repoId: string | null;
  readonly aggregateKind: AggregateKind;
  readonly aggregateId: string;
  readonly eventType: TType;
  readonly eventVersion: number;
  readonly commandId: string;
  readonly createdAt: number;
  readonly payload: TPayload;
}

// 配送先と原文上の担当範囲を受理記録に残す。従来の直接配送には allocation がない。
export type RecordedGroupDispatch = import("./domain.js").RepoGroupDispatchReceipt & {
  readonly allocation?: {
    readonly sharedEndOffset: number;
    readonly spans: readonly {
      readonly projectId: string;
      readonly createProject: boolean;
      readonly after: readonly import("./domain.js").IntakeRange[];
      readonly releaseGate: import("./domain.js").IntakeReleaseGate;
      /** v1 は担当見出し込みのハッシュだけを持つ。 */
      readonly wireBodySha256?: string;
      readonly startOffset: number;
      readonly endOffset: number;
    }[];
  };
};

export function upcastGroupDispatchV1({ receipt }: { receipt: RecordedGroupDispatch }) {
  const allocation = receipt.allocation;
  if (!allocation) return { receipt };
  return {
    receipt: {
      ...receipt,
      allocation: {
        ...allocation,
        spans: allocation.spans.map((s) => ({ ...s, after: [], releaseGate: "landed" as const })),
      },
    },
  };
}
export function upcastProjectIntakeV1({ intake }: { intake: import("./domain.js").ProjectIntake }) {
  return {
    intake: {
      ...intake,
      holdStatus: "ready" as const,
      afterIntakeIds: [],
      releaseGate: "landed" as const,
      settledOutcome: null,
      settledAt: null,
    },
  };
}

type IntakeIdentity = { readonly dispatchId: string; readonly intakeId: string };
type GroupEvents = {
  ProjectIntakeSettled: IntakeIdentity & {
    readonly settledOutcome: import("./domain.js").IntakeSettlement;
    readonly settledAt: number;
  };
  ProjectIntakeReleased: IntakeIdentity &
    (
      | { readonly actor: "orchestrator"; readonly reason: "all_succeeded" }
      | { readonly actor: "user"; readonly reason: "manual" }
    );
  ProjectIntakeReservationCancelled: IntakeIdentity & { readonly actor: "user" };
  GroupProjectCloseProposed: { repoGroupId: string; projectId: string; originMessageId: string };
  RepoGroupCreated: {
    group: import("./domain.js").RepoGroup;
    repositories: readonly import("./domain.js").RepoGroupRepository[];
  };
  RepoGroupUpdated: GroupEvents["RepoGroupCreated"];
  RepoGroupDispatchAccepted: { receipt: RecordedGroupDispatch };
  RepoGroupContextUpdated: {
    doc: import("./domain.js").RepoGroupContextDoc;
    entries: readonly import("./domain.js").RepoGroupContextEntry[];
    curation?: {
      sourceProjectId: string;
      before: readonly import("./domain.js").SharedContextSection[];
      after: readonly import("./domain.js").SharedContextSection[];
    };
  };
  ProjectGroupAssigned: { project: Project; repositories: readonly ProjectRepository[] };
  ProjectIntakeEnqueued: { intake: import("./domain.js").ProjectIntake };
  ProjectClosed: { project: Project };
};
export type RepoGroupEvent = {
  [K in keyof GroupEvents]: DomainEventBase<K, GroupEvents[K]>;
}[keyof GroupEvents];
export type ProjectCreatedEvent = DomainEventBase<
  "ProjectCreated",
  {
    readonly project: Project;
    readonly repository: ProjectRepository | null;
    readonly primaryThread: Thread;
  }
>;

type RepositoryChange =
  | "RepositoryAttached"
  | "RepositoryDetached"
  | "PrimaryRepositoryChanged"
  | "FolderSharedWriteChanged";
export type RepositoryChangedEvent = {
  [K in RepositoryChange]: DomainEventBase<
    K,
    {
      readonly repository: ProjectRepository;
      readonly primaryRepoId: string | null;
      readonly resetCoordinatorIds: readonly string[];
    }
  >;
}[RepositoryChange];

export type LibraryItemChangedEvent = DomainEventBase<
  "LibraryItemChanged",
  {
    readonly operation: LibraryAction["kind"];
    readonly target: Exclude<LibraryTarget, { kind: "repo_group" }>;
    readonly library: LibraryState;
    readonly name: string;
  }
>;

export type ThreadCreatedEvent = DomainEventBase<
  "ThreadCreated",
  {
    readonly thread: Thread;
  }
>;

/** 旧購読先と新購読先の双方でシーケンスを進める。 */
export type ChatLeftEvent = DomainEventBase<"ChatLeft", { readonly threadId: string }>;
export type ChatMovedEvent = DomainEventBase<
  "ChatMoved",
  {
    readonly threadId: string;
    readonly previousProjectId: string | null;
    readonly chatContextStart: number;
  }
>;
export type MainChatMigratedEvent = DomainEventBase<
  "MainChatMigrated",
  {
    readonly threadId: string;
    readonly title: string;
    readonly coordinator: Thread;
    readonly nextChipOrdinal: number;
    readonly historyThroughSeq: number;
  }
>;

export type ThreadPermissionModeUpdatedEvent = DomainEventBase<
  "ThreadPermissionModeUpdated",
  {
    readonly threadId: string;
    readonly permissionMode: PermissionMode | null;
  }
>;

export type ThreadEngineSwitchedEvent = DomainEventBase<
  "ThreadEngineSwitched",
  {
    readonly threadId: string;
    readonly engine: EngineId;
    readonly model: string | null;
    readonly effort: string | null;
  }
>;

export type ThreadStatusChangedEvent = DomainEventBase<
  "ThreadStatusChanged",
  {
    readonly threadId: string;
    readonly status: ThreadStatus;
  }
>;

export type TurnRequestedEvent = DomainEventBase<
  "TurnRequested",
  {
    readonly turn: Turn;
    /** 受理時に燃料を補充済みの配送。実行上の triggerKind は user。 */
    readonly intakeDelivery?: true;
    readonly userMessage?: MessageItem;
    readonly surfaceSubmission?: Pick<
      import("./surface.js").SurfaceSubmission,
      "surfaceId" | "revision"
    >;
  }
>;

export type TurnDispatchedEvent = DomainEventBase<
  "TurnDispatched",
  TurnExecutionRoute & {
    readonly turnId: string;
    readonly threadId: string;
    readonly engineSessionId: string | null;
    readonly startCheckpointRef: string | null;
    readonly preambleBlobSha256: string | null;
  }
>;

export type TurnStreamingEvent = DomainEventBase<
  "TurnStreaming",
  {
    readonly turnId: string;
    readonly threadId: string;
  }
>;

export type TurnCompletedEvent = DomainEventBase<
  "TurnCompleted",
  TurnAttention & {
    readonly checkpointPaths?: readonly string[];
    readonly checkpointDiffUnreadable?: boolean;
    readonly turnId: string;
    readonly threadId: string;
    readonly endCheckpointRef: string | null;
    readonly endedAt: number;
  }
>;

export type TurnFailedEvent = DomainEventBase<
  "TurnFailed",
  TurnAttention & {
    readonly turnId: string;
    readonly threadId: string;
    readonly errorKind: EngineErrorKind | string;
    readonly errorDetail: string;
    readonly endCheckpointRef: string | null;
    readonly endedAt: number;
  }
>;

export type TurnInterruptedEvent = DomainEventBase<
  "TurnInterrupted",
  TurnAttention & {
    readonly turnId: string;
    readonly threadId: string;
    readonly reason: string;
    readonly clearPendingHandover?: boolean;
    readonly endedAt: number;
  }
>;

export type MessageStartedEvent = DomainEventBase<
  "MessageStarted",
  {
    readonly item: MessageItem;
    readonly ordinal: number;
  }
>;

export type MessageCompletedEvent = DomainEventBase<
  "MessageCompleted",
  {
    readonly model?: string | null;
    readonly messageId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly text: string;
    readonly length: number;
  }
>;

export type MessageInterruptedEvent = DomainEventBase<
  "MessageInterrupted",
  {
    readonly messageId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly text: string;
  }
>;

export type HtmlArtifactPresentedEvent = DomainEventBase<
  "HtmlArtifactPresented",
  { readonly item: HtmlArtifactSummary }
>;

export type ToolCallStartedEvent = DomainEventBase<
  "ToolCallStarted",
  {
    readonly item: ToolCallItem;
    readonly ordinal: number;
  }
>;

export type ToolCallUpdatedEvent = DomainEventBase<
  "ToolCallUpdated",
  {
    readonly toolCallId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly toolName?: string;
    readonly toolKind?: string;
    readonly inputSummary?: string;
  }
>;

export type ToolCallCompletedEvent = DomainEventBase<
  "ToolCallCompleted",
  {
    readonly toolCallId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly failureAttribution?: ToolFailureAttribution | null;
    readonly outputSummary?: string | null;
    readonly outputBlobSha256: string | null;
    readonly toolName?: string;
    readonly toolKind?: string;
    readonly inputSummary?: string;
  }
>;

export type PermissionRequestedEvent = DomainEventBase<
  "PermissionRequested",
  {
    readonly permission: Permission;
  }
>;

export type PermissionResolvedEvent = DomainEventBase<
  "PermissionResolved",
  {
    readonly permissionId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly decision: PermissionDecision;
    readonly resolvedAt: number;
  }
>;

export type PermissionCancelledEvent = DomainEventBase<
  "PermissionCancelled",
  {
    readonly permissionId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly resolvedAt: number;
  }
>;

export type PermissionExpiredEvent = DomainEventBase<
  "PermissionExpired",
  {
    readonly permissionId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly resolvedAt: number;
  }
>;

export type ElicitationRequestedEvent = DomainEventBase<
  "ElicitationRequested",
  {
    readonly elicitation: Elicitation;
  }
>;

export type ElicitationResolvedEvent = DomainEventBase<
  "ElicitationResolved",
  {
    readonly elicitationId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly action: ElicitationAction;
    readonly responseContent: ElicitationResponseContent | null;
    readonly resolvedAt: number;
  }
>;

export type ElicitationDeliveredEvent = DomainEventBase<
  "ElicitationDelivered",
  {
    readonly elicitationId: string;
    readonly threadId: string;
    readonly turnId: string;
  }
>;

export type ElicitationDeliveryFailedEvent = DomainEventBase<
  "ElicitationDeliveryFailed",
  {
    readonly elicitationId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly deliveryStatus?: "failed" | "unconfirmed";
  }
>;

export type ElicitationCancelledEvent = DomainEventBase<
  "ElicitationCancelled",
  {
    readonly elicitationId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly resolvedAt: number;
  }
>;

export type ElicitationExpiredEvent = DomainEventBase<
  "ElicitationExpired",
  {
    readonly elicitationId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly resolvedAt: number;
  }
>;

export type WorktreeCreatedEvent = DomainEventBase<
  "WorktreeCreated",
  {
    readonly worktree: ThreadWorktreeInfo;
  }
>;

export type WorktreeRemovedEvent = DomainEventBase<
  "WorktreeRemoved",
  {
    readonly threadId: string;
    readonly repoId: string;
  }
>;

export type ConflictsUpdatedEvent = DomainEventBase<
  "ConflictsUpdated",
  {
    readonly threadId: string;
    readonly conflicts: readonly ThreadConflictInfo[];
  }
>;

export type PullRequestCreatedEvent = DomainEventBase<
  "PullRequestCreated",
  {
    readonly pr: PullRequestInfo;
  }
>;

export type PullRequestMergedEvent = DomainEventBase<
  "PullRequestMerged",
  {
    readonly pr: PullRequestInfo;
    /** 監視した PR の HEAD と固定チェックポイントの対応を確認できた場合だけ記録する。 */
    readonly landing?: { readonly key: string; readonly headOid: string };
  }
>;
export type WorkRequestUpsertedEvent = DomainEventBase<
  "WorkRequestUpserted",
  { readonly workRequest: import("./domain.js").WorkRequest }
>;
export type CoordinatorPromptIntakeUpsertedEvent = DomainEventBase<
  "CoordinatorPromptIntakeUpserted",
  { readonly intake: import("./domain.js").CoordinatorPromptIntake }
>;

export type TaskUpsertedEvent = DomainEventBase<
  "TaskUpserted",
  {
    readonly task: TaskItem;
  }
>;

export type WorkerFinishedEvent = DomainEventBase<
  "WorkerFinished",
  {
    readonly threadId: string;
    readonly turnId: string | null;
    readonly status: WorkerFinishStatus;
    readonly summary: string;
    readonly nextSteps: string | null;
    readonly revision: number;
  }
>;

export type WorkerCheckpointRecordedEvent = DomainEventBase<
  "WorkerCheckpointRecorded",
  {
    readonly threadId: string;
    readonly turnId: string | null;
    readonly summary: string;
    readonly nextSteps: string;
    readonly revision: number;
  }
>;

export type SharedContextCurationProposalUpsertedEvent = DomainEventBase<
  "SharedContextCurationProposalUpserted",
  { readonly proposal: SharedContextCurationProposal }
>;
export type SharedContextCuratedEvent = DomainEventBase<
  "SharedContextCurated",
  SharedContextCurationChange
>;
export type SharedContextCurationRevertedEvent = DomainEventBase<
  "SharedContextCurationReverted",
  SharedContextCurationChange
>;
export type SharedContextDocUpdatedEvent = DomainEventBase<
  "SharedContextDocUpdated",
  {
    readonly doc: SharedContextDoc;
    readonly overallVersion: number;
  }
>;

export type SharedContextEntryAppendedEvent = DomainEventBase<
  "SharedContextEntryAppended",
  {
    readonly entry: SharedContextEntry;
    readonly docVersion: number;
    readonly overallVersion: number;
  }
>;

export type SharedContextProposalUpsertedEvent = DomainEventBase<
  "SharedContextProposalUpserted",
  {
    readonly proposal: SharedContextProposal;
  }
>;

export type InboxItemEnqueuedEvent = DomainEventBase<
  "InboxItemEnqueued",
  {
    readonly item: CoordinatorInboxItem;
    readonly supersededItemIds: readonly string[];
    readonly pendingCount: number;
  }
>;

export type InboxBatchDeliveredEvent = DomainEventBase<
  "InboxBatchDelivered",
  {
    readonly threadId: string;
    readonly turnId: string;
    readonly itemIds: readonly string[];
    readonly pendingCount: number;
  }
>;

export type InboxBatchRequeuedEvent = DomainEventBase<
  "InboxBatchRequeued",
  {
    readonly threadId: string;
    readonly deliveredTurnId: string;
    readonly itemIds: readonly string[];
    readonly pendingCount: number;
  }
>;

export type AutonomousLoopPausedEvent = DomainEventBase<
  "AutonomousLoopPaused",
  {
    readonly threadId: string;
    readonly consecutiveTurns: number;
    readonly maxAutonomousTurns: number;
    readonly reason: string;
  }
>;

export type AutonomousLoopResumedEvent = DomainEventBase<
  "AutonomousLoopResumed",
  {
    readonly threadId: string | null;
    readonly consecutiveTurns: number;
  }
>;

export type CoordinatorViolationRecordedEvent = DomainEventBase<
  "CoordinatorViolationRecorded",
  {
    readonly violation: CoordinatorViolation;
  }
>;

export type ProjectSettingsUpdatedEvent = DomainEventBase<
  "ProjectSettingsUpdated",
  {
    readonly project: Project;
  }
>;

export type BtwSpawnedEvent = DomainEventBase<
  "BtwSpawned",
  {
    readonly chip: BtwChipItem;
    readonly ordinal: number;
  }
>;

export type ArenaStartedEvent = DomainEventBase<
  "ArenaStarted",
  {
    readonly arena: ArenaGroup;
  }
>;

export type ArenaUpdatedEvent = DomainEventBase<
  "ArenaUpdated",
  {
    readonly arena: ArenaGroup;
  }
>;

export type ArenaWinnerAdoptedEvent = DomainEventBase<
  "ArenaWinnerAdopted",
  {
    readonly arena: ArenaGroup;
    readonly winnerThreadId: string;
    readonly loserThreadIds: readonly string[];
    readonly strategy: "merge" | "pr" | "workspace";
    readonly adoptedCommit?: string | null;
    readonly mergedIntoBranch?: string | null;
    readonly prUrl?: string | null;
  }
>;

export type ArenaDiscardedEvent = DomainEventBase<
  "ArenaDiscarded",
  {
    readonly arena: ArenaGroup;
    readonly archivedThreadIds: readonly string[];
  }
>;

export type ReminderScheduledEvent = DomainEventBase<
  "ReminderScheduled",
  {
    readonly scheduledBy?: "user" | "coordinator";
    readonly threadId: string;
    readonly remindAt: number;
    readonly note: string | null;
  }
>;

export type ReminderCancelledEvent = DomainEventBase<
  "ReminderCancelled",
  {
    readonly threadId: string;
  }
>;

export type ReminderTriggeredEvent = DomainEventBase<
  "ReminderTriggered",
  {
    readonly scheduledBy?: "user" | "coordinator";
    readonly threadId: string;
    readonly triggeredAt: number;
    readonly note?: string | null;
  }
>;

export type EngineCircuitUpdatedEvent = DomainEventBase<
  "EngineCircuitUpdated",
  {
    readonly circuit: EngineCircuitStatus;
  }
>;

export type FailoverSuggestedEvent = DomainEventBase<
  "FailoverSuggested",
  {
    readonly suggestion: FailoverSuggestion;
  }
>;

export type FailoverResolvedEvent = DomainEventBase<
  "FailoverResolved",
  {
    readonly suggestion: FailoverSuggestion;
  }
>;

export type WorkerRoutedEvent = DomainEventBase<
  "WorkerRouted",
  {
    readonly threadId: string;
    readonly routing: WorkerRoutingMetadata;
  }
>;

export type SubscriptionCreatedEvent = DomainEventBase<
  "SubscriptionCreated",
  {
    readonly subscription: SubscriptionRecord;
  }
>;

export type SubscriptionUpdatedEvent = DomainEventBase<
  "SubscriptionUpdated",
  {
    readonly subscription: SubscriptionRecord;
  }
>;

export type SubscriptionDeletedEvent = DomainEventBase<
  "SubscriptionDeleted",
  {
    readonly subscriptionId: string;
  }
>;

export type SubscriptionTriggeredEvent = DomainEventBase<
  "SubscriptionTriggered",
  {
    /** Record after applying `lastTriggeredAt` / cursor / `lastError: null`. */
    readonly subscription: SubscriptionRecord;
    readonly trigger: SubscriptionTriggerPayload;
    /** `null` when the trigger was deduplicated and no inbox item was enqueued. */
    readonly inboxItemId: string | null;
  }
>;

export type RepositoryVerificationSpecUpdatedEvent = DomainEventBase<
  "RepositoryVerificationSpecUpdated",
  {
    readonly spec: RepositoryVerificationSpec;
  }
>;

export type RepositoryBaseAdvancedEvent = DomainEventBase<
  "RepositoryBaseAdvanced",
  {
    readonly repoId: string;
    readonly baseBranch: string;
    readonly baseRef: string;
    readonly previousBaseSha: string | null;
    readonly currentBaseSha: string;
    /** 既定ブランチが含むことを確認した予約配送の変更。 */
    readonly landedCheckpoints?: readonly string[];
    readonly observedAt: number;
  }
>;

export type ManualCheckpointCapturedEvent = DomainEventBase<
  "ManualCheckpointCaptured",
  {
    readonly threadId: string;
    readonly repoId: string;
    readonly checkpointRef: string;
    readonly headTreeHash: string;
    readonly capturedAt: number;
  }
>;

export type VerificationQueuedEvent = DomainEventBase<
  "VerificationQueued",
  {
    readonly run: VerificationRun;
  }
>;

export type VerificationStartedEvent = DomainEventBase<
  "VerificationStarted",
  {
    readonly runId: string;
    readonly threadId: string;
    readonly repoId: string;
    readonly baseRef: string | null;
    readonly baseSha: string;
    readonly headTreeHash: string;
    readonly checkpointRef?: string;
    readonly startedAt: number;
  }
>;

export type VerificationApprovalRequestedEvent = DomainEventBase<
  "VerificationApprovalRequested",
  {
    readonly runId: string;
    readonly threadId: string;
    readonly repoId: string;
    readonly mergedTreeHash: string | null;
    readonly verifiedCommitSha: string | null;
    readonly testDelta: TestDeltaSummary;
    readonly sandboxMode: VerificationSandboxMode;
    readonly reason: string;
    readonly decisionId?: string;
  }
>;

export type VerificationRecordedEvent = DomainEventBase<
  "VerificationRecorded",
  {
    readonly run: VerificationRun;
  }
>;

export type VerificationInterruptedEvent = DomainEventBase<
  "VerificationInterrupted",
  {
    readonly runId: string;
    readonly threadId: string;
    readonly repoId: string;
    readonly reason: string;
    readonly endedAt: number;
  }
>;

export type ReviewVerdictRecordedEvent = DomainEventBase<
  "ReviewVerdictRecorded",
  {
    readonly verdict: ReviewVerdict;
  }
>;

export type RepairTurnScheduledEvent = DomainEventBase<
  "RepairTurnScheduled",
  {
    readonly threadId: string;
    readonly turnId: string;
    readonly verificationRunId: string;
    readonly attempt: number;
    readonly maxAttempts: number;
    readonly logDigest: string | null;
  }
>;

export type RepairLoopHaltedEvent = DomainEventBase<
  "RepairLoopHalted",
  {
    readonly threadId: string;
    readonly verificationRunId: string | null;
    readonly reason: string;
    readonly attemptsUsed: number;
    readonly decisionId: string | null;
  }
>;

export type DecisionUpsertedEvent = DomainEventBase<
  "DecisionUpserted",
  {
    readonly decision: Decision;
  }
>;

export type DecisionResolvedEvent = DomainEventBase<
  "DecisionResolved",
  {
    readonly decision: Decision;
    readonly optionId: string;
    readonly responseNote: string | null;
    readonly recordToDecisionsDoc: boolean;
    readonly resolvedAt: number;
  }
>;

export type DecisionInvalidatedEvent = DomainEventBase<
  "DecisionInvalidated",
  {
    readonly decisionId: string;
    readonly projectId: string | null;
    readonly threadId: string | null;
    readonly status: "superseded" | "expired";
    readonly reason: string;
    readonly invalidatedAt: number;
  }
>;

export type ExecutionPlanSubmittedEvent = DomainEventBase<
  "ExecutionPlanSubmitted",
  {
    readonly plan: ExecutionPlan;
    readonly nodes: readonly ExecutionPlanNode[];
  }
>;

export type ExecutionPlanApprovedEvent = DomainEventBase<
  "ExecutionPlanApproved",
  {
    readonly planId: string;
    readonly revision: number;
    readonly permissionEnvelope: PermissionEnvelope;
    readonly approvedAt: number;
  }
>;

export type ExecutionPlanNodeUpdatedEvent = DomainEventBase<
  "ExecutionPlanNodeUpdated",
  {
    readonly planId: string;
    readonly node: ExecutionPlanNode;
    readonly planStatus?: ExecutionPlanStatus;
  }
>;

export type ExecutionPlanPatchedEvent = DomainEventBase<
  "ExecutionPlanPatched",
  {
    readonly plan: ExecutionPlan;
    readonly nodes: readonly ExecutionPlanNode[];
    readonly reason: string;
  }
>;

export type RoutingOutcomeRecordedEvent = DomainEventBase<
  "RoutingOutcomeRecorded",
  {
    readonly outcome: RoutingOutcome;
  }
>;

export type IntegrationTrainUpdatedEvent = DomainEventBase<
  "IntegrationTrainUpdated",
  {
    readonly train: IntegrationTrain;
  }
>;

export type WorkspaceVerificationRecordedEvent = DomainEventBase<
  "WorkspaceVerificationRecorded",
  {
    readonly run: WorkspaceVerificationRun;
  }
>;

export type MediaArtifactsRecordedEvent = DomainEventBase<
  "MediaArtifactsRecorded",
  {
    readonly projectId: string | null;
    readonly threadId: string;
    readonly artifacts: readonly MediaArtifact[];
  }
>;

export type MediaArtifactsEvictedEvent = DomainEventBase<
  "MediaArtifactsEvicted",
  {
    readonly projectId: string | null;
    readonly artifactIds: readonly string[];
    readonly evictedAt: number;
    readonly reason: "quota" | "retention";
  }
>;

export type EvidenceDomainEvent =
  | RepositoryVerificationSpecUpdatedEvent
  | RepositoryBaseAdvancedEvent
  | ManualCheckpointCapturedEvent
  | VerificationQueuedEvent
  | VerificationStartedEvent
  | VerificationApprovalRequestedEvent
  | VerificationRecordedEvent
  | VerificationInterruptedEvent
  | ReviewVerdictRecordedEvent
  | RepairTurnScheduledEvent
  | RepairLoopHaltedEvent
  | DecisionUpsertedEvent
  | DecisionResolvedEvent
  | DecisionInvalidatedEvent
  | ExecutionPlanSubmittedEvent
  | ExecutionPlanApprovedEvent
  | ExecutionPlanNodeUpdatedEvent
  | ExecutionPlanPatchedEvent
  | RoutingOutcomeRecordedEvent
  | IntegrationTrainUpdatedEvent
  | WorkspaceVerificationRecordedEvent;

export type EvidenceDomainEventType = EvidenceDomainEvent["eventType"];

/** Current schema version (`1`) for all Phase 7/7.5/8 Evidence & Decision Plane domain events. */
export const EVIDENCE_EVENT_VERSIONS: Readonly<Record<EvidenceDomainEventType, 1>> = Object.freeze({
  RepositoryVerificationSpecUpdated: 1,
  RepositoryBaseAdvanced: 1,
  ManualCheckpointCaptured: 1,
  VerificationQueued: 1,
  VerificationStarted: 1,
  VerificationApprovalRequested: 1,
  VerificationRecorded: 1,
  VerificationInterrupted: 1,
  ReviewVerdictRecorded: 1,
  RepairTurnScheduled: 1,
  RepairLoopHalted: 1,
  DecisionUpserted: 1,
  DecisionResolved: 1,
  DecisionInvalidated: 1,
  ExecutionPlanSubmitted: 1,
  ExecutionPlanApproved: 1,
  ExecutionPlanNodeUpdated: 1,
  ExecutionPlanPatched: 1,
  RoutingOutcomeRecorded: 1,
  IntegrationTrainUpdated: 1,
  WorkspaceVerificationRecorded: 1,
});

export interface EventVersionRegistryEntry {
  readonly eventType: EvidenceDomainEventType;
  readonly currentVersion: 1;
}

export const EVIDENCE_EVENT_REGISTRY: readonly EventVersionRegistryEntry[] = Object.freeze(
  (Object.keys(EVIDENCE_EVENT_VERSIONS) as EvidenceDomainEventType[]).map((eventType) => ({
    eventType,
    currentVersion: EVIDENCE_EVENT_VERSIONS[eventType],
  })),
);

type PrivilegedEvent<K extends string, Extra = unknown> = DomainEventBase<
  K,
  { readonly command: PrivilegedCommandSummary } & Extra
>;
export type PrivilegedCommandEvent =
  | PrivilegedEvent<"PrivilegedCommandRequested">
  | PrivilegedEvent<"PrivilegedCommandResolved">
  | PrivilegedEvent<"PrivilegedCommandStarted">
  | PrivilegedEvent<"PrivilegedCommandFinished">
  | PrivilegedEvent<"PrivilegedCommandCancelled">
  | PrivilegedEvent<
      "PrivilegedCommandExpired",
      { readonly stage: "approval" | "secret"; readonly reason: "timeout" | "daemon_restart" }
    >
  | PrivilegedEvent<"PrivilegedCommandInterrupted">;

export type DomainEvent =
  | DomainEventBase<
      "TurnUsageRecorded" | "TurnDispositionDeclared" | "BackgroundTurnFeedbackRecorded",
      { turnId: string; threadId: string; attention: TurnAttention }
    >
  | PrivilegedCommandEvent
  | RepoGroupEvent
  | ProjectCreatedEvent
  | RepositoryChangedEvent
  | ProjectSettingsUpdatedEvent
  | ThreadCreatedEvent
  | DomainEventBase<
      "ThreadNextPromptChanged",
      {
        readonly threadId: string;
        readonly queuedPrompt: import("./domain.js").QueuedThreadPrompt | null;
      }
    >
  | DomainEventBase<
      "ThreadStartupChanged",
      {
        readonly threadId: string;
        readonly startup: import("./domain.js").ThreadStartupState | null;
      }
    >
  | ChatLeftEvent
  | ChatMovedEvent
  | LibraryItemChangedEvent
  | MainChatMigratedEvent
  | ThreadPermissionModeUpdatedEvent
  | ThreadEngineSwitchedEvent
  | ThreadStatusChangedEvent
  | TurnRequestedEvent
  | TurnDispatchedEvent
  | TurnStreamingEvent
  | TurnCompletedEvent
  | TurnFailedEvent
  | TurnInterruptedEvent
  | MessageStartedEvent
  | MessageCompletedEvent
  | DomainEventBase<
      "MessageModelResolved",
      {
        readonly messageId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly model: string;
      }
    >
  | MessageInterruptedEvent
  | HtmlArtifactPresentedEvent
  | ToolCallStartedEvent
  | ToolCallUpdatedEvent
  | ToolCallCompletedEvent
  | PermissionRequestedEvent
  | PermissionResolvedEvent
  | PermissionCancelledEvent
  | PermissionExpiredEvent
  | ElicitationRequestedEvent
  | ElicitationResolvedEvent
  | ElicitationDeliveredEvent
  | ElicitationDeliveryFailedEvent
  | ElicitationCancelledEvent
  | ElicitationExpiredEvent
  | WorktreeCreatedEvent
  | WorktreeRemovedEvent
  | ConflictsUpdatedEvent
  | PullRequestCreatedEvent
  | WorkRequestUpsertedEvent
  | CoordinatorPromptIntakeUpsertedEvent
  | PullRequestMergedEvent
  | TaskUpsertedEvent
  | WorkerFinishedEvent
  | WorkerCheckpointRecordedEvent
  | SharedContextCurationProposalUpsertedEvent
  | SharedContextCuratedEvent
  | SharedContextCurationRevertedEvent
  | SharedContextDocUpdatedEvent
  | SharedContextEntryAppendedEvent
  | SharedContextProposalUpsertedEvent
  | InboxItemEnqueuedEvent
  | InboxBatchDeliveredEvent
  | InboxBatchRequeuedEvent
  | AutonomousLoopPausedEvent
  | AutonomousLoopResumedEvent
  | CoordinatorViolationRecordedEvent
  | BtwSpawnedEvent
  | ArenaStartedEvent
  | ArenaUpdatedEvent
  | ArenaWinnerAdoptedEvent
  | ArenaDiscardedEvent
  | ReminderScheduledEvent
  | ReminderCancelledEvent
  | ReminderTriggeredEvent
  | EngineCircuitUpdatedEvent
  | FailoverSuggestedEvent
  | FailoverResolvedEvent
  | WorkerRoutedEvent
  | SubscriptionCreatedEvent
  | SubscriptionUpdatedEvent
  | SubscriptionDeletedEvent
  | SubscriptionTriggeredEvent
  | MediaArtifactsRecordedEvent
  | MediaArtifactsEvictedEvent
  | EvidenceDomainEvent;

/**
 * Daemon-wide (non-project) events. They are NOT appended to the per-project `event_log` and
 * carry no `seq`; the gateway broadcasts them to clients as `{ t: "system", event }` frames.
 */
export interface SystemEventBase<TType extends string> {
  readonly type: TType;
  readonly at: number;
}

export interface DeviceTokenIssuedEvent extends SystemEventBase<"DeviceTokenIssued"> {
  /** Never includes the raw token (see `IssuedDeviceToken`). */
  readonly device: PairedDeviceRecord;
  /** Set when this device was registered by redeeming a one-time mobile pairing ticket. */
  readonly consumedTicketId?: string;
}

export interface DeviceTokenRevokedEvent extends SystemEventBase<"DeviceTokenRevoked"> {
  readonly device: PairedDeviceRecord;
}

export interface TailscaleStatusUpdatedEvent extends SystemEventBase<"TailscaleStatusUpdated"> {
  readonly status: TailscaleStatus;
}

export interface DaemonDrainChangedEvent extends SystemEventBase<"DaemonDrainChanged"> {
  readonly status: DaemonStatusSnapshot;
}

export interface CompanionTransportStatusUpdatedEvent
  extends SystemEventBase<"CompanionTransportStatusUpdated"> {
  readonly status: CompanionTransportStatus;
}

export interface CompanionRoutesUpdatedEvent extends SystemEventBase<"CompanionRoutesUpdated"> {
  readonly hostId: string;
  readonly routes: readonly CompanionRouteEndpoint[];
}

export interface LiveWorkspaceManifestUpdatedEvent
  extends SystemEventBase<"LiveWorkspaceManifestUpdated"> {
  readonly threadId: string;
  readonly manifestSha256: string;
}

export interface EngineUsageUpdatedEvent extends SystemEventBase<"EngineUsageUpdated"> {
  readonly usage: EngineUsageSnapshot;
}

export type SystemEvent =
  | DeviceTokenIssuedEvent
  | DeviceTokenRevokedEvent
  | TailscaleStatusUpdatedEvent
  | DaemonDrainChangedEvent
  | CompanionTransportStatusUpdatedEvent
  | CompanionRoutesUpdatedEvent
  | LiveWorkspaceManifestUpdatedEvent
  | EngineUsageUpdatedEvent;

export type OutboxEffect =
  | {
      readonly id: string;
      readonly projectId: string;
      readonly effectType: "START_TURN";
      readonly idempotencyClass: "at-most-once";
      readonly payload: {
        readonly threadId: string;
        readonly turnId: string;
        readonly userMessageId: string;
        readonly text: string;
      };
    }
  | {
      readonly id: string;
      readonly projectId: string;
      readonly effectType: "CREATE_WORKTREE";
      readonly idempotencyClass: "idempotent";
      readonly payload: {
        readonly threadId: string;
        readonly repoId: string;
        readonly baseBranch: string;
        readonly baseRemoteRef?: string | null;
        readonly detached?: boolean;
        readonly fromCommit?: string;
        readonly setupScript?: string | null;
      };
    }
  | {
      readonly id: string;
      readonly projectId: string;
      readonly effectType: "REMOVE_WORKTREE";
      readonly idempotencyClass: "idempotent";
      readonly payload: {
        readonly threadId: string;
        readonly repoId: string | null;
        readonly force?: boolean;
        readonly preserveBranch?: boolean;
        readonly branchName?: string | null;
        readonly worktreePath?: string | null;
      };
    }
  | {
      readonly id: string;
      readonly projectId: string;
      readonly effectType: "RUN_MERGE_TREE";
      readonly idempotencyClass: "idempotent";
      readonly payload: {
        readonly repoId: string;
        readonly leftThreadId: string;
        readonly rightThreadId: string;
        readonly leftCheckpointRef: string;
        readonly rightCheckpointRef: string;
      };
    }
  | {
      readonly id: string;
      readonly projectId: string;
      readonly effectType: "RUN_VERIFICATION";
      readonly idempotencyClass: "at-most-once";
      readonly payload: {
        readonly runId: string;
        readonly repoId: string;
        readonly threadId: string;
        readonly turnId: string | null;
        readonly checkpointRef: string;
        readonly specHash: string;
        readonly requestedScope: VerificationRequestedScope;
        readonly baseTarget?: "local" | "remote";
        readonly baseRef?: string | null;
        readonly captureManualCheckpoint?: boolean;
        readonly approvedMergedTreeHash?: string | null;
        readonly approvedBaseSha?: string | null;
        readonly approvedSpecHash?: string | null;
        readonly approvedSandboxMode?: VerificationSandboxMode | null;
        readonly approvedRequestedScope?: VerificationRequestedScope | null;
        readonly approvedReasons?: string | null;
        readonly proofMode?: ProofMode;
        readonly reproCommandIds?: readonly string[];
        readonly lockUpstreamTests?: boolean;
        readonly lockedTestPaths?: readonly string[];
        readonly contractCheckpointRef?: string | null;
      };
    }
  | {
      readonly id: string;
      readonly projectId: string;
      readonly effectType: "RUN_INTEGRATION_TRAIN";
      readonly idempotencyClass: "at-most-once";
      readonly payload: {
        readonly trainId: string;
        readonly repoId: string;
        readonly threadIds: readonly string[];
        readonly planId?: string | null;
        readonly targetNodeId?: string | null;
        readonly baseTarget?: "local" | "remote";
        readonly approvedCombinedTreeHash?: string | null;
        readonly approvedBaseSha?: string | null;
        readonly approvedSpecHash?: string | null;
        readonly approvedSandboxMode?: VerificationSandboxMode | null;
        readonly approvedReasons?: string | null;
      };
    }
  | {
      readonly id: string;
      readonly projectId: string;
      readonly effectType: "RUN_WORKSPACE_VERIFICATION";
      readonly idempotencyClass: "at-most-once";
      readonly payload: {
        readonly runId: string;
        readonly threadId: string;
        readonly turnId: string | null;
        readonly commands: readonly VerificationCommandSpec[];
        readonly approvedSandboxMode?: VerificationSandboxMode | null;
        readonly approvedManifestSha256?: string | null;
        readonly approvedReason?: string | null;
      };
    };
