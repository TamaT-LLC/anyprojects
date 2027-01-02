import type {
  CloudflaredMode,
  PushPlatform,
  PushPrivacyMode,
  PushSubscriptionFilter,
  RemoteSleepPolicy,
} from "./companion-e2ee.js";
import type {
  CircuitBreakerState,
  CoordinatorViolationKind,
  EngineAccountOverridesPatch,
  EngineLimitKind,
  InboxItemKind,
  MaxRepairAttempts,
  PermissionDecision,
  PermissionMode,
  PermissionOrigin,
  ProjectRepositoryKind,
  PullRequestInfo,
  SharedContextAuthorRole,
  SharedContextCurationProposal,
  SharedContextEntryDocName,
  SharedContextProposalTargetDoc,
  SharedContextSection,
  TaskItem,
  TaskStatus,
  ThreadConflictInfo,
  ThreadOrigin,
  ThreadRole,
  ThreadWorktreeInfo,
  TrustLevel,
  TurnExecutionRoute,
  TurnTriggerKind,
  WorkerFinishStatus,
  WorkRequestOutcome,
} from "./domain.js";
import type {
  ElicitationAction,
  ElicitationDeliveryMode,
  ElicitationFormSchema,
  ElicitationResponseContent,
  ElicitationSourceKind,
} from "./elicitation.js";
import type { EngineErrorKind, EngineId } from "./engines.js";
import type {
  DecisionOption,
  ExecutionPlanTemplate,
  ExtraAllowedCommandRule,
  IntegrationTrain,
  PlanNodeStage,
  ProofMode,
  RedGreenProof,
  ReviewFinding,
  ReviewVerdictKind,
  TestDeltaSummary,
  VerificationCommandSpec,
  VerificationFailureKind,
  VerificationRun,
  VerificationRunStatus,
  VerificationSandboxMode,
  VerifiedAdoption,
  WorkspaceVerificationRun,
} from "./evidence.js";
import type { LibraryAction, LibraryTarget } from "./library.js";
import type { MediaArtifact } from "./media.js";
import type { PermissionEscalationReason } from "./permission-escalation.js";
import type { PrivilegedCommandFailure, PrivilegedCommandRequest } from "./privileged-command.js";
import type { RemoteScope } from "./remote.js";
import type {
  ModelFamily,
  ReviewIndependence,
  RoutingPreset,
  RoutingRecommendation,
  RoutingSlot,
  RoutingUpdatePatch,
  SlotRouteOverridesPatch,
  WorkerRoutingMetadata,
} from "./routing.js";
import type { SubscriptionConfig, SubscriptionTriggerPayload } from "./subscriptions.js";
import type { ToolFailureAttribution } from "./tool-diagnostics.js";

/** 最初のメッセージとチャットを同じトランザクションで確定する。 */
export interface StartChatCommand {
  readonly learnMode?: boolean;
  readonly type: "StartChat";
  readonly projectId: string;
  readonly threadId: string;
  readonly userMessageId: string;
  readonly turnId: string;
  readonly attachments?: readonly import("./attachments.js").PromptAttachment[];
  readonly text: string;
  readonly engine: EngineId;
  readonly model?: string;
  readonly effort?: string;
}

export type ChatDestination =
  | { readonly kind: "unfiled" }
  | { readonly kind: "project"; readonly projectId: string }
  | {
      readonly kind: "new";
      readonly projectId: string;
      readonly primaryThreadId: string;
      readonly name: string;
    };

export interface TrashPastArenasCommand {
  readonly type: "TrashPastArenas";
  readonly projectId: string;
  readonly arenaGroupIds?: readonly string[];
}

export interface TrashArchivedWorkersCommand {
  readonly type: "TrashArchivedWorkers";
  readonly projectId: string;
  readonly workerThreadIds?: readonly string[];
}

export interface ManageLibraryItemCommand {
  readonly type: "ManageLibraryItem";
  readonly projectId: string;
  readonly target: LibraryTarget;
  readonly action: LibraryAction;
  readonly expectedVersion: number;
}

export interface HandoffChatToCoordinatorCommand {
  readonly type: "HandoffChatToCoordinator";
  /** 引き継ぎ前の所属。未所属の場合のみプロジェクトを指定する。 */
  readonly projectId: string;
  readonly threadId: string;
  readonly destination?: Exclude<ChatDestination, { readonly kind: "unfiled" }>;
  readonly expectedRevision?: number;
  readonly userMessageId?: string;
  readonly turnId?: string;
}

export interface MoveChatCommand {
  readonly type: "MoveChat";
  /** 移動前の購読先。別端末で移動済みなら操作を拒否する。 */
  readonly projectId: string;
  readonly threadId: string;
  readonly destination: ChatDestination;
  readonly expectedRevision?: number;
}

// 1 回の作成要求で daemon が起動する Git 検証の件数を制限する。
export const MAX_INITIAL_REPOSITORIES = 64;

export interface GroupCreationOptions {
  readonly repoGroupId?: string;
  readonly expectedGroupVersion?: number;
  readonly initialIntake?: { readonly dispatchId: string; readonly text: string };
  readonly permissionMode?: PermissionMode;
  readonly sharedWriteGroupRepoIds?: readonly string[];
}
export interface GroupDefaultUpdate {
  readonly alsoUpdateGroupDefault?: boolean;
  readonly expectedRepoGroupId?: string;
  readonly expectedGroupVersion?: number;
}
type GroupSettings = Pick<
  UpdateProjectSettingsCommand,
  | "maxConcurrentWorkers"
  | "permissionMode"
  | "routingPreset"
  | "slotProfileOverrides"
  | "slotRouteOverrides"
  | "engineAccountOverrides"
  | "worktreeSetupScript"
  | "worktreeCopyPaths"
> & {
  readonly defaultCoordinatorEngine?: EngineId;
  readonly defaultWorkerEngine?: EngineId;
  readonly repositories?: readonly Omit<import("./domain.js").RepoGroupRepository, "repoGroupId">[];
};
// UDS の検証済み capability からのみ生成する。ClientCommandPayload に含めない。
export interface GroupCoordinatorAction {
  readonly type: "GroupCoordinatorAction";
  readonly projectId: string;
  readonly repoGroupId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly trustLevel: "trusted" | "untrusted";
  readonly ledgerTrust: "trusted" | "untrusted";
  readonly originMessageId: string;
  readonly tool: "send_to_project" | "create_project_and_dispatch" | "propose_project_close";
  readonly args: Readonly<Record<string, unknown>>;
}

export type RepoGroupCommand = { readonly projectId: string } & (
  | {
      readonly type: "SendGroupPrompt";
      readonly repoGroupId: string;
      readonly text: string;
      /** 未編集の下書きは再送時も同じ WS commandId を使う。配送ツールの ID とは独立。 */
      readonly draftId?: string;
    }
  | {
      readonly type: "CancelGroupCoordinatorTurn";
      readonly repoGroupId: string;
      readonly turnId: string;
    }
  | ({
      readonly type: "CreateRepoGroup";
      readonly repoGroupId: string;
      readonly name: string;
    } & GroupSettings)
  | {
      readonly type: "CreateRepoGroupFromProject";
      readonly repoGroupId: string;
      readonly name: string;
    }
  | ({
      readonly type: "UpdateRepoGroup";
      readonly repoGroupId: string;
      readonly expectedVersion: number;
    } & (
      | (GroupSettings & { readonly name?: string; readonly contextEdit?: never })
      | ({ readonly [K in keyof GroupSettings | "name"]?: never } & {
          readonly contextEdit: {
            readonly docName: import("./domain.js").RepoGroupContextDoc["docName"];
            readonly expectedDocVersion: number;
            readonly sections: readonly import("./domain.js").SharedContextSection[];
          };
        })
    ))
  | {
      readonly type: "AssignProjectRepoGroup";
      readonly repoGroupId: string | null;
      readonly expectedGroupVersion?: number;
      readonly repositoryLinks?: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "ReleaseProjectIntake";
      readonly repoGroupId: string;
      readonly intakeId: string;
    }
  | {
      readonly type: "CancelProjectIntakeReservation";
      readonly repoGroupId: string;
      readonly intakeId: string;
    }
  | {
      readonly type: "EnqueueProjectIntake";
      readonly repoGroupId?: string;
      readonly dispatchId: string;
      readonly targets: readonly { readonly projectId: string; readonly text: string }[];
    }
  | ({
      readonly type: "CloseProject";
      readonly disableSubscriptionIds?: readonly string[];
      readonly expectedSubscriptionUpdatedAt?: Readonly<Record<string, number>>;
    } & (
      | {
          readonly promotion?: never;
          readonly repoGroupId?: string;
          readonly expectedGroupVersion?: number;
        }
      | {
          readonly repoGroupId: string;
          readonly expectedGroupVersion: number;
          readonly promotion: {
            readonly expectedDocVersion: number;
            readonly sections: readonly import("./domain.js").SharedContextSection[];
          };
        }
    ))
);
export interface StartIntakeTurnCommand {
  readonly type: "StartIntakeTurn";
  readonly projectId: string;
  readonly threadId: string;
}
export interface CreateProjectCommand extends GroupCreationOptions {
  readonly primaryKind?: ProjectRepositoryKind;
  readonly additionalRepositories?: readonly {
    rootPath: string;
    checkoutIdentity: string;
    kind?: ProjectRepositoryKind;
  }[];
  readonly type: "CreateProject";
  readonly checkoutIdentity?: string;
  readonly projectId: string;
  readonly repoId?: string;
  readonly primaryThreadId: string;
  readonly name: string;
  readonly rootPath?: string;
  readonly defaultBaseBranch?: string;
  readonly defaultCoordinatorEngine: EngineId;
  readonly defaultWorkerEngine: EngineId;
  readonly worktreeSetupScript?: string | null;
  readonly worktreeCopyPaths?: readonly string[];
}

