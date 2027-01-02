import type { DesktopUpdateStatus } from "@anyprojects/contracts";
import {
  CHAT_SCOPE,
  type ChatDestination,
  canDaemonAcceptNewTurns,
  type EngineId,
  type HandoffChatToCoordinatorCommand,
  type HtmlArtifactSummary,
  isChatHandoffMessage,
  isHidden,
  type MessageItem,
  newConversation,
  type PermissionDecision,
  type SharedContextSection,
  type TaskStatus,
  type Thread,
  type ThreadDiffScope,
  type Turn,
} from "@anyprojects/contracts";
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  lazy,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { ulid } from "ulid";
import { type ArenaAdoptionStrategy, matchesArenaDraft } from "./arena-review.js";
import { AttachmentHttpContext } from "./components/Attachments.js";
import {
  type ArenaSlashSubmitInput,
  type BtwSlashSubmitInput,
  ChatTimeline,
  type ForkSlashSubmitInput,
  RESUME_INTERRUPTED_TURN_PROMPT,
  type SwitchEngineInput,
} from "./components/ChatTimeline.js";
import { CloseProjectDialog } from "./components/CloseProjectDialog.js";
import { chatDraftKey, type MovableChat } from "./components/chat-move.js";
import {
  buildPullRequestDraftKey,
  type CreatePullRequestFormInput,
  isPrDraftDirty,
} from "./components/diff-draft.js";
import type { ResolveElicitationDockInput } from "./components/ElicitationPromptDock.js";
import { createDispatchDrafts, GroupHome } from "./components/GroupHome.js";
import {
  activeGroup,
  fullGroup,
  type GroupActions,
  type GroupDialogTarget,
} from "./components/group-actions.js";
import type { ResolveDecisionFormInput } from "./components/InspectorInboxPanel.js";
import {
  canApproveAndEnableAutoTrusted,
  canApproveAndEnableAutoWorktree,
} from "./components/inspector-helpers.js";
import { LazyPanelBoundary } from "./components/LazyBoundary.js";
import {
  type CreateWorkerThreadInput,
  computePendingPermissionCountsForLoadedProject,
  LeftSidebar,
  type ProjectCreateResetSignal,
} from "./components/LeftSidebar.js";
import { MediaUiContext } from "./components/MediaGallery.js";
import { MobileBottomNav, type MobileNavTab } from "./components/MobileBottomNav.js";
import { type ResumeActions, ResumeContext } from "./components/ProjectActivity.js";
import type { IssueDeviceTokenFormInput } from "./components/RemoteAccessPanel.js";
import { RepoGroupDialog } from "./components/RepoGroupDialog.js";
import { type ChangeRepository, repositoryName } from "./components/RepositoryControls.js";
import {
  type ProjectSettingsUpdateInput,
  RightInspector,
  type RightPaneTab,
  type UpdateVerificationSpecInput,
} from "./components/RightInspector.js";
import { SystemStatusBar } from "./components/SystemStatusBar.js";
import {
  type AppendContextEntryInput,
  buildContextEntryDraftKey,
  isArchEditSectionDraftDirty,
  isArchNewSectionDraftDirty,
  isContextEntryDraftDirty,
  isGoalDraftDirty,
  isRuleDraftDirty,
  mergeRuleDraft,
  type ReplaceContextSectionInput,
  resolveRuleSubmission,
} from "./components/shared-context-drafts.js";
import { spaceMainProps } from "./components/space/space-view.js";
import type { CreateSubscriptionInput } from "./components/subscription-meta.js";
import { textOnlyPreview } from "./components/TextOnlyPreview.js";
import type { RequestDialog } from "./components/WorkRequestStrip.js";
import { createWorkspacePanels, WorkspaceHeader } from "./components/WorkspaceHeader.js";
import {
  getDesktopHostsBridge,
  getUpdateBridge,
  reportDesktopUnsavedDraftState,
} from "./desktop-bridge.js";
import { canSendFeedback, type FeedbackActions, insertFeedback } from "./diff-feedback.js";
import { buildEngineUsageFooterSummary } from "./engine-usage.js";
import { createGithubFileResolver, type FilePreviewTarget } from "./file-references.js";
import { HostLabelContext } from "./host-label.js";
import { createHostRuntime, type HostRuntime } from "./host-runtime.js";
import { createHostSessionPool, type HostSessionPool } from "./host-session-pool.js";
import { initializeLocale, t as tr } from "./i18n/index.js";
import { type ImageFeedbackActions, imageDelivery, imageKey } from "./image-feedback.js";
import {
  DEMO_HOST_ID,
  getMobileBridge,
  type MobileDeepLinkEvent,
  triggerMobileHaptic,
} from "./mobile-bridge.js";
import { rememberModel } from "./model-options.js";
import {
  areActivityThreadSummariesEqual,
  contextForProject,
  pickActivityThreadSummaries,
  projectActivity,
} from "./project-activity.js";
import {
  formatConnectionModeLabel,
  isRemoteSupervisorContext,
  type RemoteAuthState,
} from "./remote-auth.js";
import { canPromoteMessage, hasUntrustedWorkerTurn } from "./rule-promotion.js";
import { isLiveTurn } from "./running-turn.js";
import { releaseSharedShikiResources } from "./shiki-client.js";
import { createSpaceController } from "./space/controller.js";
import type { createWorkspaceStore } from "./store.js";
import { createUnreadReplies } from "./unread-replies.js";
import {
  onboardingDisabledReason,
  type StartVerificationOnboarding,
  verificationPrompt,
} from "./verification-onboarding.js";
import { PlanControlContext } from "./work-requests.js";

export {
  buildDesktopHostUiSessionKey,
  clearDesktopHostUiState,
  createVerificationHarnessTracker,
  DESKTOP_HOST_UI_SESSION_KEY_PREFIX,
  hasActiveOrPausedMediaElements,
  loadDesktopOrSessionUiState,
  type MediaPlaybackElementLike,
  mergeInitialUiSession,
  persistUiSessionWithFallback,
  resolveDesktopLocalStorage,
  resolveDesktopSessionStorage,
  resolveRemoteScopeLanding,
  shouldAutoConnectMobileWs,
  shouldDisposeMediaOnDocumentHidden,
} from "./host-runtime.js";

const ArenaSplitView = lazy(() =>
  import("./components/ArenaSplitView.js").then((m) => ({ default: m.ArenaSplitView })),
);
const DesktopHostsDialog = lazy(() =>
  import("./components/DesktopHostsDialog.js").then((m) => ({ default: m.DesktopHostsDialog })),
);
const MobileHostsSheet = lazy(() =>
  import("./components/MobileHostsSheet.js").then((m) => ({ default: m.MobileHostsSheet })),
);
const MoveChatDialog = lazy(() =>
  import("./components/MoveChatDialog.js").then((m) => ({ default: m.MoveChatDialog })),
);
const RemotePairingGate = lazy(() =>
  import("./components/RemotePairingGate.js").then((m) => ({ default: m.RemotePairingGate })),
);
const EngineUsagePopover = lazy(() =>
  import("./components/EngineUsagePopover.js").then((m) => ({ default: m.EngineUsagePopover })),
);
const InteractiveSurface = lazy(() =>
  import("./components/InteractiveSurface.js").then((m) => ({ default: m.InteractiveSurface })),
);
const SharedFilePreview = lazy(() =>
  import("./components/SharedFilePreview.js").then((m) => ({ default: m.SharedFilePreview })),
);
const SpaceStage = lazy(() =>
  import("./components/space/SpaceStage.js").then((m) => ({ default: m.SpaceStage })),
);
const SpaceThreadDrawer = lazy(() =>
  import("./components/space/SpaceThreadDrawer.js").then((m) => ({
    default: m.SpaceThreadDrawer,
  })),
);
const Tour = lazy(() => import("./components/Tour.js").then((m) => ({ default: m.Tour })));

const EMPTY_HISTORY_LOADING: Readonly<Record<string, boolean>> = {};
export function shouldReportDesktopUnsavedDrafts(input: {
  readonly hasAnyUnsavedDraft: boolean;
  readonly hasPendingAttachments?: boolean;
  readonly draftsPersistedToDurableStorage: boolean;
}): boolean {
  if (input.hasPendingAttachments) {
    return true;
  }
  return input.hasAnyUnsavedDraft && !input.draftsPersistedToDurableStorage;
}

function areStringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export const COORDINATOR_TASK_DISPATCH_TEMPLATE = "Create and dispatch a tracked task to: ";

export function resolveCoordinatorTaskDraft(existingDraft: string): string {
  return existingDraft.trim().length > 0 ? existingDraft : COORDINATOR_TASK_DISPATCH_TEMPLATE;
}

export const SUPERVISOR_COMPOSER_BLOCKED_REASON =
  "Remote Supervisor mode: read & approve/deny only. Sending prompts requires a Full-scope pairing token.";

export const DRAINING_COMPOSER_BLOCKED_REASON =
  "Daemon is draining for an update: new turns are paused until it restarts or the drain is cancelled.";

export function resolveComposerBlockedReason(input: {
  readonly canSendPrompt: boolean;
  readonly daemonAcceptsTurns: boolean;
  readonly awaitingSync?: boolean;
}): string | null {
  if (input.awaitingSync) return tr("Waiting for sync…");
  if (!input.canSendPrompt) {
    return tr(SUPERVISOR_COMPOSER_BLOCKED_REASON);
  }
  if (!input.daemonAcceptsTurns) {
    return tr(DRAINING_COMPOSER_BLOCKED_REASON);
  }
  return null;
}

export function resolvePendingAuthGate(
  authState: RemoteAuthState,
  isMobile: boolean,
): Exclude<RemoteAuthState, "ok"> | null {
  if (isMobile) {
    // Mobile uses E2EE QR pairing via MobileHostsSheet, never web `apd_` pairing tokens.
    return null;
  }
  return authState === "ok" ? null : authState;
}

export function resolveMobileNavTab(input: {
  readonly hostsOpen: boolean;
  readonly leftOpen: boolean;
  readonly rightOpen: boolean;
  readonly rightTab: RightPaneTab;
}): MobileNavTab {
  if (input.hostsOpen) {
    return "hosts";
  }
  if (input.leftOpen) {
    return "projects";
  }
  if (input.rightOpen) {
    if (
      input.rightTab === "tasks" ||
      input.rightTab === "thread" ||
      input.rightTab === "diff" ||
      input.rightTab === "context" ||
      input.rightTab === "verify"
    ) {
      return "work";
    }
    return "inbox";
  }
  return "chat";
}

export type ResolvedDeepLinkTarget =
  | {
      readonly kind: "thread";
      readonly projectId: string;
      readonly threadId: string;
      readonly openTab?: RightPaneTab | undefined;
    }
  | {
      readonly kind: "project";
      readonly projectId: string;
      readonly openTab?: RightPaneTab | undefined;
    }
  | {
      readonly kind: "tab";
      readonly tab: "chat" | "hosts" | RightPaneTab;
    };

export function resolveDeepLinkTarget(
  event: MobileDeepLinkEvent,
  state: {
    readonly projects: Readonly<Record<string, unknown>>;
    readonly threads: Readonly<Record<string, { readonly projectId: string }>>;
  },
): ResolvedDeepLinkTarget {
  const routeTab: RightPaneTab | undefined =
    event.route === "inbox"
      ? "inspector"
      : event.route === "tasks"
        ? "tasks"
        : event.route === "changes"
          ? "diff"
          : undefined;
  if (event.route === "hosts") {
    return { kind: "tab", tab: "hosts" };
  }
  if (event.threadId) {
    const loadedThread = state.threads[event.threadId];
    if (loadedThread) {
      return {
        kind: "thread",
        projectId: loadedThread.projectId,
        threadId: event.threadId,
        ...(routeTab ? { openTab: routeTab } : {}),
      };
    }
    if (event.projectId && (event.projectId === CHAT_SCOPE || state.projects[event.projectId])) {
      return {
        kind: "thread",
        projectId: event.projectId,
        threadId: event.threadId,
        ...(routeTab ? { openTab: routeTab } : {}),
      };
    }
    return {
      kind: "tab",
      tab: routeTab ?? "inspector",
    };
  }
  if (event.projectId && (event.projectId === CHAT_SCOPE || state.projects[event.projectId])) {
    return {
      kind: "project",
      projectId: event.projectId,
      ...(routeTab ? { openTab: routeTab } : {}),
    };
  }
  return {
    kind: "tab",
    tab: routeTab ?? "chat",
  };
}

// Coordinator への送信は、応答待ちや実行中でも割り込みとして受け付ける。
export function canSubmitPrompt(input: {
  readonly workspaceCurrent: boolean;
  readonly blockedReason: string | null;
  readonly role: Thread["role"] | undefined;
  readonly turnPending: boolean;
  readonly turnActive: boolean;
}): boolean {
  return input.workspaceCurrent && !input.blockedReason && !input.turnPending;
}

export function createResumeActions(
  store: ReturnType<typeof createWorkspaceStore>,
  current: () => boolean,
  send: (input: { projectId: string; threadId: string; text: string }) => void,
): ResumeActions {
  const interrupted = (id: string) => {
    const thread = store.state.threads[id];
    return (
      thread?.role === "worker" &&
      thread.projectId === store.state.projectId &&
      thread.status === "idle" &&
      !!store.state.threadSummaries[id]?.interruptedByRestart
    );
  };
  const canResume = (id: string) =>
    interrupted(id) &&
    current() &&
    store.isCommandAllowed("SendPrompt") &&
    !Object.values(store.state.pendingCommands).some(
      (cmd) => cmd.threadId === id && cmd.type === "SendPrompt",
    );
  const onResumeInterruptedThread = (threadId: string) => {
    const projectId = store.state.projectId;
    if (projectId && canResume(threadId))
      send({ projectId, threadId, text: RESUME_INTERRUPTED_TURN_PROMPT });
  };
  return {
    interrupted,
    canResume,
    onResumeInterruptedThread,
    onResumeAllInterrupted(ids) {
      for (const id of new Set(ids)) onResumeInterruptedThread(id);
    },
  };
}

export function App() {
  initializeLocale();

  const bridge = getMobileBridge() === null ? getDesktopHostsBridge() : null;
  if (
    bridge &&
    typeof bridge.connectHost === "function" &&
    typeof bridge.disconnectHost === "function" &&
    typeof bridge.getHostEndpoint === "function"
  ) {
    const pool = createHostSessionPool(bridge);
    onCleanup(pool.dispose);
    // Host ごとに Workspace を再作成する。選択や設定を引き継がず、表示中の画面だけを保つ。
    const navigation = { spaceOpen: false };
    return (
      <HostLabelContext.Provider value={pool.currentLabel}>
        <Show
          when={pool.activeRuntime()}
          keyed
          fallback={<HostLoading failed={!!pool.problem()} />}
        >
          {(runtime) => <Workspace runtime={runtime} pool={pool} navigation={navigation} />}
        </Show>
      </HostLabelContext.Provider>
    );
  }
  const runtime = createHostRuntime();
  onCleanup(() => {
    runtime.dispose();
    releaseSharedShikiResources({ clearCache: true });
  });
  return <Workspace runtime={runtime} />;
}

function HostLoading(props: { failed: boolean }) {
  return (
    <div role="status" class="p-4 text-sm ap-ink-default">
      {props.failed ? tr("Failed to load hosts.") : tr("Loading…")}
    </div>
  );
}

