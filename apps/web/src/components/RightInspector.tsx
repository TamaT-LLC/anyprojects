import type { DesktopUpdateStatus } from "@anyprojects/contracts";
import {
  type ArenaGroup,
  type ClientCommandType,
  type CompanionTransportStatus,
  type DaemonStatusSnapshot,
  type Decision,
  type DesktopHostsSnapshot,
  type Elicitation,
  type EngineCircuitStatus,
  type EngineId,
  type EngineUsageSnapshot,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type IntegrationTrain,
  type IssuedDeviceToken,
  isCommandAllowedForAuthContext,
  isUiLocalePreference,
  LOCAL_AUTH_CONTEXT,
  type MobilePairingTicketQrPayload,
  type PairedDeviceRecord,
  type Permission,
  type PermissionDecision,
  type Project,
  type ProjectRepository,
  type ProjectThreadSummary,
  type PullRequestInfo,
  type RemoteAuthContext,
  type RepositoryDirectory,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type SharedContextDocName,
  type SharedContextEntryDocName,
  type SharedContextSection,
  type SharedContextState,
  type SubscriptionRecord,
  type TailscaleStatus,
  type TaskItem,
  type TaskStatus,
  type Thread,
  type ThreadConflictInfo,
  type ThreadDiffPayload,
  type ThreadDiffScope,
  type ThreadWorktreeInfo,
  type Turn,
  type VerificationRun,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { ArrowLeft, ArrowUpRight, Settings2, X } from "lucide";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Match,
  onCleanup,
  Show,
  Suspense,
  Switch,
  untrack,
} from "solid-js";
import {
  deriveThreadEvidenceState,
  resolveThreadRepositoryForEvidence,
  type ThreadEvidenceState,
} from "../evidence.js";
import { localePreference, setLocalePreference, t as tr } from "../i18n/index.js";
import type { ModelHistory } from "../model-options.js";
import { animateNavigation } from "../motion.js";
import type { ProjectActivity } from "../project-activity.js";
import type { StartVerificationOnboarding } from "../verification-onboarding.js";
import type {
  ConnectionStatus,
  PickRepositoryDirectoriesOptions,
  PickRepositoryDirectoriesResult,
} from "../ws-client.js";
import type { CreatePullRequestFormInput, PullRequestDraftState } from "./diff-draft.js";
import { ENGINE_META } from "./EngineBadge.js";
import { EvidenceCard } from "./EvidenceCard.js";
import type { VerificationRequest } from "./FormalVerificationPanel.js";
import { Icon } from "./Icon.js";
import type { ResolveDecisionFormInput } from "./InspectorInboxPanel.js";
import type { RequestProjectInstructions } from "./InstructionFilesPanel.js";
import { reconcileSetupScriptSync, type UpdateVerificationSpecInput } from "./inspector-helpers.js";
import { LazyPanelBoundary, PanelErrorBoundary, PanelLoadingFallback } from "./LazyBoundary.js";
import { MobileSyncNotice, type MobileSyncNoticeState } from "./MobileSyncNotice.js";
import type {
  ConfigureCompanionTransportsInput,
  IssueDeviceTokenFormInput,
  IssueMobilePairingFormInput,
} from "./RemoteAccessPanel.js";
import { type ChangeRepository, threadTarget } from "./RepositoryControls.js";
import type { ReviewGuides } from "./ReviewGuidePanel.js";
import type { RuleDraftActions } from "./RuleDraftCard.js";
import type { ProjectSettingsUpdateInput } from "./SettingsPanels.js";
import type { CurationActions } from "./SharedContextPanel.js";
import type {
  AppendContextEntryInput,
  ArchEditSectionDraftState,
  ArchNewSectionDraftState,
  ContextEntryDraftState,
  GoalDraftState,
  ReplaceContextSectionInput,
} from "./shared-context-drafts.js";
import type { CreateSubscriptionInput } from "./subscription-meta.js";
import type { TaskBoardViewMode } from "./task-meta.js";
import { Button, FieldLabel, Input, Select } from "./ui/index.js";

export {
  computeReminderTimestamp,
  describeUntrustedPermission,
  formatCircuitStateLabel,
  formatRoutingCandidateLabel,
  handleRoutingPresetSelectChange,
  type PendingPermissionsByTrust,
  partitionPendingPermissionsByTrust,
  permissionPrompt,
  type ReminderPreset,
  reconcileSetupScriptSync,
  resolveEffectiveCircuitState,
  type SetupScriptSyncInput,
  type SetupScriptSyncResult,
  shouldClearSetupScriptDraftOnAck,
  type UpdateVerificationSpecInput,
} from "./inspector-helpers.js";
export type { ProjectSettingsUpdateInput };

const ExecutionPlanCards = lazy(() =>
  import("./InspectorInboxPanel.js").then((m) => ({ default: m.ExecutionPlanCards })),
);
const InspectorInboxPanel = lazy(() =>
  import("./InspectorInboxPanel.js").then((m) => ({ default: m.InspectorInboxPanel })),
);
const TaskBoard = lazy(() => import("./TaskBoard.js").then((m) => ({ default: m.TaskBoard })));
const SharedContextPanel = lazy(() =>
  import("./SharedContextPanel.js").then((m) => ({ default: m.SharedContextPanel })),
);
const FormalVerificationPanel = lazy(() =>
  import("./FormalVerificationPanel.js").then((m) => ({ default: m.FormalVerificationPanel })),
);
const DiffViewer = lazy(() => import("./DiffViewer.js").then((m) => ({ default: m.DiffViewer })));
const SubscriptionsPanel = lazy(() =>
  import("./SubscriptionsPanel.js").then((m) => ({ default: m.SubscriptionsPanel })),
);
const RemoteAccessPanel = lazy(() =>
  import("./RemoteAccessPanel.js").then((m) => ({ default: m.RemoteAccessPanel })),
);
const RepositorySettings = lazy(() =>
  import("./SettingsPanels.js").then((m) => ({ default: m.RepositorySettings })),
);
const ProjectSettingsExtraFields = lazy(() =>
  import("./SettingsPanels.js").then((m) => ({ default: m.ProjectSettingsExtraFields })),
);
const SettingsTelemetrySections = lazy(() =>
  import("./SettingsPanels.js").then((m) => ({ default: m.SettingsTelemetrySections })),
);

const EMPTY_ARENAS: readonly ArenaGroup[] = [];
const EMPTY_THREADS: readonly Thread[] = [];
const EMPTY_VERIFICATION_RUNS: readonly VerificationRun[] = [];
const EMPTY_REVIEW_VERDICTS: readonly ReviewVerdict[] = [];
const EMPTY_WORKSPACE_VERIFICATION_RUNS: readonly WorkspaceVerificationRun[] = [];

const THREAD_TAB = {
  id: "thread",
  get label() {
    return tr("Thread");
  },
  get name() {
    return tr("Thread");
  },
} as const;

const PROJECT_TABS = [
  {
    id: "inspector",
    get label() {
      return tr("Workspace decisions");
    },
    get name() {
      return tr("Workspace decisions");
    },
  },
  {
    id: "diff",
    get label() {
      return tr("Review evidence");
    },
    get name() {
      return tr("Review evidence");
    },
  },
] as const;

const CHAT_ONLY_TABS = [PROJECT_TABS[0]] as const;

const SETTINGS_TABS = [
  {
    id: "tasks",
    get label() {
      return tr("Tasks");
    },
    get name() {
      return tr("Task Board");
    },
  },
  {
    id: "context",
    get label() {
      return tr("Context");
    },
    get name() {
      return tr("Shared Context");
    },
  },

  {
    id: "settings",
    get label() {
      return tr("General");
    },
    get name() {
      return tr("General settings");
    },
  },
  {
    id: "subs",
    get label() {
      return tr("Subscriptions");
    },
    get name() {
      return tr("Subscriptions");
    },
  },
  {
    id: "remote",
    get label() {
      return tr("Remote access");
    },
    get name() {
      return tr("Remote Access");
    },
  },
] as const;