export interface AttachRepositoryCommand {
  readonly kind?: ProjectRepositoryKind;
  readonly type: "AttachRepository";
  readonly checkoutIdentity?: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly rootPath: string;
  readonly defaultBaseBranch: string;
}

export type RepositorySelectionCommand = {
  readonly projectId: string;
  readonly repoId: string;
} & (
  | { readonly type: "DetachRepository" }
  | { readonly type: "SetPrimaryRepository" }
  | { readonly type: "SetFolderSharedWrite"; readonly sharedWrite: boolean }
);

export interface CreateThreadCommand {
  readonly type: "CreateThread";
  readonly repoId?: string | null;
  readonly projectId: string;
  readonly threadId: string;
  readonly role: ThreadRole;
  readonly origin: ThreadOrigin;
  readonly title: string;
  readonly preferredEngine: EngineId;
  readonly preferredModel?: string | null;
  readonly preferredEffort?: string | null;
  readonly parentThreadId?: string | null;
  readonly arenaGroupId?: string | null;
  readonly createWorktree?: boolean;
  readonly baseBranch?: string | null;
}

export interface WorkRequestTarget {
  readonly workRequestId?: string;
  readonly newWorkRequestTitle?: string;
}

export interface WorkRequestUpdate {
  readonly action: "create" | "update" | "chat_only" | "close" | "reopen";
  readonly workRequestId?: string;
  readonly userMessageId?: string;
  readonly title?: string;
  readonly next?: string | null;
  readonly awaitReply?: boolean | string | null;
  readonly outcome?: WorkRequestOutcome;
  readonly summary?: string;
}

export interface UpdateWorkRequestsCommand {
  readonly type: "UpdateWorkRequests";
  readonly projectId: string;
  readonly coordinatorThreadId: string;
  readonly coordinatorTurnId: string;
  readonly trustLevel: TrustLevel;
  readonly updates: readonly WorkRequestUpdate[];
}

export interface SetExecutionPlanHoldCommand {
  readonly type: "SetExecutionPlanHold";
  readonly projectId: string;
  readonly planId: string;
  readonly hold: boolean;
}

export interface CloseWorkRequestCommand {
  readonly type: "CloseWorkRequest";
  readonly outcome?: WorkRequestOutcome;
  readonly projectId: string;
  readonly workRequestId: string;
}

export interface ReopenWorkRequestCommand {
  readonly type: "ReopenWorkRequest";
  readonly projectId: string;
  readonly workRequestId: string;
}

export interface ClearQueuedThreadPromptCommand {
  readonly type: "ClearQueuedThreadPrompt";
  readonly projectId: string;
  readonly threadId: string;
  readonly queuedPromptId: string;
}

export interface SendPromptCommand {
  readonly deliverInboxItemIds?: readonly string[];
  readonly learnMode?: boolean;
  /** クライアントからの通常発話だけが予約できる。 */
  readonly queueIfBusy?: boolean;
  readonly deferAfterInterrupt?: boolean;
  readonly consumeQueuedPromptId?: string;
  readonly autoConsume?: boolean;
  readonly backgroundSources?: import("./domain.js").TurnAttention["backgroundSources"];
  readonly type: "SendPrompt";
  readonly targetWorkRequestId?: string | null;
  readonly surfaceSubmission?: import("./surface.js").SurfaceSubmission;
  readonly attachments?: readonly import("./attachments.js").PromptAttachment[];
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly text: string;
  readonly triggerKind?: TurnTriggerKind;
  readonly trustLevel?: TrustLevel;
  readonly promoteTaskId?: string;
  readonly promoteQueued?: boolean;
  readonly reviewGeneration?: {
    readonly turnId: string | null;
    readonly checkpoint: string | null;
  };
}

export interface UpdateThreadPermissionModeCommand {
  readonly type: "UpdateThreadPermissionMode";
  readonly projectId: string;
  readonly threadId: string;
  readonly permissionMode: PermissionMode | null;
}

export interface SwitchEngineCommand {
  readonly type: "SwitchEngine";
  readonly projectId: string;
  readonly threadId: string;
  readonly engine: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
}

/** 経路を省略した場合は、スレッドの現在の設定で動いたものとして記録する。 */
export interface DispatchTurnCommand extends TurnExecutionRoute {
  readonly type: "DispatchTurn";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly engineSessionId: string | null;
  readonly repoId?: string | null;
  readonly startCheckpointRef?: string | null;
  readonly preambleBlobSha256?: string | null;
}

export interface StartTurnStreamingCommand {
  readonly type: "StartTurnStreaming";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
}

export interface StartMessageCommand {
  readonly type: "StartMessage";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly role: "assistant" | "thought";
}

export interface CompleteMessageCommand {
  readonly model?: string | null;
  readonly type: "CompleteMessage";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly text: string;
}

export interface RecordToolCallStartedCommand {
  readonly type: "RecordToolCallStarted";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly acpToolCallId: string;
  readonly toolName: string;
  readonly toolKind: string;
  readonly inputSummary: string;
}

export interface RecordToolCallCompletedCommand {
  readonly type: "RecordToolCallCompleted";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly status: "completed" | "failed" | "cancelled";
  readonly failureAttribution?: ToolFailureAttribution | null;
  readonly outputSummary?: string | null;
  readonly outputBlobSha256?: string | null;
  readonly toolName?: string;
  readonly toolKind?: string;
  readonly inputSummary?: string;
}

export interface RecordToolCallUpdatedCommand {
  readonly type: "RecordToolCallUpdated";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly toolName?: string;
  readonly toolKind?: string;
  readonly inputSummary?: string;
}

export interface ArchiveWorkersCommand {
  readonly type: "ArchiveWorkers";
  readonly taskOutcome?: "merged";
  readonly trustLevel?: TrustLevel;
  readonly projectId: string;
  readonly threadIds: readonly string[];
}

export interface RequestPermissionCommand {
  readonly type: "RequestPermission";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly permissionId: string;
  readonly engineGeneration: number;
  readonly acpRequestId: string;
  readonly toolName: string;
  readonly toolKind: string;
  readonly inputSummary: string;
  /** Omitted = `"trusted"`. */
  readonly trustLevel?: TrustLevel;
  readonly privileged?: true;
  /** Omitted = `"acp"`. */
  readonly origin?: PermissionOrigin;
  readonly subscriptionId?: string | null;
  readonly escalationReason?: PermissionEscalationReason | null;
}

export interface ResolvePermissionCommand {
  readonly type: "ResolvePermission";
  readonly projectId: string;
  readonly permissionId: string;
  readonly decision: PermissionDecision;
}

export interface CancelPermissionCommand {
  readonly type: "CancelPermission";
  readonly projectId: string;
  readonly permissionId: string;
  readonly reason?: string;
}

