import type {
  CoordinatorViolationKind,
  InboxItemKind,
  PermissionDecision,
  PullRequestInfo,
  SharedContextAuthorRole,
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
  TurnTriggerKind,
  WorkerFinishStatus,
} from "./domain.js";
import type { EngineErrorKind, EngineId } from "./engines.js";

export interface CreateProjectCommand {
  readonly type: "CreateProject";
  readonly projectId: string;
  readonly repoId: string;
  readonly primaryThreadId: string;
  readonly name: string;
  readonly rootPath: string;
  readonly defaultBaseBranch: string;
  readonly defaultCoordinatorEngine: EngineId;
  readonly defaultWorkerEngine: EngineId;
  readonly worktreeSetupScript?: string | null;
}

export interface CreateThreadCommand {
  readonly type: "CreateThread";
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

export interface SendPromptCommand {
  readonly type: "SendPrompt";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly text: string;
  readonly triggerKind?: TurnTriggerKind;
  readonly trustLevel?: TrustLevel;
}

export interface SwitchEngineCommand {
  readonly type: "SwitchEngine";
  readonly projectId: string;
  readonly threadId: string;
  readonly engine: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
}

export interface DispatchTurnCommand {
  readonly type: "DispatchTurn";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly engineSessionId: string | null;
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
  readonly outputBlobSha256?: string | null;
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
}

export interface ResolvePermissionCommand {
  readonly type: "ResolvePermission";
  readonly projectId: string;
  readonly permissionId: string;
  readonly decision: PermissionDecision;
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
  readonly type: "CompleteTurn";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly endCheckpointRef?: string | null;
}

export interface FailTurnCommand {
  readonly type: "FailTurn";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly errorKind: EngineErrorKind | string;
  readonly errorDetail: string;
  readonly endCheckpointRef?: string | null;
}

export interface InterruptTurnCommand {
  readonly type: "InterruptTurn";
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly reason: string;
  readonly inflightMessages?: readonly {
    readonly messageId: string;
    readonly text: string;
  }[];
}

export interface ExpirePendingPermissionsCommand {
  readonly type: "ExpirePendingPermissions";
  readonly projectId: string;
  readonly permissionIds: readonly string[];
}

export interface RecordWorktreeCreatedCommand {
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

export interface ProposeContextUpdateCommand {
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

export interface SpawnWorkerFromMcpCommand {
  readonly type: "SpawnWorkerFromMcp";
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
  readonly engine?: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly baseBranch?: string | null;
  readonly origin?: ThreadOrigin;
  readonly arenaGroupId?: string | null;
  readonly permissionId?: string;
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

export type Command =
  | CreateProjectCommand
  | CreateThreadCommand
  | SendPromptCommand
  | SwitchEngineCommand
  | DispatchTurnCommand
  | StartTurnStreamingCommand
  | StartMessageCommand
  | CompleteMessageCommand
  | RecordToolCallStartedCommand
  | RecordToolCallCompletedCommand
  | RequestPermissionCommand
  | ResolvePermissionCommand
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
  | RecordCoordinatorViolationCommand;

export type ClientCommandPayload =
  | {
      readonly type: "CreateProject";
      readonly name: string;
      readonly rootPath: string;
      readonly defaultBaseBranch?: string;
      readonly defaultCoordinatorEngine?: EngineId;
      readonly defaultWorkerEngine?: EngineId;
      readonly projectId?: string;
      readonly repoId?: string;
      readonly primaryThreadId?: string;
    }
  | {
      readonly type: "CreateThread";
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
  | {
      readonly type: "SendPrompt";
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
    };
