import type { DesktopUpdateStatus } from "@anyprojects/contracts";
import {
  CHAT_SCOPE,
  type ChatDestination,
  canDaemonAcceptNewTurns,
  type DesktopHostsSnapshot,
  type EngineId,
  newConversation,
  type PermissionDecision,
  type ProjectRepository,
  type RemoteAuthContext,
  type SharedContextDocName,
  type SharedContextEntryDocName,
  type SharedContextSection,
  type TaskStatus,
  type Turn,
  type VerificationReply,
} from "@anyprojects/contracts";
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  lazy,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { ulid } from "ulid";
import { type ArenaAdoptionStrategy, matchesArenaDraft } from "./arena-review.js";
import type { CommandCatalogSource } from "./command-options.js";
import { AttachmentHttpContext, type AttachmentHttpTransport } from "./components/Attachments.js";
import {
  type AppliedEngineConfig,
  type ArenaSlashSubmitInput,
  type BtwSlashSubmitInput,
  ChatTimeline,
  type EngineModelDraft,
  type ForkSlashSubmitInput,
  RESUME_INTERRUPTED_TURN_PROMPT,
  type SwitchEngineInput,
} from "./components/ChatTimeline.js";
import { chatDraftKey, type MovableChat } from "./components/chat-move.js";
import {
  buildPullRequestDraftKey,
  type CreatePullRequestFormInput,
  isPrDraftDirty,
  type PullRequestDraftState,
  shouldClearPrDraftOnAck,
} from "./components/diff-draft.js";
import type { ResolveElicitationDockInput } from "./components/ElicitationPromptDock.js";
import { EngineUsagePopover } from "./components/EngineUsagePopover.js";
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
import type { MobileHostsSheetProps } from "./components/MobileHostsSheet.js";
import { type ResumeActions, ResumeContext } from "./components/ProjectActivity.js";
import type { IssueDeviceTokenFormInput } from "./components/RemoteAccessPanel.js";
import { type ChangeRepository, repositoryName } from "./components/RepositoryControls.js";
import {
  type ProjectSettingsUpdateInput,
  RightInspector,
  type RightPaneTab,
  shouldClearSetupScriptDraftOnAck,
  type UpdateVerificationSpecInput,
} from "./components/RightInspector.js";
import { SharedFilePreview } from "./components/SharedFilePreview.js";
import { SystemStatusBar } from "./components/SystemStatusBar.js";
import {
  type AppendContextEntryInput,
  type ArchEditSectionDraftState,
  type ArchNewSectionDraftState,
  buildContextEntryDraftKey,
  type ContextEntryDraftState,
  type GoalDraftState,
  isArchEditSectionDraftDirty,
  isArchNewSectionDraftDirty,
  isContextEntryDraftDirty,
  isGoalDraftDirty,
  type ReplaceContextSectionInput,
  shouldClearArchEditSectionDraftOnAck,
  shouldClearArchNewSectionDraftOnAck,
  shouldClearContextEntryDraftOnAck,
  shouldClearGoalDraftOnAck,
} from "./components/shared-context-drafts.js";
import type { CreateSubscriptionInput } from "./components/subscription-meta.js";
import { textOnlyPreview } from "./components/TextOnlyPreview.js";
import { Tour } from "./components/Tour.js";
import type { TaskBoardViewMode } from "./components/task-meta.js";
import { createWorkspacePanels, WorkspaceHeader } from "./components/WorkspaceHeader.js";
import {
  getDesktopHostsBridge,
  getUpdateBridge,
  hasDesktopRemoteBootParam,
  reportDesktopUnsavedDraftState,
} from "./desktop-bridge.js";
import { buildEngineUsageFooterSummary } from "./engine-usage.js";
import { createGithubFileResolver, type FilePreviewTarget } from "./file-references.js";
import { initializeLocale, t as tr } from "./i18n/index.js";
import {
  createMediaSessionManager,
  isIosWkWebView,
  registerMediaSessionLifecycle,
} from "./media-session.js";
import {
  DEMO_HOST_ID,
  DEMO_PROJECT_ID,
  getMobileBridge,
  isMobileShell,
  type MobileDeepLinkEvent,
  type MobileHostSummary,
  type MobilePlatformBridge,
  type MobilePushSettings,
  triggerMobileHaptic,
} from "./mobile-bridge.js";
import { type ModelChoice, type ModelHistory, rememberModel } from "./model-options.js";
import { contextForProject, projectActivity } from "./project-activity.js";
import {
  formatConnectionModeLabel,
  isRemoteSupervisorContext,
  type RemoteAuthState,
} from "./remote-auth.js";
import { isLiveTurn } from "./running-turn.js";
import { releaseSharedShikiResources } from "./shiki-client.js";
import { createWorkspaceStore } from "./store.js";
import {
  loadDesktopModelPreferences,
  loadMobileModelPreferences,
  loadPersistedUiSession,
  type PersistedUiSessionState,
  saveDesktopModelPreferences,
  saveMobileModelPreferences,
  savePersistedUiSession,
  UI_SESSION_STORAGE_KEY,
} from "./ui-session-storage.js";
import {
  onboardingDisabledReason,
  type StartVerificationOnboarding,
  verificationPrompt,
} from "./verification-onboarding.js";
import { createWorkspaceWsClient, type WorkspaceWsClient } from "./ws-client.js";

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

const EMPTY_REPOSITORIES: readonly ProjectRepository[] = [];
const EMPTY_HISTORY_LOADING: Readonly<Record<string, boolean>> = {};
const MAX_VERIFICATION_CACHE_ENTRIES = 256;
export const DESKTOP_HOST_UI_SESSION_KEY_PREFIX = "anyprojects.desktop.ui.session.v1:";

export function buildDesktopHostUiSessionKey(hostId: string): string {
  return `${DESKTOP_HOST_UI_SESSION_KEY_PREFIX}${hostId.trim()}`;
}

function createHostScopedStorage(storage: Storage, scopedKey: string): Storage {
  const mapKey = (key: string) => (key === UI_SESSION_STORAGE_KEY ? scopedKey : key);
  return {
    get length() {
      return storage.length;
    },
    clear() {
      storage.clear();
    },
    getItem(key: string) {
      return storage.getItem(mapKey(key));
    },
    key(index: number) {
      return storage.key(index);
    },
    removeItem(key: string) {
      storage.removeItem(mapKey(key));
    },
    setItem(key: string, value: string) {
      storage.setItem(mapKey(key), value);
    },
  };
}