export interface RequestElicitationCommand {
  readonly type: "RequestElicitation";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly elicitationId: string;
  readonly engineGeneration: number;
  readonly acpRequestId: string;
  readonly toolCallId?: string | null;
  readonly sourceKind: ElicitationSourceKind;
  readonly delivery: ElicitationDeliveryMode;
  readonly trustLevel: TrustLevel;
  readonly subscriptionId?: string | null;
  readonly message: string;
  readonly requestedSchema: ElicitationFormSchema;
  readonly hasSecretField: boolean;
  readonly hasFreeformField: boolean;
  readonly autoResolutionAt?: number | null;
}

export interface CommitElicitationResolutionCommand {
  readonly type: "CommitElicitationResolution";
  readonly projectId: string;
  readonly elicitationId: string;
  readonly action: ElicitationAction;
  readonly redactedContent: ElicitationResponseContent | null;
}

export interface RecordElicitationDeliveredCommand {
  readonly type: "RecordElicitationDelivered";
  readonly projectId: string;
  readonly elicitationId: string;
}

export interface RecordElicitationDeliveryFailedCommand {
  readonly type: "RecordElicitationDeliveryFailed";
  readonly projectId: string;
  readonly elicitationId: string;
  readonly deliveryStatus?: "failed" | "unconfirmed";
}

export interface CancelElicitationCommand {
  readonly type: "CancelElicitation";
  readonly projectId: string;
  readonly elicitationId: string;
  readonly reason?: string;
}

export interface ResolveElicitationClientCommand {
  readonly type: "ResolveElicitation";
  readonly projectId: string;
  readonly elicitationId: string;
  readonly action: ElicitationAction;
  readonly content?: ElicitationResponseContent;
}

export interface BackgroundFeedback {
  readonly type: "RecordBackgroundTurnFeedback";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
}
export interface CancelTurnCommand {
  readonly type: "CancelTurn";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly reason?: string;
  readonly inflightMessages?: readonly {
    readonly messageId: string;
    readonly text: string;
  }[];
}

export interface CompleteTurnCommand {
  readonly checkpointChanged?: boolean;
  readonly reportedTokens?: number;
  readonly type: "CompleteTurn";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly repoId?: string | null;
  readonly endCheckpointRef?: string | null;
  readonly unresolvedMergeConflicts?: readonly string[];
}

export interface FailTurnCommand {
  readonly checkpointChanged?: boolean;
  readonly type: "FailTurn";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly errorKind: EngineErrorKind | string;
  readonly errorDetail: string;
  readonly repoId?: string | null;
  readonly endCheckpointRef?: string | null;
  readonly inflightMessages?: readonly {
    readonly messageId: string;
    readonly text: string;
  }[];
}

export interface InterruptTurnCommand {
  readonly type: "InterruptTurn";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly reason: string;
  readonly preservePendingHandover?: boolean;
  readonly inflightMessages?: readonly {
    readonly messageId: string;
    readonly text: string;
  }[];
}

export interface ExpirePendingPermissionsCommand {
  readonly type: "ExpirePendingPermissions";
  readonly projectId: string;
  readonly permissionIds: readonly string[];
  readonly elicitationIds?: readonly string[];
  readonly unconfirmedElicitationIds?: readonly string[];
  readonly decisionIds?: readonly string[];
  readonly reason?: string;
}

export interface RecordWorktreeCreatedCommand {
  readonly reviewTargetTreeHash?: string;
  readonly reviewTargetTurnId?: string | null;
  readonly type: "RecordWorktreeCreated";
  readonly projectId: string;
  readonly worktree: ThreadWorktreeInfo;
}

export interface RecordWorktreeRemovedCommand {
  readonly type: "RecordWorktreeRemoved";
  readonly projectId: string;
  readonly threadId: string;
  readonly repoId: string;
}

export interface UpdateConflictsCommand {
  readonly type: "UpdateConflicts";
  readonly projectId: string;
  readonly threadId: string;
  readonly conflicts: readonly ThreadConflictInfo[];
}

export interface RecordPullRequestCreatedCommand {
  readonly type: "RecordPullRequestCreated";
  readonly projectId: string;
  readonly pr: PullRequestInfo;
  /** Optional runtime-only decision metadata when triggered via `ResolveDecision` (`create_pr`/`pr`). */
  readonly decisionResolution?: {
    readonly decisionId: string;
    readonly optionId: string;
    readonly responseNote?: string | null;
    readonly recordToDecisionsDoc?: boolean;
  };
}

export interface UpdateGoalDocumentCommand {
  readonly type: "UpdateGoalDocument";
  readonly projectId: string;
  readonly sections: readonly SharedContextSection[];
  readonly expectedVersion?: number;
}

export interface AppendContextEntryCommand {
  readonly type: "AppendContextEntry";
  readonly projectId: string;
  readonly entryId: string;
  readonly docName: SharedContextEntryDocName;
  readonly authorRole: SharedContextAuthorRole;
  readonly sourceThreadId?: string | null;
  readonly title: string;
  readonly body: string;
}

export interface ReplaceContextSectionCommand {
  readonly type: "ReplaceContextSection";
  readonly projectId: string;
  readonly docName: "goal" | "architecture";
  readonly sectionId: string;
  readonly heading: string;
  readonly body: string;
  readonly expectedVersion: number;
  readonly actorRole?: SharedContextAuthorRole;
}

export interface ProposeContextCurationCommand
  extends Pick<
    SharedContextCurationProposal,
    "projectId" | "proposerThreadId" | "summary" | "sectionUpserts" | "entryRetirements"
  > {
  readonly type: "ProposeContextCuration";
  readonly proposalId: string;
  readonly expectedArchVersion?: number;
}
export interface ReviewContextCurationCommand {
  readonly type: "ReviewContextCuration";
  readonly projectId: string;
  readonly proposalId: string;
  readonly decision: "accept" | "reject";
}
export interface RevertContextCurationCommand {
  readonly type: "RevertContextCuration";
  readonly projectId: string;
  readonly curationId: string;
}
export interface ProposeContextUpdateCommand {
  readonly trustLevel?: TrustLevel;
  readonly type: "ProposeContextUpdate";
  readonly projectId: string;
  readonly proposalId: string;
  readonly workerThreadId: string;
  readonly targetDoc: SharedContextProposalTargetDoc;
  readonly title: string;
  readonly body: string;
}

export interface ReviewContextProposalCommand {
  readonly type: "ReviewContextProposal";
  readonly projectId: string;
  readonly proposalId: string;
  readonly decision: "accept" | "reject";
  readonly reviewerRole?: SharedContextAuthorRole;
  readonly reviewerThreadId?: string | null;
  readonly entryId?: string;
  readonly sectionId?: string;
}

export interface UpsertTaskCommand {
  readonly type: "UpsertTask";
  readonly projectId: string;
  readonly task: TaskItem;
}

export interface UpdateTaskStatusCommand {
  readonly type: "UpdateTaskStatus";
  readonly projectId: string;
  readonly taskId: string;
  readonly status: TaskStatus;
}

export interface ResumeAutonomousLoopCommand {
  readonly type: "ResumeAutonomousLoop";
  readonly projectId: string;
  readonly threadId?: string;
}

export interface PauseAutonomousLoopCommand {
  readonly type: "PauseAutonomousLoop";
  readonly projectId: string;
  readonly threadId: string;
  readonly consecutiveTurns: number;
  readonly reason: string;
}

export interface SpawnWorkerFromMcpCommand extends WorkRequestTarget {
  readonly additionalWriteRepoIds?: readonly string[];
  readonly type: "SpawnWorkerFromMcp";
  readonly repoId?: string | null;
  readonly projectId: string;
  readonly coordinatorThreadId: string;
  readonly coordinatorTurnId: string;
  readonly callerRole: ThreadRole;
  readonly trustLevel: TrustLevel;
  readonly workerThreadId: string;
  readonly taskId: string;
  readonly initialTurnId: string;
  readonly initialUserMessageId: string;
  readonly taskTitle: string;
  readonly prompt: string;
  readonly promptHash: string;
  readonly dedupIntentKey?: string;
  readonly engine?: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly baseBranch?: string | null;
  readonly origin?: ThreadOrigin;
  readonly arenaGroupId?: string | null;
  readonly permissionId?: string;
  readonly readOnly?: boolean;
  readonly requiresDetachedWorktree?: boolean;
  readonly routing?: WorkerRoutingMetadata | null;
}

export interface RecordWorkerFinishedCommand {
  readonly type: "RecordWorkerFinished";
  readonly projectId: string;
  readonly workerThreadId: string;
  readonly turnId?: string | null;
  readonly status: WorkerFinishStatus;
  readonly summary: string;
  readonly nextSteps?: string | null;
  readonly inboxItemId?: string;
}

