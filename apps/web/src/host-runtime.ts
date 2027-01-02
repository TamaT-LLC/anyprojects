import {
  CHAT_SCOPE,
  type DesktopActiveEndpoint,
  type DesktopHostsSnapshot,
  type ProjectRepository,
  type RemoteAuthContext,
  type SharedContextDocName,
  type SharedContextEntryDocName,
  type VerificationReply,
} from "@anyprojects/contracts";
import {
  batch,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";
import { ulid } from "ulid";
import type { CommandCatalogSource } from "./command-options.js";
import { type AttachmentHttpTransport, createAttachmentState } from "./components/Attachments.js";
import type {
  AppliedEngineConfig,
  EngineModelDraft,
  SwitchEngineInput,
} from "./components/ChatTimeline.js";
import { chatDraftKey } from "./components/chat-move.js";
import { type PullRequestDraftState, shouldClearPrDraftOnAck } from "./components/diff-draft.js";
import { shouldClearSetupScriptDraftOnAck } from "./components/inspector-helpers.js";
import type { MobileHostsSheetProps } from "./components/MobileHostsSheet.js";
import type { RightPaneTab } from "./components/RightInspector.js";
import {
  type ArchEditSectionDraftState,
  type ArchNewSectionDraftState,
  buildContextEntryDraftKey,
  type ContextEntryDraftState,
  type GoalDraftState,
  isRuleDraftDirty,
  type RuleDraftState,
  shouldClearArchEditSectionDraftOnAck,
  shouldClearArchNewSectionDraftOnAck,
  shouldClearContextEntryDraftOnAck,
  shouldClearGoalDraftOnAck,
} from "./components/shared-context-drafts.js";
import type { TaskBoardViewMode } from "./components/task-meta.js";
import { getDesktopHostsBridge, hasDesktopRemoteBootParam } from "./desktop-bridge.js";
import { createFeedbackDrafts } from "./diff-feedback.js";
import { createElicitationDraftManager } from "./elicitation-form.js";
import { t as tr } from "./i18n/index.js";
import { createImageDrafts } from "./image-feedback.js";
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
  type MobileHostSummary,
  type MobilePlatformBridge,
  type MobilePushSettings,
} from "./mobile-bridge.js";
import type { ModelChoice, ModelHistory } from "./model-options.js";
import { hasWorkerInput, type NewThreadDraft } from "./new-thread-draft.js";
import { releaseSharedShikiResources } from "./shiki-client.js";
import { createWorkspaceStore, type WorkspaceStoreCallbacks } from "./store.js";
import {
  clearDesktopModelPreferences,
  loadDesktopModelPreferences,
  loadMobileModelPreferences,
  loadPersistedUiSession,
  type PersistedUiSessionState,
  saveDesktopModelPreferences,
  saveMobileModelPreferences,
  savePersistedUiSession,
  UI_SESSION_STORAGE_KEY,
} from "./ui-session-storage.js";
import { createWorkspaceWsClient, type EpochClaim, type WorkspaceWsClient } from "./ws-client.js";

const EMPTY_REPOSITORIES: readonly ProjectRepository[] = [];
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
    a.learnByThread === b.learnByThread &&
    a.draftsByThread === b.draftsByThread &&
    a.chatOptions === b.chatOptions &&
    a.recentModels === b.recentModels &&
    a.goalDraftsByProject === b.goalDraftsByProject &&
    a.prDraftsByKey === b.prDraftsByKey &&
    a.archNewByProject === b.archNewByProject &&
    a.archEditByProject === b.archEditByProject &&
    a.entryDraftsByKey === b.entryDraftsByKey &&
    a.ruleDraftsByProject === b.ruleDraftsByProject &&
    a.setupScriptDraftsByProject === b.setupScriptDraftsByProject &&
    a.modelDraftsByKey === b.modelDraftsByKey &&
    a.appliedConfigByKey === b.appliedConfigByKey
  );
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