function Workspace(props: {
  readonly runtime: HostRuntime;
  readonly pool?: HostSessionPool;
  readonly navigation?: { spaceOpen: boolean };
}) {
  const pool = props.pool;
  const {
    store,
    ws: wsClient,
    isConnected,
    disconnectedForMissingUrl,
    media: { mediaSession, attachmentHttpTransport },
    verification: { setVerifiedProject },
    persistence: { desktopDraftsPersisted, clearHost },
    drafts: {
      learnMode,
      setLearnMode,
      draftsByThread,
      setDraftsByThread,
      goalDraftsByProject,
      archNewByProject,
      archEditByProject,
      entryDraftsByKey,
      ruleDraftsByProject,
      prDraftsByKey,
      setupScriptDraftsByProject,
      currentThreadDraft,
      currentRuleDraft,
      handleRuleDraftChange,
      savingRuleProjects,
      setRuleSaving,
      currentGoalDraft,
      currentArchNewDraft,
      currentArchEditDraft,
      currentEntryDraftsByDoc,
      currentSetupScriptDraft,
      currentPendingEntryDocs,
      isSavingCurrentSetupScript,
      handleGoalDraftChange,
      handleArchNewDraftChange,
      handleArchEditDraftChange,
      handleEntryDraftChange,
      handleSetupScriptDraftChange,
      handlePrDraftChange,
      handleDraftChange,
    },
    models: {
      modelHistory: hostModels,
      commandCatalog,
      setRecentModels,
      chatOptions,
      setChatOptions,
      modelDraftsByKey,
      setModelDraftsByKey,
      appliedConfigByKey,
      setAppliedConfigByKey,
    },
    selection: {
      rightTab,
      setRightTab,
      selectedContextDoc,
      setSelectedContextDoc,
      taskViewMode,
      setTaskViewMode,
      taskShowCancelled,
      setTaskShowCancelled,
      selectedArena,
      projectFolders,
      repositories,
    },
    commands: {
      pendingDraftSettlements,
      feedbackDrafts,
      imageDrafts,
      pendingEntryCountsByKey,
      setPendingEntryCountsByKey,
      setPendingSetupScriptCountsByProject,
      startingChat,
      setStartingChat,
      movingChat,
      setMovingChat,
      handingOffChat,
      setHandingOffChat,
      creatingProject,
      setCreatingProject,
      startingComparison,
      setStartingComparison,
    },
    mobile: {
      mobileBridge,
      mobileHosts,
      mobileActiveHostId,
      mobileActiveRouteLabel,
      mobilePushSettings,
      handleMobileUpdatePushSettings,
    },
    desktop: { desktopHostsBridge, desktopHostsSnapshot: legacySnapshot },
  } = props.runtime;
  const desktopHostsSnapshot = pool?.snapshot ?? legacySnapshot;
  let composerAction: ((action: "compare" | "commands") => void) | undefined;
  const panels = createWorkspacePanels();
  const [selectedGroup, setSelectedGroup] = createSignal<string>();
  const [groupFocus, setGroupFocus] = createSignal(0);
  const [groupDialog, setGroupDialog] = createSignal<GroupDialogTarget>();
  const [updateDefaults, setUpdateDefaults] = createSignal<{
    expectedRepoGroupId: string;
    expectedGroupVersion: number;
  }>();
  const dispatchDrafts = createMemo(() => {
    props.runtime.hostId();
    return createDispatchDrafts();
  });
  const groupHome = createMemo(() => {
    const id = selectedGroup(),
      group = id ? store.state.repoGroups[id] : undefined;
    return group && !(fullGroup(group) && isHidden(group)) ? id : undefined;
  });
  const leaveGroup = () => setSelectedGroup(undefined);
  createEffect(
    on(
      props.runtime.hostId,
      () => {
        leaveGroup();
        setGroupDialog(undefined);
        setUpdateDefaults(undefined);
      },
      { defer: true },
    ),
  );
  const replies = createUnreadReplies(
    store.state,
    props.runtime.hostId,
    () =>
      !!groupHome() ||
      !!pendingAuthGate() ||
      mobileHostsOpen() ||
      desktopHostsOpen() ||
      tourOpen() ||
      !!moveSource() ||
      !!(canPreviewFile() && previewTarget()),
  );
  const sendPrompt = (input: Parameters<typeof wsClient.sendPrompt>[0]) => {
    const result = wsClient.sendPrompt(input);
    if (result.sent) replies.read(input.threadId, true);
    return result;
  };
  const [requestDialog, setRequestDialog] = createSignal<RequestDialog>();
  const [reviewProposals, setReviewProposals] = createSignal(false);
  const [verificationRequestId, setVerificationRequestId] = createSignal(0);
  const openPanel = (tab: RightPaneTab, proposals = false) => {
    leaveGroup();
    setReviewProposals(proposals);
    if (tab === "verify") setVerificationRequestId((id) => id + 1);
    setRightTab(tab);
    panels.open("right");
  };
  const [startWithRepository, setStartWithRepository] = createSignal(false);
  const [tourOpen, setTourOpen] = createSignal(false);
  const openTour = () => setTourOpen(true);
  const [usagePopoverAnchor, setUsagePopoverAnchor] = createSignal<HTMLElement | null>(null);
  const [openNewProjectTick, setOpenNewProjectTick] = createSignal(0);
  const [projectCreateReset, setProjectCreateReset] = createSignal<ProjectCreateResetSignal | null>(
    null,
  );
  const [projectCreateError, setProjectCreateError] = createSignal<string>();
  const [focusThreadId, setFocusThreadId] = createSignal<string>();
  const [hasPendingAttachments, setHasPendingAttachments] = createSignal(false);

  const [moveSource, setMoveSource] = createSignal<MovableChat>();
  const [moveError, setMoveError] = createSignal<string>();
  const [mobileHostsOpen, setMobileHostsOpen] = createSignal(false);
  const [mobileScanningQr, setMobileScanningQr] = createSignal(false);
  const [mobileScanError, setMobileScanError] = createSignal<string | null>(null);
  const [pendingDeepLink, setPendingDeepLink] = createSignal<MobileDeepLinkEvent | null>(null);
  const [previewTarget, setPreviewTarget] = createSignal<FilePreviewTarget | null>(null);
  const updateApi = mobileBridge === null ? getUpdateBridge() : null;
  const [updateStatus, setUpdateStatus] = createSignal<DesktopUpdateStatus | null>(null);
  if (updateApi) {
    let received = false;
    onCleanup(
      updateApi.onStatus(({ update }) => {
        received = true;
        setUpdateStatus(update);
      }),
    );
    void updateApi
      .getStatus()
      .then(({ update }) => {
        if (!received) setUpdateStatus(update);
      })
      .catch(() => setUpdateStatus(null));
  }
  const desktopUpdate = () =>
    !pool && desktopHostsBridge && desktopHostsSnapshot()?.activeHostId !== "local"
      ? null
      : updateStatus();
  const [legacyOpen, setLegacyOpen] = createSignal(false);
  const desktopHostsOpen = pool?.managerOpen ?? legacyOpen;
  const setDesktopHostsOpen = pool?.setManagerOpen ?? setLegacyOpen;

  const isWorkspaceCurrent = () =>
    isConnected() && wsClient.isMobileWorkspaceCurrent() && !wsClient.spaceRequest();
  const space = createSpaceController(
    store,
    wsClient,
    props.runtime.hostId,
    isWorkspaceCurrent,
    () => {
      if (rightTab() === "thread") setRightTab("inspector");
    },
    mobileBridge !== null,
  );
  if (store.state.composingChat) setFocusThreadId(chatDraftKey(store.state.projectId));
  onCleanup(
    space.attachView(props.runtime, {
      focusThread: setFocusThreadId,
      closePanels: () => panels.close(),
      openInbox: () => openPanel("inspector"),
      settingsOpen: () => panels.right() && rightTab() === "settings",
      hasPreview: () => previewTarget() !== null,
      moveDialogOpen: () => Boolean(moveSource()),
      closeMoveDialog: () => setMoveSource(undefined),
      showMoveError: setMoveError,
      showProjectError: setProjectCreateError,
      projectCreated: (submittedName, submittedPath) =>
        setProjectCreateReset((prev) => ({
          tick: (prev?.tick ?? 0) + 1,
          submittedName,
          submittedPath,
        })),
      resetForHostSwitch() {
        setMoveSource(undefined);
        setMoveError(undefined);
        setHasPendingAttachments(false);
        setUsagePopoverAnchor(null);
      },
      mobileHostsOpen,
      openMobileHosts: () => setMobileHostsOpen(true),
      setMobileScanError,
    }),
  );
  if (desktopHostsBridge && !pool)
    onCleanup(desktopHostsBridge.onOpenHostsManager(() => setDesktopHostsOpen(true)));
  // Reviewing work should not switch the live chat subscription or its composer.
  const [reviewTarget, setReviewTarget] = createSignal<string | null>(null);
  createEffect(
    on(
      () => [store.state.projectId, store.state.selectedThreadId],
      () => setReviewTarget(null),
    ),
  );
  createEffect(() => {
    store.setPinnedDiffThread(reviewTarget());
  });
  const reviewThread = createMemo(() => {
    const id = reviewTarget() ?? store.state.selectedThreadId;
    const thread = id ? store.state.threads[id] : undefined;
    return thread?.projectId === store.state.projectId ? thread : undefined;
  });
  const reviewWorktree = createMemo(() => {
    const id = reviewThread()?.id;
    return id ? store.state.worktrees[id] : undefined;
  });
  const openThreadDiff = (id: string) => {
    if (store.state.threads[id]?.projectId !== store.state.projectId) return;
    setReviewTarget(id);
    openPanel("diff");
  };

  const currentPrDraft = () => {
    const pid = store.state.projectId;
    const tid = reviewThread()?.id;
    if (!pid || !tid) {
      return undefined;
    }
    return prDraftsByKey()[buildPullRequestDraftKey(pid, tid)];
  };

  const projectContext = createMemo(() =>
    contextForProject(store.state.sharedContext, store.state.projectId),
  );

  const hasUnsavedContextDraft = createMemo(() => {
    if (isGoalDraftDirty(currentGoalDraft(), projectContext().docs.goal?.sections)) {
      return true;
    }
    if (isArchNewSectionDraftDirty(currentArchNewDraft())) {
      return true;
    }
    if (
      isArchEditSectionDraftDirty(
        currentArchEditDraft(),
        projectContext().docs.architecture?.sections,
      )
    ) {
      return true;
    }
    if (isRuleDraftDirty(currentRuleDraft())) return true;
    const entries = currentEntryDraftsByDoc();
    return (
      isContextEntryDraftDirty(entries.decisions) || isContextEntryDraftDirty(entries.discoveries)
    );
  });

  const projectsList = createMemo(() =>
    Object.values(store.state.projects).sort((a, b) => a.createdAt - b.createdAt),
  );

  const activeProject = createMemo(() => {
    const pid = store.state.projectId;
    return pid ? store.state.projects[pid] : undefined;
  });

  const projectArenas = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.arenas)
      .filter((arena) => pid === "" || arena.projectId === pid)
      .sort((a, b) => b.createdAt - a.createdAt);
  });

  const arenaHistoryLoadingByThread = createMemo<Readonly<Record<string, boolean>>>(() => {
    const arena = selectedArena();
    if (!arena) return EMPTY_HISTORY_LOADING;
    let out: Record<string, boolean> | null = null;
    for (const wid of arena.workerThreadIds) {
      if (store.state.omittedHistoryThreads[wid] || store.state.loadingThreadHistory[wid]) {
        if (!out) out = {};
        out[wid] = true;
      }
    }
    return out ?? EMPTY_HISTORY_LOADING;
  });

  createEffect(
    on(
      () => store.state.projectId,
      (next, prev) => {
        if (!pool && prev && next !== prev) {
          releaseSharedShikiResources({ clearCache: true });
        }
      },
      { defer: true },
    ),
  );

  const pendingFailovers = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.failoverSuggestions)
      .filter((item) => item.status === "pending" && (pid === "" || item.projectId === pid))
      .sort((a, b) => a.createdAt - b.createdAt);
  });

  const projectPendingFailoverIds = createMemo(() =>
    pendingFailovers()
      .map((item) => item.id)
      .join(","),
  );

  const primaryRepository = createMemo(() => {
    const first = repositories()[0];
    return first?.isPrimary ? first : undefined;
  });
  const reviewRepository = createMemo(() => {
    const thread = reviewThread();
    if (!thread || thread.role === "coordinator") return primaryRepository();
    return repositories().find((repo) => repo.id === thread.repoId);
  });

  const projectThreads = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.threads)
      .filter((t) => pid === "" || t.projectId === pid)
      .sort((a, b) => a.createdAt - b.createdAt);
  });

  const projectTasks = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.tasks)
      .filter((task) => pid === "" || task.projectId === pid)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  });

  const coordinatorThread = createMemo(() =>
    projectThreads().find((thread) => thread.role === "coordinator"),
  );

  // スレッドを指定しない設定画面でも、固定先のモデル一覧を要求する。
  const modelHistory: typeof hostModels = {
    get recent() {
      return hostModels.recent;
    },
    get connected() {
      return hostModels.connected;
    },
    load: (engine, threadId, forceRefresh) => {
      const project = activeProject();
      const scope = project?.engineAccountOverrides?.[engine] ? coordinatorThread()?.id : undefined;
      return hostModels.load(engine, threadId ?? scope, forceRefresh);
    },
  };

  const [surfaceId, setSurfaceId] = createSignal<string>();
  createEffect(
    on(
      () => [
        store.state.selectedThreadId,
        store.state.composingChat,
        store.state.projectId,
        props.runtime.hostId(),
        store.state.selectedArenaId,
      ],
      () => setSurfaceId(undefined),
    ),
  );
  const surface = () => {
    const item = store.state.items[surfaceId() ?? ""];
    return item?.kind === "interactive" &&
      item.threadId === store.state.selectedThreadId &&
      item.projectId === store.state.projectId
      ? item
      : undefined;
  };

  const selectedThread = createMemo(() => {
    const tid = store.state.selectedThreadId;
    return tid ? store.state.threads[tid] : undefined;
  });

  // 空の入力欄だけを表す。最初の送信までストアやサーバーに Thread を作らない。
  const activeChatOption = createMemo(() => chatOptions()[store.state.projectId]);
  const composerThread = createMemo(() => {
    if (!store.state.composingChat) return selectedThread();
    const projectId = store.state.projectId;
    const options = activeChatOption();
    return {
      ...newConversation(
        {
          id: chatDraftKey(projectId),
          projectId,
          role: "chat",
          get title() {
            return tr("New chat");
          },
          preferredEngine: options?.engine ?? activeProject()?.defaultCoordinatorEngine ?? "claude",
        },
        0,
      ),
      preferredModel: options?.model ?? null,
      preferredEffort: options?.effort ?? null,
    };
  });
  const isSwitchingModel = createMemo(() => {
    const tid = composerThread()?.id;
    if (!tid) return false;
    const pending = store.state.pendingCommands;
    for (const key in pending) {
      if (!Object.hasOwn(pending, key)) continue;
      const entry = pending[key];
      if (entry?.type === "SwitchEngine" && entry.threadId === tid) return true;
    }
    return false;
  });
  const selectedWorktree = createMemo(() => {
    const tid = store.state.selectedThreadId;
    return tid ? store.state.worktrees[tid] : undefined;
  });
  const githubFileResolver = createMemo(() =>
    createGithubFileResolver(
      repositories(),
      Object.values(store.state.prs).flat(),
      selectedWorktree(),
    ),
  );

  const hasUnsavedPrDraft = createMemo(() =>
    isPrDraftDirty(
      currentPrDraft(),
      reviewWorktree()?.baseBranch ?? reviewRepository()?.defaultBaseBranch ?? "main",
    ),
  );

  const hasAnyUnsavedDraft = createMemo(() => {
    if (hasUnsavedContextDraft() || hasUnsavedPrDraft()) {
      return true;
    }
    for (const draft of Object.values(draftsByThread())) {
      if (draft.trim().length > 0) {
        return true;
      }
    }
    const activeProjectId = store.state.projectId;
    for (const pid of Object.keys(goalDraftsByProject())) {
      if (pid !== activeProjectId) {
        return true;
      }
    }
    for (const draft of Object.values(archNewByProject())) {
      if (isArchNewSectionDraftDirty(draft)) {
        return true;
      }
    }
    for (const pid of Object.keys(archEditByProject())) {
      if (pid !== activeProjectId) {
        return true;
      }
    }
    for (const draft of Object.values(entryDraftsByKey())) {
      if (isContextEntryDraftDirty(draft)) {
        return true;
      }
    }
    if (Object.values(ruleDraftsByProject()).some(isRuleDraftDirty)) return true;
    const reviewThreadId = reviewThread()?.id;
    const currentPrKey =
      activeProjectId && reviewThreadId
        ? buildPullRequestDraftKey(activeProjectId, reviewThreadId)
        : null;
    for (const [key, draft] of Object.entries(prDraftsByKey())) {
      if (key === currentPrKey) {
        continue;
      }
      if (draft.title.trim().length > 0 || draft.body.trim().length > 0 || draft.draft === true) {
        return true;
      }
    }
    for (const [pid, draft] of Object.entries(setupScriptDraftsByProject())) {
      const saved = store.state.projects[pid]?.worktreeSetupScript ?? "";
      if (draft !== saved) {
        return true;
      }
    }
    return false;
  });

  let lastReportedUnsavedDraftState: boolean | null = null;
  createEffect(() => {
    if (pool) {
      props.runtime.setViewDirty(hasAnyUnsavedDraft());
      return;
    }
    const dirty =
      props.runtime.hasSurfaceDraft() ||
      shouldReportDesktopUnsavedDrafts({
        hasAnyUnsavedDraft: hasAnyUnsavedDraft(),
        hasPendingAttachments: hasPendingAttachments(),
        draftsPersistedToDurableStorage: desktopDraftsPersisted(),
      });
    if (lastReportedUnsavedDraftState === dirty) {
      return;
    }
    lastReportedUnsavedDraftState = dirty;
    reportDesktopUnsavedDraftState(dirty);
  });

  const [diffScope, setDiffScope] = createSignal<ThreadDiffScope>("all");
  createEffect(
    on(
      [() => store.state.projectId, () => reviewThread()?.id, () => store.state.selectedThreadId],
      () => {
        setDiffScope("all");
        store.clearScopedDiff();
      },
    ),
  );
  const selectedDiff = createMemo(() => {
    const tid = reviewThread()?.id;
    if (!tid) return undefined;
    const partial = store.state.scopedDiff;
    if (diffScope() !== "all")
      return partial?.threadId === tid &&
        partial.scope === diffScope() &&
        partial.repoId === reviewRepository()?.id
        ? partial
        : undefined;
    return store.state.diffs[tid];
  });

  const selectedPartialStatus = createMemo(() => {
    const status = store.state.scopedDiffStatus;
    return status?.threadId === reviewThread()?.id && status?.scope === diffScope() ? status : null;
  });
  const selectedDiffLoading = createMemo(() => {
    if (diffScope() !== "all") return selectedPartialStatus()?.error === null;
    const tid = reviewThread()?.id;
    return tid ? Boolean(store.state.diffLoading[tid]) : false;
  });

  const selectedConflicts = createMemo(() => {
    const tid = store.state.selectedThreadId;
    if (!tid) {
      return [];
    }
    return store.state.conflicts[tid] ?? store.state.threads[tid]?.conflictDetails ?? [];
  });

  const selectedPrs = createMemo(() => {
    const tid = reviewThread()?.id;
    return tid
      ? (store.state.prs[tid] ?? []).filter((pr) => pr.repoId === reviewRepository()?.id)
      : [];
  });

  const isCreatingPr = createMemo(() => {
    const tid = reviewThread()?.id;
    if (!tid) {
      return false;
    }
    return Object.values(store.state.pendingCommands).some(
      (entry) => entry.type === "CreatePullRequest" && entry.threadId === tid,
    );
  });

  const activeTimelineIds = createMemo<readonly string[]>(() => {
    const tid = store.state.selectedThreadId;
    if (!tid) {
      return [];
    }
    return store.state.timeline[tid] ?? [];
  });

  const activeHistoryLoading = createMemo(() => {
    if (store.state.composingChat) {
      return false;
    }
    const tid = store.state.selectedThreadId;
    if (!tid) {
      return false;
    }
    return Boolean(store.state.omittedHistoryThreads[tid] || store.state.loadingThreadHistory[tid]);
  });

  const activeTimelinePagination = createMemo(() => {
    if (store.state.composingChat) {
      return undefined;
    }
    const tid = store.state.selectedThreadId;
    return tid ? store.state.timelinePagination[tid] : undefined;
  });

  const activeOlderHistoryLoading = createMemo(() => {
    if (store.state.composingChat) {
      return false;
    }
    const tid = store.state.selectedThreadId;
    return tid ? Boolean(store.state.loadingTimelinePage[tid]) : false;
  });

  const activeOlderHistoryError = createMemo(() => {
    if (store.state.composingChat) {
      return null;
    }
    const tid = store.state.selectedThreadId;
    return tid ? (store.state.timelinePageError[tid] ?? null) : null;
  });

  const activeTurn = createMemo<Turn | undefined>(() => {
    const tid = store.state.selectedThreadId;
    if (!tid) {
      return undefined;
    }
    const latestId = store.state.latestTurnIdByThread[tid];
    return latestId ? store.state.turns[latestId] : undefined;
  });

  const latestTurnsByThread = createMemo<Record<string, Turn | undefined>>(() => {
    const out: Record<string, Turn | undefined> = {};
    const latestMap = store.state.latestTurnIdByThread;
    for (const tid of Object.keys(latestMap)) {
      const turnId = latestMap[tid];
      if (turnId) {
        out[tid] = store.state.turns[turnId];
      }
    }
    return out;
  });
  const trackingTurns = createMemo(() =>
    Object.values(latestTurnsByThread()).some(
      (turn) =>
        turn && store.state.threads[turn.threadId]?.status === "running" && isLiveTurn(turn),
    ),
  );
  createEffect(() => store.setTrackRunningTurns(trackingTurns()));
  onCleanup(() => {
    store.setTrackRunningTurns(false);
    store.setPinnedDiffThread(null);
  });

  const adoptedWorkerIds = createMemo<ReadonlySet<string>>(() => {
    const projectId = store.state.projectId;
    const adopted = new Set<string>();
    if (!projectId) {
      return adopted;
    }
    const latestTurns = latestTurnsByThread();
    const taskByThread = new Map<string, (typeof store.state.tasks)[string]>();
    for (const task of Object.values(store.state.tasks)) {
      if (task.projectId === projectId && task.assignedThreadId) {
        taskByThread.set(task.assignedThreadId, task);
      }
    }
    const getLastWorkAt = (threadId: string): number => {
      const turn = latestTurns[threadId];
      return turn ? Math.max(turn.startedAt, turn.endedAt ?? 0) : 0;
    };
    const getCurrentCheckpointRef = (threadId: string): string | null =>
      store.state.threads[threadId]?.latestCheckpointRef ??
      latestTurns[threadId]?.endCheckpointRef ??
      null;

    for (const task of taskByThread.values()) {
      if (
        task.status === "merged" &&
        task.assignedThreadId &&
        task.updatedAt >= getLastWorkAt(task.assignedThreadId)
      ) {
        adopted.add(task.assignedThreadId);
      }
    }
    for (const arena of Object.values(store.state.arenas)) {
      if (arena.projectId === projectId && arena.status === "adopted" && arena.winnerThreadId) {
        const wid = arena.winnerThreadId;
        const task = taskByThread.get(wid);
        const hasPr = (store.state.prs[wid]?.length ?? 0) > 0;
        if (
          (!task || task.status === "merged") &&
          !hasPr &&
          arena.updatedAt >= getLastWorkAt(wid)
        ) {
          adopted.add(wid);
        }
      }
    }
    for (const dec of Object.values(store.state.decisions)) {
      if (
        dec.projectId === projectId &&
        dec.kind === "adopt" &&
        dec.status === "resolved" &&
        dec.threadId &&
        (dec.chosenOptionId === "merge" || dec.chosenOptionId === "merge_local") &&
        (dec.resolvedAt ?? dec.createdAt) >= getLastWorkAt(dec.threadId)
      ) {
        const runId = dec.evidence?.verificationRunId ?? dec.sourceRefId;
        const run = runId ? store.state.verificationRuns[runId] : undefined;
        const currentCp = getCurrentCheckpointRef(dec.threadId);
        if (run && currentCp !== null && run.checkpointRef !== currentCp) {
          continue;
        }
        adopted.add(dec.threadId);
      }
    }
    for (const train of Object.values(store.state.integrationTrains)) {
      if (
        train.projectId === projectId &&
        train.status === "adopted" &&
        train.adoptedCommit &&
        train.prUrl === null
      ) {
        for (const member of train.members) {
          const currentCp = getCurrentCheckpointRef(member.threadId);
          if (
            train.updatedAt >= getLastWorkAt(member.threadId) &&
            (currentCp === null || member.checkpointRef === currentCp)
          ) {
            adopted.add(member.threadId);
          }
        }
      }
    }
    return adopted;
  });

  const pendingMessageIds = createMemo(
    (): ReadonlySet<string> => {
      const set = new Set<string>();
      const pending = store.state.pendingCommands;
      const keys = Object.keys(pending);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (!key) continue;
        const entry = pending[key];
        if (entry?.userMessageId) {
          set.add(entry.userMessageId);
        }
      }
      return set;
    },
    undefined,
    { equals: areStringSetsEqual },
  );

  const allPermissions = createMemo(() => {
    const pid = store.state.projectId;
    if (!pid || pid !== store.state.loadedProjectId) return [];
    return Object.values(store.state.permissions).filter(
      (perm) => store.state.threads[perm.threadId]?.projectId === pid,
    );
  });

  const allElicitations = createMemo(() => {
    const pid = store.state.projectId;
    if (!pid || pid !== store.state.loadedProjectId) return [];
    return Object.values(store.state.elicitations).filter(
      (elicit) => store.state.threads[elicit.threadId]?.projectId === pid,
    );
  });

  const isSubmittingElicitation = createMemo(() =>
    Object.values(store.state.pendingCommands).some((entry) => entry.type === "ResolveElicitation"),
  );

  const projectDecisions = createMemo(() => {
    const pid = store.state.projectId;
    if (!pid || pid !== store.state.loadedProjectId) return [];
    return Object.values(store.state.decisions)
      .filter(
        (d) =>
          d.projectId === pid ||
          (pid === CHAT_SCOPE &&
            d.projectId === null &&
            (!d.threadId || Boolean(store.state.threads[d.threadId]))),
      )
      .sort((a, b) => a.createdAt - b.createdAt);
  });

  const activityThreadSummaries = createMemo(
    () => pickActivityThreadSummaries(store.state.threadSummaries, store.state.projectId),
    undefined,
    { equals: areActivityThreadSummariesEqual },
  );

  const activity = createMemo(() =>
    projectActivity({
      requests: Object.values(store.state.workRequests),
      projectId: store.state.projectId,
      threads: projectThreads(),
      threadSummaries: activityThreadSummaries(),
      tasks: projectTasks(),
      arenas: projectArenas(),
      permissions: allPermissions(),
      privilegedCommands: Object.values(store.state.privilegedCommands),
      elicitations: allElicitations(),
      proposals: projectContext().proposals,
      failovers: pendingFailovers(),
      decisions: projectDecisions(),
    }),
  );

  const pendingPermissionCountByThread = createMemo<Record<string, number>>(() =>
    computePendingPermissionCountsForLoadedProject(
      store.state.permissions,
      store.state.threads,
      store.state.loadedProjectId,
      store.state.elicitations,
      store.state.privilegedCommands,
    ),
  );

  const usageFooterSummary = createMemo(() =>
    buildEngineUsageFooterSummary(
      store.state.engineUsage,
      store.state.engineCircuits,
      store.circuitNowMs(),
    ),
  );
  const usageHostName = () => {
    const name =
      mobileHosts().find((host) => host.hostId === mobileActiveHostId())?.hostName ??
      pool?.currentLabel()?.name ??
      desktopHostsSnapshot()?.endpoint.hostName;
    if (name || !wsClient) return name;
    try {
      // ブラウザ単体では接続 URL のホスト部分だけを使い、認証用クエリを表示しない。
      return new URL(wsClient.wsUrl).host;
    } catch {
      return undefined;
    }
  };
  const openUsagePopover = (anchor: HTMLElement) => {
    setUsagePopoverAnchor(anchor);
    if (isConnected()) {
      wsClient?.requestEngineUsage({ refresh: !isRemoteSupervisor(), force: false });
    }
  };
  const handleRefreshEngineUsage = (engine?: EngineId) => {
    if (!isConnected() || isRemoteSupervisor()) return;
    wsClient?.requestEngineUsage({ refresh: true, force: true, ...(engine ? { engine } : {}) });
  };

  const exitSpace = () => {
    space.close();
    panels.closeOverlay();
    store.selectArena(null);
  };
  const enterSpace = (focus: boolean) => {
    leaveGroup();
    panels.closeOverlay();
    if (panels.right()) panels.close();
    const project = focus ? activeProject() : undefined;
    space.enter(project?.id, project ? (selectedThread()?.id ?? null) : null);
  };
  const navigation = props.navigation;
  if (navigation) {
    if (navigation.spaceOpen) enterSpace(false);
    createEffect(() => {
      navigation.spaceOpen = space.open();
    });
  }
  const mobileSyncNotice = () =>
    mobileBridge !== null && !isWorkspaceCurrent()
      ? {
          transportConnected: isConnected(),
          lastConfirmedAt: wsClient?.mobileLastConfirmedAt() ?? null,
        }
      : undefined;

  const reconnectWorkspace = () => {
    if (pool && desktopHostsBridge) {
      void desktopHostsBridge.reconnectHost(pool.activeId());
      return;
    }
    if (!disconnectedForMissingUrl()) wsClient?.reconnectNow();
    else if (mobileBridge) setMobileHostsOpen(true);
  };

  // --- Phase 5: remote auth / supervisor scope / subscriptions / daemon drain ---
  const authState = (): RemoteAuthState => wsClient?.authState() ?? "ok";
  const pendingAuthGate = createMemo((): Exclude<RemoteAuthState, "ok"> | null =>
    resolvePendingAuthGate(authState(), mobileBridge !== null),
  );
  const authContext = () => store.state.authContext;
  const connectionModeLabel = createMemo(() => formatConnectionModeLabel(authContext()));
  const isRemoteSupervisor = createMemo(() => isRemoteSupervisorContext(authContext()));
  const remoteDeviceName = createMemo(() => {
    const ctx = authContext();
    return ctx.mode === "remote" ? ctx.deviceName : null;
  });
  const isDraining = createMemo(() => store.state.daemonStatus?.phase === "draining");
  const daemonAcceptsTurns = createMemo(() => {
    const status = store.state.daemonStatus;
    return (
      (!status || canDaemonAcceptNewTurns(status.phase)) &&
      !Object.values(store.state.pendingCommands).some((entry) => entry.type === "BeginDaemonDrain")
    );
  });
  const turnPending = createMemo(() =>
    Object.values(store.state.pendingCommands).some(
      (entry) => entry.type === "SendPrompt" && entry.threadId === store.state.selectedThreadId,
    ),
  );
  const composerBlockedReason = createMemo(() =>
    resolveComposerBlockedReason({
      canSendPrompt: store.isCommandAllowed("SendPrompt"),
      daemonAcceptsTurns: daemonAcceptsTurns(),
      awaitingSync: isWorkspaceCurrent() && store.state.loadedProjectId !== store.state.projectId,
    }),
  );
  const canControlThread = createMemo(() => store.isCommandAllowed("SwitchEngine"));
  const projectSubscriptions = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.subscriptions)
      .filter((sub) => pid === "" || sub.projectId === pid)
      .sort((a, b) => a.createdAt - b.createdAt);
  });
  const pairedDevicesList = createMemo(() => Object.values(store.state.pairedDevices));
  const canControlPlan = () =>
    isWorkspaceCurrent() && store.isCommandAllowed("SetExecutionPlanHold");
  const canPreviewFile = createMemo(() => {
    const ctx = store.state.authContext;
    return (
      !!store.state.projectId &&
      mobileActiveHostId() !== DEMO_HOST_ID &&
      (ctx.mode === "local"
        ? mobileBridge === null
        : authState() === "ok" &&
          ctx.scope === "full" &&
          store.state.mediaDeliveryMode === "e2ee_chunk")
    );
  });
  const closePreview = () => setPreviewTarget(null);
  createEffect(
    on(
      [
        mobileActiveHostId,
        mobileHostsOpen,
        desktopHostsOpen,
        () => store.state.projectId,
        () => store.state.selectedThreadId,
        canPreviewFile,
      ],
      closePreview,
      { defer: true },
    ),
  );

  const handleCreateSubscription = (input: CreateSubscriptionInput): boolean => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return false;
    }
    const res = wsClient?.createSubscription({
      projectId,
      name: input.name,
      config: input.config,
      enabled: input.enabled,
    });
    return res?.sent ?? false;
  };

  const handleToggleSubscription = (subscriptionId: string, enabled: boolean) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.updateSubscription({ projectId, subscriptionId, enabled });
  };

  const handlePollSubscription = (subscriptionId: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.triggerSubscriptionPoll({ projectId, subscriptionId });
  };

  const handleDeleteSubscription = (subscriptionId: string, onlyStoppedPrWatch = false) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.deleteSubscription({ projectId, subscriptionId, onlyStoppedPrWatch });
  };

  const handleBatchResolvePermissions = (
    permissionIds: readonly string[],
    decision: PermissionDecision,
  ) => {
    const projectId = store.state.projectId;
    if (!projectId || permissionIds.length === 0) {
      return;
    }
    wsClient?.batchResolvePermissions({ projectId, permissionIds, decision });
  };

  const handleIssueDeviceToken = (input: IssueDeviceTokenFormInput): boolean => {
    const res = wsClient?.issueDeviceToken({
      deviceName: input.deviceName,
      scope: input.scope,
      ttlMs: input.ttlMs,
    });
    return res?.sent ?? false;
  };

  const groupActions: GroupActions = {
    state: store.state,
    ready: () => isWorkspaceCurrent() && wsClient.groupsSynced() && !store.state.safeMode.active,
    allowed: () => !isRemoteSupervisor() && store.isCommandAllowed("UpdateRepoGroup"),
    request: wsClient.requestGroupDetails,
    requestGroupDispatchReceipt: wsClient.requestGroupDispatchReceipt,
    send: (command, settle) => {
      if (groupActions.allowed() && groupActions.ready()) {
        const result = wsClient.sendGroupCommand(command);
        if (result.sent) {
          pendingDraftSettlements.set(result.commandId, { kind: "library", settle });
          return;
        }
      }
      settle(tr("Unable to send. Check your connection and try again."));
    },
  };
  const openGroup = (id: string, focus = false) => {
    space.close();
    panels.close();
    setGroupDialog(undefined);
    setSelectedGroup(id);
    setGroupFocus((n) => (focus ? n + 1 : 0));
  };
  const settingsGroup = () => activeGroup(store.state, activeProject()?.repoGroupId);
  createEffect(
    on(
      [
        () => activeProject()?.id,
        () => settingsGroup()?.id,
        () => settingsGroup()?.version,
        panels.right,
        rightTab,
      ],
      () => setUpdateDefaults(undefined),
    ),
  );
  const handleNewChat = (projectId: string = CHAT_SCOPE) => {
    space.close();
    panels.close();
    leaveGroup();
    store.newChat(projectId);
    setFocusThreadId(chatDraftKey(projectId));
  };
  const canHandoffChat = createMemo(() => {
    const source = selectedThread();
    if (source?.role !== "chat" || !store.isCommandAllowed("HandoffChatToCoordinator"))
      return false;
    const coord = coordinatorThread();
    if (
      source.projectId !== CHAT_SCOPE &&
      (!coord ||
        coord.queuedPrompt ||
        coord.status === "awaiting_permission" ||
        coord.status === "archived")
    )
      return false;
    return activeTimelineIds().some((id) => {
      const item = store.state.items[id];
      return isChatHandoffMessage(item, source.chatContextStart ?? 0) && item.status === "complete";
    });
  });
  const handoffChat = (destination?: HandoffChatToCoordinatorCommand["destination"]) => {
    const source = selectedThread();
    if (!source || !canHandoffChat() || movingChat() || handingOffChat()) return;
    const result = wsClient?.sendChatCommand({
      type: "HandoffChatToCoordinator",
      projectId: source.projectId,
      threadId: source.id,
      expectedRevision: source.revision,
      ...(destination ? { destination } : {}),
    });
    if (!result?.sent) return;
    setHandingOffChat(true);
    pendingDraftSettlements.set(result.commandId, {
      kind: "handoff",
      projectId: destination?.projectId ?? source.projectId,
      sourceThreadId: source.id,
      coordinatorThreadId:
        destination?.kind === "new"
          ? destination.primaryThreadId
          : (coordinatorThread()?.id ?? null),
      followAtVersion: store.getSelectionVersion(),
    });
  };
  const moveChat = (source: MovableChat, destination: ChatDestination) => {
    if (movingChat()) return;
    const result = wsClient?.sendChatCommand({
      type: "MoveChat",
      projectId: source.projectId,
      threadId: source.id,
      destination,
      ...(source.revision !== undefined ? { expectedRevision: source.revision } : {}),
    });
    if (!result?.sent) {
      setMoveError(tr("Unable to send. Check your connection and try again."));
      return;
    }
    setMoveError(undefined);
    setMovingChat(true);
    pendingDraftSettlements.set(result.commandId, {
      kind: "move",
      projectId: destination.kind === "unfiled" ? CHAT_SCOPE : destination.projectId,
      threadId: source.id,
      followAtVersion:
        store.state.selectedThreadId === source.id && !store.state.selectedArenaId
          ? store.getSelectionVersion()
          : null,
    });
  };
  const requestMove = (source: MovableChat, target?: string) => {
    if (movingChat() || handingOffChat() || !store.isCommandAllowed("MoveChat")) return;
    setMoveError(undefined);
    if (target !== undefined) {
      if (target !== source.projectId)
        moveChat(
          source,
          target === CHAT_SCOPE ? { kind: "unfiled" } : { kind: "project", projectId: target },
        );
    } else setMoveSource({ ...source });
  };
  const handleSelectProject = (projectId: string) => {
    space.close();
    panels.close();
    leaveGroup();
    store.selectProject(projectId);
  };

  const handleSelectThread = (threadId: string) => {
    space.close();
    panels.closeOverlay();
    leaveGroup();
    store.selectThread(threadId);
  };

  const verificationOnboardingDisabledReason = createMemo(() => {
    const coordinator = coordinatorThread();
    return onboardingDisabledReason({
      synced: isWorkspaceCurrent() && store.state.loadedProjectId === store.state.projectId,
      allowed: store.isCommandAllowed("SendPrompt"),
      acceptsTurns: daemonAcceptsTurns(),
      coordinator,
      pendingQuestion: allElicitations().some(
        (question) => question.threadId === coordinator?.id && question.status === "pending",
      ),
      sending: Object.values(store.state.pendingCommands).some(
        (command) => command.threadId === coordinator?.id && command.type === "SendPrompt",
      ),
    });
  });
  const onStartVerificationOnboarding: StartVerificationOnboarding = ({ catalog, layer }) => {
    const coordinator = coordinatorThread();
    const repo = repositories().find((r) => r.id === catalog.repoId);
    if (
      !coordinator ||
      !repo ||
      catalog.source !== "main" ||
      catalog.threadId ||
      verificationOnboardingDisabledReason()
    )
      return;
    const text = verificationPrompt(repositoryName(repo, repositories()), catalog, layer);
    if (sendPrompt({ projectId: repo.projectId, threadId: coordinator.id, text }).sent)
      handleSelectThread(coordinator.id);
  };

  const handleSelectProjectThread = (projectId: string, threadId: string) => {
    leaveGroup();
    space.close();
    if (store.state.projectId !== projectId) panels.close();
    else panels.closeOverlay();
    if (store.state.projectId === projectId) {
      if (
        store.state.loadedProjectId === projectId &&
        store.state.threads[threadId]?.projectId === projectId
      ) {
        store.selectThread(threadId);
      } else {
        // Snapshot for this project is still in flight or thread was picked from summary:
        // overwrite any pending thread selection with this latest choice.
        store.selectProjectThread(projectId, threadId);
      }
      return;
    }
    store.selectProjectThread(projectId, threadId);
  };

  if (mobileBridge) {
    const applyDeepLink = (event: MobileDeepLinkEvent) => {
      const hostMismatch = Boolean(event.hostId && event.hostId !== mobileActiveHostId());
      const hasNavigationTarget = Boolean(event.projectId || event.threadId);
      if (hostMismatch || (hasNavigationTarget && store.state.epoch === null)) {
        setPendingDeepLink(event);
        if (hostMismatch && event.hostId) {
          Promise.resolve(mobileBridge.selectHost(event.hostId)).catch(() => {});
        }
        return;
      }
      setPendingDeepLink(null);
      space.close();
      const target = resolveDeepLinkTarget(event, {
        projects: store.state.projects,
        threads: store.state.threads,
      });
      setMobileHostsOpen(false);
      if (target.kind === "thread") {
        handleSelectProjectThread(target.projectId, target.threadId);
        if (target.openTab) {
          openPanel(target.openTab);
        } else {
          panels.close();
        }
      } else if (target.kind === "project") {
        handleSelectProject(target.projectId);
        if (target.openTab) {
          openPanel(target.openTab);
        }
      } else if (target.tab === "hosts") {
        panels.close();
        setMobileHostsOpen(true);
      } else if (target.tab === "chat") {
        panels.close();
      } else {
        openPanel(target.tab);
      }
    };

    const unsubDeepLink = mobileBridge.onDeepLink(applyDeepLink);

    createEffect(() => {
      if (authState() !== "ok") {
        setMobileHostsOpen(true);
      }
    });

    createEffect(() => {
      const pending = pendingDeepLink();
      if (!pending || store.state.epoch === null) {
        return;
      }
      if (pending.hostId && pending.hostId !== mobileActiveHostId()) {
        return;
      }
      setPendingDeepLink(null);
      applyDeepLink(pending);
    });

    onCleanup(() => {
      unsubDeepLink();
    });
  }

  const handleSelectArena = (arenaId: string) => {
    space.close();
    panels.close();
    leaveGroup();
    store.selectArena(arenaId);
  };

  const preparePreview = (threadId: string) => {
    const current = draftsByThread()[threadId] ?? "";
    const request =
      "Please prepare a preview of the actual changes in this workspace using the project’s static build, a standalone preview.html, an image/SVG (preview.png/.svg), video/audio (preview.mp4/.mp3), 3D model (preview.glb), Markdown/diagram/data (preview.md/.mmd/.csv/.json), or attach_artifact / present_html. Explain anything you couldn’t verify. Ask before installing dependencies or starting a server.";
    if (!current.includes(request)) {
      setDraftsByThread((prev) => ({
        ...prev,
        [threadId]: current ? `${current}\n\n${request}` : request,
      }));
    }
    handleSelectThread(threadId);
    setFocusThreadId(threadId);
  };

  const handleBackToChat = () => {
    store.selectArena(null);
  };

  const handleSelectPermissionTarget = (projectId: string, threadId?: string) => {
    if (threadId) {
      handleSelectProjectThread(projectId, threadId);
    } else {
      handleSelectProject(projectId);
    }
    openPanel("inspector");
  };

  const handleOpenCoordinatorForTask = () => {
    space.close();
    panels.close();
    const coord = coordinatorThread();
    if (coord) {
      store.selectThread(coord.id);
      setDraftsByThread((prev) => {
        const existing = prev[coord.id] ?? "";
        const next = resolveCoordinatorTaskDraft(existing);
        if (next === existing) {
          return prev;
        }
        return { ...prev, [coord.id]: next };
      });
      setFocusThreadId(coord.id);
    }
  };

  const handleRepositoryChange: ChangeRepository = (action, settle) => {
    const projectId = store.state.projectId;
    if (!projectId || projectId !== store.state.loadedProjectId)
      return settle(tr("Wait for the project to open."));
    const result = wsClient?.changeRepository({ ...action, projectId });
    if (!result?.sent) return settle(tr("Unable to send. Check your connection."));
    pendingDraftSettlements.set(result.commandId, { kind: "repository", settle });
  };

  const requestNewProject = (connect: boolean) => {
    setStartWithRepository(connect);
    setOpenNewProjectTick((n) => n + 1);
  };
  const handleCreateProject = (input: {
    readonly additionalRootPaths: readonly string[];
    readonly name: string;
    readonly rootPath: string;
    readonly defaultBaseBranch: string;
    readonly defaultCoordinatorEngine: EngineId;
    readonly defaultWorkerEngine: EngineId;
  }) => {
    if (creatingProject()) return { sent: false };
    setProjectCreateError(undefined);
    const created = wsClient?.createProject(input);
    if (created?.sent) {
      leaveGroup();
      setCreatingProject(true);
      pendingDraftSettlements.set(created.commandId, {
        kind: "project",
        projectId: created.projectId,
        primaryThreadId: created.primaryThreadId,
        submittedName: input.name,
        submittedPath: input.rootPath,
      });
    } else {
      setProjectCreateError(tr("Unable to send. Check your connection and try again."));
    }
    return created;
  };

  const handleCreateThread = (input: CreateWorkerThreadInput) => {
    panels.closeOverlay();
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    const created = wsClient?.createThread({
      projectId,
      title: input.title,
      role: "worker",
      origin: "spawned",
      preferredEngine: input.preferredEngine,
      createWorktree: input.createWorktree,
      repoId: input.repoId,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
    });
    if (created?.sent) {
      space.close();
      store.selectThread(created.threadId);
      setFocusThreadId(created.threadId);
    }
  };

  const { uploadThreadId } = props.runtime.drafts;
  const spaceTargetCurrent = (pid: string, tid: string) =>
    isWorkspaceCurrent() &&
    !store.state.composingChat &&
    store.state.projectId === pid &&
    store.state.loadedProjectId === pid &&
    store.state.selectedThreadId === tid &&
    store.state.threads[tid]?.projectId === pid;
  const hasSpaceAttachments = (tid: string) =>
    uploadThreadId() === tid && props.runtime.drafts.attachmentState.hasEntries();
  const canSendSpacePrompt = (pid: string, tid: string) =>
    spaceTargetCurrent(pid, tid) &&
    store.isCommandAllowed("SendPrompt") &&
    !hasSpaceAttachments(tid) &&
    canSubmitPrompt({
      workspaceCurrent: isWorkspaceCurrent(),
      blockedReason: composerBlockedReason(),
      role: store.state.threads[tid]?.role,
      turnPending: turnPending(),
      turnActive: isLiveTurn(store.state.turns[store.state.latestTurnIdByThread[tid] ?? ""]),
    });
  const handleSendPrompt = (
    text: string,
    attachments?: readonly import("@anyprojects/contracts").PromptAttachment[],
    targetWorkRequestId?: string,
  ) => {
    if (
      !canSubmitPrompt({
        workspaceCurrent: isWorkspaceCurrent(),
        blockedReason: composerBlockedReason(),
        role: selectedThread()?.role,
        turnPending: turnPending(),
        turnActive: isLiveTurn(activeTurn()),
      })
    ) {
      return false;
    }
    const projectId = store.state.projectId;
    if (store.state.composingChat) {
      const thread = composerThread();
      if (!thread || (!text.trim() && !attachments?.length) || startingChat()) return false;
      const threadId = uploadThreadId() ?? ulid();
      const result = wsClient?.sendChatCommand({
        type: "StartChat",
        ...(learnMode() ? { learnMode: true } : {}),
        ...(attachments ? { attachments } : {}),
        threadId,
        userMessageId: ulid(),
        projectId: projectId === CHAT_SCOPE ? null : projectId,
        engine: thread.preferredEngine,
        text,
        ...(thread.preferredModel ? { model: thread.preferredModel } : {}),
        ...(thread.preferredEffort ? { effort: thread.preferredEffort } : {}),
      });
      if (result?.sent) {
        setStartingChat(true);
        pendingDraftSettlements.set(result.commandId, {
          kind: "chat",
          selectionVersion: store.getSelectionVersion(),
          projectId,
          threadId,
          submitted: currentThreadDraft(),
        });
      }
      return result?.sent ?? false;
    }
    const threadId = store.state.selectedThreadId;
    if (!projectId || !threadId) {
      return false;
    }
    return sendPrompt({
      projectId,
      threadId,
      text,
      ...(selectedThread()?.role === "chat" && learnMode() ? { learnMode: true } : {}),
      ...(targetWorkRequestId ? { targetWorkRequestId } : {}),
      ...(attachments ? { attachments } : {}),
    }).sent;
  };

  const handleCancelTurn = (turnId: string) => {
    const projectId = store.state.projectId;
    const threadId = store.state.selectedThreadId;
    if (!projectId || !threadId) {
      return;
    }
    wsClient?.cancelTurn({
      projectId,
      threadId,
      turnId,
      reason: "Cancelled by user",
    });
  };

  const handleSwitchEngine = (input: SwitchEngineInput) => {
    const projectId = store.state.projectId;
    if (store.state.composingChat) {
      setChatOptions((prev) => ({ ...prev, [projectId]: input }));
      return;
    }
    const threadId = store.state.selectedThreadId;
    if (!projectId || !threadId) {
      return;
    }
    wsClient?.switchEngine({
      projectId,
      threadId,
      engine: input.engine,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
    });
  };

  const handleResolvePermission = (permissionId: string, decision: PermissionDecision) => {
    if (!isWorkspaceCurrent()) {
      wsClient.reportWorkspaceNotSynced();
      return;
    }
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.resolvePermission({ projectId, permissionId, decision });
  };

  const grantingFolders = new Set<string>();
  const grantFolder = (permissionId: string, repoId: string, stillCurrent?: () => boolean) => {
    const projectId = store.state.projectId;
    const permission = store.state.permissions[permissionId];
    if (
      !projectId ||
      !permission ||
      !isWorkspaceCurrent() ||
      isRemoteSupervisor() ||
      grantingFolders.has(permissionId)
    )
      return;
    grantingFolders.add(permissionId);
    handleRepositoryChange({ type: "SetFolderSharedWrite", repoId, sharedWrite: true }, (error) => {
      grantingFolders.delete(permissionId);
      if (
        !error &&
        (stillCurrent?.() ?? true) &&
        store.state.projectId === projectId &&
        store.state.permissions[permissionId]?.status === "pending"
      )
        handleResolvePermission(permissionId, "approved");
    });
  };
  const approveAndUpgrade =
    (permissionMode: "auto_worktree" | "auto_trusted") =>
    (permissionId: string, threadId: string) => {
      const allowed =
        permissionMode === "auto_trusted"
          ? canApproveAndEnableAutoTrusted
          : canApproveAndEnableAutoWorktree;
      const { projectId, loadedProjectId, permissions, threads } = store.state;
      const permission = permissions[permissionId];
      const thread = threads[threadId];
      if (
        !isWorkspaceCurrent() ||
        !projectId ||
        projectId !== loadedProjectId ||
        !permission ||
        thread?.projectId !== projectId ||
        !allowed(permission, thread, activeProject(), authContext())
      )
        return;
      wsClient?.updateThreadPermissionMode({ projectId, threadId, permissionMode });
      handleResolvePermission(permissionId, "approved");
    };

  const handleResolveElicitation = (input: ResolveElicitationDockInput) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.resolveElicitation({
      projectId,
      elicitationId: input.elicitationId,
      action: input.action,
      ...(input.content !== undefined ? { content: input.content } : {}),
    });
  };

  const [feedbackReply, setFeedbackReply] = createSignal<{
    threadId: string;
    requestId: string | undefined;
  }>();
  const feedbackKey = () =>
    buildPullRequestDraftKey(store.state.projectId, reviewThread()?.id ?? "");
  const feedback: FeedbackActions = {
    get draft() {
      return feedbackDrafts.get(feedbackKey());
    },
    change(next) {
      feedbackDrafts.change(feedbackKey(), next);
    },
    get canSend() {
      const thread = reviewThread();
      return (
        !!thread &&
        canSendFeedback(thread) &&
        isWorkspaceCurrent() &&
        !composerBlockedReason() &&
        (!thread.requiresWorktree || !!reviewWorktree()?.branchName) &&
        !isLiveTurn(store.state.turns[store.state.latestTurnIdByThread[thread.id] ?? ""]) &&
        !Object.values(store.state.pendingCommands).some(
          (c) => c.type === "SendPrompt" && c.threadId === thread.id,
        )
      );
    },
    send(text) {
      const target = reviewThread();
      if (!target || !feedback.canSend) return;
      const key = feedbackKey();
      const submitted = feedbackDrafts.get(key);
      const result = sendPrompt({ projectId: target.projectId, threadId: target.id, text });
      if (result.sent)
        pendingDraftSettlements.set(result.commandId, {
          kind: "feedback",
          acknowledge: () => feedbackDrafts.acknowledge(key, submitted),
        });
    },
    insert(text) {
      const target = reviewThread();
      if (target) appendFeedback(target, text);
    },
  };

  function appendFeedback(target: Thread, text: string) {
    const active = composerThread();
    if (!active) return;
    const next = insertFeedback(
      currentThreadDraft(),
      text,
      active,
      target,
      activity().requests?.all ?? [],
    );
    handleDraftChange(next.text);
    setFeedbackReply({ threadId: active.id, requestId: next.targetWorkRequestId });
    space.close();
    store.selectArena(null);
    if (panels.right()) panels.close();
    setFocusThreadId(active.id);
  }

  function imageThread(id: string) {
    const thread = store.state.threads[id];
    return thread?.projectId === store.state.projectId &&
      isWorkspaceCurrent() &&
      !composerBlockedReason() &&
      (!store.state.selectedArenaId || store.isCommandAllowed("AdoptArenaWinner"))
      ? thread
      : undefined;
  }

  const imageFeedback: ImageFeedbackActions = {
    drafts: imageDrafts,
    canInsert(id) {
      const active = composerThread();
      return (
        !!imageThread(id) &&
        !!active &&
        !isHidden(active) &&
        active.status !== "archived" &&
        !active.readOnly
      );
    },
    delivery(id) {
      const target = imageThread(id);
      if (
        !target ||
        (target.requiresWorktree && !store.state.worktrees[id]?.branchName) ||
        Object.values(store.state.pendingCommands).some(
          (c) => c.threadId === id && c.type === "SendPrompt",
        )
      )
        return;
      return imageDelivery(
        target,
        isLiveTurn(store.state.turns[store.state.latestTurnIdByThread[id] ?? ""]),
        allElicitations().some((q) => q.threadId === id && q.status === "pending"),
      );
    },
    insert(id, text) {
      const target = imageThread(id);
      if (target && imageFeedback.canInsert(id)) appendFeedback(target, text);
    },
    send(image, text) {
      const target = imageThread(image.threadId);
      if (!target || !imageFeedback.delivery(target.id)) return;
      const key = imageKey(image);
      const submitted = imageDrafts.get(key);
      const result = sendPrompt({ projectId: target.projectId, threadId: target.id, text });
      if (result.sent)
        pendingDraftSettlements.set(result.commandId, {
          kind: "feedback",
          acknowledge: () => imageDrafts.acknowledge(key, submitted),
        });
    },
  };

  const handleRequestDiff = (scope: ThreadDiffScope = diffScope()) => {
    const threadId = reviewThread()?.id;
    if (!threadId || !reviewRepository()) {
      return;
    }
    batch(() => {
      if (wsClient?.requestDiff(threadId, scope)) setDiffScope(scope);
    });
  };

  const handleRequestDiffForThread = (threadId: string): boolean => {
    return wsClient?.requestDiff(threadId) ?? false;
  };

  const handleBtwRequested = (input: BtwSlashSubmitInput) => {
    const projectId = store.state.projectId;
    const coordId = coordinatorThread()?.id ?? store.state.selectedThreadId;
    if (!projectId || !coordId) {
      return;
    }
    const current = selectedThread();
    wsClient?.requestBtw({
      projectId,
      ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
      coordinatorThreadId: coordId,
      text: input.prompt,
      readOnly: input.readOnly,
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.fromThreadId !== undefined ? { fromThreadId: input.fromThreadId } : {}),
      ...(current?.role === "worker" ? { selectedWorkerThreadId: current.id } : {}),
    });
  };

  const handleForkThread = (input: ForkSlashSubmitInput) => {
    const projectId = store.state.projectId;
    const sourceThreadId = store.state.selectedThreadId;
    if (!projectId || !sourceThreadId) {
      return;
    }
    const result = wsClient?.forkThread({
      ...(input.fromTurnId !== undefined ? { fromTurnId: input.fromTurnId } : {}),
      projectId,
      sourceThreadId,
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
    });
    if (result?.sent && input.fromTurnId) {
      pendingDraftSettlements.set(result.commandId, {
        kind: "fork",
        projectId,
        sourceThreadId,
        previous: new Set(Object.keys(store.state.threads)),
      });
    }
  };

  const handleStartArena = (input: ArenaSlashSubmitInput, onSettled?: (ok: boolean) => void) => {
    const projectId = store.state.projectId;
    const sourceThreadId = store.state.selectedThreadId ?? coordinatorThread()?.id;
    if (
      !isWorkspaceCurrent() ||
      composerBlockedReason() ||
      !projectId ||
      !sourceThreadId ||
      startingComparison()
    ) {
      onSettled?.(false);
      return;
    }
    const promptChars = Array.from(input.prompt);
    const shortTitle =
      promptChars.length > 48 ? `${promptChars.slice(0, 48).join("").trim()}…` : input.prompt;
    const prompt = input.requestPreview
      ? `${input.prompt}\n\nLeave a preview of the actual result in the existing static build output, a standalone preview.html, an image/SVG (preview.png/.svg), video/audio (preview.mp4/.mp3), 3D model (preview.glb), Markdown/diagram/data (preview.md/.mmd/.csv/.json), or via attach_artifact / present_html. Summarize checks and anything unverified. Ask before installing dependencies or starting a server.`
      : input.prompt;
    const draft = currentThreadDraft();
    const res = wsClient?.startArena({
      permissionMode: input.permissionMode ?? null,
      projectId,
      ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
      sourceThreadId,
      title: shortTitle,
      prompt,
      engines: input.engines,
    });
    if (res?.sent) {
      setStartingComparison(true);
      pendingDraftSettlements.set(res.commandId, {
        kind: "comparison",
        projectId,
        sourceThreadId,
        prompt,
        draft: matchesArenaDraft(draft, input) ? draft : null,
        onSettled,
        previous: new Set(Object.keys(store.state.arenas)),
      });
    } else {
      onSettled?.(false);
    }
  };

  const handleAdoptArenaWinner = (
    arenaGroupId: string,
    winnerThreadId: string,
    strategy: ArenaAdoptionStrategy,
  ) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    return wsClient?.adoptArenaWinner({
      projectId,
      arenaGroupId,
      winnerThreadId,
      strategy,
    });
  };

  const handleDiscardArena = (arenaGroupId: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    return wsClient?.discardArena({
      projectId,
      arenaGroupId,
    });
  };

  const handleScheduleReminder = (threadId: string, remindAt: number, note?: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.scheduleReminder({
      projectId,
      threadId,
      remindAt,
      ...(note !== undefined ? { note } : {}),
    });
  };

  const handleCancelReminder = (threadId: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.cancelReminder({
      projectId,
      threadId,
    });
  };

  const handleAcceptFailover = (suggestionId: string, targetEngine?: EngineId) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.acceptFailover({
      projectId,
      suggestionId,
      ...(targetEngine !== undefined ? { targetEngine } : {}),
    });
  };

  const handleDismissFailover = (suggestionId: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.dismissFailover({
      projectId,
      suggestionId,
    });
  };

  const handleUpdateProjectSettings = (
    input: ProjectSettingsUpdateInput,
    groupDefaults?: ReturnType<typeof updateDefaults>,
  ) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    if (input.targetProjectId !== undefined && input.targetProjectId !== projectId) {
      return;
    }
    if (!wsClient) return;
    const { targetProjectId: _target, ...settings } = input;
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "UpdateProjectSettings" });
    const res = wsClient.sendCommand(
      {
        ...settings,
        type: "UpdateProjectSettings",
        projectId,
        ...(groupDefaults ? { alsoUpdateGroupDefault: true, ...groupDefaults } : {}),
      },
      commandId,
    );
    if (res?.sent && input.worktreeSetupScript !== undefined) {
      const currentDraft = setupScriptDraftsByProject()[projectId];
      if (currentDraft !== undefined) {
        pendingDraftSettlements.set(res.commandId, {
          kind: "setupScript",
          projectId,
          submittedScript: currentDraft,
        });
        setPendingSetupScriptCountsByProject((prev) => ({
          ...prev,
          [projectId]: (prev[projectId] ?? 0) + 1,
        }));
      }
    }
  };

  const handleUpdateVerificationSpec = (input: UpdateVerificationSpecInput) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.updateRepositoryVerificationSpec({
      groupDefaults: updateDefaults(),
      projectId,
      repoId: input.repoId,
      commands: input.commands,
      surfaceGlobs: input.surfaceGlobs,
      testGlobs: input.testGlobs,
    });
  };

  const handleRunVerification = (threadId: string, baseTarget?: "local" | "remote") => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    const thread = store.state.threads[threadId];
    const repoId =
      thread?.role === "coordinator" ? primaryRepository()?.id : (thread?.repoId ?? undefined);
    wsClient?.runVerification({
      projectId,
      ...(repoId !== undefined ? { repoId } : {}),
      threadId,
      ...(baseTarget !== undefined ? { baseTarget } : {}),
    });
  };

  const handleResolveDecision = (input: ResolveDecisionFormInput) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.resolveDecision({
      projectId,
      decisionId: input.decisionId,
      optionId: input.optionId,
      ...(input.responseNote !== undefined ? { responseNote: input.responseNote } : {}),
      ...(input.recordToDecisionsDoc !== undefined
        ? { recordToDecisionsDoc: input.recordToDecisionsDoc }
        : {}),
    });
  };

  const handleCreatePullRequest = (input: CreatePullRequestFormInput) => {
    const projectId = store.state.projectId;
    const threadId = reviewThread()?.id;
    if (!projectId || !threadId) {
      return;
    }
    if (
      (input.targetProjectId !== undefined && input.targetProjectId !== projectId) ||
      (input.targetThreadId !== undefined && input.targetThreadId !== threadId)
    ) {
      return;
    }
    const res = wsClient?.createPullRequest({
      projectId,
      threadId,
      title: input.title,
      body: input.body,
      ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
      draft: input.draft,
    });
    if (res?.sent) {
      const key = buildPullRequestDraftKey(projectId, threadId);
      const currentDraft = prDraftsByKey()[key];
      pendingDraftSettlements.set(res.commandId, {
        kind: "pr",
        key,
        submitted: currentDraft ?? {
          title: input.title,
          body: input.body,
          baseBranch: input.baseBranch ?? "",
          draft: input.draft,
        },
      });
    }
  };

  const handleUpdateTaskStatus = (taskId: string, status: TaskStatus) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.updateTaskStatus({ projectId, taskId, status });
  };

  const handleUpdateGoalDocument = (
    sections: readonly SharedContextSection[],
    expectedVersion?: number,
    targetProjectId?: string,
  ) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    if (targetProjectId !== undefined && targetProjectId !== projectId) {
      return;
    }
    const res = wsClient?.updateGoalDocument({
      projectId,
      sections,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    if (res?.sent) {
      const currentDraft = goalDraftsByProject()[projectId];
      pendingDraftSettlements.set(res.commandId, {
        kind: "goal",
        projectId,
        submitted: currentDraft
          ? { heading: currentDraft.heading, body: currentDraft.body }
          : { heading: sections[0]?.heading ?? "", body: sections[0]?.body ?? "" },
      });
    }
  };

  const handleReplaceContextSection = (input: ReplaceContextSectionInput) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    if (input.targetProjectId !== undefined && input.targetProjectId !== projectId) {
      return;
    }
    const res = wsClient?.replaceContextSection({
      projectId,
      docName: input.docName,
      sectionId: input.sectionId,
      heading: input.heading,
      body: input.body,
      expectedVersion: input.expectedVersion,
    });
    if (res?.sent && input.docName === "architecture") {
      if (input.isNewSection) {
        const current = archNewByProject()[projectId];
        pendingDraftSettlements.set(res.commandId, {
          kind: "archNew",
          projectId,
          submitted: current
            ? { sectionId: current.sectionId, heading: current.heading, body: current.body }
            : { sectionId: input.sectionId, heading: input.heading, body: input.body },
        });
      } else {
        const current = archEditByProject()[projectId];
        pendingDraftSettlements.set(res.commandId, {
          kind: "archEdit",
          projectId,
          submitted: current
            ? { sectionId: current.sectionId, heading: current.heading, body: current.body }
            : { sectionId: input.sectionId, heading: input.heading, body: input.body },
        });
      }
    }
  };

  const handleAppendContextEntry = (input: AppendContextEntryInput) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    if (input.targetProjectId !== undefined && input.targetProjectId !== projectId) {
      return;
    }
    const key = buildContextEntryDraftKey(projectId, input.docName);
    if ((pendingEntryCountsByKey()[key] ?? 0) > 0) {
      return;
    }
    const res = wsClient?.appendContextEntry({
      projectId,
      docName: input.docName,
      title: input.title,
      body: input.body,
      sourceThreadId: store.state.selectedThreadId,
    });
    if (res?.sent) {
      const current = entryDraftsByKey()[key];
      pendingDraftSettlements.set(res.commandId, {
        kind: "contextEntry",
        key,
        submitted: current ?? { title: input.title, body: input.body },
      });
      setPendingEntryCountsByKey((prev) => ({
        ...prev,
        [key]: (prev[key] ?? 0) + 1,
      }));
    }
  };

  const [focusRuleDraft, setFocusRuleDraft] = createSignal(false);
  const canEditContext = () =>
    store.isCommandAllowed("AppendContextEntry") && store.isCommandAllowed("ReplaceContextSection");
  const untrustedWorker = createMemo(() =>
    hasUntrustedWorkerTurn(selectedThread(), store.state.turns),
  );
  const canPromoteRule = (message: MessageItem) =>
    canEditContext() &&
    canPromoteMessage({
      message,
      turn: store.state.turns[message.turnId],
      thread: store.state.threads[message.threadId],
      project: activeProject(),
      untrustedWorker: untrustedWorker(),
      bodyIncomplete: store.isMessageBodyIncomplete(message.id),
    });
  const promoteRule = (message: MessageItem) => {
    const projectId = activeProject()?.id;
    if (!projectId || !canPromoteRule(message)) return;
    // 保存中の下書きに追記すると、完了時に保存済みの本文まで残ってしまう。
    if (!savingRuleProjects().has(projectId))
      handleRuleDraftChange(projectId, mergeRuleDraft(currentRuleDraft(), message));
    setFocusRuleDraft(true);
    openPanel("context");
  };
  const saveRule = (projectId: string): boolean => {
    const draft = currentRuleDraft();
    if (projectId !== store.state.projectId || !draft || savingRuleProjects().has(projectId))
      return false;
    const input = resolveRuleSubmission(draft, projectContext().docs.architecture);
    if (!input) return false;
    const res =
      input.kind === "entry"
        ? wsClient?.appendContextEntry({
            projectId,
            docName: "decisions",
            title: input.title,
            body: input.body,
            sourceThreadId: draft.sourceThreadId,
          })
        : wsClient?.replaceContextSection({
            projectId,
            docName: "architecture",
            sectionId: input.sectionId,
            heading: input.heading,
            body: input.body,
            expectedVersion: input.expectedVersion,
          });
    if (!res?.sent) return false;
    pendingDraftSettlements.set(res.commandId, { kind: "rule", projectId, submitted: draft });
    setRuleSaving(projectId, true);
    return true;
  };

  const handleReviewContextProposal = (proposalId: string, decision: "accept" | "reject") => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.reviewContextProposal({ projectId, proposalId, decision });
  };

  const handleResumeAutonomousLoop = () => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    const coordId = coordinatorThread()?.id;
    wsClient?.resumeAutonomousLoop({
      projectId,
      ...(coordId ? { threadId: coordId } : {}),
    });
  };

  const activeMobileNavTab = createMemo<MobileNavTab>(() =>
    resolveMobileNavTab({
      hostsOpen: mobileHostsOpen(),
      leftOpen: panels.left(),
      rightOpen: panels.right(),
      rightTab: rightTab(),
    }),
  );

  const handleSelectMobileTab = (tab: MobileNavTab) => {
    triggerMobileHaptic("light");
    if (tab === "hosts") {
      panels.close();
      setMobileHostsOpen(true);
      return;
    }
    setMobileHostsOpen(false);
    if (tab === "chat") {
      leaveGroup();
      if (space.open()) exitSpace();
      panels.close();
      return;
    }
    if (tab === "projects") {
      panels.open("left");
      return;
    }
    if (tab === "inbox") {
      openPanel("inspector");
      return;
    }
    if (tab === "work") {
      if (store.state.projectId === CHAT_SCOPE) {
        return;
      }
      openPanel("diff");
    }
  };

  const handleMobileScanQr = () => {
    if (!mobileBridge || mobileScanningQr()) {
      return;
    }
    setMobileScanError(null);
    setMobileScanningQr(true);
    Promise.resolve(mobileBridge.scanPairingQr())
      .then((result) => {
        if (result && !result.cancelled) {
          triggerMobileHaptic("success");
        }
      })
      .catch((err) => {
        triggerMobileHaptic("warning");
        setMobileScanError(err instanceof Error ? err.message : tr("Unable to scan QR code."));
      })
      .finally(() => {
        setMobileScanningQr(false);
      });
  };

  const workspace = () => (
    <AttachmentHttpContext.Provider value={attachmentHttpTransport}>
      <MediaUiContext.Provider
        value={{
          imageFeedback,
          mediaArtifacts: () => store.state.mediaArtifacts,
          mediaDeliveryMode: () => store.state.mediaDeliveryMode,
          mediaSession,
        }}
      >
        <div
          data-pending-failover-ids={projectPendingFailoverIds()}
          class="ap-root flex w-full flex-col overflow-hidden ap-ink-default"
        >
          <Show when={pool?.problem()}>
            {(reason) => (
              <div
                role="alert"
                class="ap-top-bar flex items-center gap-3 ap-fill-privileged-surface text-sm ap-ink-privileged"
              >
                {reason() === "missing"
                  ? tr("This host has been removed.")
                  : reason() === "disconnected"
                    ? tr("This host is not connected.")
                    : reason() === "target"
                      ? tr("The project or thread is unavailable on this host.")
                      : tr("Failed to switch host.")}
                <button
                  type="button"
                  class="underline"
                  onClick={() => {
                    pool?.clearProblem();
                    setDesktopHostsOpen(true);
                  }}
                >
                  {tr("Manage hosts")}
                </button>
                <button type="button" class="underline" onClick={() => pool?.clearProblem()}>
                  {tr("Close")}
                </button>
              </div>
            )}
          </Show>
          <Show when={wsClient.duplicateOf()}>
            {(owner) => (
              <div
                role="alert"
                class="ap-top-bar flex items-center gap-3 ap-fill-privileged-surface text-sm ap-ink-privileged"
              >
                {tr("Connected to the same AnyProjects as {p1}.", {
                  p1: pool?.label(owner()) ?? owner(),
                })}
                <button type="button" class="underline" onClick={reconnectWorkspace}>
                  {tr("Retry")}
                </button>
                <Show when={pool && pool.activeId() !== "local"}>
                  <button
                    type="button"
                    class="underline"
                    onClick={() => pool?.disconnectHost(pool.activeId())}
                  >
                    {tr("Disconnect host")}
                  </button>
                </Show>
              </div>
            )}
          </Show>
          <Show when={textOnlyPreview()}>
            <div
              role="alert"
              class="ap-top-bar shrink-0 ap-fill-privileged-surface text-sm ap-ink-privileged"
            >
              {tr(
                "Text-only preview mode. The renderer sandbox is disabled. HTML and media previews are blocked.",
              )}
            </div>
          </Show>
          <Show when={canPreviewFile() && previewTarget()} keyed>
            {(target) => (
              <LazyPanelBoundary modal onDismiss={closePreview}>
                <SharedFilePreview
                  target={target}
                  projectId={store.state.projectId}
                  status={isWorkspaceCurrent() ? "ready" : isConnected() ? "syncing" : "offline"}
                  onOpen={(action) => wsClient.requestFilePreview(action)}
                  onClose={closePreview}
                />
              </LazyPanelBoundary>
            )}
          </Show>
          <Show when={tourOpen()}>
            <LazyPanelBoundary modal onDismiss={() => setTourOpen(false)}>
              <Tour
                onClose={() => setTourOpen(false)}
                onCreate={
                  store.isCommandAllowed("CreateProject")
                    ? () => requestNewProject(false)
                    : undefined
                }
              />
            </LazyPanelBoundary>
          </Show>
          <SystemStatusBar
            desktopUpdate={desktopUpdate()}
            isRemoteSupervisor={isRemoteSupervisor()}
            remoteDeviceName={remoteDeviceName()}
            daemonStatus={store.state.daemonStatus}
            isConnected={isConnected()}
            canCancelDrain={store.isCommandAllowed("CancelDaemonDrain")}
            canForceInterrupt={store.isCommandAllowed("ForceInterruptAndDrain")}
            onCancelDrain={() => wsClient?.cancelDaemonDrain()}
            onForceInterrupt={() =>
              wsClient?.forceInterruptAndDrain({ reason: "Forced by user from drain banner" })
            }
          />
          <div
            class="ap-workspace"
            inert={!!pendingAuthGate() || mobileHostsOpen() || desktopHostsOpen()}
            data-details-open={panels.right()}
          >
            <Show when={panels.overlay()}>
              <button
                type="button"
                aria-label={tr("Close overlay")}
                class="ap-backdrop"
                tabindex="-1"
                onClick={panels.close}
              />
            </Show>
            <Show when={moveSource()} keyed>
              {(source) => (
                <LazyPanelBoundary
                  modal
                  title={tr("Couldn't load Move Chat dialog.")}
                  onDismiss={() => {
                    if (!movingChat()) setMoveSource(undefined);
                  }}
                >
                  <MoveChatDialog
                    source={source}
                    projects={projectsList()}
                    busy={movingChat()}
                    error={moveError()}
                    connected={isConnected()}
                    onClose={() => {
                      if (!movingChat()) setMoveSource(undefined);
                    }}
                    onMove={(dest) => moveChat(source, dest)}
                  />
                </LazyPanelBoundary>
              )}
            </Show>
            <Show when={groupActions.allowed() && groupDialog()} keyed>
              {(target) =>
                target.kind === "close" ? (
                  <CloseProjectDialog
                    id={target.id}
                    actions={groupActions}
                    onClose={() => setGroupDialog(undefined)}
                  />
                ) : (
                  <RepoGroupDialog
                    actions={groupActions}
                    target={target}
                    onCreated={openGroup}
                    onClose={() => setGroupDialog(undefined)}
                  />
                )
              }
            </Show>
            <LeftSidebar
              groups={store.state.repoGroups}
              groupClosedCounts={store.state.groupClosedCounts}
              selectedGroup={groupHome()}
              onGroupHome={openGroup}
              onGroupDialog={groupActions.allowed() ? setGroupDialog : undefined}
              unread={replies.unread()}
              spaceActive={space.open()}
              spaceAttention={space.attention()}
              spaceBlocking={space.queue().some((item) => item.priority < 3)}
              onSpace={() => enterSpace(false)}
              pool={pool}
              workerDrafts={props.runtime.drafts.workerDrafts}
              onOpenTour={openTour}
              onOpenUsage={openUsagePopover}
              engineUsage={store.state.engineUsage}
              engineCircuits={store.state.engineCircuits}
              usageNowMs={store.circuitNowMs()}
              modelHistory={modelHistory}
              onNewChat={handleNewChat}
              onMoveChat={requestMove}
              libraryItems={store.state.libraryItems}
              onManage={(command, settle) => {
                if (
                  command.type === "ManageLibraryItem" &&
                  command.target.kind === "repo_group" &&
                  (!groupActions.ready() || !groupActions.allowed())
                ) {
                  settle(tr("Waiting for sync…"));
                  return;
                }
                const result = wsClient?.sendChatCommand(command);
                if (!result?.sent) {
                  settle(tr("Unable to send. Check your connection and try again."));
                  return;
                }
                pendingDraftSettlements.set(result.commandId, { kind: "library", settle });
              }}
              movingChat={movingChat() || handingOffChat()}
              visible={panels.left()}
              onClose={panels.toggleLeft}
              onOpenPanel={openPanel}
              canEdit={!isRemoteSupervisor()}
              unsavedSettings={currentSetupScriptDraft() !== undefined}
              connectionStatus={wsClient.status()}
              projects={projectsList()}
              activeProjectId={store.state.projectId}
              loadedProjectId={store.state.loadedProjectId}
              threads={projectThreads()}
              threadsById={store.state.threads}
              threadSummaries={store.state.threadSummaries}
              arenas={projectArenas()}
              selectedThreadId={store.state.selectedThreadId}
              selectedArenaId={store.state.selectedArenaId}
              pendingPermissionCountByThread={pendingPermissionCountByThread()}
              conflictsByThread={store.state.conflicts}
              worktreesByThread={store.state.worktrees}
              isConnected={isConnected()}
              openNewProjectTick={openNewProjectTick()}
              startWithRepository={startWithRepository()}
              repositories={projectFolders()}
              projectCreateReset={projectCreateReset()}
              creatingProject={creatingProject()}
              projectCreateError={projectCreateError()}
              onSelectProject={handleSelectProject}
              onSelectProjectThread={handleSelectProjectThread}
              onSelectPermissionTarget={handleSelectPermissionTarget}
              onSelectArena={handleSelectArena}
              onCancelReminder={handleCancelReminder}
              listDirectory={(path) => wsClient?.listDirectory(path) ?? Promise.resolve(null)}
              pickDirectories={(options) => {
                if (desktopHostsBridge && props.runtime.hostId() !== "local") {
                  return Promise.resolve({ supported: false, cancelled: true, paths: [] });
                }
                return (
                  wsClient?.pickRepositoryDirectories(options) ??
                  Promise.resolve({ supported: false, cancelled: true, paths: [] })
                );
              }}
              onCreateProject={handleCreateProject}
              onCreateThread={handleCreateThread}
              runningNowMs={store.circuitNowMs()}
              latestTurnsByThread={latestTurnsByThread()}
              adoptedWorkerIds={adoptedWorkerIds()}
              canArchiveWorkers={store.isCommandAllowed("ArchiveWorkers")}
              onArchiveWorkers={(projectId, threadIds) => {
                if (projectId && threadIds.length > 0) {
                  wsClient?.archiveWorkers({ projectId, threadIds });
                }
              }}
              subscriptions={projectSubscriptions()}
              connectionModeLabel={connectionModeLabel()}
              isDraining={isDraining()}
              onOpenSubscriptions={() => openPanel("subs")}
              desktopHostsSnapshot={desktopHostsSnapshot()}
              onOpenDesktopHosts={() => setDesktopHostsOpen(true)}
            />

            <main
              class="ap-main"
              data-space-request-generation={space.open() ? space.latestReqGen() : undefined}
              {...spaceMainProps(space.open())}
              data-space-host={space.open() ? props.runtime.hostId() : undefined}
              data-space-target={space.open() ? space.targetProjectId() : undefined}
              data-space-selection={space.open() ? space.selectedThreadId() : undefined}
              inert={panels.overlay()}
              aria-label={
                groupHome()
                  ? tr("Group")
                  : space.open()
                    ? tr("Space")
                    : selectedArena()
                      ? tr("Arena Split Comparison")
                      : activeProject()
                        ? tr("Project chat")
                        : tr("Chat")
              }
              data-thread-id={groupHome() || space.open() ? undefined : selectedThread()?.id}
              data-prompt-ready={
                !groupHome() &&
                !space.open() &&
                isWorkspaceCurrent() &&
                !composerBlockedReason() &&
                !startingChat() &&
                !startingComparison() &&
                !turnPending() &&
                !isLiveTurn(activeTurn())
              }
              data-arena-view={space.open() ? undefined : selectedArena()?.id}
              data-arena-status={space.open() ? undefined : selectedArena()?.status}
            >
              <Show when={!groupHome()}>
                <WorkspaceHeader
                  otherUnread={replies.others()}
                  space={space}
                  focusedProjectName={store.state.projects[space.targetProjectId() ?? ""]?.name}
                  onFocusInSpace={() => {
                    if (space.canReturn()) {
                      panels.closeOverlay();
                      space.returnToSpace(() => openPanel("thread"));
                    } else enterSpace(true);
                  }}
                  onExitSpace={exitSpace}
                  panels={panels}
                  usageSummary={usageFooterSummary()}
                  onOpenUsage={openUsagePopover}
                  projectGoal={projectContext().docs.goal?.sections[0]}
                  onOpenGoal={() => {
                    setSelectedContextDoc("goal");
                    openPanel("context");
                  }}
                  projectName={activeProject()?.name}
                  thread={composerThread()}
                  onNewChat={handleNewChat}
                  canEdit={canControlThread()}
                  movingChat={movingChat()}
                  handingOffChat={handingOffChat()}
                  canHandoffChat={canHandoffChat()}
                  onHandoffChat={selectedThread()?.role === "chat" ? handoffChat : undefined}
                  projects={projectsList()}
                  onMoveChat={
                    selectedThread()?.role === "chat"
                      ? () => {
                          const t = selectedThread();
                          if (t)
                            requestMove({
                              id: t.id,
                              projectId: t.projectId,
                              title: t.title,
                              revision: t.revision,
                            });
                        }
                      : undefined
                  }
                  coordinator={coordinatorThread()}
                  closedRequestCount={
                    activity().requests.all.filter((r) => r.derivedStatus === "closed").length
                  }
                  onOpenCompletedRequests={() => setRequestDialog("closed")}
                  arenaTitle={selectedArena()?.title}
                  tab={rightTab()}
                  attention={activity().attention}
                  advisoryAttention={activity().advisoryAttention}
                  onComposerAction={
                    canControlThread() ? (action) => composerAction?.(action) : undefined
                  }
                  blockingAttention={activity().blockingAttention}
                  connected={isConnected()}
                  onOpenPanel={openPanel}
                  onSelectThread={handleSelectThread}
                />
              </Show>
              <Switch>
                <Match when={groupHome()} keyed>
                  {(id) => (
                    <GroupHome
                      id={id}
                      actions={groupActions}
                      drafts={dispatchDrafts()}
                      focus={groupFocus()}
                      unreadTurnId={replies.unreadTurnId}
                      leftOpen={panels.left()}
                      onProjects={panels.toggleLeft}
                      onClose={leaveGroup}
                      onOpen={handleSelectProjectThread}
                      onReviewClose={(id) => setGroupDialog({ kind: "close", id })}
                      onSettings={() => setGroupDialog({ kind: "edit", id })}
                    />
                  )}
                </Match>
                <Match when={space.open()}>
                  <LazyPanelBoundary>
                    <SpaceStage
                      groupName={(id) => {
                        const groupId = store.state.projects[id]?.repoGroupId;
                        const g = groupId ? store.state.repoGroups[groupId] : undefined;
                        return g && !(fullGroup(g) && isHidden(g)) ? g.name : undefined;
                      }}
                      space={space}
                      summaries={store.state.threadSummaries}
                      drawerOpen={() => panels.right() && rightTab() === "thread"}
                      onOpenDrawer={() => openPanel("thread")}
                    />
                  </LazyPanelBoundary>
                </Match>
                <Match when={!selectedArena()}>
                  <div class="ap-chat-stage">
                    <ChatTimeline
                      onLeave={replies.leave}
                      unread={replies.selected()}
                      divider={replies.divider()}
                      onView={(id, away) =>
                        replies.view(
                          id,
                          panels.overlay() ||
                            space.open() ||
                            !!selectedArena() ||
                            store.state.composingChat,
                          away,
                        )
                      }
                      registerAction={(fn) => {
                        composerAction = fn;
                      }}
                      openSurface={setSurfaceId}
                      requestHtmlArtifact={wsClient.requestHtmlArtifact}
                      attachmentState={props.runtime.drafts.attachmentState}
                      elicitationDrafts={props.runtime.drafts.elicitationDrafts}
                      modelHistory={modelHistory}
                      commandCatalog={commandCatalog}
                      switchingModel={isSwitchingModel()}
                      activity={activity()}
                      onOpenPanel={openPanel}
                      onOpenUsage={openUsagePopover}
                      engineUsage={store.state.engineUsage}
                      onSelectArena={handleSelectArena}
                      onOpenDiff={openThreadDiff}
                      startingComparison={startingComparison()}
                      showApprovalNotice={!mobileBridge || isWorkspaceCurrent()}
                      onReconnect={reconnectWorkspace}
                      projectCount={projectsList().length}
                      worktreePath={selectedWorktree()?.worktreePath}
                      subscriptionsById={store.state.subscriptions}
                      canResolvePermissions={store.isCommandAllowed("ResolvePermission")}
                      onResolvePermission={handleResolvePermission}
                      onApproveAndEnableAutoWorktree={approveAndUpgrade("auto_worktree")}
                      onGrantFolder={grantFolder}
                      onApproveAndEnableAutoTrusted={approveAndUpgrade("auto_trusted")}
                      worktreeBranch={selectedWorktree()?.branchName ?? undefined}
                      thread={composerThread()}
                      newChat={store.state.composingChat}
                      startingChat={startingChat()}
                      turnPending={turnPending()}
                      projectName={activeProject()?.name}
                      threads={store.state.threads}
                      activeTurn={activeTurn()}
                      turns={store.state.turns}
                      itemIds={activeTimelineIds()}
                      items={store.state.items}
                      timelineVersion={store.timelineVersion()}
                      historyLoading={activeHistoryLoading()}
                      hasMoreHistory={Boolean(activeTimelinePagination()?.hasMore)}
                      loadingOlderHistory={activeOlderHistoryLoading()}
                      olderHistoryError={activeOlderHistoryError()}
                      onLoadOlderHistory={() => {
                        const tid = store.state.selectedThreadId;
                        return tid ? Boolean(wsClient?.requestTimelinePage(tid)) : false;
                      }}
                      pendingMessageIds={pendingMessageIds()}
                      safeMode={store.state.safeMode}
                      engineCircuits={store.state.engineCircuits}
                      circuitNowMs={store.circuitNowMs()}
                      autonomousPaused={store.state.autonomousPaused}
                      autonomousTurnsSinceUser={store.state.autonomousTurnsSinceUser}
                      autonomousPauseReason={store.state.autonomousPauseReason}
                      coordinatorViolations={store.state.coordinatorViolations}
                      onDismissCoordinatorViolation={(id) => store.dismissCoordinatorViolation(id)}
                      lastError={store.state.lastError}
                      isConnected={isWorkspaceCurrent()}
                      mobileSyncNotice={mobileSyncNotice()}
                      surfaceTarget={store.surfaceTarget()}
                      onSurfaceLocationEnd={store.clearSurfaceTarget}
                      feedbackReply={feedbackReply()}
                      onFeedbackReplyApplied={() => setFeedbackReply(undefined)}
                      focusComposer={!!focusThreadId() && focusThreadId() === composerThread()?.id}
                      onComposerFocused={() => setFocusThreadId(undefined)}
                      hasProjectGoal={!!projectContext().docs.goal?.sections.length}
                      loadingProject={
                        !!store.state.projectId &&
                        store.state.loadedProjectId !== store.state.projectId
                      }
                      repositories={projectFolders()}
                      resolveFileReferenceUrl={(file) => githubFileResolver()(file)}
                      onPreviewFile={canPreviewFile() ? setPreviewTarget : undefined}
                      onOpenTour={openTour}
                      onRequestCreateProject={requestNewProject}
                      draft={currentThreadDraft()}
                      onDraftChange={handleDraftChange}
                      learnMode={learnMode()}
                      onLearnModeChange={setLearnMode}
                      modelDraftsByKey={modelDraftsByKey()}
                      onModelDraftChange={(key, next) => {
                        setModelDraftsByKey((prev) => {
                          if (next === null) {
                            if (!(key in prev)) {
                              return prev;
                            }
                            const copy = { ...prev };
                            delete copy[key];
                            return copy;
                          }
                          return { ...prev, [key]: next };
                        });
                      }}
                      appliedConfigByKey={appliedConfigByKey()}
                      onAppliedConfigChange={(key, next) => {
                        setAppliedConfigByKey((prev) => ({ ...prev, [key]: next }));
                        const engine = composerThread()?.preferredEngine;
                        if (engine && next.model)
                          setRecentModels((prev) => rememberModel(prev, { engine, ...next }));
                      }}
                      canPromoteRule={canPromoteRule}
                      onPromoteRule={promoteRule}
                      onSendPrompt={handleSendPrompt}
                      onClearQueuedPrompt={(prompt) => wsClient.clearQueuedPrompt(prompt).sent}
                      onSendQueuedPrompt={(prompt) =>
                        sendPrompt({
                          projectId: prompt.projectId,
                          threadId: prompt.threadId,
                          text: prompt.text,
                          consumeQueuedPromptId: prompt.id,
                        })
                      }
                      requestActions={{
                        get dialog() {
                          return requestDialog();
                        },
                        setDialog: setRequestDialog,
                        get canManage() {
                          return isWorkspaceCurrent() && store.isCommandAllowed("CloseWorkRequest");
                        },
                        get prs() {
                          return store.state.prs;
                        },
                        onLocate: (id) => {
                          const thread = selectedThread();
                          if (thread?.role === "coordinator" && thread.projectId)
                            store.selectSurface(thread.projectId, thread.id, id);
                        },
                        onClose: wsClient.closeWorkRequest,
                        onReopen: wsClient.reopenWorkRequest,
                      }}
                      transfer={wsClient?.transferAttachment}
                      uploadThreadId={uploadThreadId()}
                      onPendingAttachmentsChange={setHasPendingAttachments}
                      onBtwRequested={handleBtwRequested}
                      onForkThread={handleForkThread}
                      onStartArena={handleStartArena}
                      mcpReadiness={store.state.mcpReadiness[store.state.selectedThreadId ?? ""]}
                      onResolveMcpReadiness={(threadId, turnId, attempt, action) =>
                        wsClient?.resolveMcpReadiness(threadId, turnId, attempt, action)
                      }
                      canFlagSilentTurn={store.isCommandAllowed("RecordBackgroundTurnFeedback")}
                      onFlagSilentTurn={(turn) =>
                        wsClient?.recordBackgroundTurnFeedback(
                          turn.projectId,
                          turn.threadId,
                          turn.turnId,
                        )
                      }
                      onCancelTurn={handleCancelTurn}
                      onSwitchEngine={handleSwitchEngine}
                      project={activeProject()}
                      canUpdateProjectSettings={store.isCommandAllowed("UpdateProjectSettings")}
                      canUpdateThreadPermissionMode={store.isCommandAllowed(
                        "UpdateThreadPermissionMode",
                      )}
                      onUpdateProjectSettings={handleUpdateProjectSettings}
                      onUpdateThreadPermissionMode={(threadId, permissionMode) => {
                        const projectId = store.state.projectId;
                        if (projectId && threadId === store.state.selectedThreadId)
                          wsClient?.updateThreadPermissionMode({
                            projectId,
                            threadId,
                            permissionMode,
                          });
                      }}
                      onSelectThread={handleSelectThread}
                      onResumeAutonomousLoop={handleResumeAutonomousLoop}
                      onDismissError={() => store.clearError()}
                      canControlThread={canControlThread()}
                      composerBlockedReason={composerBlockedReason()}
                      mediaArtifacts={store.state.mediaArtifacts}
                      mediaDeliveryMode={store.state.mediaDeliveryMode}
                      mediaSession={mediaSession}
                      elicitations={allElicitations()}
                      authContext={authContext()}
                      isSubmittingElicitation={isSubmittingElicitation()}
                      onResolveElicitation={handleResolveElicitation}
                    />
                    <Show when={surface()?.id} keyed>
                      {(id) => (
                        <LazyPanelBoundary>
                          <InteractiveSurface
                            runtime={props.runtime}
                            artifact={store.state.items[id] as HtmlArtifactSummary}
                            close={() => setSurfaceId(undefined)}
                          />
                        </LazyPanelBoundary>
                      )}
                    </Show>
                  </div>
                </Match>
                <Match when={selectedArena()}>
                  {(arena) => (
                    <LazyPanelBoundary
                      label={tr("Loading comparison view…")}
                      title={tr("Couldn't load comparison view.")}
                    >
                      <ArenaSplitView
                        pendingPermissions={allPermissions().filter(
                          (p) =>
                            p.status === "pending" && arena().workerThreadIds.includes(p.threadId),
                        )}
                        project={activeProject()}
                        authContext={authContext()}
                        nowMs={store.circuitNowMs()}
                        canResolvePermissions={store.isCommandAllowed("ResolvePermission")}
                        canUpdateThreadPermissionMode={store.isCommandAllowed(
                          "UpdateThreadPermissionMode",
                        )}
                        onResolvePermission={handleResolvePermission}
                        onBatchResolve={handleBatchResolvePermissions}
                        onApproveArenaAndEnableAutoTrusted={(workers, ids) => {
                          if (
                            !isWorkspaceCurrent() ||
                            !store.isCommandAllowed("UpdateThreadPermissionMode") ||
                            !store.isCommandAllowed("ResolvePermission") ||
                            arena().projectId !== store.state.loadedProjectId
                          )
                            return;
                          for (const threadId of workers)
                            wsClient?.updateThreadPermissionMode({
                              projectId: arena().projectId,
                              threadId,
                              permissionMode: "auto_trusted",
                            });
                          handleBatchResolvePermissions(ids, "approved");
                        }}
                        repositories={repositories()}
                        pulls={Object.values(store.state.prs).flat()}
                        onPreviewFile={canPreviewFile() ? setPreviewTarget : undefined}
                        arena={arena()}
                        requestHtmlArtifact={wsClient.requestHtmlArtifact}
                        threads={store.state.threads}
                        turns={store.state.turns}
                        diffs={store.state.diffs}
                        diffLoading={store.state.diffLoading}
                        diffError={store.state.diffError}
                        diffReceivedCount={store.state.diffReceivedCount}
                        worktrees={store.state.worktrees}
                        safeMode={store.state.safeMode}
                        lastError={store.state.lastError}
                        isConnected={isConnected()}
                        canManage={store.isCommandAllowed("AdoptArenaWinner")}
                        items={store.state.items}
                        timeline={store.state.timeline}
                        historyLoadingByThread={arenaHistoryLoadingByThread()}
                        canPreview={wsClient?.canPreview() ?? false}
                        observePreviews={(id, receive) =>
                          wsClient?.observePreviews(id, receive) ?? (() => {})
                        }
                        wsUrl={wsClient?.wsUrl ?? ""}
                        onOpenInbox={() => openPanel("inspector")}
                        onPreparePreview={preparePreview}
                        onBackToChat={handleBackToChat}
                        onSelectThread={handleSelectThread}
                        onRequestDiff={handleRequestDiffForThread}
                        onAdoptWinner={handleAdoptArenaWinner}
                        onDiscardArena={handleDiscardArena}
                        onDismissError={() => store.clearError()}
                        verificationSpecs={store.state.verificationSpecs}
                        verificationRuns={store.state.verificationRuns}
                        reviewVerdicts={store.state.reviewVerdicts}
                        canRunVerification={store.isCommandAllowed("RunVerification")}
                        onRunVerification={handleRunVerification}
                      />
                    </LazyPanelBoundary>
                  )}
                </Match>
              </Switch>
            </main>
            <RightInspector
              groupDefaults={
                groupActions.allowed() && settingsGroup()
                  ? {
                      checked: updateDefaults() !== undefined,
                      toggle: (checked) => {
                        const group = settingsGroup();
                        setUpdateDefaults(
                          checked && group
                            ? { expectedRepoGroupId: group.id, expectedGroupVersion: group.version }
                            : undefined,
                        );
                      },
                    }
                  : undefined
              }
              spaceActive={space.open()}
              spaceThreadDrawer={() => (
                <LazyPanelBoundary>
                  <SpaceThreadDrawer
                    onView={(id, away) => {
                      if (space.open() && panels.right() && rightTab() === "thread")
                        replies.drawer(id, away);
                    }}
                    space={space}
                    store={store}
                    privileged={wsClient.privileged}
                    drafts={props.runtime.drafts.elicitationDrafts}
                    submitting={isSubmittingElicitation()}
                    onResolvePermission={handleResolvePermission}
                    onApproveAndEnableAutoWorktree={approveAndUpgrade("auto_worktree")}
                    onGrantFolder={grantFolder}
                    onApproveAndEnableAutoTrusted={approveAndUpgrade("auto_trusted")}
                    onResolveElicitation={handleResolveElicitation}
                    onOpenDiff={openThreadDiff}
                    getDraft={(tid) => draftsByThread()[tid] ?? ""}
                    setDraft={(tid, value) =>
                      setDraftsByThread((prev) => ({ ...prev, [tid]: value }))
                    }
                    hasAttachments={hasSpaceAttachments}
                    canSendPrompt={canSendSpacePrompt}
                    onSendPrompt={(projectId, threadId, text) =>
                      canSendSpacePrompt(projectId, threadId) &&
                      sendPrompt({ projectId, threadId, text }).sent
                    }
                    onCancelTurn={(projectId, threadId, turnId) => {
                      const turn = store.state.turns[turnId];
                      if (
                        spaceTargetCurrent(projectId, threadId) &&
                        store.isCommandAllowed("CancelTurn") &&
                        store.state.latestTurnIdByThread[threadId] === turnId &&
                        turn?.threadId === threadId &&
                        isLiveTurn(turn)
                      )
                        wsClient?.cancelTurn({
                          projectId,
                          threadId,
                          turnId,
                          reason: "Cancelled by user",
                        });
                    }}
                    onOpenCompare={(id) =>
                      space.leaveForDetail(
                        () => handleSelectArena(id),
                        id,
                        panels.right() && rightTab() === "thread",
                      )
                    }
                    onOpenFull={() =>
                      space.leaveForDetail(
                        exitSpace,
                        null,
                        panels.right() && rightTab() === "thread",
                      )
                    }
                  />
                </LazyPanelBoundary>
              )}
              onLocateSurface={(threadId, id) => {
                space.close();
                const projectId =
                  store.state.threadSummaries[threadId]?.projectId ?? store.state.projectId;
                if (projectId !== store.state.projectId) panels.close();
                else panels.closeOverlay();
                store.selectSurface(projectId, threadId, id);
              }}
              desktopUpdate={desktopUpdate()}
              reviewGuides={wsClient.reviewGuides}
              requestVerification={wsClient.requestVerification}
              requestRoutingOutcomes={wsClient.requestRoutingOutcomes}
              requestInstructions={
                isRemoteSupervisor() ? undefined : wsClient.requestProjectInstructions
              }
              rule={
                canEditContext()
                  ? {
                      get draft() {
                        return currentRuleDraft();
                      },
                      get saving() {
                        return savingRuleProjects().has(store.state.projectId);
                      },
                      get focus() {
                        return focusRuleDraft();
                      },
                      onFocused: () => setFocusRuleDraft(false),
                      onChange: handleRuleDraftChange,
                      onSave: saveRule,
                    }
                  : undefined
              }
              onStartVerificationOnboarding={onStartVerificationOnboarding}
              verificationOnboardingDisabledReason={verificationOnboardingDisabledReason()}
              onHarnessDetected={() => {
                const pid = activeProject()?.id;
                if (pid) {
                  setVerifiedProject(pid);
                }
              }}
              visible={panels.right()}
              onClose={panels.close}
              onOpenUsage={openUsagePopover}
              antigravityMcp={wsClient.antigravityMcp}
              modelHistory={modelHistory}
              engineBinaries={store.state.engineUsage?.binaries}
              canUpdateProviders={
                !store.state.safeMode.active &&
                (authContext().mode === "local" || authContext().scope === "full")
              }
              onUpdateProvider={(engine) => wsClient?.requestEngineBinaryUpdate(engine)}
              engineAuth={store.state.engineUsage?.auth}
              engineAccounts={store.state.engineUsage?.accounts}
              activity={activity()}
              onSelectArena={handleSelectArena}
              onAcceptFailover={handleAcceptFailover}
              onDismissFailover={handleDismissFailover}
              connectionStatus={wsClient.status()}
              reconnectAttempt={wsClient.reconnectAttempt()}
              wsUrl={wsClient.wsUrl}
              epoch={store.state.epoch}
              seq={store.state.seq}
              activeProject={activeProject()}
              repositories={projectFolders()}
              onRepositoryChange={handleRepositoryChange}
              pickRepositoryDirectory={(options) => {
                if (desktopHostsBridge && props.runtime.hostId() !== "local") {
                  return Promise.resolve({ supported: false, cancelled: true, paths: [] });
                }
                return (
                  wsClient?.pickRepositoryDirectories(options) ??
                  Promise.resolve({ supported: false, cancelled: true, paths: [] })
                );
              }}
              listDirectory={(path) => wsClient?.listDirectory(path) ?? Promise.resolve(null)}
              activeTurn={activeTurn()}
              selectedThreadId={store.state.selectedThreadId}
              threads={store.state.threads}
              threadSummaries={store.state.threadSummaries}
              privileged={wsClient.privileged}
              permissions={allPermissions()}
              tasks={projectTasks()}
              sharedContext={projectContext()}
              engineCircuits={store.state.engineCircuits}
              circuitNowMs={store.circuitNowMs()}
              inboxPendingCount={store.state.inboxPendingCount}
              autonomousPaused={store.state.autonomousPaused}
              autonomousTurnsSinceUser={store.state.autonomousTurnsSinceUser}
              worktree={selectedWorktree()}
              localProjectsPath={store.state.localProjectsPath}
              localChatsPath={store.state.localChatsPath}
              reviewThread={reviewThread()}
              reviewWorktree={reviewWorktree()}
              onOpenThreadDiff={openThreadDiff}
              diffError={
                diffScope() === "all"
                  ? store.state.diffError[reviewThread()?.id ?? ""]
                  : selectedPartialStatus()?.error
              }
              feedback={feedback}
              diffScope={diffScope()}
              availableScopes={
                selectedDiff()?.availableScopes ??
                store.state.diffs[reviewThread()?.id ?? ""]?.availableScopes
              }
              diff={selectedDiff()}
              diffLoading={selectedDiffLoading()}
              conflicts={selectedConflicts()}
              conflictsByThread={store.state.conflicts}
              prs={selectedPrs()}
              prsByThread={store.state.prs}
              defaultBaseBranch={reviewRepository()?.defaultBaseBranch ?? "main"}
              isConnected={isWorkspaceCurrent()}
              mobileSyncNotice={mobileSyncNotice()}
              onReconnectWorkspace={reconnectWorkspace}
              isCreatingPr={isCreatingPr()}
              reviewProposals={reviewProposals()}
              onToggleProposals={() => openPanel("context", !reviewProposals())}
              verificationRequestId={verificationRequestId()}
              activeTab={rightTab()}
              onActiveTabChange={openPanel}
              selectedContextDoc={selectedContextDoc()}
              onSelectedContextDocChange={setSelectedContextDoc}
              goalDraft={currentGoalDraft()}
              onGoalDraftChange={handleGoalDraftChange}
              archNewSectionDraft={currentArchNewDraft()}
              onArchNewSectionDraftChange={handleArchNewDraftChange}
              archEditSectionDraft={currentArchEditDraft()}
              onArchEditSectionDraftChange={handleArchEditDraftChange}
              entryDraftsByDoc={currentEntryDraftsByDoc()}
              pendingEntryDocs={currentPendingEntryDocs()}
              onEntryDraftChange={handleEntryDraftChange}
              prDraft={currentPrDraft()}
              onPrDraftChange={handlePrDraftChange}
              setupScriptDraft={currentSetupScriptDraft()}
              isSavingSetupScript={isSavingCurrentSetupScript()}
              onSetupScriptDraftChange={handleSetupScriptDraftChange}
              taskViewMode={taskViewMode()}
              onTaskViewModeChange={setTaskViewMode}
              taskShowCancelled={taskShowCancelled()}
              onTaskShowCancelledChange={setTaskShowCancelled}
              manualWorkerCount={activity().manualWorkerCount}
              hasUnsavedContextDraft={hasUnsavedContextDraft()}
              hasUnsavedPrDraft={hasUnsavedPrDraft()}
              onSelectThread={handleSelectThread}
              onOpenCoordinatorForTask={handleOpenCoordinatorForTask}
              onResolvePermission={handleResolvePermission}
              onApproveAndEnableAutoWorktree={approveAndUpgrade("auto_worktree")}
              onGrantFolder={grantFolder}
              onApproveAndEnableAutoTrusted={approveAndUpgrade("auto_trusted")}
              canUpdateThreadPermissionMode={store.isCommandAllowed("UpdateThreadPermissionMode")}
              worktreesByThread={store.state.worktrees}
              onReconnect={() => {
                if (!disconnectedForMissingUrl()) {
                  wsClient?.connect();
                }
              }}
              onRequestDiff={handleRequestDiff}
              onCreatePullRequest={handleCreatePullRequest}
              onUpdateTaskStatus={handleUpdateTaskStatus}
              onUpdateGoalDocument={handleUpdateGoalDocument}
              onReplaceContextSection={handleReplaceContextSection}
              onAppendContextEntry={handleAppendContextEntry}
              curation={{
                get pending() {
                  return Object.values(store.state.pendingCommands).some(
                    (c) => c.type === "ReviewContextCuration" || c.type === "RevertContextCuration",
                  );
                },
                get canRequest() {
                  return !!coordinatorThread() && isWorkspaceCurrent();
                },
                request: () => {
                  const coord = coordinatorThread();
                  if (
                    coord &&
                    sendPrompt({
                      projectId: store.state.projectId,
                      threadId: coord.id,
                      text: tr(
                        "Review Shared Context and use curate_shared_context to propose durable architecture rules and retire shipped decisions.",
                      ),
                    }).sent
                  ) {
                    space.close();
                    store.selectThread(coord.id);
                    panels.close();
                  }
                },
                review: (proposalId, decision) =>
                  wsClient?.sendCuration({
                    type: "ReviewContextCuration",
                    projectId: store.state.projectId,
                    proposalId,
                    decision,
                  }),
                undo: (curationId) =>
                  wsClient?.sendCuration({
                    type: "RevertContextCuration",
                    projectId: store.state.projectId,
                    curationId,
                  }),
              }}
              onReviewContextProposal={handleReviewContextProposal}
              onScheduleReminder={handleScheduleReminder}
              onCancelReminder={handleCancelReminder}
              onUpdateProjectSettings={(input) =>
                handleUpdateProjectSettings(input, updateDefaults())
              }
              authContext={authContext()}
              subscriptions={projectSubscriptions()}
              subscriptionsById={store.state.subscriptions}
              pairedDevices={pairedDevicesList()}
              tailscaleStatus={store.state.tailscaleStatus}
              companionStatus={store.state.companionStatus}
              daemonStatus={store.state.daemonStatus}
              issuedDeviceToken={store.state.issuedDeviceToken}
              issuedPairingTicket={store.state.issuedPairingTicket}
              onBatchResolvePermissions={handleBatchResolvePermissions}
              onCreateSubscription={handleCreateSubscription}
              onToggleSubscription={handleToggleSubscription}
              onPollSubscription={handlePollSubscription}
              onDeleteSubscription={handleDeleteSubscription}
              onConfigureTailscaleServe={(enabled) =>
                wsClient?.configureTailscaleServe({ enabled })
              }
              onConfigureCompanionTransports={(input) =>
                wsClient?.configureCompanionTransports(input)
              }
              onIssueDeviceToken={handleIssueDeviceToken}
              onIssueMobilePairingTicket={(input) =>
                wsClient?.issueMobilePairingTicket(input).sent ?? false
              }
              onRevokeDeviceToken={(deviceId) => wsClient?.revokeDeviceToken({ deviceId })}
              onDismissIssuedToken={() => wsClient?.dismissIssuedToken()}
              onDismissPairingTicket={() => wsClient?.dismissPairingTicket()}
              onBeginDrain={() => wsClient?.beginDaemonDrain({ reason: "update" })}
              desktopHostsSnapshot={desktopHostsSnapshot()}
              onSelectDesktopHost={(hostId) => {
                void desktopHostsBridge?.selectHost(hostId);
              }}
              onReconnectDesktopHost={() => {
                void desktopHostsBridge?.reconnectHost();
              }}
              onOpenDesktopHosts={() => setDesktopHostsOpen(true)}
              turns={store.state.turns}
              verificationSpecs={store.state.verificationSpecs}
              verificationRuns={store.state.verificationRuns}
              reviewVerdicts={store.state.reviewVerdicts}
              decisions={projectDecisions()}
              elicitations={store.state.elicitations}
              executionPlans={store.state.executionPlans}
              executionPlanNodes={store.state.executionPlanNodes}
              integrationTrains={store.state.integrationTrains}
              workspaceVerificationRuns={store.state.workspaceVerificationRuns}
              liveManifestSha256ByThread={store.state.liveManifestSha256ByThread}
              onUpdateVerificationSpec={handleUpdateVerificationSpec}
              onRunVerification={handleRunVerification}
              onResolveDecision={handleResolveDecision}
            />
          </div>

          <MobileBottomNav
            otherUnread={replies.others()}
            selectedUnread={replies.selected()}
            activeTab={activeMobileNavTab()}
            attentionCount={activity().blockingAttention || activity().advisoryAttention}
            showHostsTab={mobileBridge !== null}
            workDisabled={store.state.projectId === CHAT_SCOPE}
            onSelectTab={handleSelectMobileTab}
          />

          <Show when={mobileBridge !== null && mobileHostsOpen()}>
            <LazyPanelBoundary
              modal
              title={tr("Couldn't load Hosts sheet.")}
              onDismiss={() => setMobileHostsOpen(false)}
            >
              <MobileHostsSheet
                open={mobileHostsOpen()}
                hosts={mobileHosts()}
                activeHostId={mobileActiveHostId()}
                activeRouteLabel={mobileActiveRouteLabel()}
                pushSettings={mobilePushSettings()}
                scanningQr={mobileScanningQr()}
                scanError={mobileScanError()}
                onClose={() => setMobileHostsOpen(false)}
                onSelectHost={(hostId) => {
                  triggerMobileHaptic("light");
                  Promise.resolve(mobileBridge?.selectHost(hostId)).catch(() => {});
                  setMobileHostsOpen(false);
                }}
                onRemoveHost={(hostId) => {
                  triggerMobileHaptic("warning");
                  Promise.resolve(mobileBridge?.removeHost(hostId)).catch(() => {});
                }}
                onScanPairingQr={handleMobileScanQr}
                onPairWithInput={
                  mobileBridge?.pairWithInput
                    ? async (raw) => {
                        setMobileScanError(null);
                        try {
                          await mobileBridge.pairWithInput?.(raw);
                          setMobileHostsOpen(false);
                          return true;
                        } catch (error) {
                          setMobileScanError(
                            error instanceof Error &&
                              !(error instanceof SyntaxError) &&
                              error.message
                              ? error.message
                              : tr("Check the pairing link or code and try again."),
                          );
                          return false;
                        }
                      }
                    : undefined
                }
                onStartDemo={
                  mobileBridge?.startDemoWorkspace
                    ? async () => {
                        await mobileBridge.startDemoWorkspace?.();
                        setMobileHostsOpen(false);
                        panels.close();
                      }
                    : undefined
                }
                onExitDemo={mobileBridge?.exitDemoWorkspace}
                onReconnectNow={() => {
                  if (!disconnectedForMissingUrl()) {
                    wsClient?.reconnectNow();
                  }
                }}
                onSelectPreferredTransport={(hostId, preferredTransport) => {
                  triggerMobileHaptic("light");
                  Promise.resolve(
                    mobileBridge?.updateHostSettings(hostId, { preferredTransport }),
                  ).catch((err: unknown) => {
                    setMobileScanError(
                      err instanceof Error && err.message
                        ? err.message
                        : tr("Failed to update preferred route."),
                    );
                  });
                }}
                onToggleBiometrics={(hostId, enabled) => {
                  triggerMobileHaptic("light");
                  Promise.resolve(
                    mobileBridge?.updateHostSettings(hostId, { biometricsEnabled: enabled }),
                  ).catch((err: unknown) => {
                    setMobileScanError(
                      err instanceof Error && err.message
                        ? err.message
                        : tr(
                            "Biometric verification required. Remove and re-pair this host if biometrics are unavailable.",
                          ),
                    );
                  });
                }}
                onOpenNotificationSettings={mobileBridge?.openNotificationSettings}
                onUpdatePushSettings={handleMobileUpdatePushSettings}
              />
            </LazyPanelBoundary>
          </Show>

          <Show when={usagePopoverAnchor()}>
            {(anchor) => (
              <LazyPanelBoundary onDismiss={() => setUsagePopoverAnchor(null)}>
                <EngineUsagePopover
                  hostName={usageHostName()}
                  hostId={props.runtime.hostId() ?? "local"}
                  activeHostId={pool?.activeId() ?? props.runtime.hostId() ?? "local"}
                  anchor={anchor()}
                  authClient={
                    authContext().mode === "local" ||
                    (!isRemoteSupervisor() && store.state.mediaDeliveryMode === "e2ee_chunk")
                      ? (wsClient ?? undefined)
                      : undefined
                  }
                  usage={store.state.engineUsage}
                  engineCircuits={store.state.engineCircuits}
                  nowMs={store.circuitNowMs()}
                  isConnected={isConnected()}
                  canRefresh={!isRemoteSupervisor()}
                  onRefresh={handleRefreshEngineUsage}
                  onClose={() => setUsagePopoverAnchor(null)}
                />
              </LazyPanelBoundary>
            )}
          </Show>

          <Show when={desktopHostsBridge !== null && desktopHostsOpen() && desktopHostsSnapshot()}>
            {(snapshot) => (
              <LazyPanelBoundary
                modal
                title={tr("Couldn't load Hosts dialog.")}
                onDismiss={() => setDesktopHostsOpen(false)}
              >
                <DesktopHostsDialog
                  desktopUpdate={updateStatus()}
                  activeStatus={store.state.daemonStatus}
                  open={desktopHostsOpen()}
                  snapshot={snapshot()}
                  wsStatus={wsClient.status()}
                  onClose={() => setDesktopHostsOpen(false)}
                  onSelectHost={(hostId) =>
                    desktopHostsBridge
                      ? desktopHostsBridge.selectHost(hostId)
                      : Promise.resolve({
                          ok: false,
                          get message() {
                            return tr("Desktop bridge unavailable.");
                          },
                        })
                  }
                  onUpsertHost={
                    pool?.upsertHost ??
                    ((input) =>
                      desktopHostsBridge
                        ? desktopHostsBridge.upsertHost(input)
                        : Promise.resolve({
                            ok: false,
                            get message() {
                              return tr("Desktop bridge unavailable.");
                            },
                          }))
                  }
                  onRemoveHost={(hostId) =>
                    pool
                      ? pool.removeHost(hostId)
                      : desktopHostsBridge
                        ? desktopHostsBridge.removeHost(hostId).then((res) => {
                            if (res.ok) {
                              clearHost(hostId);
                            }
                            return res;
                          })
                        : Promise.resolve({
                            ok: false,
                            get message() {
                              return tr("Desktop bridge unavailable.");
                            },
                          })
                  }
                  pool={pool}
                  onConnectHost={
                    pool && desktopHostsBridge
                      ? (id) => desktopHostsBridge.connectHost(id)
                      : undefined
                  }
                  onReconnectHost={(id) =>
                    desktopHostsBridge
                      ? desktopHostsBridge.reconnectHost(id)
                      : Promise.resolve({
                          ok: false,
                          get message() {
                            return tr("Desktop bridge unavailable.");
                          },
                        })
                  }
                />
              </LazyPanelBoundary>
            )}
          </Show>

          <Show when={!(pool && desktopHostsOpen()) && pendingAuthGate()}>
            {(state) => (
              <LazyPanelBoundary modal title={tr("Couldn't load pairing screen.")}>
                <RemotePairingGate
                  authState={state()}
                  hadToken={wsClient?.hasPairingToken() ?? false}
                  onManageHosts={pool ? () => setDesktopHostsOpen(true) : undefined}
                  onSubmitToken={(token) => wsClient?.authenticateWithPairingToken(token)}
                />
              </LazyPanelBoundary>
            )}
          </Show>
        </div>
      </MediaUiContext.Provider>
    </AttachmentHttpContext.Provider>
  );
  return (
    <ResumeContext.Provider value={createResumeActions(store, isWorkspaceCurrent, sendPrompt)}>
      <PlanControlContext.Provider
        value={{
          get canManage() {
            return canControlPlan();
          },
          summaryFor: (planId) =>
            Object.values(store.state.workRequests).find((r) => r.planSummary?.planId === planId)
              ?.planSummary,
          setHold: (projectId, planId, hold) => {
            if (canControlPlan())
              wsClient.sendCommand({ type: "SetExecutionPlanHold", projectId, planId, hold });
          },
        }}
      >
        {workspace()}
      </PlanControlContext.Provider>
    </ResumeContext.Provider>
  );
}