export interface RecordWorkerCheckpointCommand {
  readonly type: "RecordWorkerCheckpoint";
  readonly projectId: string;
  readonly workerThreadId: string;
  readonly turnId?: string | null;
  readonly summary: string;
  readonly nextSteps: string;
}

export interface EnqueueInboxItemCommand {
  readonly type: "EnqueueInboxItem";
  readonly projectId: string;
  readonly itemId: string;
  readonly threadId: string;
  readonly kind: InboxItemKind;
  readonly refId: string;
  readonly refRev: number;
  readonly wakes: boolean;
  readonly trustLevel?: TrustLevel;
  readonly summary?: string;
}

export interface DeliverInboxBatchCommand {
  readonly type: "DeliverInboxBatch";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly itemIds: readonly string[];
  readonly triggerKind?: TurnTriggerKind;
}

export interface RequeueInboxBatchCommand {
  readonly type: "RequeueInboxBatch";
  readonly projectId: string;
  readonly threadId: string;
  readonly deliveredTurnId: string;
  readonly itemIds?: readonly string[];
}

export interface RecordCoordinatorViolationCommand {
  readonly type: "RecordCoordinatorViolation";
  readonly projectId: string;
  readonly violationId: string;
  readonly threadId: string;
  readonly turnId?: string | null;
  readonly kind: CoordinatorViolationKind;
  readonly detail: string;
  readonly revertedFiles?: readonly string[];
}

export interface BtwRequestedCommand {
  readonly type: "BtwRequested";
  readonly repoId?: string | null;
  readonly projectId: string;
  readonly coordinatorThreadId: string;
  readonly workerThreadId: string;
  readonly chipId: string;
  readonly initialTurnId: string;
  readonly initialUserMessageId: string;
  readonly text: string;
  readonly title?: string;
  readonly taskId?: string;
  readonly inboxItemId?: string;
  readonly mentions?: readonly string[];
  readonly engine?: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly fromThreadId?: string | null;
  readonly fromCommit?: string | null;
  readonly readOnly?: boolean;
  readonly selectedWorkerThreadId?: string | null;
  readonly baseBranch?: string | null;
}

export interface ForkThreadCommand {
  readonly type: "ForkThread";
  readonly projectId: string;
  readonly sourceThreadId: string;
  readonly newThreadId: string;
  readonly fromSeq?: number | null;
  readonly fromCommit?: string | null;
  readonly engine?: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly title?: string;
  readonly baseBranch?: string | null;
  readonly taskId?: string;
}

export interface StartArenaCommand extends WorkRequestTarget {
  readonly coordinatorTurnId?: string;
  readonly type: "StartArena";
  readonly permissionMode?: PermissionMode | null;
  readonly repoId?: string | null;
  readonly projectId: string;
  readonly arenaGroupId: string;
  readonly sourceThreadId: string;
  readonly sourceSeq: number;
  readonly title: string;
  readonly prompt: string;
  readonly baseCommit: string;
  readonly contextVersion: number;
  readonly contextSnapshotSha256?: string | null;
  readonly engines: readonly EngineId[];
  readonly workerThreadIds: readonly string[];
  readonly initialTurnIds: readonly string[];
  readonly initialUserMessageIds: readonly string[];
  readonly taskIds?: readonly string[];
  readonly baseBranch?: string | null;
  readonly baseRemoteRef?: string | null;
  readonly dedupKey?: string;
  readonly trustLevel?: TrustLevel;
  readonly permissionId?: string;
  readonly sourceTurnId?: string;
}

export interface AdoptArenaWinnerCommand {
  readonly type: "AdoptArenaWinner";
  readonly projectId: string;
  readonly arenaGroupId: string;
  readonly winnerThreadId: string;
  readonly strategy?: "merge" | "pr";
  readonly prTitle?: string;
  readonly prBody?: string;
}

export interface FinalizeArenaAdoptionCommand {
  readonly type: "FinalizeArenaAdoption";
  readonly projectId: string;
  readonly arenaGroupId: string;
  readonly winnerThreadId: string;
  readonly strategy?: "merge" | "pr";
  readonly adoptedCommit?: string | null;
  readonly mergedIntoBranch?: string | null;
  readonly prUrl?: string | null;
}

export interface DiscardArenaCommand {
  readonly type: "DiscardArena";
  readonly projectId: string;
  readonly arenaGroupId: string;
}

export interface ScheduleReminderCommand {
  readonly scheduledBy?: "user" | "coordinator";
  readonly type: "ScheduleReminder";
  readonly projectId: string;
  readonly threadId: string;
  readonly remindAt: number;
  readonly note?: string | null;
}

export interface CancelReminderCommand {
  readonly type: "CancelReminder";
  readonly projectId: string;
  readonly threadId: string;
}

export interface TriggerDueReminderCommand {
  readonly type: "TriggerDueReminder";
  readonly projectId: string;
  readonly threadId: string;
  readonly inboxItemId?: string;
  readonly triggeredAt?: number;
  readonly expectedRemindAt?: number;
}

export interface RecordQuotaFailureCommand {
  readonly type: "RecordQuotaFailure";
  readonly projectId: string;
  readonly threadId: string;
  readonly engine: EngineId;
  readonly errorDetail: string;
  readonly suggestionId: string;
  readonly cooldownMs?: number;
  readonly limitKind?: EngineLimitKind | null;
  readonly providerResetsAt?: number | null;
  readonly turnId?: string | null;
  readonly failoverTurnId?: string;
  readonly failoverUserMessageId?: string;
  readonly suppressAutoFailover?: boolean;
}

export interface ResetCircuitBreakerCommand {
  readonly type: "ResetCircuitBreaker";
  readonly projectId: string;
  readonly engine: EngineId;
  readonly state?: CircuitBreakerState;
  readonly expectedOpenedAt?: number | null;
  readonly expectedConsecutiveQuotaErrors?: number;
  readonly skipThreadIds?: readonly string[];
}

export interface FlushPendingFailoverHandoverCommand {
  readonly type: "FlushPendingFailoverHandover";
  readonly projectId: string;
  readonly threadId: string;
}

export interface AcceptFailoverCommand {
  readonly type: "AcceptFailover";
  readonly projectId: string;
  readonly suggestionId: string;
  readonly targetEngine?: EngineId;
  readonly failoverTurnId?: string;
  readonly failoverUserMessageId?: string;
}

export interface DismissFailoverCommand {
  readonly type: "DismissFailover";
  readonly projectId: string;
  readonly suggestionId: string;
}

export interface UpdateProjectSettingsCommand extends GroupDefaultUpdate {
  readonly engineAccountOverrides?: EngineAccountOverridesPatch;
  readonly type: "UpdateProjectSettings";
  readonly permissionMode?: PermissionMode;
  readonly projectId: string;
  readonly autoFailoverEnabled?: boolean;
  readonly worktreeSetupScript?: string | null;
  readonly worktreeCopyPaths?: readonly string[];
  readonly maxConcurrentWorkers?: number;
  readonly maxAutonomousTurns?: number;
  readonly routingPreset?: RoutingPreset;
  readonly requireIndependentReview?: boolean;
  readonly slotProfileOverrides?: Readonly<Partial<Record<RoutingSlot, string | null>>>;
  readonly slotRouteOverrides?: SlotRouteOverridesPatch;
  readonly autoRepairEnabled?: boolean;
  readonly maxRepairAttempts?: MaxRepairAttempts;
}

export interface BatchResolvePermissionsCommand {
  readonly type: "BatchResolvePermissions";
  readonly projectId: string;
  readonly permissionIds: readonly string[];
  readonly decision: PermissionDecision;
}

export interface CreateSubscriptionCommand extends WorkRequestTarget {
  readonly coordinatorTurnId?: string;
  readonly type: "CreateSubscription";
  readonly projectId: string;
  readonly subscriptionId: string;
  readonly name: string;
  readonly config: SubscriptionConfig;
  readonly enabled: boolean;
}

export interface UpdateSubscriptionCommand extends WorkRequestTarget {
  readonly coordinatorTurnId?: string;
  readonly type: "UpdateSubscription";
  readonly projectId: string;
  readonly subscriptionId: string;
  readonly name?: string;
  /** Must keep the same `source` as the existing record. */
  readonly config?: SubscriptionConfig;
  readonly enabled?: boolean;
}