type PendingDraftSettlement =
  | { readonly kind: "feedback"; readonly acknowledge: () => void }
  | {
      readonly kind: "chat";
      readonly selectionVersion: number;
      readonly projectId: string;
      readonly threadId: string;
      readonly submitted: string;
    }
  | {
      readonly kind: "handoff";
      readonly projectId: string;
      readonly sourceThreadId: string;
      readonly coordinatorThreadId?: string | null;
      readonly followAtVersion: number;
    }
  | {
      readonly kind: "move";
      readonly projectId: string;
      readonly threadId: string;
      readonly followAtVersion: number | null;
    }
  | {
      readonly kind: "fork";
      readonly projectId: string;
      readonly sourceThreadId: string;
      readonly previous: ReadonlySet<string>;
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
      readonly settle: (error?: string, code?: string) => void;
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
      readonly kind: "rule";
      readonly projectId: string;
      readonly submitted: RuleDraftState;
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

interface WorkspaceView {
  focusThread(id: string): void;
  closePanels(): void;
  openInbox(): void;
  settingsOpen(): boolean;
  hasPreview(): boolean;
  moveDialogOpen(): boolean;
  closeMoveDialog(): void;
  showMoveError(message: string): void;
  showProjectError(message: string): void;
  projectCreated(name: string, path: string): void;
  resetForHostSwitch(): void;
  mobileHostsOpen(): boolean;
  openMobileHosts(): void;
  setMobileScanError(message: string | null): void;
}

export type HostRuntime = ReturnType<typeof createHostRuntime>;

// 接続と購読は画面から独立した root が所有し、呼び出し側が明示的に破棄する。
export interface HostRuntimeOptions {
  readonly hostId?: string;
  readonly endpoint?: DesktopActiveEndpoint | null;
  readonly useWindowEndpoint?: boolean;
  readonly foreground?: boolean;
  readonly acceptEpoch?: (epoch: string) => EpochClaim;
}

export function createHostRuntime(options: HostRuntimeOptions = {}) {
  return createRoot((dispose) => initializeHostRuntime(dispose, options), null);
}

function initializeHostRuntime(dispose: () => void, options: HostRuntimeOptions) {
  const pooled = options.hostId !== undefined;
  const [foreground, show] = createSignal(options.foreground ?? true);
  let pendingOpenInbox = false;
  const workerDrafts = createSignal<Record<string, NewThreadDraft>>({});
  const [hasSurfaceDraft, setSurfaceDraft] = createSignal(false);
  const [hasDraftAnswers, setHasDraftAnswers] = createSignal(false);
  const elicitationDrafts = createElicitationDraftManager(setHasDraftAnswers);
  onCleanup(() => elicitationDrafts.clearAll());
  let disposed = false;
  let view: WorkspaceView | undefined;
  function attachView(next: WorkspaceView) {
    view = next;
    if (pendingOpenInbox) {
      pendingOpenInbox = false;
      next.openInbox();
    }
    return () => {
      if (view === next) view = undefined;
    };
  }
  function navigateToConversation(projectId: string, threadId: string | null) {
    // 同じ会話への通知でも、Space やモバイルのオーバーレイから本文へ戻す。
    batch(() => {
      view?.closePanels();
      if (threadId) {
        // 未読込時の既定スレッドへの一時的な切り替えを避ける。
        if (projectId === store.state.projectId && threadId === store.state.selectedThreadId)
          store.selectThread(threadId);
        else store.selectProjectThread(projectId, threadId);
        view?.focusThread(threadId);
      } else if (projectId !== store.state.projectId) store.selectProject(projectId);
    });
  }
  let wsClient: WorkspaceWsClient | null = null;
  const isConnected = () => wsClient?.status() === "connected" && wsClient.workspaceVerified();
  const mobileBridge = getMobileBridge();
  const desktopHostsBridge = mobileBridge === null ? getDesktopHostsBridge() : null;
  const desktopRemoteBootPending =
    !pooled && desktopHostsBridge !== null && hasDesktopRemoteBootParam();
  const desktopLocalStorage = resolveDesktopLocalStorage(desktopHostsBridge !== null);
  const desktopFallbackSessionStorage = resolveDesktopSessionStorage(desktopHostsBridge !== null);
  const initialDesktopHostId =
    options.hostId ??
    (desktopHostsBridge === null ? null : desktopRemoteBootPending ? null : "local");
  const [activeDesktopHostId, setActiveDesktopHostId] = createSignal<string | null>(
    initialDesktopHostId,
  );

  const [mobileActiveHostId, setMobileActiveHostId] = createSignal<string | null>(null);
  const hostId = () =>
    options.hostId ??
    (mobileBridge ? mobileActiveHostId() : desktopHostsBridge ? activeDesktopHostId() : "local");
  const desktopModelHostId = () => (mobileBridge ? null : hostId());
  const initialModelHostId = desktopModelHostId();
  const desktopModelPreferences = initialModelHostId
    ? loadDesktopModelPreferences(initialModelHostId)
    : {};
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
      return isConnected();
    },
    get recent() {
      return recentModels();
    },
    load: (engine, id, forceRefresh) =>
      wsClient?.loadModels(engine, id, forceRefresh) ?? Promise.resolve({}),
  };
  const commandCatalog: CommandCatalogSource = {
    get connected() {
      return isConnected();
    },
    load: (engine, id) => wsClient?.loadCommands(engine, id) ?? Promise.resolve({}),
  };

  const [learnByThread, setLearnByThread] = createSignal<Record<string, boolean>>(
    initialSession.learnByThread ?? {},
  );
  const newLearnKey = (projectId: string) =>
    projectId === CHAT_SCOPE ? "new" : chatDraftKey(projectId);
  const learnKey = () =>
    store.state.composingChat ? newLearnKey(store.state.projectId) : store.state.selectedThreadId;
  const learnMode = () => learnByThread()[learnKey() ?? ""] === true;
  const setLearnMode = (active: boolean) => {
    const key = learnKey();
    if (key) setLearnByThread((prev) => ({ ...prev, [key]: active }));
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
  const [ruleDraftsByProject, setRuleDraftsByProject] = createSignal<
    Record<string, RuleDraftState>
  >(initialSession.ruleDraftsByProject ?? {});
  // Mobile の下書きは端末に保存しないため、ホストを切り替える間は RAM に退避する。
  const mobileRuleDraftsByHost = new Map<string, Record<string, RuleDraftState>>();
  const dirtyRuleDrafts = () =>
    Object.fromEntries(
      Object.entries(ruleDraftsByProject()).filter(([, draft]) => isRuleDraftDirty(draft)),
    );
  const stashMobileRuleDrafts = (hostId: string) => {
    const drafts = dirtyRuleDrafts();
    if (Object.keys(drafts).length > 0) mobileRuleDraftsByHost.set(hostId, drafts);
    else mobileRuleDraftsByHost.delete(hostId);
  };
  const [savingRuleProjects, setSavingRuleProjects] = createSignal<ReadonlySet<string>>(new Set());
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
  const [selectedContextDoc, setSelectedContextDoc] = createSignal<SharedContextDocName>(
    initialSession.selectedContextDoc ?? "goal",
  );
  const [taskViewMode, setTaskViewMode] = createSignal<TaskBoardViewMode>(
    initialSession.taskViewMode ?? "list",
  );
  const [taskShowCancelled, setTaskShowCancelled] = createSignal<boolean>(
    initialSession.taskShowCancelled ?? false,
  );
  const [creatingProject, setCreatingProject] = createSignal(false);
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
  const [startingChat, setStartingChat] = createSignal(false);
  const [movingChat, setMovingChat] = createSignal(false);
  const [handingOffChat, setHandingOffChat] = createSignal(false);
  let failedHandoffId: string | undefined;
  const [chatOptions, setChatOptions] = createSignal<Record<string, SwitchEngineInput>>(
    initialSession.chatOptions ?? {},
  );
  createEffect(
    on(
      [desktopModelHostId, chatOptions, recentModels],
      ([hostId, options, recent]) => {
        if (hostId)
          saveDesktopModelPreferences(hostId, { chatOptions: options, recentModels: recent });
      },
      { defer: !needsInitialDesktopModelSync },
    ),
  );
  const [startingComparison, setStartingComparison] = createSignal(false);
  const feedbackDrafts = createFeedbackDrafts();
  const imageDrafts = createImageDrafts();
  const pendingDraftSettlements = new Map<string, PendingDraftSettlement>();
  let pushSettingsRequestSeq = 0;

  const callbacks: WorkspaceStoreCallbacks = {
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
      if (settlement.kind === "feedback") {
        if (ok) settlement.acknowledge();
        return;
      }
      if (settlement.kind === "chat") {
        setStartingChat(false);
        if (!ok) return;
        const { projectId, threadId, submitted } = settlement;
        const key = chatDraftKey(projectId);
        batch(() => {
          setLearnByThread((prev) => {
            const draft = newLearnKey(projectId);
            if (!Object.hasOwn(prev, draft)) return prev;
            const next = { ...prev, [threadId]: prev[draft] === true };
            delete next[draft];
            return next;
          });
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
            view?.focusThread(threadId);
          }
        });
        return;
      }
      if (settlement.kind === "handoff") {
        setHandingOffChat(false);
        if (!ok) {
          failedHandoffId = commandId;
          return;
        }
        if (failedHandoffId && store.state.lastError?.commandId === failedHandoffId)
          store.clearError();
        failedHandoffId = undefined;
        if (settlement.followAtVersion === store.getSelectionVersion()) {
          view?.closePanels();
          store.selectCoordinator(settlement.projectId, settlement.coordinatorThreadId);
        }
        return;
      }
      if (settlement.kind === "move") {
        setMovingChat(false);
        if (!ok) {
          if (view?.moveDialogOpen()) {
            view.showMoveError(store.state.lastError?.message ?? tr("Unable to move this chat."));
            if (store.state.lastError?.commandId === commandId) store.clearError();
          }
          return;
        }
        view?.closeMoveDialog();
        if (settlement.followAtVersion === store.getSelectionVersion()) {
          view?.closePanels();
          store.selectProjectThread(settlement.projectId, settlement.threadId);
        }
        return;
      }
      if (settlement.kind === "library") {
        const error = store.state.lastError;
        settlement.settle(
          ok ? undefined : (error?.message ?? tr("Could not update this item.")),
          !ok && error?.commandId === commandId ? error.code : undefined,
        );
        if (!ok && error?.commandId === commandId) store.clearError();
        return;
      }
      if (settlement.kind === "repository") {
        settlement.settle(
          ok ? undefined : (store.state.lastError?.message ?? tr("Could not update repositories")),
        );
        if (!ok && store.state.lastError?.commandId === commandId && view?.settingsOpen()) {
          store.clearError();
        }
        return;
      }
      if (settlement.kind === "fork") {
        const { sourceThreadId, projectId, previous } = settlement;
        if (
          ok &&
          store.state.projectId === projectId &&
          store.state.selectedThreadId === sourceThreadId &&
          !store.state.selectedArenaId
        ) {
          const created = Object.values(store.state.threads).filter(
            (t) =>
              !previous.has(t.id) &&
              t.projectId === projectId &&
              t.origin === "fork" &&
              t.parentThreadId === sourceThreadId,
          );
          if (created.length === 1 && created[0]) {
            view?.closePanels();
            store.selectThread(created[0].id);
          }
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
          view?.closePanels();
          store.selectArena(created[0].id);
        }
        return;
      }
      if (settlement.kind === "project") {
        setCreatingProject(false);
        if (!ok) {
          view?.showProjectError(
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
      } else if (settlement.kind === "rule") {
        setRuleSaving(settlement.projectId, false);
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
        view?.closePanels();

        view?.projectCreated(settlement.submittedName, settlement.submittedPath);
        view?.focusThread(settlement.primaryThreadId);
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
      } else if (settlement.kind === "rule") {
        // 保存中に追記された下書きは、送信した内容と別のオブジェクトになるため残る。
        if (ruleDraftsByProject()[settlement.projectId] === settlement.submitted)
          handleRuleDraftChange(settlement.projectId, null);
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
  };
  const store = createWorkspaceStore(callbacks, { isForeground: foreground });

  const initialScope = initialSession.selectedProjectId || CHAT_SCOPE;
  if (!initialSession.selectedThreadId) {
    store.newChat(initialScope);
  } else store.selectProjectThread(initialScope, initialSession.selectedThreadId);

  const [mobileHosts, setMobileHosts] = createSignal<readonly MobileHostSummary[]>([]);
  const [mobileActiveRouteLabel, setMobileActiveRouteLabel] = createSignal<string | null>(null);
  const [mobilePushSettings, setMobilePushSettings] = createSignal<MobilePushSettings | null>(null);
  const verificationHarnessTracker = createVerificationHarnessTracker();
  const requestedStaleBodyByThread = new Map<string, Set<string>>();
  let preparePersistedSessionForHostSwitch: (() => void) | null = null;
  const [desktopHostsSnapshot, setDesktopHostsSnapshot] = createSignal<DesktopHostsSnapshot | null>(
    null,
  );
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
  const windowEndpoint = options.hostId === "local" && options.useWindowEndpoint === true;
  const shouldAutoConnectWs = pooled
    ? !!options.endpoint?.wsUrl || windowEndpoint
    : !desktopRemoteBootPending && shouldAutoConnectMobileWs(mobileBridge, initialBridgeWsUrl);
  if (!shouldAutoConnectWs) {
    pendingHostWsReset = true;
    disconnectedForMissingUrl = true;
  }

  wsClient = createWorkspaceWsClient({
    onSurfaceDirty: setSurfaceDraft,
    surfaceHostId: hostId,
    ...(initialDesktopHostId ? { desktopTokenHostId: initialDesktopHostId } : {}),
    ...(options.acceptEpoch ? { acceptEpoch: options.acceptEpoch } : {}),
    foreground: foreground(),
    ...(pooled && !windowEndpoint
      ? {
          url: options.endpoint?.wsUrl ?? null,
          pairingToken: options.endpoint?.pairingToken ?? null,
          localToken: options.endpoint?.localToken ?? null,
          trustedWsOrigins: options.endpoint?.trustedWsOrigins ?? [],
          allowTailscaleWss: options.endpoint?.allowTailscaleWss ?? false,
        }
      : {}),
    store,
    ...(initialBridgeWsUrl ? { url: initialBridgeWsUrl } : {}),
    ...(mobileBridge?.createSocket ? { createSocket: mobileBridge.createSocket } : {}),
    initialProjectId: initialScope,
    autoConnect: shouldAutoConnectWs,
    requireFreshMobileSnapshot: mobileBridge !== null,
    requireFreshDesktopSnapshot: desktopHostsBridge !== null,
    excludeArchivedHistory: true,
  });

  const endpointSignature = (endpoint: DesktopActiveEndpoint | null) =>
    endpoint &&
    JSON.stringify([
      endpoint.connectionGen,
      endpoint.wsUrl,
      endpoint.localToken,
      endpoint.pairingToken,
      endpoint.trustedWsOrigins,
      endpoint.allowTailscaleWss,
    ]);
  let currentEndpoint = endpointSignature(options.endpoint ?? null);
  function updateEndpoint(endpoint: DesktopActiveEndpoint | null) {
    if (disposed || (endpoint && endpoint.hostId !== hostId())) return;
    const signature = endpointSignature(endpoint);
    if (signature === currentEndpoint) return;
    currentEndpoint = signature;
    disconnectedForMissingUrl = !endpoint?.wsUrl;
    if (!endpoint?.wsUrl) wsClient?.disconnect();
    else wsClient?.switchEndpoint({ ...endpoint, url: endpoint.wsUrl });
  }
  function setForeground(value: boolean) {
    if (disposed || value === foreground()) return;
    if (!value) {
      store.setTrackRunningTurns(false);
      store.setPinnedDiffThread(null);
    }
    wsClient?.setForeground(value);
    show(value);
    store.refreshDisplayClock();
  }

  const mediaRestoreListeners = new Set<() => void>();
  const mediaSession = createMediaSessionManager({
    getDeliveryMode: () => store.state.mediaDeliveryMode,
    getHostId: () => hostId() ?? "local",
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
    if (isConnected()) {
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

  onCleanup(() => {
    disposed = true;
    view = undefined;
    pushSettingsRequestSeq += 1;
    pendingDraftSettlements.clear();
    requestedStaleBodyByThread.clear();
    verificationHarnessTracker.clear();
    mediaRestoreListeners.clear();
    mobileRuleDraftsByHost.clear();
    unregisterMediaLifecycle();
    mediaSession.disposeAll();
    wsClient?.dispose();
  });

  const resetForHostSwitch = () => {
    appliedScopeLanding = false;
    setStartingChat(false);
    setMovingChat(false);
    setHandingOffChat(false);
    failedHandoffId = undefined;

    view?.resetForHostSwitch();
    workerDrafts[1]({});
    elicitationDrafts.clearAll();
    attachmentState.clear();
    for (const [cmdId, settlement] of pendingDraftSettlements.entries()) {
      if (
        settlement.kind === "chat" ||
        settlement.kind === "move" ||
        settlement.kind === "handoff" ||
        settlement.kind === "feedback"
      ) {
        pendingDraftSettlements.delete(cmdId);
      } else if (settlement.kind === "library") {
        settlement.settle(tr("Switched hosts before update completed."));
        pendingDraftSettlements.delete(cmdId);
      }
    }
    wsClient?.resetPrivileged();
    store.resetForHostSwitch();
    mediaSession.disposeAll();
    releaseSharedShikiResources({ clearCache: true });
    verificationHarnessTracker.clear();
    requestedStaleBodyByThread.clear();
    feedbackDrafts.clear();
    imageDrafts.clear();
    setLearnByThread({});
    setDraftsByThread({});
    setGoalDraftsByProject({});
    setArchNewByProject({});
    setArchEditByProject({});
    setEntryDraftsByKey({});
    setRuleDraftsByProject({});
    setSavingRuleProjects(new Set<string>());
    setPrDraftsByKey({});
    setSetupScriptDraftsByProject({});
    setModelDraftsByKey({});
    setAppliedConfigByKey({});
  };

  if (mobileBridge) {
    onMount(() => {
      const refreshPermission = () => {
        if (document.visibilityState === "visible" && view?.mobileHostsOpen())
          syncPushSettingsForHost(mobileActiveHostId());
      };
      document.addEventListener("visibilitychange", refreshPermission);
      onCleanup(() => document.removeEventListener("visibilitychange", refreshPermission));
    });
    let receivedHostStateEvent = false;
    const initialHostId = mobileBridge.getActiveHostId();
    /** 起動時のホストが分かる前に切り替わった下書き。判明した時点でそのホストに戻す。 */
    let heldRuleDrafts: {
      readonly drafts: Record<string, RuleDraftState>;
      readonly switchedTo: string | null;
      /** 保留してから一覧に残り続けたホスト。デモの一覧しか届いていない間は `null`。 */
      registered: ReadonlySet<string> | null;
    } | null = null;
    const returnHeldRuleDrafts = (hostId: string | null) => {
      const held = heldRuleDrafts;
      heldRuleDrafts = null;
      // 切り替え先と同じ ID は切り替え後の値なので、起動時のホストとはみなさない。
      if (disposed || !held || !hostId || hostId === held.switchedTo) return;
      // 登録を解除したホストには、同じ ID で登録し直した後も戻さない。
      if (held.registered && !held.registered.has(hostId)) return;
      if (hostId === mobileActiveHostId()) {
        setRuleDraftsByProject({ ...held.drafts, ...dirtyRuleDrafts() });
      } else {
        mobileRuleDraftsByHost.set(hostId, {
          ...held.drafts,
          ...mobileRuleDraftsByHost.get(hostId),
        });
      }
    };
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
      Promise.resolve(initialHostId),
      Promise.resolve(mobileBridge.getActiveRouteLabel()),
      Promise.resolve(mobileBridge.getActiveWsUrl?.() ?? null),
    ])
      .then(([hosts, activeHostId, activeRouteLabel, activeWsUrl]) => {
        if (disposed || receivedHostStateEvent) {
          return;
        }
        const hostPrefs = activeHostId ? loadMobileModelPreferences(activeHostId) : null;
        batch(() => {
          setMobileHosts(hosts);
          setMobileActiveHostId(activeHostId);
          setMobileActiveRouteLabel(activeRouteLabel);
          setLearnByThread(hostPrefs?.learnByThread ?? {});
          if (hostPrefs?.chatOptions) setChatOptions(hostPrefs.chatOptions);
          if (hostPrefs?.recentModels) setRecentModels(hostPrefs.recentModels);
        });
        if (!activeHostId && !activeWsUrl && mobileBridge.startDemoWorkspace)
          view?.openMobileHosts();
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
      const firstEvent = !receivedHostStateEvent;
      receivedHostStateEvent = true;
      const previousHostId = mobileActiveHostId();
      // 初期値の反映より先に最初の通知が届いても、入力済みの下書きの持ち主を特定する。
      let draftHostId = previousHostId;
      if (!draftHostId && firstEvent) {
        if (typeof initialHostId === "string") {
          draftHostId = initialHostId;
        } else if (!snapshot.hostSwitched) {
          draftHostId = snapshot.activeHostId;
        } else if (initialHostId) {
          const drafts = dirtyRuleDrafts();
          if (Object.keys(drafts).length > 0) {
            heldRuleDrafts = { drafts, switchedTo: snapshot.activeHostId, registered: null };
            // 起動時のホストを特定できない下書きは、別のホストに混ぜずに捨てる。
            void initialHostId.then(returnHeldRuleDrafts, () => returnHeldRuleDrafts(null));
          }
        }
      }
      if (heldRuleDrafts && snapshot.activeHostId !== DEMO_HOST_ID) {
        const { registered } = heldRuleDrafts;
        const hostIds = snapshot.hosts.map((host) => host.hostId);
        heldRuleDrafts.registered = new Set(
          registered ? hostIds.filter((hostId) => registered.has(hostId)) : hostIds,
        );
      }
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
          view?.setMobileScanError(snapshot.pairingError);
        }
        if (hostChanged) {
          pushSettingsRequestSeq += 1;
          setChatOptions(hostPrefs?.chatOptions ?? {});
          setRecentModels(hostPrefs?.recentModels ?? []);
          setMobilePushSettings(null);

          if (draftHostId) stashMobileRuleDrafts(draftHostId);
          resetForHostSwitch();
          setLearnByThread(hostPrefs?.learnByThread ?? {});
          if (snapshot.activeHostId)
            setRuleDraftsByProject(mobileRuleDraftsByHost.get(snapshot.activeHostId) ?? {});
        }
        // 登録を解除したホストの下書きは残さない。デモ中の一覧には、登録済みのホストが含まれない。
        if (snapshot.activeHostId !== DEMO_HOST_ID) {
          for (const hostId of mobileRuleDraftsByHost.keys()) {
            if (!snapshot.hosts.some((host) => host.hostId === hostId))
              mobileRuleDraftsByHost.delete(hostId);
          }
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
      on(
        [mobileActiveHostId, chatOptions, recentModels, learnByThread],
        ([hostId, options, recent, learn]) => {
          if (hostId && hostId !== DEMO_HOST_ID) {
            saveMobileModelPreferences(hostId, {
              chatOptions: options,
              recentModels: recent,
              learnByThread: learn,
            });
          }
        },
      ),
    );

    const unsubReconnect = mobileBridge.onReconnectRequested?.((sourceSnapshotSeq) => {
      if (
        !disconnectedForMissingUrl &&
        !switchedEndpointInCurrentTick &&
        (sourceSnapshotSeq === undefined || sourceSnapshotSeq !== lastSwitchedSnapshotSeq)
      ) {
        wsClient?.reconnectNow();
      }
    });

    onCleanup(() => {
      heldRuleDrafts = null;
      unsubHostState();
      unsubReconnect?.();
    });
  }

  if (desktopHostsBridge && !pooled) {
    let receivedDesktopHostEvent = false;

    const hydrateDesktopHostUiSession = (hostId: string): PersistedUiSessionState => {
      const restored = mergeInitialUiSession(
        loadDesktopModelPreferences(hostId),
        loadDesktopOrSessionUiState(desktopLocalStorage, hostId, desktopFallbackSessionStorage),
      );

      setChatOptions(restored.chatOptions ?? {});
      setRecentModels(restored.recentModels ?? []);
      setLearnByThread(restored.learnByThread ?? {});
      setDraftsByThread(restored.draftsByThread ?? {});
      setGoalDraftsByProject(restored.goalDraftsByProject ?? {});
      setArchNewByProject(restored.archNewByProject ?? {});
      setArchEditByProject(restored.archEditByProject ?? {});
      setEntryDraftsByKey(restored.entryDraftsByKey ?? {});
      setRuleDraftsByProject(restored.ruleDraftsByProject ?? {});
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
        endpoint.connectionGen,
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
          resetForHostSwitch();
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
        if (!disposed && !receivedDesktopHostEvent) {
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

    onCleanup(unsubDesktopHosts);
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
      if (view && foreground()) view.openInbox();
      else pendingOpenInbox = true;
    } else if (landing === "chat") {
      store.newChat(CHAT_SCOPE);
    }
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
          view?.showProjectError(tr("Connection lost. Check the project list after reconnecting."));
          pendingDraftSettlements.delete(cmdId);
        }
        if (
          settlement.kind === "fork" ||
          settlement.kind === "contextEntry" ||
          settlement.kind === "rule" ||
          settlement.kind === "setupScript"
        ) {
          pendingDraftSettlements.delete(cmdId);
        }
      }
      setPendingEntryCountsByKey({});
      setSavingRuleProjects(new Set<string>());
      setPendingSetupScriptCountsByProject({});
    }
  });

  const draftKey = () =>
    store.state.composingChat ? chatDraftKey(store.state.projectId) : store.state.selectedThreadId;
  const uploadThreadId = createMemo(() => {
    const thread = draftKey();
    return store.state.composingChat && thread ? ulid() : (thread ?? undefined);
  });
  const attachmentState = createAttachmentState({
    retainFailed: pooled,
    target: () => {
      const threadId = uploadThreadId();
      return threadId ? { projectId: store.state.projectId, threadId } : undefined;
    },
    transfer: () => wsClient?.transferAttachment,
    ready: () => foreground() && isConnected() && wsClient.isMobileWorkspaceCurrent(),
    http: () => attachmentHttpTransport,
  });
  const [viewDirty, setViewDirty] = createSignal(false);
  // 背景で解決した質問も、再マウントを待たず確認対象から外す。
  createEffect(() => {
    if (!hasDraftAnswers()) return;
    for (const question of Object.values(store.state.elicitations)) {
      if (question.status !== "pending") elicitationDrafts.purge(question.id);
    }
  });
  const hasVolatileInput = createMemo(
    () =>
      feedbackDrafts.dirty() ||
      imageDrafts.dirty() ||
      hasSurfaceDraft() ||
      hasDraftAnswers() ||
      attachmentState.hasEntries() ||
      hasWorkerInput(
        workerDrafts[0](),
        (id) => store.state.projects[id]?.defaultWorkerEngine ?? "codex",
      ),
  );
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

  const currentRuleDraft = () => ruleDraftsByProject()[store.state.projectId];

  function handleRuleDraftChange(projectId: string, next: RuleDraftState | null) {
    if (!projectId) return;
    setRuleDraftsByProject((prev) => {
      if (next) return { ...prev, [projectId]: next };
      const { [projectId]: _removed, ...rest } = prev;
      return rest;
    });
  }

  function setRuleSaving(projectId: string, saving: boolean) {
    setSavingRuleProjects((prev) => {
      const next = new Set(prev);
      if (saving) next.add(projectId);
      else next.delete(projectId);
      return next;
    });
  }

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
        if (!pooled) releaseSharedShikiResources({ clearCache: true });
        if (
          shouldDisposeMediaOnDocumentHidden({
            isMobile: isMobileShell(),
            hasActiveOrPausedMedia: hasActiveOrPausedDocumentMedia(),
            hasOpenPreview: view?.hasPreview() ?? false,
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
    const omitDesktopModelPrefs =
      desktopHostsBridge !== null &&
      typeof window !== "undefined" &&
      window.location?.protocol === "file:";
    const snapshot: PersistedUiSessionState = {
      ...(pid ? { selectedProjectId: pid } : {}),
      ...(tid ? { selectedThreadId: tid } : {}),
      rightTab: rightTab() === "thread" ? "inspector" : rightTab(),
      selectedContextDoc: selectedContextDoc(),
      taskViewMode: taskViewMode(),
      taskShowCancelled: taskShowCancelled(),
      learnByThread: learnByThread(),
      draftsByThread: draftsByThread(),
      ...(!omitDesktopModelPrefs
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
      ruleDraftsByProject: ruleDraftsByProject(),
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
        foreground,
      ],
      ([restored, projectId, threadId]) => {
        if (!restored || !projectId) return;
        if (!foreground()) {
          wsClient?.setSubscription(projectId, []);
          return;
        }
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

  createEffect(() => {
    if (
      store.state.projectId === CHAT_SCOPE &&
      !["inspector", "settings", "remote", "thread"].includes(rightTab())
    )
      setRightTab("inspector");
  });

  // Hydrate archived thread history on demand whenever a selected thread or any archived worker
  // inside the active Arena comparison view was omitted from a compact snapshot.
  createEffect(() => {
    if (!foreground() || !isConnected()) return;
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
    if (!isConnected()) {
      requestedStaleBodyByThread.clear();
      return;
    }
    if (!foreground()) return;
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
    if (!foreground() || !wsClient?.workspaceVerified()) return;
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
  const handleMobileUpdatePushSettings: MobileHostsSheetProps["onUpdatePushSettings"] = (
    hostId,
    patch,
  ) => {
    if (!mobileBridge) {
      return;
    }
    const previous = mobilePushSettings();
    const optimistic: MobilePushSettings = {
      enabled: true,
      permissions: true,
      taskCompleted: true,
      errors: true,
      ...previous,
      ...patch,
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

  const hasRuleDraft = () => Object.values(ruleDraftsByProject()).some(isRuleDraftDirty);
  return {
    hostId,
    store,
    ws: wsClient,
    foreground,
    setForeground,
    updateEndpoint,
    restoredSavedSelection,
    // 端末に保存できない環境では、切断や削除でルールの下書きも失われる。
    hasVolatileInput: () => hasVolatileInput() || (!desktopDraftsPersisted() && hasRuleDraft()),
    hasSurfaceDraft,
    setViewDirty,
    hasUnsaved: () =>
      hasVolatileInput() ||
      (!desktopDraftsPersisted() &&
        (viewDirty() || hasRuleDraft() || Object.values(draftsByThread()).some((d) => d.trim()))),
    attachView,
    navigateToConversation,
    dispose,
    isConnected,
    disconnectedForMissingUrl: () => disconnectedForMissingUrl,
    media: { mediaSession, attachmentHttpTransport },
    verification: { verifiedProject, setVerifiedProject, verificationHarnessTracker },
    persistence: {
      desktopDraftsPersisted,
      flushPersistedUiSession,
      clearHost(hostId: string) {
        clearDesktopHostUiState(hostId, desktopLocalStorage, desktopFallbackSessionStorage);
        clearDesktopModelPreferences(hostId);
      },
    },
    drafts: {
      workerDrafts,
      elicitationDrafts,
      uploadThreadId,
      attachmentState,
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
      currentRuleDraft,
      handleRuleDraftChange,
      savingRuleProjects,
      setRuleSaving,
      currentThreadDraft,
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
      modelHistory,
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
    desktop: { desktopHostsBridge, desktopHostsSnapshot },
  };
}
