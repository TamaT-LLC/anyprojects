import type {
  CoordinatorViolation,
  Elicitation,
  EngineCircuitStatus,
  EngineId,
  EngineUsageSnapshot,
  HtmlArtifactSummary,
  MediaArtifact,
  MediaDeliveryMode,
  MessageItem,
  PermissionDecision,
  PermissionMode,
  Project,
  ProjectRepository,
  RemoteAuthContext,
  SafeModeState,
  SubscriptionRecord,
  Thread,
  TimelineItem,
  Turn,
} from "@anyprojects/contracts";
import type { CommandCatalogSource } from "../../command-options.js";
import type { createElicitationDraftManager } from "../../elicitation-form.js";
import type { FilePreviewTarget, LocalFileReference } from "../../file-references.js";
import type { MediaSessionManager } from "../../media-session.js";
import type { ModelHistory } from "../../model-options.js";
import type { CommandErrorNotice } from "../../store.js";
import type { AttachmentState, Transfer } from "../Attachments.js";
import type { ResolveElicitationDockInput } from "../ElicitationPromptDock.js";
import type { ProjectSettingsUpdateInput } from "../inspector-helpers.js";
import type { MobileSyncNoticeState } from "../MobileSyncNotice.js";
import type { ProjectActions } from "../ProjectActivity.js";
import type { RequestActions } from "../WorkRequestStrip.js";
import type {
  AppliedEngineConfig,
  ArenaSlashSubmitInput,
  BtwSlashSubmitInput,
  EngineModelDraft,
  ForkSlashSubmitInput,
  SwitchEngineInput,
} from "./timeline-helpers.js";