export interface DeleteSubscriptionCommand {
  readonly type: "DeleteSubscription";
  readonly onlyStoppedPrWatch?: boolean;
  readonly projectId: string;
  readonly subscriptionId: string;
}

/** Watcher-internal: an external event fired; enqueues an inbox item for the Coordinator. */
export interface RecordSubscriptionTriggerCommand {
  readonly prMerged?: true;
  readonly type: "RecordSubscriptionTrigger";
  readonly projectId: string;
  readonly trigger: SubscriptionTriggerPayload;
  readonly coordinatorThreadId: string;
  readonly inboxItemId: string;
  readonly cursorStateJson: string | null;
  readonly triggeredAt?: number;
  /** Config snapshot when the trigger was detected; rejects stale triggers after updates. */
  readonly expectedConfig?: SubscriptionConfig;
  /** Cursor the trigger was derived from; rejects results of an earlier one-shot watch run. */
  readonly expectedCursorStateJson?: string | null;
}

/** Watcher-internal: persist cursor progress and/or the last poll error without a trigger. */
export interface RecordSubscriptionPollStateCommand {
  readonly prMerged?: true;
  readonly type: "RecordSubscriptionPollState";
  readonly projectId: string;
  readonly subscriptionId: string;
  readonly cursorStateJson?: string | null;
  readonly lastError: string | null;
  /** Config snapshot when polling started; ignores stale poll state after updates. */
  readonly expectedConfig?: SubscriptionConfig;
  /** Cursor the poll started from; ignores results of an earlier one-shot watch run. */
  readonly expectedCursorStateJson?: string | null;
}

export interface UpdateRepositoryVerificationSpecCommand extends GroupDefaultUpdate {
  readonly type: "UpdateRepositoryVerificationSpec";
  readonly projectId: string;
  readonly repoId?: string;
  readonly commands: readonly VerificationCommandSpec[];
  readonly surfaceGlobs?: readonly string[];
  readonly testGlobs?: readonly string[];
  readonly artifactGlobs?: readonly string[];
}

export interface RunVerificationCommand {
  readonly type: "RunVerification";
  readonly projectId: string;
  readonly repoId?: string | null;
  readonly threadId: string;
  readonly runId?: string;
  readonly baseTarget?: "local" | "remote";
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
}

export interface ResolveDecisionCommand {
  readonly type: "ResolveDecision";
  readonly projectId: string;
  readonly decisionId: string;
  readonly optionId: string;
  readonly responseNote?: string | null;
  readonly recordToDecisionsDoc?: boolean;
  readonly extraAllowedCommands?: readonly ExtraAllowedCommandRule[];
  /** Internal runtime-only flag set after side-effecting Git adopt/PR/merge succeeded. */
  readonly gitActionCompleted?: boolean;
  /** Git 採用が成功した後にランタイムだけが付与する。 */
  readonly verifiedAdoption?: VerifiedAdoption;
}

export interface ObserveRepositoryBaseCommand {
  readonly type: "ObserveRepositoryBase";
  readonly projectId: string;
  readonly repoId: string;
  readonly baseBranch: string;
  readonly baseRef: string;
  readonly currentBaseSha: string;
  readonly observedAt?: number;
}

export interface RecordVerificationStartedCommand {
  readonly type: "RecordVerificationStarted";
  readonly projectId: string;
  readonly repoId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly baseRef: string | null;
  readonly baseSha: string;
  readonly headTreeHash: string;
  readonly checkpointRef?: string;
  readonly manualCheckpointCaptured?: boolean;
  readonly startedAt?: number;
}

export interface RequestVerificationApprovalCommand {
  readonly type: "RequestVerificationApproval";
  readonly projectId: string;
  readonly repoId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly baseRef: string | null;
  readonly baseSha: string;
  readonly headTreeHash: string;
  readonly mergedTreeHash: string | null;
  readonly verifiedCommitSha: string | null;
  readonly testDelta: TestDeltaSummary;
  readonly sandboxMode: VerificationSandboxMode;
  readonly reason: string;
  readonly decisionId?: string;
}

export interface RecordVerificationResultCommand {
  readonly type: "RecordVerificationResult";
  readonly projectId: string;
  readonly repoId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly status: Extract<
    VerificationRunStatus,
    "passed" | "failed" | "rejected" | "unmergeable" | "error"
  >;
  readonly baseRef?: string | null;
  readonly baseSha?: string | null;
  readonly headTreeHash?: string | null;
  readonly mergedTreeHash?: string | null;
  readonly verifiedCommitSha?: string | null;
  readonly executedCommandIds?: readonly string[];
  readonly failureKind?: VerificationFailureKind | null;
  readonly exitCode?: number | null;
  readonly failedCommandId?: string | null;
  readonly errorKind?: string | null;
  readonly logBlobSha256?: string | null;
  readonly logDigest?: string | null;
  readonly testDelta?: TestDeltaSummary;
  readonly conflictingFiles?: readonly string[];
  readonly sandboxMode?: VerificationSandboxMode | null;
  readonly envFingerprint?: string | null;
  readonly redGreenProof?: RedGreenProof | null;
  readonly endedAt?: number;
  readonly currentLocalBaseSha?: string | null;
  readonly mediaArtifacts?: readonly MediaArtifact[];
  readonly harvestWarnings?: readonly string[];
}

export interface InterruptInflightVerificationsCommand {
  readonly type: "InterruptInflightVerifications";
  readonly projectId: string;
  readonly runIds: readonly string[];
  readonly trainIds?: readonly string[];
  readonly workspaceRunIds?: readonly string[];
  readonly reason: string;
  readonly endedAt?: number;
}

export interface RecordReviewVerdictCommand {
  readonly type: "RecordReviewVerdict";
  readonly projectId: string;
  readonly repoId?: string | null;
  readonly verdictId: string;
  readonly reviewerThreadId: string;
  readonly targetThreadId: string;
  readonly targetTreeHash: string;
  readonly verdict: ReviewVerdictKind;
  readonly independence: ReviewIndependence;
  readonly reviewerFamily: ModelFamily;
  readonly summary: string;
  readonly findings: readonly ReviewFinding[];
  readonly createdAt?: number;
}

export interface SteerWorkerCommand extends WorkRequestTarget {
  readonly type: "SteerWorker";
  readonly coordinatorTurnId?: string;
  readonly projectId: string;
  readonly workerThreadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly feedbackPrompt: string;
  readonly coordinatorThreadId?: string;
}

export interface ExecutionPlanNodeInput {
  readonly review?: { readonly maxRounds?: number } | null;
  readonly nodeId: string;
  readonly stage: PlanNodeStage;
  readonly title: string;
  readonly prompt: string;
  readonly repoId?: string | null;
  readonly dependsOn?: readonly string[];
  readonly scopeHints?: readonly string[];
  readonly lockUpstreamTests?: boolean;
  readonly requestedSlot?: RoutingSlot | null;
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
}

export interface SubmitExecutionPlanCommand extends WorkRequestTarget {
  readonly coordinatorTurnId?: string;
  readonly type: "SubmitExecutionPlan";
  readonly projectId: string;
  readonly planId: string;
  readonly coordinatorThreadId: string;
  readonly title: string;
  readonly goal: string;
  readonly template?: ExecutionPlanTemplate;
  readonly planVersion?: 1 | 2;
  readonly nodes: readonly ExecutionPlanNodeInput[];
  readonly allowedRepoIds?: readonly string[];
  readonly extraAllowedCommands?: readonly ExtraAllowedCommandRule[];
  readonly decisionId?: string;
  readonly trustLevel?: TrustLevel;
}

export interface ProposePlanPatchCommand {
  readonly type: "ProposePlanPatch";
  readonly projectId: string;
  readonly planId: string;
  readonly coordinatorThreadId?: string;
  readonly expectedRevision: number;
  readonly reason: string;
  readonly addNodes?: readonly ExecutionPlanNodeInput[];
  readonly cancelNodeIds?: readonly string[];
  readonly decisionId?: string;
  readonly trustLevel?: TrustLevel;
}

export interface EscalateDecisionCommand {
  readonly type: "EscalateDecision";
  readonly projectId: string;
  readonly decisionId: string;
  readonly coordinatorThreadId?: string;
  readonly sourceRefId?: string;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly recommendedOptionId?: string | null;
  readonly blockedThreadIds: readonly string[];
  readonly blockedNodeIds?: readonly string[];
  readonly impactSummary?: string;
  readonly reason?: string | null;
  readonly trustLevel?: TrustLevel;
}