const CHAT_SETTINGS_TABS = [SETTINGS_TABS[2], SETTINGS_TABS[4]] as const;

export type RightPaneTab =
  | "thread"
  | "inspector"
  | "tasks"
  | "context"
  | "diff"
  | "verify"
  | "subs"
  | "remote"
  | "settings";

export interface RightInspectorProps {
  readonly spaceActive?: boolean;
  readonly spaceThreadDrawer?: () => import("solid-js").JSX.Element;
  readonly desktopUpdate?: DesktopUpdateStatus | null;
  readonly reviewGuides?: ReviewGuides;
  readonly requestVerification?: VerificationRequest;
  readonly requestRoutingOutcomes?: import("../ws-client.js").WorkspaceWsClient["requestRoutingOutcomes"];
  readonly requestInstructions?: RequestProjectInstructions | undefined;
  readonly rule?: RuleDraftActions | undefined;
  readonly onStartVerificationOnboarding?: StartVerificationOnboarding;
  readonly verificationOnboardingDisabledReason?: string | undefined;
  readonly onHarnessDetected?: () => void;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly activity: ProjectActivity;
  readonly privileged: import("../ws-client.js").WorkspaceWsClient["privileged"];
  readonly onSelectArena: (id: string) => void;
  readonly onAcceptFailover: (suggestionId: string, targetEngine?: EngineId) => void;
  readonly onDismissFailover: (suggestionId: string) => void;
  readonly connectionStatus: ConnectionStatus;
  readonly reconnectAttempt: number;
  readonly wsUrl: string;
  readonly epoch: string | null;
  readonly seq: number;
  readonly activeProject: Project | undefined;
  readonly groupDefaults?: { checked: boolean; toggle: (checked: boolean) => void } | undefined;
  readonly localProjectsPath: string | null;
  readonly localChatsPath: string | null;
  readonly repositories: readonly ProjectRepository[];
  readonly onRepositoryChange: ChangeRepository;
  readonly pickRepositoryDirectory?: (
    options?: PickRepositoryDirectoriesOptions,
  ) => Promise<PickRepositoryDirectoriesResult>;
  readonly listDirectory?: (path: string) => Promise<RepositoryDirectory | null>;
  readonly activeTurn: Turn | undefined;
  readonly selectedThreadId: string | null;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly threadSummaries?: Readonly<Record<string, ProjectThreadSummary>> | undefined;
  readonly permissions: readonly Permission[];
  readonly tasks: readonly TaskItem[];
  readonly sharedContext: SharedContextState;
  readonly reviewProposals: boolean;
  readonly onToggleProposals: () => void;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number;
  readonly inboxPendingCount: number;
  readonly autonomousPaused: boolean;
  readonly autonomousTurnsSinceUser: number;
  readonly worktree: ThreadWorktreeInfo | undefined;
  readonly reviewThread: Thread | undefined;
  readonly reviewWorktree: ThreadWorktreeInfo | undefined;
  readonly onOpenThreadDiff: (threadId: string) => void;
  readonly diffError: string | null | undefined;
  readonly diff: ThreadDiffPayload | undefined;
  readonly diffLoading: boolean;
  readonly conflicts: readonly ThreadConflictInfo[];
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly prs: readonly PullRequestInfo[];
  readonly prsByThread: Readonly<Record<string, readonly PullRequestInfo[]>>;
  readonly defaultBaseBranch: string;
  readonly isConnected: boolean;
  readonly mobileSyncNotice?: MobileSyncNoticeState | undefined;
  readonly onReconnectWorkspace?: (() => void) | undefined;
  readonly isCreatingPr: boolean;
  readonly verificationRequestId?: number;
  readonly activeTab?: RightPaneTab | undefined;
  readonly onActiveTabChange?: ((tab: RightPaneTab) => void) | undefined;
  readonly selectedContextDoc?: SharedContextDocName | undefined;
  readonly onSelectedContextDocChange?: ((doc: SharedContextDocName) => void) | undefined;
  readonly goalDraft?: GoalDraftState | undefined;
  readonly onGoalDraftChange?:
    | ((projectId: string, next: GoalDraftState | null) => void)
    | undefined;
  readonly archNewSectionDraft?: ArchNewSectionDraftState | undefined;
  readonly onArchNewSectionDraftChange?:
    | ((projectId: string, next: ArchNewSectionDraftState | null) => void)
    | undefined;
  readonly archEditSectionDraft?: ArchEditSectionDraftState | undefined;
  readonly onArchEditSectionDraftChange?:
    | ((projectId: string, next: ArchEditSectionDraftState | null) => void)
    | undefined;
  readonly entryDraftsByDoc?:
    | Readonly<Partial<Record<SharedContextEntryDocName, ContextEntryDraftState>>>
    | undefined;
  readonly pendingEntryDocs?:
    | Readonly<Partial<Record<SharedContextEntryDocName, boolean>>>
    | undefined;
  readonly onEntryDraftChange?:
    | ((
        projectId: string,
        docName: SharedContextEntryDocName,
        next: ContextEntryDraftState | null,
      ) => void)
    | undefined;
  readonly prDraft?: PullRequestDraftState | undefined;
  readonly onPrDraftChange?:
    | ((key: string, next: PullRequestDraftState | null) => void)
    | undefined;
  readonly setupScriptDraft?: string | undefined;
  readonly isSavingSetupScript?: boolean | undefined;
  readonly onSetupScriptDraftChange?:
    | ((projectId: string, next: string | null) => void)
    | undefined;
  readonly taskViewMode?: TaskBoardViewMode | undefined;
  readonly onTaskViewModeChange?: ((mode: TaskBoardViewMode) => void) | undefined;
  readonly taskShowCancelled?: boolean | undefined;
  readonly onTaskShowCancelledChange?: ((show: boolean) => void) | undefined;
  readonly manualWorkerCount?: number | undefined;
  readonly hasUnsavedContextDraft?: boolean | undefined;
  readonly hasUnsavedPrDraft?: boolean | undefined;
  readonly onLocateSurface?: ((threadId: string, id: string) => void) | undefined;
  readonly onSelectThread: (threadId: string) => void;
  readonly onOpenCoordinatorForTask?: (() => void) | undefined;
  readonly onResolvePermission: (permissionId: string, decision: PermissionDecision) => void;
  readonly onGrantFolder?: ((permissionId: string, repoId: string) => void) | undefined;
  readonly onApproveAndEnableAutoTrusted?:
    | ((permissionId: string, threadId: string) => void)
    | undefined;
  readonly onApproveAndEnableAutoWorktree?:
    | ((permissionId: string, threadId: string) => void)
    | undefined;
  readonly canUpdateThreadPermissionMode?: boolean | undefined;
  readonly worktreesByThread?: Readonly<Record<string, ThreadWorktreeInfo>> | undefined;
  readonly onReconnect: () => void;
  readonly antigravityMcp?:
    | import("../ws-client.js").WorkspaceWsClient["antigravityMcp"]
    | undefined;
  readonly engineBinaries?: EngineUsageSnapshot["binaries"];
  readonly canUpdateProviders?: boolean | undefined;
  readonly onUpdateProvider?: ((engine?: EngineId) => void) | undefined;
  readonly engineAuth?: EngineUsageSnapshot["auth"];
  readonly engineAccounts?: EngineUsageSnapshot["accounts"];
  readonly modelHistory?: ModelHistory | undefined;
  readonly onOpenUsage?: ((anchor: HTMLElement) => void) | undefined;
  readonly feedback?: import("../diff-feedback.js").FeedbackActions | undefined;
  readonly diffScope?: ThreadDiffScope | undefined;
  readonly availableScopes?: readonly ThreadDiffScope[] | undefined;
  readonly onRequestDiff: (scope?: ThreadDiffScope) => void;
  readonly onCreatePullRequest: (input: CreatePullRequestFormInput) => void;
  readonly onUpdateTaskStatus: (taskId: string, status: TaskStatus) => void;
  readonly onUpdateGoalDocument: (
    sections: readonly SharedContextSection[],
    expectedVersion?: number,
    targetProjectId?: string,
  ) => void;
  readonly onReplaceContextSection: (input: ReplaceContextSectionInput) => void;
  readonly onAppendContextEntry: (input: AppendContextEntryInput) => void;
  readonly curation?: CurationActions;
  readonly onReviewContextProposal: (proposalId: string, decision: "accept" | "reject") => void;
  readonly onScheduleReminder: (threadId: string, remindAt: number, note?: string) => void;
  readonly onCancelReminder: (threadId: string) => void;
  readonly onUpdateProjectSettings: (input: ProjectSettingsUpdateInput) => void;
  // --- Phase 5 (all optional so Phase 1-4 callers keep compiling) ---
  readonly authContext?: RemoteAuthContext | undefined;
  readonly subscriptions?: readonly SubscriptionRecord[] | undefined;
  readonly subscriptionsById?: Readonly<Record<string, SubscriptionRecord>> | undefined;
  readonly pairedDevices?: readonly PairedDeviceRecord[] | undefined;
  readonly tailscaleStatus?: TailscaleStatus | null | undefined;
  readonly companionStatus?: CompanionTransportStatus | null | undefined;
  readonly daemonStatus?: DaemonStatusSnapshot | null | undefined;
  readonly issuedDeviceToken?: IssuedDeviceToken | null | undefined;
  readonly issuedPairingTicket?: MobilePairingTicketQrPayload | null | undefined;
  readonly nowMs?: number | undefined;
  readonly onBatchResolvePermissions?:
    | ((permissionIds: readonly string[], decision: PermissionDecision) => void)
    | undefined;
  readonly onCreateSubscription?: ((input: CreateSubscriptionInput) => boolean) | undefined;
  readonly onToggleSubscription?: ((subscriptionId: string, enabled: boolean) => void) | undefined;
  readonly onPollSubscription?: ((subscriptionId: string) => void) | undefined;
  readonly onDeleteSubscription?:
    | ((subscriptionId: string, onlyStoppedPrWatch?: boolean) => void)
    | undefined;
  readonly onConfigureTailscaleServe?: ((enabled: boolean) => void) | undefined;
  readonly onConfigureCompanionTransports?:
    | ((input: ConfigureCompanionTransportsInput) => void)
    | undefined;
  readonly onIssueDeviceToken?: ((input: IssueDeviceTokenFormInput) => boolean) | undefined;
  readonly onIssueMobilePairingTicket?:
    | ((input: IssueMobilePairingFormInput) => boolean)
    | undefined;
  readonly onRevokeDeviceToken?: ((deviceId: string) => void) | undefined;
  readonly onDismissIssuedToken?: (() => void) | undefined;
  readonly onDismissPairingTicket?: (() => void) | undefined;
  readonly onBeginDrain?: (() => void) | undefined;
  readonly desktopHostsSnapshot?: DesktopHostsSnapshot | null | undefined;
  readonly onSelectDesktopHost?: ((hostId: string) => void) | undefined;
  readonly onReconnectDesktopHost?: (() => void) | undefined;
  readonly onOpenDesktopHosts?: (() => void) | undefined;
  // --- Phase 7 (optional so earlier callers keep compiling) ---
  readonly turns?: Readonly<Record<string, Turn>> | undefined;
  readonly verificationSpecs?: Readonly<Record<string, RepositoryVerificationSpec>> | undefined;
  readonly verificationRuns?: Readonly<Record<string, VerificationRun>> | undefined;
  readonly reviewVerdicts?: Readonly<Record<string, ReviewVerdict>> | undefined;
  readonly decisions?: readonly Decision[] | undefined;
  readonly elicitations?: Readonly<Record<string, Elicitation>> | undefined;
  readonly executionPlans?: Readonly<Record<string, ExecutionPlan>> | undefined;
  readonly executionPlanNodes?: Readonly<Record<string, readonly ExecutionPlanNode[]>> | undefined;
  readonly integrationTrains?: Readonly<Record<string, IntegrationTrain>> | undefined;
  readonly workspaceVerificationRuns?:
    | Readonly<Record<string, WorkspaceVerificationRun>>
    | undefined;
  readonly liveManifestSha256ByThread?: Readonly<Record<string, string>> | undefined;
  readonly onUpdateVerificationSpec?: ((input: UpdateVerificationSpecInput) => void) | undefined;
  readonly onRunVerification?:
    | ((threadId: string, baseTarget?: "local" | "remote") => void)
    | undefined;
  readonly onResolveDecision?: ((input: ResolveDecisionFormInput) => void) | undefined;
}