export function resolveDesktopLocalStorage(hasDesktopBridge: boolean): Storage | null {
  if (!hasDesktopBridge || typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function resolveDesktopSessionStorage(hasDesktopBridge: boolean): Storage | null {
  if (!hasDesktopBridge || typeof window === "undefined") {
    return null;
  }
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function clearDesktopHostUiState(
  hostId: string,
  desktopLocalStorage: Storage | null,
  fallbackSessionStorage?: Storage | null,
): void {
  const normalizedHostId = hostId.trim();
  if (!normalizedHostId) {
    return;
  }
  const scopedKey = buildDesktopHostUiSessionKey(normalizedHostId);
  if (desktopLocalStorage) {
    try {
      desktopLocalStorage.removeItem(scopedKey);
    } catch {
      // Ignore storage removal errors
    }
  }
  const sessionTarget =
    fallbackSessionStorage !== undefined
      ? fallbackSessionStorage
      : resolveDesktopSessionStorage(true);
  if (sessionTarget) {
    try {
      sessionTarget.removeItem(scopedKey);
    } catch {
      // Ignore storage removal errors
    }
  }
}

export function loadDesktopOrSessionUiState(
  desktopLocalStorage: Storage | null,
  hostId?: string | null,
  fallbackSessionStorage?: Storage | null,
): PersistedUiSessionState {
  const normalizedHostId = hostId?.trim() ?? "";
  if (!desktopLocalStorage) {
    if (normalizedHostId && fallbackSessionStorage) {
      return loadPersistedUiSession(
        createHostScopedStorage(
          fallbackSessionStorage,
          buildDesktopHostUiSessionKey(normalizedHostId),
        ),
      );
    }
    return loadPersistedUiSession();
  }
  if (!normalizedHostId) {
    return {};
  }
  const scopedKey = buildDesktopHostUiSessionKey(normalizedHostId);
  const sessionTarget =
    fallbackSessionStorage !== undefined
      ? fallbackSessionStorage
      : resolveDesktopSessionStorage(true);
  if (sessionTarget) {
    // A host-scoped sessionStorage entry is only written when localStorage.setItem fails;
    // prefer it over any stale localStorage entry even if localStorage.removeItem also failed.
    const fromSession = loadPersistedUiSession(createHostScopedStorage(sessionTarget, scopedKey));
    if (Object.keys(fromSession).length > 0) {
      return fromSession;
    }
  }
  return loadPersistedUiSession(createHostScopedStorage(desktopLocalStorage, scopedKey));
}

export function persistUiSessionWithFallback(
  state: PersistedUiSessionState,
  desktopLocalStorage: Storage | null,
  hostId?: string | null,
  fallbackSessionStorage?: Storage | null,
): boolean {
  const normalizedHostId = hostId?.trim() ?? "";
  const sessionTarget =
    fallbackSessionStorage !== undefined
      ? fallbackSessionStorage
      : desktopLocalStorage
        ? resolveDesktopSessionStorage(true)
        : null;
  if (!desktopLocalStorage) {
    if (normalizedHostId && sessionTarget) {
      savePersistedUiSession(
        state,
        createHostScopedStorage(sessionTarget, buildDesktopHostUiSessionKey(normalizedHostId)),
      );
      return false;
    }
    savePersistedUiSession(state);
    return false;
  }
  if (!normalizedHostId) {
    return false;
  }
  const scopedKey = buildDesktopHostUiSessionKey(normalizedHostId);
  const scopedLocal = createHostScopedStorage(desktopLocalStorage, scopedKey);
  let wroteLocal = false;
  const trackedStorage: Storage = {
    get length() {
      return scopedLocal.length;
    },
    clear() {
      scopedLocal.clear();
    },
    getItem(key: string) {
      return scopedLocal.getItem(key);
    },
    key(index: number) {
      return scopedLocal.key(index);
    },
    removeItem(key: string) {
      scopedLocal.removeItem(key);
    },
    setItem(key: string, value: string) {
      scopedLocal.setItem(key, value);
      wroteLocal = true;
    },
  };
  savePersistedUiSession(state, trackedStorage);
  if (wroteLocal) {
    if (sessionTarget) {
      try {
        sessionTarget.removeItem(scopedKey);
      } catch {
        // Ignore fallback cleanup errors
      }
    }
    return true;
  }
  // Remove any stale localStorage entry before falling back to host-scoped sessionStorage.
  try {
    desktopLocalStorage.removeItem(scopedKey);
  } catch {
    // Ignore removal errors; loadDesktopOrSessionUiState still prefers fallbackSessionStorage.
  }
  if (sessionTarget) {
    savePersistedUiSession(state, createHostScopedStorage(sessionTarget, scopedKey));
  } else {
    savePersistedUiSession(state);
  }
  return false;
}

export function mergeInitialUiSession(
  desktopModelPreferences: Pick<PersistedUiSessionState, "chatOptions" | "recentModels">,
  persistedUiSession: PersistedUiSessionState,
): PersistedUiSessionState {
  return {
    ...persistedUiSession,
    ...(desktopModelPreferences.chatOptions !== undefined
      ? { chatOptions: desktopModelPreferences.chatOptions }
      : {}),
    ...(desktopModelPreferences.recentModels !== undefined
      ? { recentModels: desktopModelPreferences.recentModels }
      : {}),
  };
}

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

export interface MediaPlaybackElementLike {
  readonly paused: boolean;
  readonly ended: boolean;
  readonly currentTime: number;
}

export function hasActiveOrPausedMediaElements(
  elements: Iterable<MediaPlaybackElementLike>,
): boolean {
  for (const media of elements) {
    if (media.ended) {
      continue;
    }
    if (!media.paused || (Number.isFinite(media.currentTime) && media.currentTime > 0)) {
      return true;
    }
  }
  return false;
}

export function shouldDisposeMediaOnDocumentHidden(input: {
  readonly isMobile: boolean;
  readonly hasActiveOrPausedMedia: boolean;
  readonly hasOpenPreview: boolean;
  readonly hasRevealedUntrustedMedia: boolean;
}): boolean {
  if (input.isMobile) {
    return true;
  }
  return !(input.hasActiveOrPausedMedia || input.hasOpenPreview || input.hasRevealedUntrustedMedia);
}

function hasActiveOrPausedDocumentMedia(): boolean {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
    return false;
  }
  return hasActiveOrPausedMediaElements(
    document.querySelectorAll("video, audio") as Iterable<HTMLMediaElement>,
  );
}

export function createVerificationHarnessTracker(maxEntries = MAX_VERIFICATION_CACHE_ENTRIES) {
  const verifiedRepos = new Set<string>();

  function keyOf(projectId: string, repoId: string): string {
    return `${projectId}\0${repoId}`;
  }

  function markVerified(projectId: string, repoId: string): void {
    const key = keyOf(projectId, repoId);
    if (verifiedRepos.has(key)) {
      verifiedRepos.delete(key);
    } else if (verifiedRepos.size >= maxEntries) {
      const oldestKey = verifiedRepos.keys().next().value;
      if (oldestKey !== undefined) {
        verifiedRepos.delete(oldestKey);
      }
    }
    verifiedRepos.add(key);
  }

  function hasCachedHarness(projectId: string, repoIds: readonly string[]): boolean {
    for (const repoId of repoIds) {
      if (verifiedRepos.has(keyOf(projectId, repoId))) {
        return true;
      }
    }
    return false;
  }

  async function checkProjectRepos(
    projectId: string,
    repoIds: readonly string[],
    requestVerification: (target: { readonly repoId: string }) => Promise<VerificationReply | null>,
    onVerified: () => void,
  ): Promise<boolean> {
    if (!projectId || repoIds.length === 0) {
      return false;
    }
    if (hasCachedHarness(projectId, repoIds)) {
      onVerified();
      return true;
    }
    let found = false;
    await Promise.all(
      repoIds.map(async (repoId) => {
        const reply = await requestVerification({ repoId });
        if (reply?.t === "verificationCatalog" && reply.catalog.hasHarness) {
          markVerified(projectId, repoId);
          if (!found) {
            found = true;
            onVerified();
          }
        }
      }),
    );
    return found;
  }

  return {
    hasCachedHarness,
    checkProjectRepos,
    clear: () => verifiedRepos.clear(),
  };
}

function arePersistedUiSnapshotsEqual(
  a: PersistedUiSessionState | null,
  b: PersistedUiSessionState,
): boolean {
  if (!a) return false;
  return (
    a.selectedProjectId === b.selectedProjectId &&
    a.selectedThreadId === b.selectedThreadId &&
    a.rightTab === b.rightTab &&
    a.selectedContextDoc === b.selectedContextDoc &&
    a.taskViewMode === b.taskViewMode &&
    a.taskShowCancelled === b.taskShowCancelled &&
    a.draftsByThread === b.draftsByThread &&
    a.chatOptions === b.chatOptions &&
    a.recentModels === b.recentModels &&
    a.goalDraftsByProject === b.goalDraftsByProject &&
    a.prDraftsByKey === b.prDraftsByKey &&
    a.archNewByProject === b.archNewByProject &&
    a.archEditByProject === b.archEditByProject &&
    a.entryDraftsByKey === b.entryDraftsByKey &&
    a.setupScriptDraftsByProject === b.setupScriptDraftsByProject &&
    a.modelDraftsByKey === b.modelDraftsByKey &&
    a.appliedConfigByKey === b.appliedConfigByKey
  );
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
}): string | null {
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

export function shouldAutoConnectMobileWs(
  mobileBridge: MobilePlatformBridge | null,
  initialBridgeWsUrl: string | undefined,
): boolean {
  if (mobileBridge === null) {
    return true;
  }
  return initialBridgeWsUrl !== undefined || typeof mobileBridge.getActiveWsUrl !== "function";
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

export function resolveRemoteScopeLanding(input: {
  readonly authContext: RemoteAuthContext;
  readonly hasSavedProject: boolean;
}): "inbox" | "chat" | "none" {
  if (input.authContext.mode !== "remote") {
    return "none";
  }
  if (input.authContext.scope === "supervisor") {
    return "inbox";
  }
  return input.hasSavedProject ? "none" : "chat";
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
  let wsClient: WorkspaceWsClient | null = null;
  const mobileBridge = getMobileBridge();
  const desktopHostsBridge = mobileBridge === null ? getDesktopHostsBridge() : null;
  const desktopRemoteBootPending = desktopHostsBridge !== null && hasDesktopRemoteBootParam();
  const desktopLocalStorage = resolveDesktopLocalStorage(desktopHostsBridge !== null);
  const desktopFallbackSessionStorage = resolveDesktopSessionStorage(desktopHostsBridge !== null);
  const initialDesktopHostId =
    desktopHostsBridge === null ? null : desktopRemoteBootPending ? null : "local";
  const [activeDesktopHostId, setActiveDesktopHostId] = createSignal<string | null>(
    initialDesktopHostId,
  );
  const desktopModelPreferences = loadDesktopModelPreferences();
  const persistedUiSession =
    desktopHostsBridge !== null && initialDesktopHostId === null
      ? {}
      : loadDesktopOrSessionUiState(
          desktopLocalStorage,
          initialDesktopHostId,
          desktopFallbackSessionStorage,
        );
  const initialSession = mergeInitialUiSession(desktopModelPreferences, persistedUiSession);
  const needsInitialDesktopModelSync =
    (desktopModelPreferences.chatOptions === undefined &&
      persistedUiSession.chatOptions !== undefined) ||
    (desktopModelPreferences.recentModels === undefined &&
      persistedUiSession.recentModels !== undefined);
  const [recentModels, setRecentModels] = createSignal<readonly ModelChoice[]>(
    initialSession.recentModels ?? [],
  );
  const modelHistory: ModelHistory = {
    get connected() {
      return wsClient?.status() === "connected";
    },
    get recent() {
      return recentModels();
    },
    load: (engine, id) => wsClient?.loadModels(engine, id) ?? Promise.resolve({}),
  };
  const commandCatalog: CommandCatalogSource = {
    get connected() {
      return wsClient?.status() === "connected";
    },
    load: (engine, id) => wsClient?.loadCommands(engine, id) ?? Promise.resolve({}),
  };

  const [draftsByThread, setDraftsByThread] = createSignal<Record<string, string>>(
    initialSession.draftsByThread ?? {},
  );
  const [goalDraftsByProject, setGoalDraftsByProject] = createSignal<
    Record<string, GoalDraftState>
  >(initialSession.goalDraftsByProject ?? {});
  const [archNewByProject, setArchNewByProject] = createSignal<
    Record<string, ArchNewSectionDraftState>
  >(initialSession.archNewByProject ?? {});
  const [archEditByProject, setArchEditByProject] = createSignal<
    Record<string, ArchEditSectionDraftState>
  >(initialSession.archEditByProject ?? {});
  const [entryDraftsByKey, setEntryDraftsByKey] = createSignal<
    Record<string, ContextEntryDraftState>
  >(initialSession.entryDraftsByKey ?? {});
  const [prDraftsByKey, setPrDraftsByKey] = createSignal<Record<string, PullRequestDraftState>>(
    initialSession.prDraftsByKey ?? {},
  );
  const [setupScriptDraftsByProject, setSetupScriptDraftsByProject] = createSignal<
    Record<string, string>
  >(initialSession.setupScriptDraftsByProject ?? {});
  const [modelDraftsByKey, setModelDraftsByKey] = createSignal<Record<string, EngineModelDraft>>(
    initialSession.modelDraftsByKey ?? {},
  );
  const [appliedConfigByKey, setAppliedConfigByKey] = createSignal<
    Record<string, AppliedEngineConfig>
  >(initialSession.appliedConfigByKey ?? {});
  const [rightTab, setRightTab] = createSignal<RightPaneTab>(
    initialSession.rightTab ?? "inspector",
  );
  const panels = createWorkspacePanels();
  const [reviewProposals, setReviewProposals] = createSignal(false);
  const openPanel = (tab: RightPaneTab, proposals = false) => {
    setReviewProposals(proposals);
    setRightTab(tab);
    panels.open("right");
  };
  const [selectedContextDoc, setSelectedContextDoc] = createSignal<SharedContextDocName>(
    initialSession.selectedContextDoc ?? "goal",
  );
  const [taskViewMode, setTaskViewMode] = createSignal<TaskBoardViewMode>(
    initialSession.taskViewMode ?? "list",
  );
  const [taskShowCancelled, setTaskShowCancelled] = createSignal<boolean>(
    initialSession.taskShowCancelled ?? false,
  );
  const [startWithRepository, setStartWithRepository] = createSignal(false);
  const [tourOpen, setTourOpen] = createSignal(false);
  const openTour = () => setTourOpen(true);
  const [usagePopoverAnchor, setUsagePopoverAnchor] = createSignal<HTMLElement | null>(null);
  const [openNewProjectTick, setOpenNewProjectTick] = createSignal(0);
  const [projectCreateReset, setProjectCreateReset] = createSignal<ProjectCreateResetSignal | null>(
    null,
  );
  const [creatingProject, setCreatingProject] = createSignal(false);
  const [projectCreateError, setProjectCreateError] = createSignal<string>();
  const [focusThreadId, setFocusThreadId] = createSignal<string>();
  const [pendingEntryCountsByKey, setPendingEntryCountsByKey] = createSignal<
    Record<string, number>
  >({});
  const [pendingSetupScriptCountsByProject, setPendingSetupScriptCountsByProject] = createSignal<
    Record<string, number>
  >({});
  const [savedSelection, setSavedSelection] = createSignal<{
    readonly selectedProjectId?: string;
    readonly selectedThreadId?: string;
  }>({
    ...(initialSession.selectedProjectId
      ? { selectedProjectId: initialSession.selectedProjectId }
      : {}),
    ...(initialSession.selectedThreadId
      ? { selectedThreadId: initialSession.selectedThreadId }
      : {}),
  });
  const [restoredSavedSelection, setRestoredSavedSelection] = createSignal(
    !initialSession.selectedProjectId,
  );
  const [hasPendingAttachments, setHasPendingAttachments] = createSignal(false);

  const [startingChat, setStartingChat] = createSignal(false);
  const [movingChat, setMovingChat] = createSignal(false);
  const [moveSource, setMoveSource] = createSignal<MovableChat>();
  const [moveError, setMoveError] = createSignal<string>();
  const [chatOptions, setChatOptions] = createSignal<Record<string, SwitchEngineInput>>(
    initialSession.chatOptions ?? {},
  );
  createEffect(
    on(
      [chatOptions, recentModels],
      ([options, recent]) =>
        saveDesktopModelPreferences({ chatOptions: options, recentModels: recent }),
      { defer: !needsInitialDesktopModelSync },
    ),
  );
  const [startingComparison, setStartingComparison] = createSignal(false);
  type PendingDraftSettlement =
    | {
        readonly kind: "chat";
        readonly selectionVersion: number;
        readonly projectId: string;
        readonly threadId: string;
        readonly submitted: string;
      }
    | {
        readonly kind: "move";
        readonly projectId: string;
        readonly threadId: string;
        readonly followAtVersion: number | null;
      }
    | {
        readonly kind: "comparison";
        readonly projectId: string;
        readonly sourceThreadId: string;
        readonly prompt: string;
        readonly draft: string | null;
        readonly onSettled: ((ok: boolean) => void) | undefined;
        readonly previous: ReadonlySet<string>;
      }
    | {
        readonly kind: "repository" | "library";
        readonly settle: (error?: string) => void;
      }
    | {
        readonly kind: "project";
        readonly projectId: string;
        readonly primaryThreadId: string;
        readonly submittedName: string;
        readonly submittedPath: string;
      }
    | {
        readonly kind: "goal";
        readonly projectId: string;
        readonly submitted: { readonly heading: string; readonly body: string };
      }
    | {
        readonly kind: "archNew";
        readonly projectId: string;
        readonly submitted: {
          readonly sectionId: string;
          readonly heading: string;
          readonly body: string;
        };
      }
    | {
        readonly kind: "archEdit";
        readonly projectId: string;
        readonly submitted: {
          readonly sectionId: string;
          readonly heading: string;
          readonly body: string;
        };
      }
    | {
        readonly kind: "contextEntry";
        readonly key: string;
        readonly submitted: ContextEntryDraftState;
      }
    | {
        readonly kind: "setupScript";
        readonly projectId: string;
        readonly submittedScript: string;
      }
    | {
        readonly kind: "pr";
        readonly key: string;
        readonly submitted: PullRequestDraftState;
      };
  const pendingDraftSettlements = new Map<string, PendingDraftSettlement>();
  let pushSettingsRequestSeq = 0;

  const store = createWorkspaceStore({
    resubscribe: () => {
      wsClient?.resubscribe();
    },
    requestBody: (mid) => {
      wsClient?.requestBody(mid);
    },
    onCommandSettled: (commandId, ok) => {
      const settlement = pendingDraftSettlements.get(commandId);
      if (!settlement) {
        return;
      }
      pendingDraftSettlements.delete(commandId);
      if (settlement.kind === "chat") {
        setStartingChat(false);
        if (!ok) return;
        const { projectId, threadId, submitted } = settlement;
        const key = chatDraftKey(projectId);
        batch(() => {
          setDraftsByThread((prev) => {
            if (prev[key] !== submitted) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
          if (
            store.state.composingChat &&
            settlement.selectionVersion === store.getSelectionVersion() &&
            store.state.projectId === projectId &&
            !store.state.selectedArenaId
          ) {
            store.selectProjectThread(projectId, threadId);
            setFocusThreadId(threadId);
          }
        });
        return;
      }
      if (settlement.kind === "move") {
        setMovingChat(false);
        if (!ok) {
          if (moveSource()) {
            setMoveError(store.state.lastError?.message ?? tr("Unable to move this chat."));
            if (store.state.lastError?.commandId === commandId) store.clearError();
          }
          return;
        }
        setMoveSource(undefined);
        if (settlement.followAtVersion === store.getSelectionVersion()) {
          panels.close();
          store.selectProjectThread(settlement.projectId, settlement.threadId);
        }
        return;
      }
      if (settlement.kind === "library") {
        const error = store.state.lastError;
        settlement.settle(ok ? undefined : (error?.message ?? tr("Could not update this item.")));
        if (!ok && error?.commandId === commandId) store.clearError();
        return;
      }
      if (settlement.kind === "repository") {
        settlement.settle(
          ok ? undefined : (store.state.lastError?.message ?? tr("Could not update repositories")),
        );
        if (
          !ok &&
          store.state.lastError?.commandId === commandId &&
          panels.right() &&
          rightTab() === "settings"
        ) {
          store.clearError();
        }
        return;
      }
      if (settlement.kind === "comparison") {
        setStartingComparison(false);
        settlement.onSettled?.(ok);
        const { sourceThreadId, projectId, prompt, previous, draft } = settlement;
        if (!ok) return;
        setDraftsByThread((prev) =>
          prev[sourceThreadId] === draft ? { ...prev, [sourceThreadId]: "" } : prev,
        );
        // Only navigate if we are still at the source and the server identified
        // exactly one new comparison. Never steal focus after project navigation.
        const created = Object.values(store.state.arenas).filter(
          (arena) =>
            !previous.has(arena.id) &&
            arena.projectId === projectId &&
            arena.sourceThreadId === sourceThreadId &&
            arena.prompt === prompt,
        );
        if (
          created.length === 1 &&
          created[0] &&
          store.state.projectId === projectId &&
          store.state.selectedThreadId === sourceThreadId &&
          !store.state.selectedArenaId
        ) {
          panels.close();
          store.selectArena(created[0].id);
        }
        return;
      }
      if (settlement.kind === "project") {
        setCreatingProject(false);
        if (!ok) {
          setProjectCreateError(
            store.state.lastError?.message ?? tr("Unable to create the project."),
          );
          if (store.state.lastError?.commandId === commandId) store.clearError();
        }
      }
      if (settlement.kind === "contextEntry") {
        setPendingEntryCountsByKey((prev) => {
          const cur = prev[settlement.key] ?? 0;
          if (cur <= 1) {
            if (!(settlement.key in prev)) {
              return prev;
            }
            const copy = { ...prev };
            delete copy[settlement.key];
            return copy;
          }
          return { ...prev, [settlement.key]: cur - 1 };
        });
      } else if (settlement.kind === "setupScript") {
        setPendingSetupScriptCountsByProject((prev) => {
          const cur = prev[settlement.projectId] ?? 0;
          if (cur <= 1) {
            if (!(settlement.projectId in prev)) {
              return prev;
            }
            const copy = { ...prev };
            delete copy[settlement.projectId];
            return copy;
          }
          return { ...prev, [settlement.projectId]: cur - 1 };
        });
      }
      if (!ok) {
        return;
      }
      if (settlement.kind === "project") {
        store.selectProjectThread(settlement.projectId, settlement.primaryThreadId);
        panels.close();
        setProjectCreateReset((prev) => ({
          tick: (prev?.tick ?? 0) + 1,
          submittedName: settlement.submittedName,
          submittedPath: settlement.submittedPath,
        }));
        setFocusThreadId(settlement.primaryThreadId);
      } else if (settlement.kind === "goal") {
        setGoalDraftsByProject((prev) => {
          if (!shouldClearGoalDraftOnAck(prev[settlement.projectId], settlement.submitted)) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[settlement.projectId];
          return copy;
        });
      } else if (settlement.kind === "archNew") {
        setArchNewByProject((prev) => {
          if (
            !shouldClearArchNewSectionDraftOnAck(prev[settlement.projectId], settlement.submitted)
          ) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[settlement.projectId];
          return copy;
        });
      } else if (settlement.kind === "archEdit") {
        setArchEditByProject((prev) => {
          if (
            !shouldClearArchEditSectionDraftOnAck(prev[settlement.projectId], settlement.submitted)
          ) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[settlement.projectId];
          return copy;
        });
      } else if (settlement.kind === "contextEntry") {
        setEntryDraftsByKey((prev) => {
          if (!shouldClearContextEntryDraftOnAck(prev[settlement.key], settlement.submitted)) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[settlement.key];
          return copy;
        });
      } else if (settlement.kind === "setupScript") {
        setSetupScriptDraftsByProject((prev) => {
          if (
            !shouldClearSetupScriptDraftOnAck(
              prev[settlement.projectId],
              settlement.submittedScript,
            )
          ) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[settlement.projectId];
          return copy;
        });
      } else if (settlement.kind === "pr") {
        setPrDraftsByKey((prev) => {
          if (!shouldClearPrDraftOnAck(prev[settlement.key], settlement.submitted)) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[settlement.key];
          return copy;
        });
      }
    },
  });

  const initialScope = initialSession.selectedProjectId || CHAT_SCOPE;
  if (!initialSession.selectedThreadId) {
    store.newChat(initialScope);
    setFocusThreadId(chatDraftKey(initialScope));
  } else store.selectProjectThread(initialScope, initialSession.selectedThreadId);

  const [mobileHostsOpen, setMobileHostsOpen] = createSignal(false);
  const [mobileHosts, setMobileHosts] = createSignal<readonly MobileHostSummary[]>([]);
  const [mobileActiveHostId, setMobileActiveHostId] = createSignal<string | null>(null);
  const [mobileActiveRouteLabel, setMobileActiveRouteLabel] = createSignal<string | null>(null);
  const [mobilePushSettings, setMobilePushSettings] = createSignal<MobilePushSettings | null>(null);
  const [mobileScanningQr, setMobileScanningQr] = createSignal(false);
  const [mobileScanError, setMobileScanError] = createSignal<string | null>(null);
  const [pendingDeepLink, setPendingDeepLink] = createSignal<MobileDeepLinkEvent | null>(null);
  const [previewTarget, setPreviewTarget] = createSignal<FilePreviewTarget | null>(null);
  const verificationHarnessTracker = createVerificationHarnessTracker();
  const requestedStaleBodyByThread = new Map<string, Set<string>>();
  let preparePersistedSessionForHostSwitch: (() => void) | null = null;
  const [desktopHostsSnapshot, setDesktopHostsSnapshot] = createSignal<DesktopHostsSnapshot | null>(
    null,
  );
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
    desktopHostsBridge && desktopHostsSnapshot()?.activeHostId !== "local" ? null : updateStatus();
  const [desktopHostsOpen, setDesktopHostsOpen] = createSignal(false);
  let appliedScopeLanding = false;
  let pendingHostWsReset = false;
  let disconnectedForMissingUrl = false;
  let switchedEndpointInCurrentTick = false;
  let lastSwitchedSnapshotSeq: number | null = null;
  let lastDesktopEndpointSignature: string | null = null;

  const initialBridgeWsUrl = (() => {
    const raw = mobileBridge?.getActiveWsUrl?.();
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
  })();
  const shouldAutoConnectWs =
    !desktopRemoteBootPending && shouldAutoConnectMobileWs(mobileBridge, initialBridgeWsUrl);
  if (!shouldAutoConnectWs) {
    pendingHostWsReset = true;
    disconnectedForMissingUrl = true;
  }

  wsClient = createWorkspaceWsClient({
    ...(initialDesktopHostId === "local" ? { desktopTokenHostId: "local" } : {}),
    store,
    ...(initialBridgeWsUrl ? { url: initialBridgeWsUrl } : {}),
    ...(mobileBridge?.createSocket ? { createSocket: mobileBridge.createSocket } : {}),
    initialProjectId: initialScope,
    autoConnect: shouldAutoConnectWs,
    requireFreshMobileSnapshot: mobileBridge !== null,
    excludeArchivedHistory: true,
  });

  const mediaRestoreListeners = new Set<() => void>();
  const mediaSession = createMediaSessionManager({
    getDeliveryMode: () => store.state.mediaDeliveryMode,
    getHostId: () => mobileActiveHostId() ?? desktopHostsSnapshot()?.activeHostId ?? "local",
    preferMp4: () => mobileBridge?.platform === "ios" || isIosWkWebView(),
    requestMediaTicket: (target) => {
      if (!wsClient) {
        return Promise.reject(new Error(tr("WebSocket client unavailable.")));
      }
      return wsClient.requestMediaTicket(target);
    },
    openMediaTransfer: (artifactId, openOptions) => {
      if (!wsClient) {
        return Promise.reject(new Error(tr("WebSocket client unavailable.")));
      }
      return wsClient.openMediaTransfer(artifactId, openOptions);
    },
    readMediaChunk: (transferId, offset, length) => {
      if (!wsClient) {
        return Promise.reject(new Error(tr("WebSocket client unavailable.")));
      }
      return wsClient.readMediaChunk(transferId, offset, length);
    },
    closeMediaTransfer: (transferId) => {
      wsClient?.closeMediaTransfer(transferId);
    },
    onConnectionRestored: (cb) => {
      mediaRestoreListeners.add(cb);
      return () => {
        mediaRestoreListeners.delete(cb);
      };
    },
  });
  const unregisterMediaLifecycle = registerMediaSessionLifecycle(mediaSession);
  const attachmentHttpTransport: AttachmentHttpTransport = {
    getConfig: () => wsClient?.getAttachmentHttpTarget() ?? null,
    markUnavailable: (endpointUrl) => {
      wsClient?.markAttachmentHttpUnavailable(endpointUrl);
    },
  };

  createEffect(() => {
    if (wsClient?.status() === "connected") {
      for (const listener of Array.from(mediaRestoreListeners)) {
        listener();
      }
    }
  });

  createEffect(() => {
    if (wsClient?.authState() === "remoteRevoked") {
      mediaSession.disposeAll();
    }
  });

  if (mobileBridge) {
    onMount(() => {
      const refreshPermission = () => {
        if (document.visibilityState === "visible" && mobileHostsOpen())
          syncPushSettingsForHost(mobileActiveHostId());
      };
      document.addEventListener("visibilitychange", refreshPermission);
      onCleanup(() => document.removeEventListener("visibilitychange", refreshPermission));
    });
    let receivedHostStateEvent = false;
    const syncPushSettingsForHost = (hostId: string | null) => {
      const reqSeq = ++pushSettingsRequestSeq;
      if (!hostId || hostId === DEMO_HOST_ID) {
        setMobilePushSettings(null);
        return;
      }
      Promise.resolve(mobileBridge.getPushSettings(hostId))
        .then((settings) => {
          if (reqSeq === pushSettingsRequestSeq && mobileActiveHostId() === hostId) {
            setMobilePushSettings(settings);
          }
        })
        .catch(() => {
          // Ignore unavailable push settings on non-native runtimes.
        });
    };

    Promise.all([
      Promise.resolve(mobileBridge.getHosts()),
      Promise.resolve(mobileBridge.getActiveHostId()),
      Promise.resolve(mobileBridge.getActiveRouteLabel()),
      Promise.resolve(mobileBridge.getActiveWsUrl?.() ?? null),
    ])
      .then(([hosts, activeHostId, activeRouteLabel, activeWsUrl]) => {
        if (receivedHostStateEvent) {
          return;
        }
        const hostPrefs = activeHostId ? loadMobileModelPreferences(activeHostId) : null;
        batch(() => {
          setMobileHosts(hosts);
          setMobileActiveHostId(activeHostId);
          setMobileActiveRouteLabel(activeRouteLabel);
          if (hostPrefs?.chatOptions) setChatOptions(hostPrefs.chatOptions);
          if (hostPrefs?.recentModels) setRecentModels(hostPrefs.recentModels);
        });
        if (!activeHostId && !activeWsUrl && mobileBridge.startDemoWorkspace)
          setMobileHostsOpen(true);
        syncPushSettingsForHost(activeHostId);
        if (wsClient) {
          if (activeWsUrl) {
            if (activeWsUrl !== wsClient.wsUrl || disconnectedForMissingUrl) {
              pendingHostWsReset = false;
              disconnectedForMissingUrl = false;
              wsClient.switchEndpoint({ url: activeWsUrl, resetSubscription: true });
            }
          } else if (typeof mobileBridge.getActiveWsUrl === "function") {
            pendingHostWsReset = true;
            disconnectedForMissingUrl = true;
            wsClient.disconnect();
          }
        }
      })
      .catch(() => {
        // Ignore bridge initialization errors in degraded environments.
      });

    const unsubHostState = mobileBridge.onHostStateChanged((snapshot) => {
      receivedHostStateEvent = true;
      const previousHostId = mobileActiveHostId();
      const hostChanged =
        snapshot.hostSwitched === true || snapshot.activeHostId !== previousHostId;
      const hostPrefs =
        hostChanged && snapshot.activeHostId && snapshot.activeHostId !== DEMO_HOST_ID
          ? loadMobileModelPreferences(snapshot.activeHostId)
          : null;
      batch(() => {
        setMobileHosts(snapshot.hosts);
        setMobileActiveHostId(snapshot.activeHostId);
        setMobileActiveRouteLabel(snapshot.activeRouteLabel);
        if (snapshot.pairingError !== undefined) {
          setMobileScanError(snapshot.pairingError);
        }
        if (hostChanged) {
          pushSettingsRequestSeq += 1;
          appliedScopeLanding = false;
          setChatOptions(hostPrefs?.chatOptions ?? {});
          setRecentModels(hostPrefs?.recentModels ?? []);
          setMobilePushSettings(null);
          setStartingChat(false);
          setMovingChat(false);
          setMoveSource(undefined);
          setMoveError(undefined);
          for (const [cmdId, settlement] of pendingDraftSettlements.entries()) {
            if (settlement.kind === "chat" || settlement.kind === "move") {
              pendingDraftSettlements.delete(cmdId);
            } else if (settlement.kind === "library") {
              settlement.settle(tr("Switched hosts before update completed."));
              pendingDraftSettlements.delete(cmdId);
            }
          }
          setUsagePopoverAnchor(null);
          store.resetForHostSwitch();
          mediaSession.disposeAll();
          releaseSharedShikiResources({ clearCache: true });
          verificationHarnessTracker.clear();
          requestedStaleBodyByThread.clear();
          setHasPendingAttachments(false);
          setDraftsByThread({});
          setGoalDraftsByProject({});
          setArchNewByProject({});
          setArchEditByProject({});
          setEntryDraftsByKey({});
          setPrDraftsByKey({});
          setSetupScriptDraftsByProject({});
          setModelDraftsByKey({});
          setAppliedConfigByKey({});
        }
      });
      if (hostChanged) {
        syncPushSettingsForHost(snapshot.activeHostId);
      }
      if (wsClient) {
        if (snapshot.activeWsUrl) {
          if (
            !(snapshot.biometricLocked === true && !hostChanged) &&
            (hostChanged ||
              pendingHostWsReset ||
              disconnectedForMissingUrl ||
              snapshot.activeWsUrl !== wsClient.wsUrl)
          ) {
            const resetSubscription = hostChanged || pendingHostWsReset;
            pendingHostWsReset = false;
            disconnectedForMissingUrl = false;
            wsClient.switchEndpoint({
              url: snapshot.activeWsUrl,
              ...(snapshot.activeHostId === DEMO_HOST_ID
                ? { initialProjectId: DEMO_PROJECT_ID }
                : {}),
              resetSubscription,
            });
            lastSwitchedSnapshotSeq = snapshot.snapshotSeq ?? null;
            switchedEndpointInCurrentTick = true;
            queueMicrotask(() => {
              switchedEndpointInCurrentTick = false;
            });
          }
        } else if (
          (snapshot.activeWsUrl === null || typeof mobileBridge.getActiveWsUrl === "function") &&
          (hostChanged || !disconnectedForMissingUrl)
        ) {
          if (hostChanged) {
            pendingHostWsReset = true;
          }
          disconnectedForMissingUrl = true;
          wsClient.disconnect();
        }
      }
    });

    createEffect(
      on([mobileActiveHostId, chatOptions, recentModels], ([hostId, options, recent]) => {
        if (hostId && hostId !== DEMO_HOST_ID) {
          saveMobileModelPreferences(hostId, { chatOptions: options, recentModels: recent });
        }
      }),
    );

    onCleanup(() => {
      unsubHostState();
    });
  }

  if (desktopHostsBridge) {
    let receivedDesktopHostEvent = false;

    const hydrateDesktopHostUiSession = (hostId: string): PersistedUiSessionState => {
      const restored = loadDesktopOrSessionUiState(
        desktopLocalStorage,
        hostId,
        desktopFallbackSessionStorage,
      );
      setDraftsByThread(restored.draftsByThread ?? {});
      setGoalDraftsByProject(restored.goalDraftsByProject ?? {});
      setArchNewByProject(restored.archNewByProject ?? {});
      setArchEditByProject(restored.archEditByProject ?? {});
      setEntryDraftsByKey(restored.entryDraftsByKey ?? {});
      setPrDraftsByKey(restored.prDraftsByKey ?? {});
      setSetupScriptDraftsByProject(restored.setupScriptDraftsByProject ?? {});
      setModelDraftsByKey(restored.modelDraftsByKey ?? {});
      setAppliedConfigByKey(restored.appliedConfigByKey ?? {});
      setRightTab(restored.rightTab ?? "inspector");
      setSelectedContextDoc(restored.selectedContextDoc ?? "goal");
      setTaskViewMode(restored.taskViewMode ?? "list");
      setTaskShowCancelled(restored.taskShowCancelled ?? false);
      setSavedSelection({
        ...(restored.selectedProjectId ? { selectedProjectId: restored.selectedProjectId } : {}),
        ...(restored.selectedThreadId ? { selectedThreadId: restored.selectedThreadId } : {}),
      });
      setRestoredSavedSelection(!restored.selectedProjectId);
      return restored;
    };

    const resetWorkspaceForDesktopHostSwitch = () => {
      appliedScopeLanding = false;
      setStartingChat(false);
      setMovingChat(false);
      setMoveSource(undefined);
      setMoveError(undefined);
      setHasPendingAttachments(false);
      for (const [cmdId, settlement] of pendingDraftSettlements.entries()) {
        if (settlement.kind === "chat" || settlement.kind === "move") {
          pendingDraftSettlements.delete(cmdId);
        } else if (settlement.kind === "library") {
          settlement.settle(tr("Switched hosts before update completed."));
          pendingDraftSettlements.delete(cmdId);
        }
      }
      setUsagePopoverAnchor(null);
      store.resetForHostSwitch();
      mediaSession.disposeAll();
      releaseSharedShikiResources({ clearCache: true });
      verificationHarnessTracker.clear();
      requestedStaleBodyByThread.clear();
      setDraftsByThread({});
      setGoalDraftsByProject({});
      setArchNewByProject({});
      setArchEditByProject({});
      setEntryDraftsByKey({});
      setPrDraftsByKey({});
      setSetupScriptDraftsByProject({});
      setModelDraftsByKey({});
      setAppliedConfigByKey({});
    };

    const applyDesktopHostsSnapshot = (snapshot: DesktopHostsSnapshot, isInitial: boolean) => {
      const previousHostId = activeDesktopHostId();
      const resolvedPendingRemoteHost = previousHostId === null;
      const hostChanged = previousHostId !== null && snapshot.activeHostId !== previousHostId;
      if (hostChanged) {
        preparePersistedSessionForHostSwitch?.();
      }
      const endpoint = snapshot.endpoint;
      const nextSignature = JSON.stringify([
        endpoint.hostId,
        endpoint.wsUrl,
        endpoint.pairingToken,
        endpoint.localToken,
        endpoint.trustedWsOrigins,
        endpoint.allowTailscaleWss,
      ]);

      const hydratedSession: PersistedUiSessionState | null = batch(() => {
        setDesktopHostsSnapshot(snapshot);
        if (hostChanged) {
          setActiveDesktopHostId(snapshot.activeHostId);
          resetWorkspaceForDesktopHostSwitch();
          return hydrateDesktopHostUiSession(snapshot.activeHostId);
        }
        if (resolvedPendingRemoteHost) {
          setActiveDesktopHostId(snapshot.activeHostId);
          return hydrateDesktopHostUiSession(snapshot.activeHostId);
        }
        return null;
      });

      if (!wsClient) {
        lastDesktopEndpointSignature = nextSignature;
        return;
      }

      if (endpoint.wsUrl) {
        const alreadyOnMatchingLocalBoot =
          isInitial &&
          !desktopRemoteBootPending &&
          !hostChanged &&
          endpoint.isLocal &&
          !disconnectedForMissingUrl &&
          endpoint.wsUrl === wsClient.wsUrl;
        if (
          !alreadyOnMatchingLocalBoot &&
          (hostChanged ||
            pendingHostWsReset ||
            disconnectedForMissingUrl ||
            nextSignature !== lastDesktopEndpointSignature)
        ) {
          const resetSubscription = hostChanged || pendingHostWsReset;
          pendingHostWsReset = false;
          disconnectedForMissingUrl = false;
          wsClient.switchEndpoint({
            url: endpoint.wsUrl,
            pairingToken: endpoint.pairingToken,
            localToken: endpoint.localToken,
            trustedWsOrigins: endpoint.trustedWsOrigins,
            allowTailscaleWss: endpoint.allowTailscaleWss,
            resetSubscription,
            ...(hydratedSession?.selectedProjectId
              ? { initialProjectId: hydratedSession.selectedProjectId }
              : {}),
          });
        }
      } else {
        if (hostChanged) {
          pendingHostWsReset = true;
        }
        disconnectedForMissingUrl = true;
        wsClient.disconnect();
      }
      lastDesktopEndpointSignature = nextSignature;
    };

    desktopHostsBridge
      .getHosts()
      .then((snapshot) => {
        if (!receivedDesktopHostEvent) {
          applyDesktopHostsSnapshot(snapshot, true);
        }
      })
      .catch(() => {
        // Ignore bridge initialization failures in degraded environments.
      });

    const unsubDesktopHosts = desktopHostsBridge.onHostsChanged((snapshot) => {
      receivedDesktopHostEvent = true;
      applyDesktopHostsSnapshot(snapshot, false);
    });
    const unsubOpenHostsManager = desktopHostsBridge.onOpenHostsManager(() => {
      setDesktopHostsOpen(true);
    });
    onCleanup(() => {
      unsubDesktopHosts();
      unsubOpenHostsManager();
    });
  }

  // Apply scope-based initial landing on first remote snapshot (Inbox-first for Supervisor, Chat-first for Full).
  createEffect(() => {
    const epoch = store.state.epoch;
    if (appliedScopeLanding || epoch === null) {
      return;
    }
    appliedScopeLanding = true;
    if (mobileActiveHostId() === DEMO_HOST_ID) {
      const lead = Object.values(store.state.threads).find((t) => t.role === "coordinator");
      if (lead) store.selectThread(lead.id);
      return;
    }
    const landing = resolveRemoteScopeLanding({
      authContext: store.state.authContext,
      hasSavedProject: Boolean(savedSelection().selectedProjectId),
    });
    if (landing === "inbox") {
      openPanel("inspector");
    } else if (landing === "chat") {
      store.newChat(CHAT_SCOPE);
    }
  });

  onCleanup(() => {
    unregisterMediaLifecycle();
    mediaSession.disposeAll();
    releaseSharedShikiResources({ clearCache: true });
    wsClient?.dispose();
  });

  // Release unsettled append-entry / setup-script pending locks on disconnect so reconnect
  // never wedges the UI; keep drafts intact so the user can decide whether to resend.
  createEffect(() => {
    const status = wsClient?.status();
    if (status === "disconnected" || status === "reconnecting" || status === "connecting") {
      for (const [cmdId, settlement] of pendingDraftSettlements.entries()) {
        if (settlement.kind === "repository") {
          settlement.settle(tr("Connection lost. Check repositories after reconnecting."));
          pendingDraftSettlements.delete(cmdId);
        }
        if (settlement.kind === "comparison") {
          setStartingComparison(false);
          settlement.onSettled?.(false);
          pendingDraftSettlements.delete(cmdId);
        }
        if (settlement.kind === "project") {
          setCreatingProject(false);
          setProjectCreateError(tr("Connection lost. Check the project list after reconnecting."));
          pendingDraftSettlements.delete(cmdId);
        }
        if (settlement.kind === "contextEntry" || settlement.kind === "setupScript") {
          pendingDraftSettlements.delete(cmdId);
        }
      }
      setPendingEntryCountsByKey({});
      setPendingSetupScriptCountsByProject({});
    }
  });

  const draftKey = () =>
    store.state.composingChat ? chatDraftKey(store.state.projectId) : store.state.selectedThreadId;
  const currentThreadDraft = () => {
    const tid = draftKey();
    return tid ? (draftsByThread()[tid] ?? "") : "";
  };

  const currentGoalDraft = () => {
    const pid = store.state.projectId;
    return pid ? goalDraftsByProject()[pid] : undefined;
  };

  const currentArchNewDraft = () => {
    const pid = store.state.projectId;
    return pid ? archNewByProject()[pid] : undefined;
  };

  const currentArchEditDraft = () => {
    const pid = store.state.projectId;
    return pid ? archEditByProject()[pid] : undefined;
  };

  const currentEntryDraftsByDoc = createMemo<
    Partial<Record<SharedContextEntryDocName, ContextEntryDraftState>>
  >(() => {
    const pid = store.state.projectId;
    if (!pid) {
      return {};
    }
    const map = entryDraftsByKey();
    const decisions = map[buildContextEntryDraftKey(pid, "decisions")];
    const discoveries = map[buildContextEntryDraftKey(pid, "discoveries")];
    return {
      ...(decisions ? { decisions } : {}),
      ...(discoveries ? { discoveries } : {}),
    };
  });

  const currentSetupScriptDraft = () => {
    const pid = store.state.projectId;
    return pid ? setupScriptDraftsByProject()[pid] : undefined;
  };

  const currentPendingEntryDocs = createMemo<Partial<Record<SharedContextEntryDocName, boolean>>>(
    () => {
      const pid = store.state.projectId;
      if (!pid) {
        return {};
      }
      const counts = pendingEntryCountsByKey();
      return {
        decisions: (counts[buildContextEntryDraftKey(pid, "decisions")] ?? 0) > 0,
        discoveries: (counts[buildContextEntryDraftKey(pid, "discoveries")] ?? 0) > 0,
      };
    },
  );

  const isSavingCurrentSetupScript = () => {
    const pid = store.state.projectId;
    return pid ? (pendingSetupScriptCountsByProject()[pid] ?? 0) > 0 : false;
  };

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
    const entries = currentEntryDraftsByDoc();
    return (
      isContextEntryDraftDirty(entries.decisions) || isContextEntryDraftDirty(entries.discoveries)
    );
  });

  const handleGoalDraftChange = (projectId: string, next: GoalDraftState | null) => {
    if (!projectId) {
      return;
    }
    setGoalDraftsByProject((prev) => {
      if (next === null) {
        if (!(projectId in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[projectId];
        return copy;
      }
      return { ...prev, [projectId]: next };
    });
  };

  const handleArchNewDraftChange = (projectId: string, next: ArchNewSectionDraftState | null) => {
    if (!projectId) {
      return;
    }
    setArchNewByProject((prev) => {
      if (next === null) {
        if (!(projectId in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[projectId];
        return copy;
      }
      return { ...prev, [projectId]: next };
    });
  };

  const handleArchEditDraftChange = (projectId: string, next: ArchEditSectionDraftState | null) => {
    if (!projectId) {
      return;
    }
    setArchEditByProject((prev) => {
      if (next === null) {
        if (!(projectId in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[projectId];
        return copy;
      }
      return { ...prev, [projectId]: next };
    });
  };

  const handleEntryDraftChange = (
    projectId: string,
    docName: SharedContextEntryDocName,
    next: ContextEntryDraftState | null,
  ) => {
    if (!projectId) {
      return;
    }
    const key = buildContextEntryDraftKey(projectId, docName);
    setEntryDraftsByKey((prev) => {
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
  };

  const handleSetupScriptDraftChange = (projectId: string, next: string | null) => {
    if (!projectId) {
      return;
    }
    setSetupScriptDraftsByProject((prev) => {
      if (next === null) {
        if (!(projectId in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[projectId];
        return copy;
      }
      return { ...prev, [projectId]: next };
    });
  };

  const handlePrDraftChange = (key: string, next: PullRequestDraftState | null) => {
    if (!key) {
      return;
    }
    setPrDraftsByKey((prev) => {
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
  };

  const handleDraftChange = (value: string) => {
    const tid = draftKey();
    if (!tid) {
      return;
    }
    setDraftsByThread((prev) => ({
      ...prev,
      [tid]: value,
    }));
  };

  // Restore saved project/thread selection once after the first server snapshot arrives
  createEffect(() => {
    if (mobileActiveHostId() === DEMO_HOST_ID || restoredSavedSelection()) {
      return;
    }
    const targetSelection = savedSelection();
    const savedProjectId = targetSelection.selectedProjectId;
    if (!savedProjectId) {
      setRestoredSavedSelection(true);
      return;
    }
    const projects = store.state.projects;
    if (store.state.epoch === null) {
      return;
    }
    setRestoredSavedSelection(true);
    const savedThreadId = targetSelection.selectedThreadId;
    const moved = savedThreadId ? store.state.threadSummaries[savedThreadId] : undefined;
    if (moved?.role === "chat" && moved.projectId !== savedProjectId) {
      store.selectProjectThread(moved.projectId, moved.id);
      return;
    }
    if (savedProjectId !== CHAT_SCOPE && !(savedProjectId in projects)) {
      store.newChat();
      return;
    }
    const hasSavedThread =
      savedThreadId !== undefined &&
      (store.state.threads[savedThreadId]?.projectId === savedProjectId ||
        store.state.threadSummaries[savedThreadId]?.projectId === savedProjectId);
    if (savedProjectId === store.state.projectId) {
      if (hasSavedThread && savedThreadId && store.state.selectedThreadId !== savedThreadId) {
        store.selectThread(savedThreadId);
      }
      return;
    }
    if (hasSavedThread && savedThreadId) {
      store.selectProjectThread(savedProjectId, savedThreadId);
    } else {
      store.selectProject(savedProjectId);
    }
  });

  // Persist active UI location and unsaved drafts across reloads (and across hidden Electron
  // BrowserWindow unloads via host-scoped localStorage on Desktop).
  // Debounce bursty typing/tab updates (300ms via AbortSignal.timeout) while flushing synchronously on unload/hide.
  const [desktopDraftsPersisted, setDesktopDraftsPersisted] = createSignal(
    desktopLocalStorage !== null,
  );
  let pendingPersistEntry: {
    readonly hostId: string | null;
    readonly state: PersistedUiSessionState;
  } | null = null;
  let lastSavedPersistHostId: string | null = null;
  let lastSavedPersistState: PersistedUiSessionState | null = null;
  let persistDebounceController: AbortController | null = null;
  const cancelPendingPersistTimer = () => {
    if (persistDebounceController !== null) {
      persistDebounceController.abort();
      persistDebounceController = null;
    }
  };
  const writePersistedUiSession = (hostId: string | null, toSave: PersistedUiSessionState) => {
    if (
      lastSavedPersistHostId === hostId &&
      arePersistedUiSnapshotsEqual(lastSavedPersistState, toSave)
    ) {
      return;
    }
    lastSavedPersistHostId = hostId;
    lastSavedPersistState = toSave;
    const persistedDurably = persistUiSessionWithFallback(
      toSave,
      desktopLocalStorage,
      hostId,
      desktopFallbackSessionStorage,
    );
    if (desktopLocalStorage !== null) {
      setDesktopDraftsPersisted(persistedDurably);
    }
  };
  const flushPersistedUiSession = () => {
    cancelPendingPersistTimer();
    if (pendingPersistEntry !== null) {
      const entry = pendingPersistEntry;
      pendingPersistEntry = null;
      writePersistedUiSession(entry.hostId, entry.state);
    }
  };
  preparePersistedSessionForHostSwitch = () => {
    flushPersistedUiSession();
    lastSavedPersistHostId = null;
    lastSavedPersistState = null;
  };
  if (typeof window !== "undefined") {
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.hidden) {
        flushPersistedUiSession();
        releaseSharedShikiResources({ clearCache: true });
        if (
          shouldDisposeMediaOnDocumentHidden({
            isMobile: isMobileShell(),
            hasActiveOrPausedMedia: hasActiveOrPausedDocumentMedia(),
            hasOpenPreview: previewTarget() !== null,
            hasRevealedUntrustedMedia: mediaSession.hasRevealedArtifacts(),
          })
        ) {
          mediaSession.disposeAll();
        }
      }
    };
    window.addEventListener("pagehide", flushPersistedUiSession);
    window.addEventListener("beforeunload", flushPersistedUiSession);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    onCleanup(() => {
      window.removeEventListener("pagehide", flushPersistedUiSession);
      window.removeEventListener("beforeunload", flushPersistedUiSession);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      flushPersistedUiSession();
    });
  } else {
    onCleanup(flushPersistedUiSession);
  }

  createEffect(() => {
    if (mobileActiveHostId() === DEMO_HOST_ID) return;
    const desktopHostId = desktopHostsBridge !== null ? activeDesktopHostId() : null;
    if (desktopHostsBridge !== null && desktopHostId === null) {
      return;
    }
    const restored = restoredSavedSelection();
    const targetSelection = savedSelection();
    const pid =
      store.state.projectId || (restored ? "" : (targetSelection.selectedProjectId ?? ""));
    const tid =
      store.state.selectedThreadId ??
      (restored ? null : (targetSelection.selectedThreadId ?? null));
    const omitGlobalDesktopModelPrefs =
      desktopHostsBridge !== null &&
      typeof window !== "undefined" &&
      window.location?.protocol === "file:";
    const snapshot: PersistedUiSessionState = {
      ...(pid ? { selectedProjectId: pid } : {}),
      ...(tid ? { selectedThreadId: tid } : {}),
      rightTab: rightTab(),
      selectedContextDoc: selectedContextDoc(),
      taskViewMode: taskViewMode(),
      taskShowCancelled: taskShowCancelled(),
      draftsByThread: draftsByThread(),
      ...(!omitGlobalDesktopModelPrefs
        ? {
            chatOptions: chatOptions(),
            recentModels: recentModels(),
          }
        : {}),
      goalDraftsByProject: goalDraftsByProject(),
      prDraftsByKey: prDraftsByKey(),
      archNewByProject: archNewByProject(),
      archEditByProject: archEditByProject(),
      entryDraftsByKey: entryDraftsByKey(),
      setupScriptDraftsByProject: setupScriptDraftsByProject(),
      modelDraftsByKey: modelDraftsByKey(),
      appliedConfigByKey: appliedConfigByKey(),
    };
    if (typeof requestAnimationFrame !== "function" || typeof AbortSignal.timeout !== "function") {
      writePersistedUiSession(desktopHostId, snapshot);
      return;
    }
    pendingPersistEntry = { hostId: desktopHostId, state: snapshot };
    cancelPendingPersistTimer();
    const controller = new AbortController();
    persistDebounceController = controller;
    AbortSignal.timeout(300).addEventListener(
      "abort",
      () => {
        if (persistDebounceController === controller) {
          persistDebounceController = null;
          flushPersistedUiSession();
        }
      },
      { once: true, signal: controller.signal },
    );
  });

  const selectedArena = createMemo(() => {
    const aid = store.state.selectedArenaId;
    return aid ? store.state.arenas[aid] : undefined;
  });

  const selectedArenaLiveKey = createMemo(() => {
    const arena = selectedArena();
    const projectId = store.state.projectId;
    if (!arena || arena.projectId !== projectId) return "";
    return arena.workerThreadIds.join(",");
  });

  // One path drives both user selection and same-tab restoration. The socket
  // already subscribes on open and reconnect, so only react to a changed target.
  createEffect(
    on(
      [
        restoredSavedSelection,
        () => store.state.projectId,
        () => store.state.selectedThreadId,
        selectedArenaLiveKey,
      ],
      ([restored, projectId, threadId]) => {
        if (!restored || !projectId) return;
        const live: string[] = [];
        if (threadId) live.push(threadId);
        const arena = selectedArena();
        if (arena && arena.projectId === projectId) {
          for (const wid of arena.workerThreadIds) {
            if (wid !== threadId) live.push(wid);
          }
        }
        wsClient?.setSubscription(projectId, live);
      },
    ),
  );

  const projectsList = createMemo(() =>
    Object.values(store.state.projects).sort((a, b) => a.createdAt - b.createdAt),
  );

  const activeProject = createMemo(() => {
    const pid = store.state.projectId;
    return pid ? store.state.projects[pid] : undefined;
  });

  createEffect(() => {
    if (
      store.state.projectId === CHAT_SCOPE &&
      !["inspector", "settings", "remote"].includes(rightTab())
    )
      setRightTab("inspector");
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
        if (prev && next !== prev) {
          releaseSharedShikiResources({ clearCache: true });
        }
      },
      { defer: true },
    ),
  );

  // Hydrate archived thread history on demand whenever a selected thread or any archived worker
  // inside the active Arena comparison view was omitted from a compact snapshot.
  createEffect(() => {
    const connected = wsClient?.status() === "connected";
    if (!connected) return;
    const threadId = store.state.selectedThreadId;
    if (threadId && store.state.omittedHistoryThreads[threadId]) {
      wsClient?.requestThreadHistory(threadId);
    }
    const arena = selectedArena();
    if (arena) {
      for (const wid of arena.workerThreadIds) {
        if (store.state.omittedHistoryThreads[wid]) {
          wsClient?.requestThreadHistory(wid);
        }
      }
    }
  });

  // Flush deferred requestBody fetches for any completed background-thread messages whose
  // streamed length differed once the user selects that thread or views an Arena containing it.
  createEffect(() => {
    const connected = wsClient?.status() === "connected";
    if (!connected) {
      requestedStaleBodyByThread.clear();
      return;
    }
    const activeThreads: string[] = [];
    const selectedTid = store.state.selectedThreadId;
    if (selectedTid) activeThreads.push(selectedTid);
    const arena = selectedArena();
    if (arena) {
      for (const wid of arena.workerThreadIds) {
        if (wid !== selectedTid) activeThreads.push(wid);
      }
    }
    const activeSet = new Set(activeThreads);
    for (const tid of requestedStaleBodyByThread.keys()) {
      if (!activeSet.has(tid)) {
        requestedStaleBodyByThread.delete(tid);
      }
    }
    for (const tid of activeThreads) {
      const stale = store.state.staleBodyMessagesByThread[tid];
      if (!stale || stale.length === 0) {
        requestedStaleBodyByThread.delete(tid);
        continue;
      }
      let requested = requestedStaleBodyByThread.get(tid);
      if (requested) {
        for (const mid of requested) {
          if (!stale.includes(mid)) {
            requested.delete(mid);
          }
        }
      }
      for (const mid of stale) {
        if (requested?.has(mid)) continue;
        if (wsClient?.requestBody(mid)) {
          if (!requested) {
            requested = new Set<string>();
            requestedStaleBodyByThread.set(tid, requested);
          }
          requested.add(mid);
        }
      }
    }
  });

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

  const projectFolders = createMemo<readonly ProjectRepository[]>(() => {
    const pid = store.state.projectId;
    if (!pid || pid === CHAT_SCOPE) return EMPTY_REPOSITORIES;
    const matched: ProjectRepository[] = [];
    for (const id in store.state.repositories) {
      if (!Object.hasOwn(store.state.repositories, id)) continue;
      const repo = store.state.repositories[id];
      if (repo && repo.projectId === pid) matched.push(repo);
    }
    if (matched.length === 0) return EMPTY_REPOSITORIES;
    if (matched.length > 1) {
      matched.sort(
        (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.rootPath.localeCompare(b.rootPath),
      );
    }
    return matched;
  });
  const repositories = createMemo(() => projectFolders().filter((repo) => repo.kind !== "folder"));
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
    const dirty = shouldReportDesktopUnsavedDrafts({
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

  const selectedDiff = createMemo(() => {
    const tid = reviewThread()?.id;
    return tid ? store.state.diffs[tid] : undefined;
  });

  const selectedDiffLoading = createMemo(() => {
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
  onCleanup(() => store.setTrackRunningTurns(false));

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

  const activity = createMemo(() =>
    projectActivity({
      projectId: store.state.projectId,
      threads: projectThreads(),
      threadSummaries: store.state.threadSummaries,
      tasks: projectTasks(),
      arenas: projectArenas(),
      permissions: allPermissions(),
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

  const isConnected = () => wsClient?.status() === "connected";
  const [verifiedProject, setVerifiedProject] = createSignal<string>();
  const verificationKey = createMemo(() => {
    const pid = store.state.projectId;
    if (!pid) return "";
    const repoIds = repositories()
      .map((r) => r.id)
      .join(",");
    return repoIds ? `${pid}\0${repoIds}` : "";
  });
  createEffect(() => {
    const key = verificationKey();
    const connected = isConnected();
    if (!key) {
      setVerifiedProject(undefined);
      return;
    }
    const sepIndex = key.indexOf("\0");
    const pid = sepIndex >= 0 ? key.slice(0, sepIndex) : "";
    const repoIds = sepIndex >= 0 ? key.slice(sepIndex + 1).split(",") : [];
    if (!pid || repoIds.length === 0) {
      setVerifiedProject(undefined);
      return;
    }
    if (verificationHarnessTracker.hasCachedHarness(pid, repoIds)) {
      setVerifiedProject(pid);
      return;
    }
    if (!connected) {
      if (verifiedProject() !== pid) {
        setVerifiedProject(undefined);
      }
      return;
    }
    setVerifiedProject(undefined);
    let disposed = false;
    onCleanup(() => {
      disposed = true;
    });
    void verificationHarnessTracker.checkProjectRepos(
      pid,
      repoIds,
      (target) => wsClient.requestVerification(target),
      () => {
        if (!disposed && store.state.projectId === pid) {
          setVerifiedProject(pid);
        }
      },
    );
  });
  const isWorkspaceCurrent = () => isConnected() && (wsClient?.isMobileWorkspaceCurrent() ?? false);
  const mobileSyncNotice = () =>
    mobileBridge !== null && !isWorkspaceCurrent()
      ? {
          transportConnected: isConnected(),
          lastConfirmedAt: wsClient?.mobileLastConfirmedAt() ?? null,
        }
      : undefined;

  const reconnectWorkspace = () => {
    if (!disconnectedForMissingUrl) wsClient?.reconnectNow();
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
    return !status || canDaemonAcceptNewTurns(status.phase);
  });
  const composerBlockedReason = createMemo(() =>
    resolveComposerBlockedReason({
      canSendPrompt: store.isCommandAllowed("SendPrompt"),
      daemonAcceptsTurns: daemonAcceptsTurns(),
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
  const canPreviewFile = createMemo(() => {
    const ctx = store.state.authContext;
    return (
      !!store.state.projectId &&
      store.state.projectId !== CHAT_SCOPE &&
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

  const handleDeleteSubscription = (subscriptionId: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.deleteSubscription({ projectId, subscriptionId });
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

  const handleNewChat = (projectId: string = CHAT_SCOPE) => {
    panels.close();
    store.newChat(projectId);
    setFocusThreadId(chatDraftKey(projectId));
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
    if (movingChat() || !store.isCommandAllowed("MoveChat")) return;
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
    panels.close();
    store.selectProject(projectId);
  };

  const handleSelectThread = (threadId: string) => {
    panels.closeOverlay();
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
    if (wsClient?.sendPrompt({ projectId: repo.projectId, threadId: coordinator.id, text }).sent)
      handleSelectThread(coordinator.id);
  };

  const handleSelectProjectThread = (projectId: string, threadId: string) => {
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
    const unsubReconnect = mobileBridge.onReconnectRequested?.((sourceSnapshotSeq) => {
      if (
        !disconnectedForMissingUrl &&
        !switchedEndpointInCurrentTick &&
        (sourceSnapshotSeq === undefined || sourceSnapshotSeq !== lastSwitchedSnapshotSeq)
      ) {
        wsClient?.reconnectNow();
      }
    });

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
      unsubReconnect?.();
    });
  }

  const handleSelectArena = (arenaId: string) => {
    panels.close();
    store.selectArena(arenaId);
  };

  const preparePreview = (threadId: string) => {
    const current = draftsByThread()[threadId] ?? "";
    const request =
      "Please prepare a preview of the actual changes in this workspace using the project’s existing build, a self-contained preview.html, or a preview.png screenshot. Explain anything you couldn’t verify. Ask before installing dependencies or starting a server.";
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
      store.selectThread(created.threadId);
      setFocusThreadId(created.threadId);
    }
  };

  const composerId = createMemo(() => composerThread()?.id);
  const uploadThreadId = createMemo(() => {
    const thread = composerId();
    return store.state.composingChat && thread ? ulid() : thread;
  });
  const handleSendPrompt = (
    text: string,
    attachments?: readonly import("@anyprojects/contracts").PromptAttachment[],
  ) => {
    const projectId = store.state.projectId;
    if (store.state.composingChat) {
      const thread = composerThread();
      if (!thread || (!text.trim() && !attachments?.length) || startingChat()) return false;
      const threadId = uploadThreadId() ?? ulid();
      const result = wsClient?.sendChatCommand({
        type: "StartChat",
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
    return (
      wsClient?.sendPrompt({ projectId, threadId, text, ...(attachments ? { attachments } : {}) })
        .sent ?? false
    );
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
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.resolvePermission({ projectId, permissionId, decision });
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

  const handleRequestDiff = () => {
    const threadId = reviewThread()?.id;
    if (!threadId || !reviewRepository()) {
      return;
    }
    wsClient?.requestDiff(threadId);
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
    wsClient?.forkThread({
      projectId,
      sourceThreadId,
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
    });
  };

  const handleStartArena = (input: ArenaSlashSubmitInput, onSettled?: (ok: boolean) => void) => {
    const projectId = store.state.projectId;
    const sourceThreadId = store.state.selectedThreadId ?? coordinatorThread()?.id;
    if (!projectId || !sourceThreadId || startingComparison()) {
      onSettled?.(false);
      return;
    }
    const promptChars = Array.from(input.prompt);
    const shortTitle =
      promptChars.length > 48 ? `${promptChars.slice(0, 48).join("").trim()}…` : input.prompt;
    const prompt = input.requestPreview
      ? `${input.prompt}\n\nFor web changes, leave a preview of the actual result in the existing static build output, a standalone preview.html or a preview.png screenshot. Summarize checks and anything unverified. Ask before installing dependencies or starting a server.`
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

  const handleUpdateProjectSettings = (input: ProjectSettingsUpdateInput) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    if (input.targetProjectId !== undefined && input.targetProjectId !== projectId) {
      return;
    }
    const res = wsClient?.updateProjectSettings({
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
      projectId,
      ...(input.autoFailoverEnabled !== undefined
        ? { autoFailoverEnabled: input.autoFailoverEnabled }
        : {}),
      ...(input.worktreeSetupScript !== undefined
        ? { worktreeSetupScript: input.worktreeSetupScript }
        : {}),
      ...(input.routingPreset !== undefined ? { routingPreset: input.routingPreset } : {}),
      ...(input.requireIndependentReview !== undefined
        ? { requireIndependentReview: input.requireIndependentReview }
        : {}),
      ...(input.slotProfileOverrides !== undefined
        ? { slotProfileOverrides: input.slotProfileOverrides }
        : {}),
      ...(input.autoRepairEnabled !== undefined
        ? { autoRepairEnabled: input.autoRepairEnabled }
        : {}),
      ...(input.maxRepairAttempts !== undefined
        ? { maxRepairAttempts: input.maxRepairAttempts }
        : {}),
    });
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
      const current = rightTab();
      openPanel(
        current === "tasks" || current === "diff" || current === "context" || current === "verify"
          ? current
          : "tasks",
      );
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

  const handleMobileUpdatePushSettings: MobileHostsSheetProps["onUpdatePushSettings"] = (
    hostId,
    patch,
  ) => {
    if (!mobileBridge) {
      return;
    }
    const previous = mobilePushSettings();
    const optimistic: MobilePushSettings = {
      enabled: patch.enabled ?? previous?.enabled ?? true,
      permissions: previous?.permissions ?? true,
      taskCompleted: previous?.taskCompleted ?? true,
      errors: previous?.errors ?? true,
      ...(patch.privacyMode !== undefined
        ? { privacyMode: patch.privacyMode }
        : previous?.privacyMode !== undefined
          ? { privacyMode: previous.privacyMode }
          : {}),
      ...(patch.filter !== undefined
        ? { filter: patch.filter }
        : previous?.filter !== undefined
          ? { filter: previous.filter }
          : {}),
      ...(previous?.quietHoursEnabled !== undefined
        ? { quietHoursEnabled: previous.quietHoursEnabled }
        : {}),
      ...(previous?.quietHoursStart !== undefined
        ? { quietHoursStart: previous.quietHoursStart }
        : {}),
      ...(previous?.quietHoursEnd !== undefined ? { quietHoursEnd: previous.quietHoursEnd } : {}),
    };
    setMobilePushSettings(optimistic);
    pushSettingsRequestSeq += 1;
    const updateSeq = pushSettingsRequestSeq;
    Promise.resolve(mobileBridge.updatePushSettings(hostId, patch))
      .then((updated) => {
        if (updateSeq === pushSettingsRequestSeq && mobileActiveHostId() === hostId && updated) {
          setMobilePushSettings(updated);
        }
      })
      .catch(() => {
        if (updateSeq === pushSettingsRequestSeq && mobileActiveHostId() === hostId) {
          setMobilePushSettings(previous);
        }
      });
  };

  const workspace = () => (
    <AttachmentHttpContext.Provider value={attachmentHttpTransport}>
      <MediaUiContext.Provider
        value={{
          mediaArtifacts: () => store.state.mediaArtifacts,
          mediaDeliveryMode: () => store.state.mediaDeliveryMode,
          mediaSession,
        }}
      >
        <div
          data-pending-failover-ids={projectPendingFailoverIds()}
          class="ap-root flex w-full flex-col overflow-hidden text-zinc-100"
        >
          <Show when={textOnlyPreview()}>
            <div role="alert" class="shrink-0 bg-amber-950 px-4 py-2 text-sm text-amber-100">
              {tr(
                "Text-only preview mode. The renderer sandbox is disabled. HTML and media previews are blocked.",
              )}
            </div>
          </Show>
          <Show when={canPreviewFile() && previewTarget()} keyed>
            {(target) => (
              <SharedFilePreview
                target={target}
                projectId={store.state.projectId}
                status={isWorkspaceCurrent() ? "ready" : isConnected() ? "syncing" : "offline"}
                onOpen={(action) => wsClient.requestFilePreview(action)}
                onClose={closePreview}
              />
            )}
          </Show>
          <Show when={tourOpen()}>
            <Tour
              onClose={() => setTourOpen(false)}
              onCreate={
                store.isCommandAllowed("CreateProject") ? () => requestNewProject(false) : undefined
              }
            />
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
            <LeftSidebar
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
                const result = wsClient?.sendChatCommand(command);
                if (!result?.sent) {
                  settle(tr("Unable to send. Check your connection and try again."));
                  return;
                }
                pendingDraftSettlements.set(result.commandId, { kind: "library", settle });
              }}
              movingChat={movingChat()}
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
                if (desktopHostsSnapshot()?.endpoint.isLocal === false) {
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
              inert={panels.overlay()}
              aria-label={
                selectedArena()
                  ? tr("Arena Split Comparison")
                  : activeProject()
                    ? tr("Project chat")
                    : tr("Chat")
              }
              data-thread-id={selectedThread()?.id}
              data-arena-view={selectedArena()?.id}
              data-arena-status={selectedArena()?.status}
            >
              <WorkspaceHeader
                hasFormalVerification={
                  !!verifiedProject() && verifiedProject() === store.state.projectId
                }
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
                arenaTitle={selectedArena()?.title}
                tab={rightTab()}
                attention={activity().attention}
                connected={isConnected()}
                unsavedContext={hasUnsavedContextDraft()}
                unsavedPr={hasUnsavedPrDraft()}
                conflicts={selectedConflicts().length > 0}
                onOpenPanel={openPanel}
                onSelectThread={handleSelectThread}
              />
              <Show
                when={selectedArena()}
                fallback={
                  <ChatTimeline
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
                    showApprovalNotice={(!mobileBridge || isWorkspaceCurrent()) && !panels.right()}
                    onReconnect={reconnectWorkspace}
                    projectCount={projectsList().length}
                    worktreePath={selectedWorktree()?.worktreePath}
                    subscriptionsById={store.state.subscriptions}
                    canResolvePermissions={store.isCommandAllowed("ResolvePermission")}
                    onResolvePermission={handleResolvePermission}
                    onApproveAndEnableAutoWorktree={approveAndUpgrade("auto_worktree")}
                    onApproveAndEnableAutoTrusted={approveAndUpgrade("auto_trusted")}
                    worktreeBranch={selectedWorktree()?.branchName ?? undefined}
                    thread={composerThread()}
                    newChat={store.state.composingChat}
                    startingChat={startingChat()}
                    projectName={activeProject()?.name}
                    threads={store.state.threads}
                    activeTurn={activeTurn()}
                    itemIds={activeTimelineIds()}
                    items={store.state.items}
                    timelineVersion={store.timelineVersion()}
                    historyLoading={activeHistoryLoading()}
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
                    onSendPrompt={handleSendPrompt}
                    transfer={wsClient?.transferAttachment}
                    uploadThreadId={uploadThreadId()}
                    onPendingAttachmentsChange={setHasPendingAttachments}
                    onBtwRequested={handleBtwRequested}
                    onForkThread={handleForkThread}
                    onStartArena={handleStartArena}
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
                }
              >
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
                      arena={arena()}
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
              </Show>
            </main>
            <RightInspector
              desktopUpdate={desktopUpdate()}
              reviewGuides={wsClient.reviewGuides}
              requestVerification={wsClient.requestVerification}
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
              engineAuth={store.state.engineUsage?.auth}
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
                if (desktopHostsSnapshot()?.endpoint.isLocal === false) {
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
              diffError={store.state.diffError[reviewThread()?.id ?? ""]}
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
              onApproveAndEnableAutoTrusted={approveAndUpgrade("auto_trusted")}
              canUpdateThreadPermissionMode={store.isCommandAllowed("UpdateThreadPermissionMode")}
              worktreesByThread={store.state.worktrees}
              onReconnect={() => {
                if (!disconnectedForMissingUrl) {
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
                    wsClient?.sendPrompt({
                      projectId: store.state.projectId,
                      threadId: coord.id,
                      text: tr(
                        "Review Shared Context and use curate_shared_context to propose durable architecture rules and retire shipped decisions.",
                      ),
                    }).sent
                  ) {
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
              onUpdateProjectSettings={handleUpdateProjectSettings}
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
            activeTab={activeMobileNavTab()}
            attentionCount={activity().attention}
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
                  if (!disconnectedForMissingUrl) {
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
              <EngineUsagePopover
                hostName={usageHostName()}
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
                  onUpsertHost={(input) =>
                    desktopHostsBridge
                      ? desktopHostsBridge.upsertHost(input)
                      : Promise.resolve({
                          ok: false,
                          get message() {
                            return tr("Desktop bridge unavailable.");
                          },
                        })
                  }
                  onRemoveHost={(hostId) =>
                    desktopHostsBridge
                      ? desktopHostsBridge.removeHost(hostId).then((res) => {
                          if (res.ok) {
                            clearDesktopHostUiState(
                              hostId,
                              desktopLocalStorage,
                              desktopFallbackSessionStorage,
                            );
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
                  onReconnectHost={() =>
                    desktopHostsBridge
                      ? desktopHostsBridge.reconnectHost()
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

          <Show when={pendingAuthGate()}>
            {(state) => (
              <LazyPanelBoundary modal title={tr("Couldn't load pairing screen.")}>
                <RemotePairingGate
                  authState={state()}
                  hadToken={wsClient?.hasPairingToken() ?? false}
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
    <ResumeContext.Provider
      value={createResumeActions(store, isWorkspaceCurrent, (input) => wsClient?.sendPrompt(input))}
    >
      {workspace()}
    </ResumeContext.Provider>
  );
}