export interface RunIntegrationTrainCommand {
  readonly type: "RunIntegrationTrain";
  readonly projectId: string;
  readonly repoId?: string | null;
  readonly threadIds: readonly string[];
  readonly planId?: string | null;
  readonly targetNodeId?: string | null;
  readonly baseTarget?: "local" | "remote";
  readonly trainId?: string;
}

export interface RecordIntegrationTrainCommand {
  readonly type: "RecordIntegrationTrain";
  readonly projectId: string;
  readonly train: IntegrationTrain;
  readonly verificationRun?: VerificationRun | null;
  readonly mediaArtifacts?: readonly MediaArtifact[];
}

export interface RequestIntegrationTrainApprovalCommand {
  readonly type: "RequestIntegrationTrainApproval";
  readonly projectId: string;
  readonly repoId: string;
  readonly trainId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly baseTarget?: "local" | "remote";
  readonly baseRef: string | null;
  readonly baseSha: string;
  readonly combinedTreeHash: string;
  readonly verifiedCommitSha: string;
  readonly testDelta: TestDeltaSummary;
  readonly sandboxMode: VerificationSandboxMode;
  readonly reason: string;
  readonly specHash?: string;
  readonly decisionId?: string;
}

export interface RecordRoutingRecommendationDecisionCommand {
  readonly type: "RecordRoutingRecommendationDecision";
  readonly projectId: string;
  readonly recommendation: RoutingRecommendation;
  readonly decisionId?: string;
  readonly dismissCooldownMs?: number;
}

/** Coordinator の `propose_routing_update`。設定は変えず、承認用の Decision だけを作る。 */
export interface ProposeRoutingUpdateFromMcpCommand {
  readonly type: "ProposeRoutingUpdateFromMcp";
  readonly projectId: string;
  readonly decisionId: string;
  readonly coordinatorThreadId: string;
  readonly callerRole: ThreadRole;
  readonly trustLevel: TrustLevel;
  readonly patch: RoutingUpdatePatch;
}

export interface FinalizeIntegrationTrainAdoptionCommand {
  readonly type: "FinalizeIntegrationTrainAdoption";
  readonly projectId: string;
  readonly trainId: string;
  readonly strategy?: "merge" | "pr";
  readonly adoptedCommit?: string | null;
  readonly mergedIntoBranch?: string | null;
  readonly prUrl?: string | null;
  readonly decisionResolution?: {
    readonly decisionId: string;
    readonly optionId: string;
    readonly responseNote?: string | null;
    readonly recordToDecisionsDoc?: boolean;
  };
}

export interface RecordCrossRepoLinkedPrsCommand {
  readonly type: "RecordCrossRepoLinkedPrs";
  readonly projectId: string;
  readonly planId: string;
  readonly linkedPrUrlsByRepoId: Readonly<Record<string, string>>;
}

export interface RecordCrossRepoRepoAdoptedCommand {
  readonly type: "RecordCrossRepoRepoAdopted";
  readonly projectId: string;
  readonly planId: string;
  readonly decisionId: string;
  readonly repoId: string;
  readonly threadIds: readonly string[];
  readonly trainId?: string;
  readonly adoptedCommit: string;
  readonly mergedIntoBranch: string;
}

export interface RunWorkspaceVerificationCommand {
  readonly type: "RunWorkspaceVerification";
  readonly projectId: string;
  readonly threadId: string;
  readonly commands: readonly VerificationCommandSpec[];
  readonly runId?: string;
}

export interface RecordWorkspaceVerificationResultCommand {
  readonly type: "RecordWorkspaceVerificationResult";
  readonly projectId: string;
  readonly run: WorkspaceVerificationRun;
  readonly mediaArtifacts?: readonly MediaArtifact[];
  readonly harvestWarnings?: readonly string[];
}

export interface RecordMediaArtifactsCommand {
  readonly type: "RecordMediaArtifacts";
  /** Project ID, or `CHAT_SCOPE` (`"@chats"`) for unfiled chats. */
  readonly projectId: string;
  readonly threadId: string;
  readonly artifacts: readonly MediaArtifact[];
}

export interface EvictMediaArtifactsCommand {
  readonly type: "EvictMediaArtifacts";
  /** Project ID, or `CHAT_SCOPE` (`"@chats"`) for unfiled chats. */
  readonly projectId: string;
  readonly artifactIds: readonly string[];
  readonly evictedAt: number;
  readonly reason: "quota" | "retention";
}

export interface RequestWorkspaceVerificationApprovalCommand {
  readonly type: "RequestWorkspaceVerificationApproval";
  readonly projectId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly turnId?: string | null;
  readonly manifestSha256: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly commands: readonly VerificationCommandSpec[];
  readonly sandboxMode: VerificationSandboxMode;
  readonly reason: string;
  readonly decisionId?: string;
  readonly startedAt?: number;
}

export type PrivilegedCommand = { readonly operationId: string; readonly projectId: string } & (
  | ({
      type: "RequestPrivilegedCommand";
      threadId: string;
      hostId: string;
      requestDigest: string;
    } & PrivilegedCommandRequest)
  | { type: "ResolvePrivilegedCommand"; decision: "approved" | "denied"; requestDigest: string }
  | { type: "StartPrivilegedCommand" }
  | {
      type: "FinishPrivilegedCommand";
      exitCode: number | null;
      failure?: "authentication_failed" | "askpass_protocol_error";
    }
  | { type: "CancelPrivilegedCommand" }
  | {
      type: "ExpirePrivilegedCommand";
      stage: "approval" | "secret";
      reason: "timeout" | "daemon_restart";
    }
  | {
      type: "InterruptPrivilegedCommand";
      outcome: "not_started" | "unknown";
      failure: PrivilegedCommandFailure;
    }
);

export type ProposedChange =
  | CreateSubscriptionCommand
  | UpdateSubscriptionCommand
  | DeleteSubscriptionCommand
  | UpdateGoalDocumentCommand;