export function reviewWorkspacePath({
  reviewThread: thread,
  localChatsPath,
  localProjectsPath,
}: Pick<RightInspectorProps, "reviewThread" | "localChatsPath" | "localProjectsPath">) {
  if (!thread) return undefined;
  const root = thread.role === "chat" ? localChatsPath : localProjectsPath;
  if (!root) return undefined;
  const sep = root.includes("\\") ? "\\" : "/";
  if (thread.role === "chat") return [root, thread.id, "workspace"].join(sep);
  if (thread.repoId) return undefined;
  if (thread.role === "worker" && thread.origin === "arena" && thread.repoId === null) {
    if (!root.endsWith(`${sep}projects`)) return undefined;
    return [`${root.slice(0, -"projects".length)}workspaces`, thread.projectId, thread.id].join(
      sep,
    );
  }
  return [
    root,
    thread.projectId,
    ...(thread.role === "worker" ? ["workers", thread.id] : ["workspace"]),
  ].join(sep);
}

export function RightInspector(props: RightInspectorProps) {
  const pendingApprovals = () =>
    props.activity.permissions.length + props.activity.pendingPrivileged.length;
  const [localActiveTab, setLocalActiveTab] = createSignal<RightPaneTab>("inspector");
  let verificationDetails: HTMLDetailsElement | undefined;
  const requestedTab = () => props.activeTab ?? localActiveTab();
  const activeTab = () => (requestedTab() === "verify" ? "diff" : requestedTab());
  createEffect(() => {
    void props.verificationRequestId;
    if (props.visible && requestedTab() === "verify")
      queueMicrotask(() => {
        if (verificationDetails?.isConnected && requestedTab() === "verify") {
          verificationDetails.open = true;
          verificationDetails.scrollIntoView?.({ block: "nearest" });
        }
      });
  });
  let keyboardTab: RightPaneTab | undefined;
  const setActiveTab = (tab: RightPaneTab, keyboard = false) => {
    if (tab === "verify" && verificationDetails?.isConnected) {
      verificationDetails.open = true;
      verificationDetails.scrollIntoView?.({ block: "nearest" });
    }
    keyboardTab = keyboard && tab !== activeTab() ? tab : undefined;
    if (props.onActiveTabChange) {
      props.onActiveTabChange(tab);
    } else {
      setLocalActiveTab(tab);
    }
  };
  const [localSetupScriptDraft, setLocalSetupScriptDraft] = createSignal("");
  const [setupScriptDirty, setSetupScriptDirty] = createSignal(false);
  const [pendingSavedScript, setPendingSavedScript] = createSignal<string | null>(null);
  const [localTaskViewMode, setLocalTaskViewMode] = createSignal<TaskBoardViewMode>("kanban");
  const [localTaskShowCancelled, setLocalTaskShowCancelled] = createSignal(false);
  const [localSelectedContextDoc, setLocalSelectedContextDoc] =
    createSignal<SharedContextDocName>("goal");
  let lastSyncedProjectId: string | undefined;

  const selectedThread = createMemo(() =>
    props.selectedThreadId ? props.threads[props.selectedThreadId] : undefined,
  );

  const gitRepositories = createMemo(() =>
    props.repositories.filter((repo) => repo.kind !== "folder"),
  );
  const reviewFolder = createMemo(() => {
    const thread = props.reviewThread;
    return (
      thread?.role === "worker" &&
      props.repositories.find(
        (repo) =>
          repo.kind === "folder" &&
          (thread.repoId === undefined ? repo.isPrimary : thread.repoId === repo.id),
      )
    );
  });
  const hasReviewRepository = createMemo(() =>
    gitRepositories().some((repo) =>
      props.reviewThread?.repoId === undefined
        ? repo.isPrimary
        : repo.id === props.reviewThread.repoId,
    ),
  );
  const outcome = () =>
    props.reviewThread?.finishSummary?.trim() ||
    props.reviewThread?.latestCheckpointSummary?.trim();

  const serverSetupScript = () => props.activeProject?.worktreeSetupScript ?? "";

  const effectiveSetupScriptDraft = () => {
    if (props.onSetupScriptDraftChange) {
      return props.setupScriptDraft ?? serverSetupScript();
    }
    return localSetupScriptDraft();
  };

  const hasUnsavedSetupScript = () => effectiveSetupScriptDraft() !== serverSetupScript();

  createEffect(() => {
    if (props.onSetupScriptDraftChange) {
      return;
    }
    const projectId = props.activeProject?.id;
    const serverScript = serverSetupScript();
    const projectChanged = projectId !== lastSyncedProjectId;
    if (projectChanged) {
      lastSyncedProjectId = projectId;
    }
    const next = reconcileSetupScriptSync({
      projectChanged,
      serverScript,
      currentDraft: untrack(localSetupScriptDraft),
      isDirty: untrack(setupScriptDirty),
      pendingSavedScript: untrack(pendingSavedScript),
    });
    setPendingSavedScript(next.pendingSavedScript);
    setSetupScriptDirty(next.isDirty);
    setLocalSetupScriptDraft(next.draft);
  });

  const handleSetupScriptInput = (value: string) => {
    const pid = props.activeProject?.id;
    if (props.onSetupScriptDraftChange && pid) {
      // While a save is awaiting ACK, keep an explicit draft even if reverted to the current server value
      // so the in-flight ACK does not overwrite the user's latest edit.
      const shouldClear = value === serverSetupScript() && !props.isSavingSetupScript;
      props.onSetupScriptDraftChange(pid, shouldClear ? null : value);
      return;
    }
    setSetupScriptDirty(true);
    setLocalSetupScriptDraft(value);
  };

  const handleSaveProjectSettings = (ev: SubmitEvent) => {
    ev.preventDefault();
    const project = props.activeProject;
    if (!project || !props.isConnected) {
      return;
    }
    const raw = effectiveSetupScriptDraft();
    const isBlank = raw.trim().length === 0;
    const normalizedScript = isBlank ? "" : raw;
    if (!props.onSetupScriptDraftChange) {
      if (normalizedScript === (project.worktreeSetupScript ?? "")) {
        setPendingSavedScript(null);
        setSetupScriptDirty(false);
      } else {
        setPendingSavedScript(normalizedScript);
      }
    }
    props.onUpdateProjectSettings({
      worktreeSetupScript: isBlank ? null : raw,
      targetProjectId: project.id,
    });
  };

  // Auto-fetch diff when user opens Diff & PR tab on a thread with no cached diff yet
  createEffect(() => {
    const tab = activeTab();
    const tid = props.reviewThread?.id;
    if (
      props.visible &&
      tab === "diff" &&
      tid &&
      hasReviewRepository() &&
      props.isConnected &&
      props.diff === undefined &&
      !props.diffError &&
      !props.diffLoading
    ) {
      props.onRequestDiff();
    }
  });

  const authContext = (): RemoteAuthContext => props.authContext ?? LOCAL_AUTH_CONTEXT;
  const isAllowed = (type: ClientCommandType): boolean =>
    isCommandAllowedForAuthContext(type, authContext());
  const canResolvePermissions = () => props.isConnected && isAllowed("ResolvePermission");
  const canEditProjectSettings = () => props.isConnected && isAllowed("UpdateProjectSettings");

  const subscriptionsList = (): readonly SubscriptionRecord[] => props.subscriptions ?? [];
  const isDaemonDraining = () => props.daemonStatus?.phase === "draining";

  const handleBatchResolve = (ids: readonly string[], decision: PermissionDecision) => {
    if (ids.length === 0 || !canResolvePermissions()) {
      return;
    }
    if (props.onBatchResolvePermissions && isAllowed("BatchResolvePermissions")) {
      props.onBatchResolvePermissions(ids, decision);
      return;
    }
    for (const id of ids) {
      props.onResolvePermission(id, decision);
    }
  };

  const reviewConflicts = () => {
    const t = props.reviewThread;
    return t ? (props.conflictsByThread[t.id] ?? t.conflictDetails ?? []) : [];
  };

  const allRunsList = createMemo<readonly VerificationRun[]>(() =>
    props.visible ? Object.values(props.verificationRuns ?? {}) : EMPTY_VERIFICATION_RUNS,
  );
  const allVerdictsList = createMemo<readonly ReviewVerdict[]>(() =>
    props.visible ? Object.values(props.reviewVerdicts ?? {}) : EMPTY_REVIEW_VERDICTS,
  );
  const allWorkspaceRunsList = createMemo<readonly WorkspaceVerificationRun[]>(() =>
    props.visible
      ? Object.values(props.workspaceVerificationRuns ?? {})
      : EMPTY_WORKSPACE_VERIFICATION_RUNS,
  );
  const reviewThreadEvidence = createMemo<ThreadEvidenceState | undefined>(() => {
    if (!props.visible || activeTab() !== "diff") return undefined;
    const thread = props.reviewThread;
    if (!thread) return undefined;
    if (
      props.verificationSpecs === undefined &&
      props.verificationRuns === undefined &&
      props.workspaceVerificationRuns === undefined
    ) {
      return undefined;
    }
    const repo = resolveThreadRepositoryForEvidence(thread, gitRepositories());
    const spec = repo ? props.verificationSpecs?.[repo.id] : undefined;
    const latestTurn =
      props.activeTurn?.threadId === thread.id
        ? props.activeTurn
        : Object.values(props.turns ?? {})
            .filter((t) => t.threadId === thread.id)
            .sort((a, b) => b.startedAt - a.startedAt)[0];
    return deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: allRunsList(),
      verdicts: allVerdictsList(),
      workspaceRuns: allWorkspaceRunsList(),
      latestTurn,
    });
  });

  let scrollPane: HTMLDivElement | undefined;
  let togglingProposals = false;
  createEffect(() => {
    // A different tab or project should never inherit the last panel's scroll position.
    if (activeTab() === "diff") void props.reviewThread?.id;
    if (activeTab() === "context") void props.reviewProposals;
    void props.activeProject?.id;
    if (props.visible && scrollPane && !togglingProposals) scrollPane.scrollTop = 0;
  });

  const activeComparisons = createMemo<readonly ArenaGroup[]>(() => {
    if (!props.visible || activeTab() !== "tasks") return EMPTY_ARENAS;
    return [...props.activity.ready, ...props.activity.comparing];
  });

  const latestPlan = createMemo(
    () =>
      Object.values(props.executionPlans ?? {})
        .filter((p) => p.status !== "cancelled")
        .sort(
          (a, b) =>
            Number(a.status === "completed") - Number(b.status === "completed") ||
            b.updatedAt - a.updatedAt,
        )[0],
  );
  const reviewThreadsList = createMemo<readonly Thread[]>(() => {
    if (!props.visible || activeTab() !== "diff") return EMPTY_THREADS;
    return Array.from(props.activity.byId.values());
  });

  const inSettings = () => SETTINGS_TABS.some((tab) => tab.id === activeTab());
  const tabs = () => {
    if (inSettings()) return props.activeProject ? SETTINGS_TABS : CHAT_SETTINGS_TABS;
    const project = props.activeProject ? PROJECT_TABS : CHAT_ONLY_TABS;
    return props.spaceActive ? [THREAD_TAB, ...project] : project;
  };
  // A newly opened inspector already has a panel entrance. Only slide between visible tabs.
  createEffect((previous: RightPaneTab | undefined) => {
    const next = props.visible ? activeTab() : undefined;
    if (previous && next && previous !== next && next !== keyboardTab) {
      const order = [THREAD_TAB, ...PROJECT_TABS, ...SETTINGS_TABS];
      const position = (tab: RightPaneTab) => order.findIndex((item) => item.id === tab);
      const cancel = animateNavigation(scrollPane, position(next) - position(previous));
      if (cancel) onCleanup(cancel);
    }
    keyboardTab = undefined;
    return next;
  }, undefined);
  // One-way latch: defer mounting & fetching lazy inspector panel chunks until first open,
  // while keeping mounted panel state alive across subsequent close/reopen toggles.
  const [hasBeenOpened, setHasBeenOpened] = createSignal(untrack(() => props.visible));
  createEffect(() => {
    if (props.visible && !hasBeenOpened()) {
      setHasBeenOpened(true);
    }
  });
  let previousProjectTab: RightPaneTab = "inspector";
  createEffect(() => {
    if (!inSettings()) previousProjectTab = activeTab();
    if (!props.spaceActive && previousProjectTab === "thread") previousProjectTab = "inspector";
  });
  const toggleSettings = () =>
    setActiveTab(
      inSettings() ? (props.activeProject ? previousProjectTab : "inspector") : "settings",
    );
  const tabKey = (ev: KeyboardEvent, index: number) => {
    const next =
      ev.key === "ArrowRight"
        ? index + 1
        : ev.key === "ArrowLeft"
          ? index - 1
          : ev.key === "Home"
            ? 0
            : ev.key === "End"
              ? tabs().length - 1
              : null;
    if (next === null) return;
    ev.preventDefault();
    const tab = tabs()[(next + tabs().length) % tabs().length];
    if (tab) {
      setActiveTab(tab.id, true);
      document.getElementById(`tab-${tab.id}`)?.focus();
    }
  };
  return (
    <aside
      id="ap-right"
      tabindex="-1"
      hidden={!props.visible}
      aria-label={tr("Project details")}
      data-panel={activeTab()}
      class="ap-inspector"
    >
      <div class="ap-pane-head">
        <span class="truncate font-semibold">
          {inSettings() ? tr("Settings & status") : tabs().find((t) => t.id === activeTab())?.name}
        </span>
        <Show when={activeTab() !== "inspector" && pendingApprovals()}>
          <Button
            size="sm"
            type="button"
            variant="ghost"
            class="min-w-0 h-auto py-1.5 whitespace-normal text-left ap-review-link"
            onClick={() => setActiveTab("inspector")}
            title={tr("Review requests in inbox")}
          >
            {tr(pendingApprovals() === 1 ? "{count} approval" : "{count} approvals", {
              count: pendingApprovals(),
            })}
          </Button>
        </Show>
        <Button
          size="sm"
          type="button"
          variant="ghost"
          class="ap-icon ml-auto"
          aria-label={inSettings() ? tr("Back to project details") : tr("Project settings")}
          title={inSettings() ? tr("Back to project details") : tr("Settings & status")}
          onClick={toggleSettings}
        >
          <Show when={inSettings()} fallback={<Icon name={Settings2} size={17} />}>
            <Icon name={ArrowLeft} size={17} />
          </Show>
          <Show when={hasUnsavedSetupScript()}>
            <span class="ap-unsaved" title={tr("Unsaved project settings draft")} />
          </Show>
        </Button>
        <Button
          size="sm"
          type="button"
          variant="ghost"
          class="ap-icon"
          aria-label={tr("Close details")}
          title={tr("Close details (Esc)")}
          onClick={props.onClose}
        >
          <Icon name={X} size={18} />
        </Button>
      </div>
      <Show when={props.mobileSyncNotice}>
        {(notice) => <MobileSyncNotice state={notice()} onReconnect={props.onReconnectWorkspace} />}
      </Show>
      <div
        role="tablist"
        aria-label={tr("Right Inspector Tabs")}
        class="ap-panel-tabs"
        style={{ "grid-template-columns": `repeat(${tabs().length},minmax(0,1fr))` }}
        data-settings={inSettings()}
      >
        <For each={tabs()}>
          {(tab, index) => (
            <button
              type="button"
              role="tab"
              id={`tab-${tab.id}`}
              tabindex={activeTab() === tab.id ? 0 : -1}
              aria-selected={activeTab() === tab.id}
              aria-label={tab.label}
              aria-controls="ap-panel-content"
              onKeyDown={(ev) => tabKey(ev, index())}
              onClick={(event) => setActiveTab(tab.id, event?.detail === 0)}
            >
              {tab.label}
              <Show
                when={
                  tab.id === "inspector" &&
                  (props.activity.blockingAttention || props.activity.advisoryAttention)
                }
              >
                <span>{props.activity.blockingAttention || props.activity.advisoryAttention}</span>
              </Show>
              <Show when={tab.id === "context" && props.hasUnsavedContextDraft}>
                <span class="ap-unsaved" title={tr("Unsaved Shared Context draft")} />
              </Show>
              <Show when={tab.id === "diff" && props.hasUnsavedPrDraft}>
                <span class="ap-unsaved" title={tr("Unsaved Pull Request draft")} />
              </Show>
              <Show
                when={
                  tab.id === "diff" &&
                  (reviewConflicts().length || props.reviewThread?.conflictThreadIds.length)
                }
              >
                <span
                  class="ap-unsaved bg-(--danger-fg)"
                  title={tr("Worktree conflicts detected")}
                />
              </Show>
              <Show
                when={
                  tab.id === "remote" &&
                  (isDaemonDraining() || props.issuedDeviceToken || props.issuedPairingTicket)
                }
              >
                <span
                  class="ap-unsaved bg-(--accent-fg)"
                  title={
                    isDaemonDraining() ? tr("Daemon draining") : tr("Pairing token ready to copy")
                  }
                />
              </Show>
            </button>
          )}
        </For>
      </div>
      <div
        ref={scrollPane}
        id="ap-panel-content"
        role="tabpanel"
        aria-labelledby={`tab-${activeTab()}`}
        class="ap-scroll min-h-0 flex-1 overflow-y-auto p-3.5 space-y-4"
      >
        <Show when={hasBeenOpened()}>
          <Switch>
            <Match when={props.spaceActive && props.visible && activeTab() === "thread"}>
              {props.spaceThreadDrawer?.()}
            </Match>
            <Match when={activeTab() === "tasks"}>
              <LazyPanelBoundary label={tr("Loading tasks…")}>
                <TaskBoard
                  requests={props.activity.requests}
                  repositories={props.repositories}
                  tasks={props.tasks}
                  comparisons={activeComparisons()}
                  onSelectArena={props.onSelectArena}
                  threads={props.threads}
                  threadSummaries={props.threadSummaries}
                  conflictsByThread={props.conflictsByThread}
                  prsByThread={props.prsByThread}
                  selectedThreadId={props.selectedThreadId}
                  isConnected={props.isConnected && isAllowed("UpdateTaskStatus")}
                  viewMode={props.taskViewMode ?? localTaskViewMode()}
                  onViewModeChange={(mode) => {
                    if (props.onTaskViewModeChange) {
                      props.onTaskViewModeChange(mode);
                    } else {
                      setLocalTaskViewMode(mode);
                    }
                  }}
                  showCancelled={props.taskShowCancelled ?? localTaskShowCancelled()}
                  onShowCancelledChange={(show) => {
                    if (props.onTaskShowCancelledChange) {
                      props.onTaskShowCancelledChange(show);
                    } else {
                      setLocalTaskShowCancelled(show);
                    }
                  }}
                  manualWorkerCount={props.manualWorkerCount}
                  onSelectThread={props.onSelectThread}
                  onUpdateTaskStatus={props.onUpdateTaskStatus}
                  onOpenCoordinatorForTask={props.onOpenCoordinatorForTask}
                  onOpenThreadDiff={props.onOpenThreadDiff}
                />
              </LazyPanelBoundary>
            </Match>

            <Match when={activeTab() === "context"}>
              <LazyPanelBoundary label={tr("Loading context…")}>
                <SharedContextPanel
                  visible={props.visible}
                  projectId={props.activeProject?.id}
                  projectName={props.activeProject?.name}
                  sharedContext={props.sharedContext}
                  reviewProposals={props.reviewProposals}
                  onToggleProposals={() => {
                    // Preserve the inline disclosure's position. Opening proposals
                    // from another view still navigates to the top of Context.
                    togglingProposals = true;
                    try {
                      props.onToggleProposals();
                    } finally {
                      togglingProposals = false;
                    }
                  }}
                  threads={props.threads}
                  isConnected={props.isConnected && isAllowed("ReviewContextProposal")}
                  selectedDoc={props.selectedContextDoc ?? localSelectedContextDoc()}
                  onSelectedDocChange={(doc) => {
                    if (props.onSelectedContextDocChange) {
                      props.onSelectedContextDocChange(doc);
                    } else {
                      setLocalSelectedContextDoc(doc);
                    }
                  }}
                  goalDraft={props.goalDraft}
                  onGoalDraftChange={props.onGoalDraftChange}
                  archNewSectionDraft={props.archNewSectionDraft}
                  onArchNewSectionDraftChange={props.onArchNewSectionDraftChange}
                  archEditSectionDraft={props.archEditSectionDraft}
                  onArchEditSectionDraftChange={props.onArchEditSectionDraftChange}
                  entryDraftsByDoc={props.entryDraftsByDoc}
                  pendingEntryDocs={props.pendingEntryDocs}
                  onEntryDraftChange={props.onEntryDraftChange}
                  onUpdateGoalDocument={props.onUpdateGoalDocument}
                  onReplaceContextSection={props.onReplaceContextSection}
                  onAppendContextEntry={props.onAppendContextEntry}
                  curation={props.curation}
                  rule={props.rule}
                  repositories={props.repositories}
                  requestInstructions={props.requestInstructions}
                  onReviewContextProposal={props.onReviewContextProposal}
                />
              </LazyPanelBoundary>
            </Match>

            <Match when={activeTab() === "diff"}>
              <FieldLabel class="ap-review-target">
                <span>{tr("Review changes in")}</span>
                <Select
                  aria-label={tr("Review changes in")}
                  value={props.reviewThread?.id ?? ""}
                  onChange={(ev) => props.onOpenThreadDiff(ev.currentTarget.value)}
                >
                  <For each={reviewThreadsList()}>
                    {(thread) => (
                      <option value={thread.id} selected={thread.id === props.reviewThread?.id}>
                        {thread.title} · {threadTarget(thread, props.repositories)} ·{" "}
                        {ENGINE_META[thread.preferredEngine].label}
                      </option>
                    )}
                  </For>
                </Select>
              </FieldLabel>
              <Show when={latestPlan()}>
                {(plan) => (
                  <LazyPanelBoundary label={tr("Loading changes…")}>
                    <ExecutionPlanCards
                      plans={[plan()]}
                      trains={Object.values(props.integrationTrains ?? {})}
                      pending={props.activity.decisions ?? []}
                      executionPlanNodes={props.executionPlanNodes}
                      repositories={props.repositories}
                      onSelectThread={props.onSelectThread}
                    />
                  </LazyPanelBoundary>
                )}
              </Show>
              <Show
                when={
                  props.reviewThread?.arenaGroupId &&
                  props.activity.arenaIds.has(props.reviewThread.arenaGroupId) &&
                  props.reviewThread.arenaGroupId
                }
              >
                {(id) => (
                  <Button
                    size="sm"
                    type="button"
                    variant="ghost"
                    class="min-w-0 h-auto py-1.5 whitespace-normal text-left ap-link"
                    onClick={() => props.onSelectArena(id())}
                  >
                    {tr("Compare all versions")} <Icon name={ArrowUpRight} size={14} />
                  </Button>
                )}
              </Show>
              <Show when={outcome() || props.reviewThread?.finishNextSteps}>
                <section class="ap-review-summary" aria-label={tr("Result summary")}>
                  <Show when={outcome()}>
                    {(summary) => (
                      <>
                        <h3>{tr("What changed")}</h3>
                        <p>{summary()}</p>
                      </>
                    )}
                  </Show>
                  <Show when={props.reviewThread?.finishNextSteps}>
                    {(steps) => (
                      <>
                        <h3>{tr("Next step")}</h3>
                        <p>{steps()}</p>
                      </>
                    )}
                  </Show>
                </section>
              </Show>
              <Show when={hasReviewRepository() && props.diffError}>
                {(message) => (
                  <p role="alert" class="text-sm text-(--danger-fg)">
                    {message()}
                  </p>
                )}
              </Show>
              <Show
                when={hasReviewRepository()}
                fallback={
                  <div class="space-y-3 text-xs leading-relaxed text-(--fg-muted)">
                    <Show when={reviewThreadEvidence()}>
                      {(ev) => (
                        <EvidenceCard
                          onOpenFormalVerification={() => setActiveTab("verify")}
                          threadId={props.reviewThread?.id}
                          evidence={ev()}
                          isConnected={props.isConnected}
                          canRunVerification={isAllowed("RunVerification")}
                        />
                      )}
                    </Show>
                    <p>
                      {reviewFolder()
                        ? tr(
                            "Local folder — files are edited directly in place (no Git diff or pull requests).",
                          )
                        : props.reviewThread?.repoId
                          ? tr("Reconnect this repository to review changes.")
                          : tr("Workspace files have no Git diff or pull requests.")}
                    </p>
                    <Show
                      when={reviewFolder()}
                      fallback={
                        <Show when={reviewWorkspacePath(props)}>
                          {(path) => (
                            <div>
                              <p>{tr("Local folder · Created on first use")}</p>
                              <code class="block select-all break-all text-(--fg-default)">
                                {path()}
                              </code>
                            </div>
                          )}
                        </Show>
                      }
                    >
                      {(folder) => (
                        <code class="block select-all break-all text-(--fg-default)">
                          {folder().rootPath}
                        </code>
                      )}
                    </Show>
                  </div>
                }
              >
                <Show when={props.visible}>
                  <LazyPanelBoundary label={tr("Loading changes…")}>
                    <DiffViewer
                      onOpenFormalVerification={() => setActiveTab("verify")}
                      projectId={props.activeProject?.id}
                      projectName={props.activeProject?.name}
                      thread={props.reviewThread}
                      worktree={props.reviewWorktree}
                      diff={props.diff}
                      diffLoading={props.diffLoading}
                      diffError={props.diffError}
                      conflicts={reviewConflicts()}
                      threads={props.threads}
                      prs={props.prs}
                      defaultBaseBranch={props.defaultBaseBranch}
                      isConnected={props.isConnected}
                      isCreatingPr={props.isCreatingPr}
                      reviewGuides={props.reviewGuides}
                      canGenerateGuide={isAllowed("GenerateReviewGuide")}
                      canCreatePr={isAllowed("CreatePullRequest")}
                      writableCheckout={
                        props.reviewThread?.role === "worker" &&
                        !props.reviewThread.readOnly &&
                        (props.reviewWorktree
                          ? Boolean(props.reviewWorktree.branchName)
                          : !props.reviewThread.requiresWorktree)
                      }
                      prDraft={props.prDraft}
                      onPrDraftChange={props.onPrDraftChange}
                      feedback={props.feedback}
                      diffScope={props.diffScope}
                      availableScopes={props.availableScopes}
                      onRequestDiff={props.onRequestDiff}
                      onCreatePullRequest={props.onCreatePullRequest}
                      evidence={reviewThreadEvidence()}
                      canRunVerification={isAllowed("RunVerification")}
                      isTurnActive={
                        props.reviewThread?.status === "running" ||
                        props.reviewThread?.status === "queued"
                      }
                      onRunVerification={
                        props.reviewThread && props.onRunVerification
                          ? (baseTarget) => {
                              const thread = props.reviewThread;
                              if (thread) {
                                props.onRunVerification?.(thread.id, baseTarget);
                              }
                            }
                          : undefined
                      }
                    />
                  </LazyPanelBoundary>
                </Show>
              </Show>
              <Show when={props.activeProject && props.requestVerification}>
                {(request) => {
                  const [expanded, setExpanded] = createSignal(false);
                  return (
                    <details
                      class="ap-batch"
                      ref={verificationDetails}
                      data-evidence-verification="true"
                      onToggle={(e) => {
                        if (e.currentTarget.open) setExpanded(true);
                      }}
                      open={requestedTab() === "verify"}
                    >
                      <summary>{tr("Formal verification")}</summary>
                      <Show when={expanded() || requestedTab() === "verify"}>
                        <LazyPanelBoundary label={tr("Loading verification…")}>
                          <FormalVerificationPanel
                            request={request()}
                            connected={props.isConnected}
                            repositories={gitRepositories()}
                            onDetected={props.onHarnessDetected}
                            onStartOnboarding={props.onStartVerificationOnboarding}
                            onboardingDisabledReason={props.verificationOnboardingDisabledReason}
                            onOpenSettings={() => setActiveTab("settings")}
                            workers={[props.worktree, props.reviewWorktree].flatMap((tree, i) => {
                              if (!tree || (i === 1 && tree.threadId === props.worktree?.threadId))
                                return [];
                              const thread = props.threads[tree.threadId] ?? props.reviewThread;
                              return thread?.role === "worker" && thread.id === tree.threadId
                                ? [{ ...tree, title: thread.title }]
                                : [];
                            })}
                          />
                        </LazyPanelBoundary>
                      </Show>
                    </details>
                  );
                }}
              </Show>
            </Match>

            <Match when={activeTab() === "subs"}>
              <LazyPanelBoundary label={tr("Loading subscriptions…")}>
                <SubscriptionsPanel
                  repositories={gitRepositories()}
                  projectId={props.activeProject?.id}
                  projectName={props.activeProject?.name}
                  subscriptions={subscriptionsList()}
                  isConnected={props.isConnected}
                  canManage={isAllowed("CreateSubscription")}
                  onCreate={(input) => props.onCreateSubscription?.(input) ?? false}
                  onToggleEnabled={(id, enabled) => props.onToggleSubscription?.(id, enabled)}
                  onPollNow={(id) => props.onPollSubscription?.(id)}
                  onDelete={(id, guard) => props.onDeleteSubscription?.(id, guard)}
                />
              </LazyPanelBoundary>
            </Match>

            <Match when={activeTab() === "remote"}>
              <LazyPanelBoundary label={tr("Loading remote access…")}>
                <RemoteAccessPanel
                  authContext={authContext()}
                  tailscaleStatus={props.tailscaleStatus ?? null}
                  companionStatus={props.companionStatus ?? null}
                  daemonStatus={props.daemonStatus ?? null}
                  pairedDevices={props.pairedDevices ?? []}
                  issuedDeviceToken={props.issuedDeviceToken ?? null}
                  issuedPairingTicket={props.issuedPairingTicket ?? null}
                  isConnected={props.isConnected}
                  nowMs={props.nowMs ?? Date.now()}
                  canConfigureTailscale={isAllowed("ConfigureTailscaleServe")}
                  canConfigureCompanion={isAllowed("ConfigureCompanionTransports")}
                  canIssueDeviceToken={isAllowed("IssueDeviceToken")}
                  canIssueMobilePairing={isAllowed("IssueMobilePairingTicket")}
                  canRevokeDeviceToken={isAllowed("RevokeDeviceToken")}
                  canBeginDrain={isAllowed("BeginDaemonDrain")}
                  onConfigureTailscaleServe={(enabled) =>
                    props.onConfigureTailscaleServe?.(enabled)
                  }
                  onConfigureCompanionTransports={(input) =>
                    props.onConfigureCompanionTransports?.(input)
                  }
                  onIssueDeviceToken={(input) => props.onIssueDeviceToken?.(input) ?? false}
                  onIssueMobilePairingTicket={(input) =>
                    props.onIssueMobilePairingTicket?.(input) ?? false
                  }
                  onRevokeDeviceToken={(id) => props.onRevokeDeviceToken?.(id)}
                  onDismissIssuedToken={() => props.onDismissIssuedToken?.()}
                  onDismissPairingTicket={() => props.onDismissPairingTicket?.()}
                  onBeginDrain={() => props.onBeginDrain?.()}
                  desktopHostsSnapshot={props.desktopHostsSnapshot}
                  onSelectDesktopHost={props.onSelectDesktopHost}
                  onReconnectDesktopHost={props.onReconnectDesktopHost}
                  onOpenDesktopHosts={props.onOpenDesktopHosts}
                />
              </LazyPanelBoundary>
            </Match>

            <Match when={activeTab() === "inspector"}>
              <LazyPanelBoundary label={tr("Loading inbox…")}>
                <InspectorInboxPanel
                  permissionRepositories={props.repositories}
                  onGrantFolder={props.onGrantFolder}
                  onLocateSurface={props.onLocateSurface}
                  activity={props.activity}
                  selectedThread={selectedThread()}
                  threads={props.threads}
                  project={props.activeProject}
                  worktreesByThread={props.worktreesByThread}
                  canUpdateThreadPermissionMode={
                    props.canUpdateThreadPermissionMode ?? isAllowed("UpdateThreadPermissionMode")
                  }
                  privileged={props.privileged}
                  permissions={props.permissions}
                  conflicts={props.conflicts}
                  engineCircuits={props.engineCircuits}
                  circuitNowMs={props.circuitNowMs}
                  localChatsPath={props.localChatsPath}
                  subscriptionsById={props.subscriptionsById}
                  authContext={authContext()}
                  decisions={props.decisions}
                  elicitations={props.elicitations}
                  verificationSpecs={props.verificationSpecs}
                  verificationRuns={props.verificationRuns}
                  reviewVerdicts={props.reviewVerdicts}
                  repositories={gitRepositories()}
                  executionPlans={props.executionPlans}
                  executionPlanNodes={props.executionPlanNodes}
                  integrationTrains={props.integrationTrains}
                  workspaceVerificationRuns={props.workspaceVerificationRuns}
                  liveManifestSha256ByThread={props.liveManifestSha256ByThread}
                  isConnected={props.isConnected}
                  isDaemonDraining={isDaemonDraining()}
                  canResolvePermissions={canResolvePermissions()}
                  canAcceptFailover={isAllowed("AcceptFailover")}
                  canDismissFailover={isAllowed("DismissFailover")}
                  canScheduleReminder={isAllowed("ScheduleReminder")}
                  canRunVerification={isAllowed("RunVerification")}
                  onSelectThread={props.onSelectThread}
                  onSelectArena={props.onSelectArena}
                  onOpenThreadDiff={props.onOpenThreadDiff}
                  onOpenTasksTab={() => setActiveTab("tasks")}
                  onToggleProposals={props.onToggleProposals}
                  onResolvePermission={props.onResolvePermission}
                  onApproveAndEnableAutoTrusted={props.onApproveAndEnableAutoTrusted}
                  onApproveAndEnableAutoWorktree={props.onApproveAndEnableAutoWorktree}
                  onBatchResolve={handleBatchResolve}
                  onResolveDecision={props.onResolveDecision}
                  onRunVerification={props.onRunVerification}
                  onAcceptFailover={props.onAcceptFailover}
                  onDismissFailover={props.onDismissFailover}
                  onScheduleReminder={props.onScheduleReminder}
                  onCancelReminder={props.onCancelReminder}
                />
              </LazyPanelBoundary>
            </Match>

            <Match when={activeTab() === "settings"}>
              <section class="space-y-2 p-3" aria-label={tr("Appearance")}>
                <FieldLabel class="flex items-center justify-between gap-2">
                  {tr("Language")}
                  <Select
                    class="p-1"
                    data-ui-locale=""
                    aria-label={tr("Language")}
                    value={localePreference()}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      if (isUiLocalePreference(value)) setLocalePreference(value);
                    }}
                  >
                    <option value="system">{tr("Auto (System)")}</option>
                    <option value="ja">日本語</option>
                    <option value="en">English</option>
                  </Select>
                </FieldLabel>
              </section>
              <PanelErrorBoundary>
                <Show when={props.activeProject?.id} keyed>
                  {(projectId) => (
                    <Suspense
                      fallback={<PanelLoadingFallback label={tr("Loading repositories…")} />}
                    >
                      <RepositorySettings
                        projectId={projectId}
                        repositories={props.repositories}
                        editable={props.isConnected && isAllowed("AttachRepository")}
                        onChange={props.onRepositoryChange}
                        {...(props.pickRepositoryDirectory
                          ? { pickDirectory: props.pickRepositoryDirectory }
                          : {})}
                        {...(props.listDirectory ? { listDirectory: props.listDirectory } : {})}
                      />
                    </Suspense>
                  )}
                </Show>
                {/* Project Settings & New Worker Auto-Routing */}
                <Show when={props.activeProject}>
                  {(project) => (
                    <section
                      data-project-settings=""
                      aria-label={tr("Project Settings")}
                      class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-2.5"
                    >
                      <div class="flex items-center justify-between gap-2">
                        <span class="text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
                          {tr("Project Settings ·")} {project().name}
                        </span>
                      </div>
                      <label class="flex items-center justify-between gap-2 text-xs text-(--fg-default) select-none">
                        <span>{tr("Switch engines automatically at usage limits")}</span>
                        <input
                          type="checkbox"
                          aria-label={tr("Auto-failover")}
                          checked={project().autoFailoverEnabled}
                          disabled={!canEditProjectSettings()}
                          onChange={(ev) => {
                            const nextValue = ev.currentTarget.checked;
                            ev.currentTarget.checked = project().autoFailoverEnabled;
                            props.onUpdateProjectSettings({
                              autoFailoverEnabled: nextValue,
                            });
                          }}
                          class="rounded border-(--border-strong) bg-(--bg-well) accent-(--accent-fg)"
                        />
                      </label>
                      <Suspense fallback={<PanelLoadingFallback label={tr("Loading settings…")} />}>
                        <Show when={props.groupDefaults}>
                          {(defaults) => (
                            <FieldLabel class="flex items-center gap-2">
                              <Input
                                type="checkbox"
                                checked={defaults().checked}
                                disabled={!canEditProjectSettings()}
                                onChange={(e) => defaults().toggle(e.currentTarget.checked)}
                              />
                              {tr("Also update Group default")}
                            </FieldLabel>
                          )}
                        </Show>
                        <ProjectSettingsExtraFields
                          engineAccounts={props.engineAccounts}
                          project={project()}
                          repositories={gitRepositories()}
                          verificationSpecs={props.verificationSpecs}
                          engineCircuits={props.engineCircuits}
                          circuitNowMs={props.circuitNowMs}
                          canEditProjectSettings={canEditProjectSettings()}
                          modelHistory={props.modelHistory}
                          connected={props.isConnected}
                          visible={props.visible}
                          requestRoutingOutcomes={props.requestRoutingOutcomes}
                          canEditVerificationSpec={
                            props.isConnected && isAllowed("UpdateRepositoryVerificationSpec")
                          }
                          effectiveSetupScriptDraft={effectiveSetupScriptDraft()}
                          serverSetupScript={serverSetupScript()}
                          hasUnsavedSetupScript={hasUnsavedSetupScript()}
                          onUpdateProjectSettings={props.onUpdateProjectSettings}
                          onUpdateVerificationSpec={props.onUpdateVerificationSpec}
                          onOpenFormalVerification={
                            props.requestVerification ? () => setActiveTab("verify") : undefined
                          }
                          onSetupScriptInput={handleSetupScriptInput}
                          onSaveProjectSettings={handleSaveProjectSettings}
                        />
                      </Suspense>
                    </section>
                  )}
                </Show>
                <Suspense fallback={<PanelLoadingFallback label={tr("Loading status…")} />}>
                  <SettingsTelemetrySections
                    desktopUpdate={props.desktopUpdate ?? null}
                    connectionStatus={props.connectionStatus}
                    reconnectAttempt={props.reconnectAttempt}
                    wsUrl={props.wsUrl}
                    epoch={props.epoch}
                    seq={props.seq}
                    inboxPendingCount={props.inboxPendingCount}
                    maxAutonomousTurns={props.activeProject?.maxAutonomousTurns}
                    autonomousPaused={props.autonomousPaused}
                    autonomousTurnsSinceUser={props.autonomousTurnsSinceUser}
                    worktree={props.worktree}
                    activeTurn={props.activeTurn}
                    engineCircuits={props.engineCircuits}
                    circuitNowMs={props.circuitNowMs}
                    onReconnect={props.onReconnect}
                    antigravityMcp={props.antigravityMcp}
                    engineBinaries={props.engineBinaries}
                    canUpdateProviders={props.canUpdateProviders}
                    onUpdateProvider={props.onUpdateProvider}
                    engineAuth={props.engineAuth}
                    onOpenUsage={props.onOpenUsage}
                  />
                </Suspense>
              </PanelErrorBoundary>
            </Match>
          </Switch>
        </Show>
      </div>
    </aside>
  );
}