export interface ChatTimelineProps extends ProjectActions {
  readonly requestActions?: RequestActions;
  unread?: boolean;
  divider?: string | undefined;
  onLeave?: () => void;
  onView?: (id: string, away: boolean) => void;
  readonly registerAction?: (fn: ((action: "commands" | "compare") => void) | undefined) => void;
  readonly openSurface?: (id: string) => void;
  readonly requestHtmlArtifact?: (item: HtmlArtifactSummary) => Promise<string>;
  readonly attachmentState?: AttachmentState;
  readonly elicitationDrafts?: ReturnType<typeof createElicitationDraftManager>;
  readonly project?: Project | undefined;
  readonly canUpdateProjectSettings?: boolean;
  readonly canUpdateThreadPermissionMode?: boolean;
  readonly onUpdateProjectSettings?: (input: ProjectSettingsUpdateInput) => void;
  readonly onUpdateThreadPermissionMode?: (threadId: string, mode: PermissionMode | null) => void;
  readonly newChat?: boolean;
  readonly startingChat?: boolean;
  readonly turnPending?: boolean;
  readonly projectName?: string | undefined;
  readonly showApprovalNotice: boolean;
  readonly startingComparison: boolean;
  readonly onReconnect: () => void;
  readonly projectCount?: number | undefined;
  readonly worktreePath?: string | undefined;
  readonly subscriptionsById?: Readonly<Record<string, SubscriptionRecord>>;
  readonly canResolvePermissions: boolean;
  readonly onResolvePermission: (permissionId: string, decision: PermissionDecision) => void;
  readonly onGrantFolder?: ((permissionId: string, repoId: string) => void) | undefined;
  readonly onApproveAndEnableAutoTrusted?:
    | ((permissionId: string, threadId: string) => void)
    | undefined;
  readonly onApproveAndEnableAutoWorktree: (permissionId: string, threadId: string) => void;
  readonly worktreeBranch?: string | undefined;
  readonly thread: Thread | undefined;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly activeTurn: Turn | undefined;
  readonly turns?: Readonly<Record<string, Turn>>;
  readonly itemIds: readonly string[];
  readonly items: Readonly<Record<string, TimelineItem>>;
  readonly timelineVersion?: number | undefined;
  readonly historyLoading?: boolean | undefined;
  readonly hasMoreHistory?: boolean | undefined;
  readonly loadingOlderHistory?: boolean | undefined;
  readonly olderHistoryError?: string | null | undefined;
  readonly onLoadOlderHistory?: (() => unknown) | undefined;
  readonly pendingMessageIds: ReadonlySet<string>;
  readonly safeMode: SafeModeState;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly engineUsage?: EngineUsageSnapshot | null;
  readonly onOpenUsage?: (anchor: HTMLElement) => void;
  readonly circuitNowMs?: number;
  readonly autonomousPaused: boolean;
  readonly autonomousTurnsSinceUser: number;
  readonly autonomousPauseReason: string | null;
  readonly coordinatorViolations?: readonly CoordinatorViolation[] | undefined;
  readonly onDismissCoordinatorViolation?: ((violationId: string) => void) | undefined;
  readonly lastError: CommandErrorNotice | null;
  readonly isConnected: boolean;
  readonly mobileSyncNotice?: MobileSyncNoticeState | undefined;
  readonly surfaceTarget?: { threadId: string; id: string } | undefined;
  readonly onSurfaceLocationEnd?: () => void;
  readonly feedbackReply?: { threadId: string; requestId: string | undefined } | undefined;
  readonly onFeedbackReplyApplied?: () => void;
  readonly focusComposer: boolean;
  readonly onComposerFocused: () => void;
  readonly hasProjectGoal: boolean;
  readonly loadingProject: boolean;
  readonly onOpenTour: () => void;
  readonly onRequestCreateProject?: (connect: boolean) => void;
  readonly repositories: readonly ProjectRepository[];
  readonly onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  readonly resolveFileReferenceUrl?: ((file: LocalFileReference) => string | null) | undefined;
  readonly transfer?: Transfer | undefined;
  readonly uploadThreadId?: string | undefined;
  readonly onPendingAttachmentsChange?: ((hasPending: boolean) => void) | undefined;
  /** 会話のメッセージを Project のルールにする操作。権限と信頼度の判定は呼び出し側で行う。 */
  readonly canPromoteRule?: ((message: MessageItem) => boolean) | undefined;
  readonly onPromoteRule?: ((message: MessageItem) => void) | undefined;
  readonly onClearQueuedPrompt?: (
    prompt: import("@anyprojects/contracts").QueuedThreadPrompt,
  ) => boolean;
  readonly onSendQueuedPrompt?: (
    prompt: import("@anyprojects/contracts").QueuedThreadPrompt,
  ) => void;
  readonly learnMode?: boolean;
  readonly onLearnModeChange?: (active: boolean) => void;
  readonly onSendPrompt: (
    text: string,
    attachments?: readonly import("@anyprojects/contracts").PromptAttachment[],
    targetWorkRequestId?: string,
  ) => boolean;
  readonly onBtwRequested: (input: BtwSlashSubmitInput) => void;
  readonly onForkThread: (input: ForkSlashSubmitInput) => void;
  readonly onStartArena: (input: ArenaSlashSubmitInput, onSettled?: (ok: boolean) => void) => void;
  readonly mcpReadiness?: import("@anyprojects/contracts").McpReadiness | undefined;
  readonly onResolveMcpReadiness?: (
    threadId: string,
    turnId: string,
    attempt: number,
    action: "retry" | "continue",
  ) => void;
  readonly canFlagSilentTurn?: boolean;
  readonly onFlagSilentTurn?: (target: {
    projectId: string;
    threadId: string;
    turnId: string;
  }) => void;
  readonly onCancelTurn: (turnId: string) => void;
  readonly modelHistory: ModelHistory;
  readonly commandCatalog?: CommandCatalogSource | undefined;
  readonly switchingModel: boolean;
  readonly onSwitchEngine: (input: SwitchEngineInput) => void;
  readonly onResumeAutonomousLoop: () => void;
  readonly onDismissError: () => void;
  readonly draft?: string;
  readonly onDraftChange?: (value: string) => void;
  readonly modelDraftsByKey?: Readonly<Record<string, EngineModelDraft>> | undefined;
  readonly onModelDraftChange?: ((key: string, next: EngineModelDraft | null) => void) | undefined;
  readonly appliedConfigByKey?: Readonly<Record<string, AppliedEngineConfig>> | undefined;
  readonly onAppliedConfigChange?: ((key: string, next: AppliedEngineConfig) => void) | undefined;
  /**
   * Phase 5: `false` when the connection may not issue thread-control commands (remote
   * supervisor scope). Timeline browsing and the autonomous-continue approval stay available.
   */
  readonly canControlThread?: boolean | undefined;
  /** Phase 5: non-null disables prompt submission and explains why (supervisor / drain). */
  readonly composerBlockedReason?: string | null | undefined;
  /** Phase 9: Media artifacts and session for Turn Media Strip & Markdown inline media. */
  readonly mediaArtifacts?: Readonly<Record<string, MediaArtifact>> | undefined;
  readonly mediaDeliveryMode?: MediaDeliveryMode | undefined;
  readonly mediaSession?: MediaSessionManager | undefined;
  /** ACP Form Elicitations (AskUserQuestion / request_user_input / MCP form elicitations). */
  readonly elicitations?: readonly Elicitation[] | undefined;
  readonly authContext?: RemoteAuthContext | undefined;
  readonly isSubmittingElicitation?: boolean | undefined;
  readonly onResolveElicitation?: ((input: ResolveElicitationDockInput) => void) | undefined;
}