export type Command =
  | GroupCoordinatorAction
  | RepoGroupCommand
  | StartIntakeTurnCommand
  | {
      readonly type: "StartTriage";
      readonly projectId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly itemIds: readonly string[];
    }
  | {
      readonly type: "FinishTriage";
      readonly unavailable?: boolean;
      readonly projectId: string;
      readonly turnId: string;
      readonly output: string;
      readonly reportedTokens?: number;
    }
  | {
      readonly type: "CoordinatorRequest";
      readonly tool: "propose_goal" | "propose_subscription" | "schedule_followup";
      readonly projectId: string;
      readonly threadId: string;
      readonly args: Record<string, unknown>;
      readonly decisionId: string;
    }
  | PrivilegedCommand
  | StartChatCommand
  | MoveChatCommand
  | TrashPastArenasCommand
  | TrashArchivedWorkersCommand
  | ManageLibraryItemCommand
  | CreateProjectCommand
  | AttachRepositoryCommand
  | RepositorySelectionCommand
  | CreateThreadCommand
  | SendPromptCommand
  | ClearQueuedThreadPromptCommand
  | {
      readonly type: "HoldQueuedThreadPrompt";
      readonly projectId: string;
      readonly threadId: string;
      readonly queuedPromptId: string;
    }
  | {
      readonly type: "RecordThreadStartup";
      readonly projectId: string;
      readonly threadId: string;
      readonly startup: import("./domain.js").ThreadStartupState | null;
    }
  | UpdateThreadPermissionModeCommand
  | SwitchEngineCommand
  | DispatchTurnCommand
  | StartTurnStreamingCommand
  | StartMessageCommand
  | CompleteMessageCommand
  | {
      readonly type: "ResolveReplyModels";
      readonly projectId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly messageIds: readonly string[];
      readonly model: string;
    }
  | {
      readonly type: "RecordHtmlArtifact";
      readonly surfaceId?: string;
      readonly projectId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly artifactId: string;
      readonly title: string;
      readonly sha256: string;
      readonly byteLength: number;
      readonly untrusted: boolean;
    }
  | RecordToolCallStartedCommand
  | RecordToolCallUpdatedCommand
  | RecordToolCallCompletedCommand
  | SetExecutionPlanHoldCommand
  | CloseWorkRequestCommand
  | ReopenWorkRequestCommand
  | UpdateWorkRequestsCommand
  | ArchiveWorkersCommand
  | RequestPermissionCommand
  | ResolvePermissionCommand
  | CancelPermissionCommand
  | RequestElicitationCommand
  | CommitElicitationResolutionCommand
  | RecordElicitationDeliveredCommand
  | RecordElicitationDeliveryFailedCommand
  | CancelElicitationCommand
  | {
      readonly type: "RecordTurnUsage";
      readonly projectId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly reportedTokens: number;
    }
  | BackgroundFeedback
  | {
      readonly type: "DeclareTurnDisposition";
      readonly threadId: string;
      readonly projectId: string;
      readonly turnId: string;
      readonly outcome: "silent" | "briefing";
      readonly headline?: string;
      readonly reasonCode?: string;
    }
  | CancelTurnCommand
  | CompleteTurnCommand
  | FailTurnCommand
  | InterruptTurnCommand
  | ExpirePendingPermissionsCommand
  | RecordWorktreeCreatedCommand
  | RecordWorktreeRemovedCommand
  | UpdateConflictsCommand
  | RecordPullRequestCreatedCommand
  | UpdateGoalDocumentCommand
  | AppendContextEntryCommand
  | ReplaceContextSectionCommand
  | ProposeContextUpdateCommand
  | ProposeContextCurationCommand
  | ReviewContextCurationCommand
  | RevertContextCurationCommand
  | ReviewContextProposalCommand
  | UpsertTaskCommand
  | UpdateTaskStatusCommand
  | ResumeAutonomousLoopCommand
  | PauseAutonomousLoopCommand
  | SpawnWorkerFromMcpCommand
  | RecordWorkerFinishedCommand
  | RecordWorkerCheckpointCommand
  | EnqueueInboxItemCommand
  | DeliverInboxBatchCommand
  | RequeueInboxBatchCommand
  | RecordCoordinatorViolationCommand
  | BtwRequestedCommand
  | ForkThreadCommand
  | StartArenaCommand
  | AdoptArenaWinnerCommand
  | FinalizeArenaAdoptionCommand
  | DiscardArenaCommand
  | ScheduleReminderCommand
  | CancelReminderCommand
  | TriggerDueReminderCommand
  | RecordQuotaFailureCommand
  | ResetCircuitBreakerCommand
  | FlushPendingFailoverHandoverCommand
  | AcceptFailoverCommand
  | DismissFailoverCommand
  | UpdateProjectSettingsCommand
  | BatchResolvePermissionsCommand
  | CreateSubscriptionCommand
  | UpdateSubscriptionCommand
  | DeleteSubscriptionCommand
  | RecordSubscriptionTriggerCommand
  | RecordSubscriptionPollStateCommand
  | UpdateRepositoryVerificationSpecCommand
  | RunVerificationCommand
  | ResolveDecisionCommand
  | ObserveRepositoryBaseCommand
  | RecordVerificationStartedCommand
  | RequestVerificationApprovalCommand
  | RecordVerificationResultCommand
  | InterruptInflightVerificationsCommand
  | RecordReviewVerdictCommand
  | SteerWorkerCommand
  | SubmitExecutionPlanCommand
  | ProposePlanPatchCommand
  | EscalateDecisionCommand
  | RunIntegrationTrainCommand
  | RequestIntegrationTrainApprovalCommand
  | RecordIntegrationTrainCommand
  | FinalizeIntegrationTrainAdoptionCommand
  | RecordCrossRepoLinkedPrsCommand
  | RecordCrossRepoRepoAdoptedCommand
  | RunWorkspaceVerificationCommand
  | RecordWorkspaceVerificationResultCommand
  | RequestWorkspaceVerificationApprovalCommand
  | RecordRoutingRecommendationDecisionCommand
  | ProposeRoutingUpdateFromMcpCommand
  | RecordMediaArtifactsCommand
  | EvictMediaArtifactsCommand;

export type ClientCommandPayload =
  | RepoGroupCommand
  | HandoffChatToCoordinatorCommand
  | BackgroundFeedback
  | (Omit<StartChatCommand, "projectId" | "turnId" | "engine"> & {
      readonly projectId?: string | null;
      readonly turnId?: string;
      readonly engine?: EngineId;
    })
  | MoveChatCommand
  | TrashPastArenasCommand
  | TrashArchivedWorkersCommand
  | ManageLibraryItemCommand
  | (Omit<AttachRepositoryCommand, "repoId" | "defaultBaseBranch" | "checkoutIdentity"> & {
      readonly repoId?: string;
      readonly defaultBaseBranch?: string;
    })
  | RepositorySelectionCommand
  | (GroupCreationOptions & {
      readonly type: "CreateProject";
      readonly additionalRootPaths?: readonly string[];
      readonly name?: string;
      readonly rootPath?: string;
      readonly defaultBaseBranch?: string;
      readonly defaultCoordinatorEngine?: EngineId;
      readonly defaultWorkerEngine?: EngineId;
      readonly projectId?: string;
      readonly repoId?: string;
      readonly primaryThreadId?: string;
    })
  | {
      readonly type: "CreateThread";
      readonly repoId?: string | null;
      readonly projectId: string;
      readonly title: string;
      readonly role?: ThreadRole;
      readonly origin?: ThreadOrigin;
      readonly preferredEngine?: EngineId;
      readonly threadId?: string;
      readonly createWorktree?: boolean;
      readonly baseBranch?: string;
      readonly model?: string;
      readonly effort?: string;
    }
  | ClearQueuedThreadPromptCommand
  | {
      readonly type: "SendPrompt";
      readonly consumeQueuedPromptId?: string;
      readonly learnMode?: boolean;
      readonly targetWorkRequestId?: string | null;
      readonly surfaceSubmission?: import("./surface.js").SurfaceSubmission;
      readonly attachments?: readonly import("./attachments.js").PromptAttachment[];
      readonly projectId: string;
      readonly threadId: string;
      readonly userMessageId: string;
      readonly text: string;
      readonly turnId?: string;
    }
  | {
      readonly type: "ResolvePermission";
      readonly projectId: string;
      readonly permissionId: string;
      readonly decision: PermissionDecision;
    }
  | {
      readonly type: "CancelTurn";
      readonly projectId: string;
      readonly threadId: string;
      readonly turnId?: string;
      readonly reason?: string;
    }
  | UpdateThreadPermissionModeCommand
  | {
      readonly type: "SwitchEngine";
      readonly projectId: string;
      readonly threadId: string;
      readonly engine: EngineId;
      readonly model?: string | null;
      readonly effort?: string | null;
    }
  | {
      readonly type: "CreatePullRequest";
      readonly projectId: string;
      readonly threadId: string;
      readonly title: string;
      readonly body: string;
      readonly baseBranch?: string;
      readonly draft?: boolean;
    }
  | {
      readonly type: "UpdateGoalDocument";
      readonly projectId: string;
      readonly sections: readonly SharedContextSection[];
      readonly expectedVersion?: number;
    }
  | {
      readonly type: "AppendContextEntry";
      readonly projectId: string;
      readonly docName: SharedContextEntryDocName;
      readonly title: string;
      readonly body: string;
      readonly entryId?: string;
      readonly sourceThreadId?: string | null;
    }
  | {
      readonly type: "ReplaceContextSection";
      readonly projectId: string;
      readonly docName: "goal" | "architecture";
      readonly sectionId: string;
      readonly heading: string;
      readonly body: string;
      readonly expectedVersion: number;
    }
  | ReviewContextCurationCommand
  | RevertContextCurationCommand
  | {
      readonly type: "ReviewContextProposal";
      readonly projectId: string;
      readonly proposalId: string;
      readonly decision: "accept" | "reject";
    }
  | {
      readonly type: "UpdateTaskStatus";
      readonly projectId: string;
      readonly taskId: string;
      readonly status: TaskStatus;
    }
  | {
      readonly type: "ResumeAutonomousLoop";
      readonly projectId: string;
      readonly threadId?: string;
    }
  | {
      readonly type: "BtwRequested";
      readonly repoId?: string | null;
      readonly projectId: string;
      readonly coordinatorThreadId: string;
      readonly text: string;
      readonly mentions?: readonly string[];
      readonly engine?: EngineId;
      readonly model?: string;
      readonly effort?: string;
      readonly fromThreadId?: string;
      readonly readOnly?: boolean;
      readonly selectedWorkerThreadId?: string;
    }
  | {
      readonly type: "ForkThread";
      readonly fromTurnId?: string;
      readonly projectId: string;
      readonly sourceThreadId: string;
      readonly fromSeq?: number;
      readonly engine?: EngineId;
      readonly model?: string;
      readonly effort?: string;
      readonly title?: string;
    }
  | {
      readonly type: "StartArena";
      readonly permissionMode?: PermissionMode | null;
      readonly repoId?: string | null;
      readonly projectId: string;
      readonly sourceThreadId: string;
      readonly title: string;
      readonly prompt: string;
      readonly engines: readonly EngineId[];
      readonly fromSeq?: number;
      readonly baseBranch?: string;
    }
  | {
      readonly type: "AdoptArenaWinner";
      readonly projectId: string;
      readonly arenaGroupId: string;
      readonly winnerThreadId: string;
      readonly strategy?: "merge" | "pr";
      readonly prTitle?: string;
      readonly prBody?: string;
    }
  | {
      readonly type: "DiscardArena";
      readonly projectId: string;
      readonly arenaGroupId: string;
    }
  | SetExecutionPlanHoldCommand
  | CloseWorkRequestCommand
  | ReopenWorkRequestCommand
  | Omit<ArchiveWorkersCommand, "trustLevel">
  | {
      readonly type: "ScheduleReminder";
      readonly projectId: string;
      readonly threadId: string;
      readonly remindAt: number;
      readonly note?: string;
    }
  | {
      readonly type: "CancelReminder";
      readonly projectId: string;
      readonly threadId: string;
    }
  | {
      readonly type: "AcceptFailover";
      readonly projectId: string;
      readonly suggestionId: string;
      readonly targetEngine?: EngineId;
    }
  | {
      readonly type: "DismissFailover";
      readonly projectId: string;
      readonly suggestionId: string;
    }
  | UpdateProjectSettingsCommand
  | {
      readonly type: "BatchResolvePermissions";
      readonly projectId: string;
      readonly permissionIds: readonly string[];
      readonly decision: PermissionDecision;
    }
  | {
      readonly type: "CreateSubscription";
      readonly projectId: string;
      readonly name: string;
      readonly config: SubscriptionConfig;
      readonly enabled?: boolean;
      readonly subscriptionId?: string;
    }
  | {
      readonly type: "UpdateSubscription";
      readonly projectId: string;
      readonly subscriptionId: string;
      readonly name?: string;
      readonly config?: SubscriptionConfig;
      readonly enabled?: boolean;
    }
  | {
      readonly type: "DeleteSubscription";
      readonly projectId: string;
      readonly subscriptionId: string;
    }
  | {
      /** 旧デーモンでも無条件の個別削除として実行されない専用コマンド。 */
      readonly type: "PruneStoppedPrWatch";
      readonly projectId: string;
      readonly subscriptionId: string;
    }
  | import("./review-guide.js").GenerateReviewGuide
  | {
      /** Runtime-only (no domain event): ask the watcher to poll now. */
      readonly type: "TriggerSubscriptionPoll";
      readonly projectId: string;
      readonly subscriptionId: string;
    }
  | {
      /** System (daemon-wide, local-only). Success replies with a `device.tokenIssued` frame. */
      readonly type: "IssueDeviceToken";
      readonly deviceName: string;
      readonly scope?: RemoteScope;
      /** `null` = never expires; omitted = `DEFAULT_DEVICE_TOKEN_TTL_MS`. */
      readonly ttlMs?: number | null;
    }
  | {
      /** System (daemon-wide, local-only). */
      readonly type: "RevokeDeviceToken";
      readonly deviceId: string;
    }
  | {
      /** System (daemon-wide, local-only): run `tailscale serve` on/off for the WS port. */
      readonly type: "ConfigureTailscaleServe";
      readonly enabled: boolean;
    }
  | {
      /** System (daemon-wide, local-only). Success replies with a `mobile.pairingTicketIssued` frame. */
      readonly type: "IssueMobilePairingTicket";
      readonly suggestedDeviceName?: string;
      readonly scope?: RemoteScope;
      readonly ttlMs?: number;
    }
  | {
      /** System (daemon-wide, local-only): configure LAN/mDNS, Tailscale, Cloudflared, and sleep policy. */
      readonly type: "ConfigureCompanionTransports";
      readonly lanEnabled?: boolean;
      readonly tailscaleEnabled?: boolean;
      readonly cloudflaredEnabled?: boolean;
      readonly cloudflaredMode?: CloudflaredMode;
      readonly sleepPolicy?: RemoteSleepPolicy;
    }
  | {
      /** System (daemon-wide, supervisor+): register or update push notification token & filter. */
      readonly type: "RegisterPushSubscription";
      readonly platform: PushPlatform;
      readonly pushToken: string;
      readonly privacyMode?: PushPrivacyMode;
      readonly filter?: PushSubscriptionFilter;
      readonly relayUrl?: string;
    }
  | {
      /** System (daemon-wide, supervisor+): remove push notification registration. */
      readonly type: "UnregisterPushSubscription";
      readonly pushToken?: string;
    }
  | {
      /** System (daemon-wide): stop accepting new turns and wait for in-flight turns. */
      readonly type: "BeginDaemonDrain";
      readonly reason?: string;
      readonly pendingUpdateVersion?: string;
    }
  | {
      /** System (daemon-wide): return from `draining` to `running`. */
      readonly type: "CancelDaemonDrain";
    }
  | UpdateRepositoryVerificationSpecCommand
  | {
      readonly type: "RunVerification";
      readonly projectId: string;
      readonly repoId?: string;
      readonly threadId: string;
      readonly baseTarget?: "local" | "remote";
      readonly proofMode?: ProofMode;
      readonly reproCommandIds?: readonly string[];
    }
  | {
      readonly type: "RunIntegrationTrain";
      readonly projectId: string;
      readonly repoId?: string;
      readonly threadIds: readonly string[];
      readonly planId?: string;
      readonly targetNodeId?: string;
      readonly baseTarget?: "local" | "remote";
    }
  | {
      readonly type: "RunWorkspaceVerification";
      readonly projectId: string;
      readonly threadId: string;
      readonly commands: readonly VerificationCommandSpec[];
    }
  | {
      readonly type: "ResolveDecision";
      readonly projectId: string;
      readonly decisionId: string;
      readonly optionId: string;
      readonly responseNote?: string;
      readonly recordToDecisionsDoc?: boolean;
      readonly extraAllowedCommands?: readonly ExtraAllowedCommandRule[];
    }
  | ResolveElicitationClientCommand
  | {
      /** System (daemon-wide): cancel every in-flight turn, then continue draining. */
      readonly type: "ForceInterruptAndDrain";
      readonly reason?: string;
    };

/** Alias kept for Phase 5 briefs that refer to `ClientCommand`. */
export type ClientCommand = ClientCommandPayload;

export type ClientCommandType = ClientCommandPayload["type"];

/** Client commands that are daemon-wide (no `projectId`, never go through `decide`). */
export type SystemClientCommandType =
  | "IssueDeviceToken"
  | "RevokeDeviceToken"
  | "ConfigureTailscaleServe"
  | "IssueMobilePairingTicket"
  | "ConfigureCompanionTransports"
  | "RegisterPushSubscription"
  | "UnregisterPushSubscription"
  | "BeginDaemonDrain"
  | "CancelDaemonDrain"
  | "ForceInterruptAndDrain";

export type SystemClientCommandPayload = Extract<
  ClientCommandPayload,
  { readonly type: SystemClientCommandType }
>;

export type ProjectClientCommandPayload = Exclude<
  ClientCommandPayload,
  { readonly type: SystemClientCommandType }
>;

export const SYSTEM_CLIENT_COMMAND_TYPES: readonly SystemClientCommandType[] = [
  "IssueDeviceToken",
  "RevokeDeviceToken",
  "ConfigureTailscaleServe",
  "IssueMobilePairingTicket",
  "ConfigureCompanionTransports",
  "RegisterPushSubscription",
  "UnregisterPushSubscription",
  "BeginDaemonDrain",
  "CancelDaemonDrain",
  "ForceInterruptAndDrain",
] as const;

const SYSTEM_CLIENT_COMMAND_TYPE_SET: ReadonlySet<string> = new Set(SYSTEM_CLIENT_COMMAND_TYPES);

export function isSystemClientCommand(
  payload: ClientCommandPayload,
): payload is SystemClientCommandPayload {
  return SYSTEM_CLIENT_COMMAND_TYPE_SET.has(payload.type);
}
