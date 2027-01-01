import type { HostSessionPool } from "../host-session-pool.js";
import {
  getNewThreadDraftFromMap,
  type NewThreadDraft,
  patchNewThreadDraftMap,
  resetNewThreadDraftInMap,
} from "../new-thread-draft.js";
import type { GroupDialogTarget } from "./group-actions.js";
import { HostAttentionList } from "./HostAttentionList.js";
import { Badge, Button, Input } from "./ui/index.js";

export * from "../new-thread-draft.js";

import {
  type ArenaGroup,
  CHAT_SCOPE,
  type DesktopHostsSnapshot,
  type EngineCircuitStatus,
  type EngineId,
  type EngineUsageSnapshot,
  GLOBAL_SCOPE,
  type GroupProjection,
  isHidden,
  isRestartInterruptReason,
  type LibraryItem,
  type Project,
  type ProjectRepository,
  type ProjectThreadSummary,
  type RepositoryDirectory,
  type SubscriptionRecord,
  type Thread,
  type ThreadConflictInfo,
  type ThreadWorktreeInfo,
  type Turn,
} from "@anyprojects/contracts";
import {
  Archive,
  Blocks,
  ChevronDown,
  Clock3,
  Ellipsis,
  Folder,
  FolderOpen,
  Gauge,
  GitCompare,
  Laptop,
  Monitor,
  PanelLeft,
  Plus,
  Radio,
  Server,
  Settings2,
  SquarePen,
  Trash2,
  TriangleAlert,
  X,
} from "lucide";
import { createEffect, createMemo, createSelector, createSignal, For, lazy, Show } from "solid-js";
import { formatDesktopHostDisplayName } from "../desktop-bridge.js";
import { buildEngineUsageFooterSummary } from "../engine-usage.js";
import { locale, t as tr } from "../i18n/index.js";
import type { ModelHistory } from "../model-options.js";
import { revealInline } from "../motion.js";
import { THREAD_LABEL } from "../project-activity.js";
import type { ConnectionModeLabel } from "../remote-auth.js";
import { runningLabel } from "../running-turn.js";
import type {
  ConnectionStatus,
  PickRepositoryDirectoriesOptions,
  PickRepositoryDirectoriesResult,
} from "../ws-client.js";
import { ConfirmAction, ConfirmationDialog } from "./ConfirmationDialog.js";
import { chatMoveBlockedReason, type MovableChat } from "./chat-move.js";
import { ENGINE_META, ProviderIcon, ThreadStatusDot } from "./EngineBadge.js";
import { Icon } from "./Icon.js";
import { LazyPanelBoundary } from "./LazyBoundary.js";
import type { LibraryView, ManageLibrary } from "./LibraryDialog.js";
import { ModelPicker } from "./ModelPicker.js";
import { RepositorySelect, repositoryName, threadTarget } from "./RepositoryControls.js";
import type { RightPaneTab } from "./RightInspector.js";
import {
  countEnabledSubscriptions,
  isUntrustedSubscription,
  SubscriptionSourceBadge,
} from "./subscription-meta.js";
import { TourButton } from "./TourButton.js";

const LibraryDialog = lazy(() =>
  import("./LibraryDialog.js").then((m) => ({ default: m.LibraryDialog })),
);
const NewProjectDialog = lazy(() =>
  import("./NewProjectDialog.js").then((m) => ({ default: m.NewProjectDialog })),
);

export function buildLibraryMenuKey(projectId: string, threadId?: string): string {
  return threadId !== undefined
    ? `c:${projectId.length}:${projectId}:${threadId}`
    : `p:${projectId}`;
}

export function areTreeItemsVisuallyEqual(
  a: ProjectTreeThreadItem | undefined,
  b: ProjectTreeThreadItem | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.projectId === b.projectId &&
    a.role === b.role &&
    a.origin === b.origin &&
    a.title === b.title &&
    a.preferredEngine === b.preferredEngine &&
    a.status === b.status &&
    a.readOnly === b.readOnly &&
    a.remindAt === b.remindAt &&
    a.worktreeBranch === b.worktreeBranch &&
    a.pendingPermissionCount === b.pendingPermissionCount &&
    a.conflictCount === b.conflictCount &&
    a.interruptedByRestart === b.interruptedByRestart &&
    Boolean(a.thread) === Boolean(b.thread) &&
    a.thread?.remindNote === b.thread?.remindNote &&
    a.thread?.repoId === b.thread?.repoId &&
    a.thread?.revision === b.thread?.revision &&
    a.thread?.library?.version === b.thread?.library?.version &&
    a.thread?.library?.status === b.thread?.library?.status
  );
}

function areAggregateStatusEqual(a: ProjectAggregateStatus, b: ProjectAggregateStatus): boolean {
  return (
    a.workerCount === b.workerCount &&
    a.runningCount === b.runningCount &&
    a.pendingPermissionCount === b.pendingPermissionCount &&
    a.conflictCount === b.conflictCount
  );
}
export function inferProjectNameFromPath(rootPath: string): string {
  const trimmed = rootPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) {
    return "";
  }
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

export interface PartitionedWorkers {
  readonly activeWorkers: readonly Thread[];
  readonly remindedWorkers: readonly Thread[];
  readonly archivedWorkers: readonly Thread[];
}

export function partitionWorkerThreads(threads: readonly Thread[]): PartitionedWorkers {
  const activeWorkers: Thread[] = [];
  const remindedWorkers: Thread[] = [];
  const archivedWorkers: Thread[] = [];

  for (const thread of threads) {
    if (thread.role !== "worker") {
      continue;
    }
    if (thread.remindAt !== null && thread.status !== "archived") {
      remindedWorkers.push(thread);
    }
    if (thread.status === "archived") {
      archivedWorkers.push(thread);
    } else if (thread.status !== "reminded" || thread.remindAt === null) {
      activeWorkers.push(thread);
    }
  }

  remindedWorkers.sort(
    (a, b) => (a.remindAt ?? Number.MAX_SAFE_INTEGER) - (b.remindAt ?? Number.MAX_SAFE_INTEGER),
  );

  return { activeWorkers, remindedWorkers, archivedWorkers };
}

export interface ProjectTreeThreadItem {
  readonly id: string;
  readonly projectId: string;
  readonly role: Thread["role"];
  readonly origin: Thread["origin"];
  readonly title: string;
  readonly preferredEngine: EngineId;
  readonly status: Thread["status"];
  readonly readOnly: boolean;
  readonly remindAt: number | null;
  readonly worktreeBranch?: string | null;
  readonly pendingPermissionCount: number;
  readonly conflictCount: number;
  readonly interruptedByRestart?: boolean;
  readonly createdAt: number;
  readonly thread?: Thread;
}

export interface ProjectAggregateStatus {
  readonly workerCount: number;
  readonly runningCount: number;
  readonly pendingPermissionCount: number;
  readonly conflictCount: number;
}

export function partitionProjectTreeThreads(items: readonly ProjectTreeThreadItem[]): {
  readonly coordinators: readonly ProjectTreeThreadItem[];
  readonly chats: readonly ProjectTreeThreadItem[];
  readonly activeWorkers: readonly ProjectTreeThreadItem[];
  readonly remindedWorkers: readonly ProjectTreeThreadItem[];
  readonly archivedWorkers: readonly ProjectTreeThreadItem[];
} {
  const coordinators: ProjectTreeThreadItem[] = [];
  const chats: ProjectTreeThreadItem[] = [];
  const activeWorkers: ProjectTreeThreadItem[] = [];
  const remindedWorkers: ProjectTreeThreadItem[] = [];
  const archivedWorkers: ProjectTreeThreadItem[] = [];

  for (const item of items) {
    if (item.role === "chat") {
      chats.push(item);
      continue;
    }
    if (item.role === "coordinator") {
      coordinators.push(item);
      continue;
    }
    if (item.status === "archived") {
      archivedWorkers.push(item);
    } else if (item.status === "reminded" && item.remindAt !== null) {
      remindedWorkers.push(item);
    } else {
      activeWorkers.push(item);
    }
  }

  if (remindedWorkers.length > 1) {
    remindedWorkers.sort(
      (a, b) =>
        (a.remindAt ?? Number.MAX_SAFE_INTEGER) - (b.remindAt ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id),
    );
  }

  if (chats.length > 1) {
    chats.sort(
      (a, b) =>
        (b.thread?.updatedAt ?? b.createdAt) - (a.thread?.updatedAt ?? a.createdAt) ||
        b.id.localeCompare(a.id),
    );
  }
  return { coordinators, chats, activeWorkers, remindedWorkers, archivedWorkers };
}

export function computePendingPermissionCountsForLoadedProject(
  permissions: Readonly<Record<string, { readonly threadId: string; readonly status: string }>>,
  threadsById: Readonly<Record<string, Thread>>,
  loadedProjectId: string | null,
  elicitations?: Readonly<Record<string, { readonly threadId: string; readonly status: string }>>,
  privilegedCommands?: Readonly<
    Record<string, { readonly threadId: string; readonly status: string }>
  >,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const perm of Object.values(permissions)) {
    if (perm.status !== "pending") {
      continue;
    }
    const thread = threadsById[perm.threadId];
    if (loadedProjectId && thread && thread.projectId !== loadedProjectId) {
      continue;
    }
    counts[perm.threadId] = (counts[perm.threadId] ?? 0) + 1;
  }
  if (elicitations) {
    for (const elicit of Object.values(elicitations)) {
      if (elicit.status !== "pending") {
        continue;
      }
      const thread = threadsById[elicit.threadId];
      if (loadedProjectId && thread && thread.projectId !== loadedProjectId) {
        continue;
      }
      counts[elicit.threadId] = (counts[elicit.threadId] ?? 0) + 1;
    }
  }
  for (const command of Object.values(privilegedCommands ?? {})) {
    if (command.status !== "awaiting_approval") continue;
    const thread = threadsById[command.threadId];
    if (thread && thread.projectId === loadedProjectId)
      counts[thread.id] = (counts[thread.id] ?? 0) + 1;
  }
  return counts;
}

export function computeProjectAggregateStatus(
  items: readonly ProjectTreeThreadItem[],
): ProjectAggregateStatus {
  let workerCount = 0;
  let runningCount = 0;
  let pendingPermissionCount = 0;
  let conflictCount = 0;

  for (const item of items) {
    if (item.role === "worker" && item.status !== "archived") {
      workerCount += 1;
    }
    if (item.status === "running" || item.status === "queued") {
      runningCount += 1;
    }
    pendingPermissionCount += item.pendingPermissionCount;
    conflictCount += item.conflictCount;
  }

  return { workerCount, runningCount, pendingPermissionCount, conflictCount };
}

export function groupProjectTreeThreads(params: {
  readonly projects: readonly Project[];
  readonly activeProjectId: string;
  readonly loadedProjectId?: string | null;
  readonly activeThreads: readonly Thread[];
  readonly threadSummaries: Readonly<Record<string, ProjectThreadSummary>>;
  readonly pendingPermissionCountByThread: Readonly<Record<string, number>>;
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
}): Record<string, ProjectTreeThreadItem[]> {
  const byProject: Record<string, ProjectTreeThreadItem[]> = {};
  for (const project of params.projects) {
    byProject[project.id] = [];
  }

  const effectiveLoadedProjectId =
    params.loadedProjectId !== undefined ? params.loadedProjectId : params.activeProjectId;

  const seenIds = new Set<string>();
  for (const thread of params.activeThreads) {
    if (
      params.loadedProjectId !== undefined &&
      (effectiveLoadedProjectId === null ||
        effectiveLoadedProjectId === "" ||
        thread.projectId !== effectiveLoadedProjectId)
    ) {
      continue;
    }
    seenIds.add(thread.id);
    const conflictCount =
      params.conflictsByThread[thread.id]?.length ??
      thread.conflictDetails?.length ??
      thread.conflictThreadIds.length;
    const item: ProjectTreeThreadItem = {
      id: thread.id,
      projectId: thread.projectId,
      role: thread.role,
      origin: thread.origin,
      title: thread.title,
      preferredEngine: thread.preferredEngine,
      status: thread.status,
      readOnly: thread.readOnly === true,
      remindAt: thread.remindAt,
      pendingPermissionCount:
        (params.pendingPermissionCountByThread[thread.id] ?? 0) +
        (params.threadSummaries[thread.id]?.pendingInteractiveCount ?? 0),
      conflictCount,
      createdAt: thread.createdAt,
      thread,
    };
    const existingList = byProject[thread.projectId];
    if (existingList) {
      existingList.push(item);
    } else {
      byProject[thread.projectId] = [item];
    }
  }

  for (const summary of Object.values(params.threadSummaries)) {
    const isLoadedProject =
      effectiveLoadedProjectId !== null &&
      effectiveLoadedProjectId !== "" &&
      summary.projectId === effectiveLoadedProjectId;
    if (seenIds.has(summary.id) || isLoadedProject) {
      continue;
    }
    seenIds.add(summary.id);
    const summaryItem: ProjectTreeThreadItem = {
      id: summary.id,
      projectId: summary.projectId,
      role: summary.role,
      origin: summary.origin,
      title: summary.title,
      preferredEngine: summary.preferredEngine,
      status: summary.status,
      readOnly: summary.readOnly === true,
      remindAt: summary.remindAt,
      ...(summary.worktreeBranch !== undefined ? { worktreeBranch: summary.worktreeBranch } : {}),
      pendingPermissionCount:
        summary.pendingPermissionCount +
        (summary.pendingPrivilegedCount ?? 0) +
        (summary.pendingElicitationCount ?? 0) +
        (summary.pendingInteractiveCount ?? 0),
      conflictCount: summary.conflictCount,
      ...(summary.interruptedByRestart === true ? { interruptedByRestart: true } : {}),
      createdAt: summary.updatedAt,
    };
    const existingList = byProject[summary.projectId];
    if (existingList) {
      existingList.push(summaryItem);
    } else {
      byProject[summary.projectId] = [summaryItem];
    }
  }

  for (const projectId in byProject) {
    if (!Object.hasOwn(byProject, projectId)) continue;
    const list = byProject[projectId];
    if (list && list.length > 1) {
      list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    }
  }

  return byProject;
}

export function formatReminderTime(remindAt: number | null): string {
  if (remindAt === null || !Number.isFinite(remindAt)) {
    return tr("Scheduled");
  }
  const date = new Date(remindAt);
  if (Number.isNaN(date.getTime())) {
    return tr("Scheduled");
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hours}:${minutes}`;
}

export function areStringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export interface ProjectCreateResetSignal {
  readonly tick: number;
  readonly submittedName: string;
  readonly submittedPath: string;
}

export function shouldResetNewProjectForm(
  current: { readonly name: string; readonly rootPath: string },
  reset: ProjectCreateResetSignal,
): boolean {
  const currentPath = current.rootPath.trim();
  if (currentPath !== reset.submittedPath.trim()) {
    return false;
  }
  const effectiveName = current.name.trim() || inferProjectNameFromPath(currentPath);
  return effectiveName === reset.submittedName.trim();
}

export interface CreateWorkerThreadInput {
  readonly repoId: string | null;
  readonly title: string;
  readonly preferredEngine: EngineId;
  readonly createWorktree: boolean;
  readonly model?: string;
  readonly effort?: string;
}

/** 読み込み待ちの空一覧を Git なしの選択と取り違えない。 */
export function buildWorkerThreadInput(
  projectId: string,
  loadedProjectId: string | null,
  draft: NewThreadDraft,
  repositories: readonly ProjectRepository[],
): CreateWorkerThreadInput | undefined {
  if (projectId !== loadedProjectId || !draft.title.trim()) return undefined;
  const repoId =
    draft.repoId === undefined
      ? (repositories.find((repo) => repo.projectId === projectId && repo.isPrimary)?.id ?? null)
      : draft.repoId;
  if (
    repoId !== null &&
    !repositories.some((repo) => repo.projectId === projectId && repo.id === repoId)
  )
    return undefined;
  const model = draft.model.trim();
  const effort = draft.effort.trim();
  return {
    repoId,
    title: draft.title.trim(),
    preferredEngine: draft.engine,
    createWorktree:
      !!repoId &&
      repositories.find((r) => r.id === repoId)?.kind !== "folder" &&
      draft.createWorktree,
    ...(model.length > 0 ? { model } : {}),
    ...(effort.length > 0 ? { effort } : {}),
  };
}

export interface LeftSidebarProps {
  readonly groups?: GroupProjection["repoGroups"];
  readonly groupClosedCounts?: GroupProjection["groupClosedCounts"];
  readonly onGroupDialog?: ((target: GroupDialogTarget) => void) | undefined;
  readonly onGroupHome?: (id: string, focus: boolean) => void;
  readonly selectedGroup?: string | undefined;
  unread?: ReadonlySet<string>;
  readonly spaceActive: boolean;
  readonly spaceAttention: number;
  readonly spaceBlocking?: boolean;
  readonly onSpace: () => void;
  readonly pool?: HostSessionPool | undefined;
  readonly workerDrafts?: ReturnType<typeof createSignal<Record<string, NewThreadDraft>>>;
  readonly modelHistory: ModelHistory;
  readonly onOpenTour: () => void;
  readonly onNewChat: (projectId?: string) => void;
  readonly onMoveChat: (source: MovableChat, target?: string) => void;
  readonly movingChat: boolean;
  readonly libraryItems: readonly LibraryItem[];
  readonly onManage: ManageLibrary;
  readonly repositories: readonly ProjectRepository[];
  readonly startWithRepository: boolean;
  readonly connectionStatus: ConnectionStatus;
  readonly projects: readonly Project[];
  readonly activeProjectId: string;
  readonly loadedProjectId?: string | null;
  readonly threads: readonly Thread[];
  readonly threadsById: Readonly<Record<string, Thread>>;
  readonly threadSummaries: Readonly<Record<string, ProjectThreadSummary>>;
  readonly arenas: readonly ArenaGroup[];
  readonly selectedThreadId: string | null;
  readonly selectedArenaId: string | null;
  readonly visible: boolean;
  readonly canEdit: boolean;
  readonly onClose: () => void;
  readonly onOpenPanel: (tab: RightPaneTab) => void;
  readonly onOpenUsage?: (anchor: HTMLElement) => void;
  readonly engineUsage?: EngineUsageSnapshot | null;
  readonly engineCircuits?: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly usageNowMs?: number;
  readonly unsavedSettings: boolean;
  readonly pendingPermissionCountByThread: Readonly<Record<string, number>>;
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly worktreesByThread: Readonly<Record<string, ThreadWorktreeInfo>>;
  readonly isConnected: boolean;
  readonly openNewProjectTick?: number;
  readonly creatingProject: boolean;
  readonly projectCreateError: string | undefined;
  readonly projectCreateReset?: ProjectCreateResetSignal | null | undefined;
  readonly onSelectProject: (projectId: string) => void;
  readonly onSelectProjectThread: (projectId: string, threadId: string) => void;
  readonly onSelectPermissionTarget?: (projectId: string, threadId?: string) => void;
  readonly onSelectArena: (arenaId: string) => void;
  readonly onCancelReminder: (threadId: string) => void;
  readonly listDirectory: (path: string) => Promise<RepositoryDirectory | null>;
  readonly pickDirectories?: (
    options?: PickRepositoryDirectoriesOptions,
  ) => Promise<PickRepositoryDirectoriesResult>;
  readonly onCreateProject: (input: {
    readonly additionalRootPaths: readonly string[];
    readonly name: string;
    readonly rootPath: string;
    readonly defaultBaseBranch: string;
    readonly defaultCoordinatorEngine: EngineId;
    readonly defaultWorkerEngine: EngineId;
  }) => { readonly sent?: boolean } | undefined;
  readonly onCreateThread: (input: CreateWorkerThreadInput) => void;
  readonly runningNowMs?: number;
  readonly latestTurnsByThread?: Readonly<Record<string, Turn | undefined>> | undefined;
  readonly adoptedWorkerIds?: ReadonlySet<string> | undefined;
  readonly canArchiveWorkers?: boolean | undefined;
  readonly onArchiveWorkers?:
    | ((projectId: string, threadIds: readonly string[]) => void)
    | undefined;
  // --- Phase 5 (optional for Phase 1-4 callers) ---
  readonly subscriptions?: readonly SubscriptionRecord[] | undefined;
  readonly connectionModeLabel?: ConnectionModeLabel | undefined;
  readonly isDraining?: boolean | undefined;
  readonly onOpenSubscriptions?: (() => void) | undefined;
  readonly desktopHostsSnapshot?: DesktopHostsSnapshot | null | undefined;
  readonly onOpenDesktopHosts?: (() => void) | undefined;
}

const ARENA_STATUS = {
  get running() {
    return tr("Running");
  },
  get ready() {
    return tr("Ready");
  },
  get adopted() {
    return tr("Adopted");
  },
  get discarded() {
    return tr("Discarded");
  },
} as const;

export function LeftSidebar(props: LeftSidebarProps) {
  const [libraryView, setLibraryView] = createSignal<LibraryView>();
  const activeLibraryMenuKey = createMemo(() => {
    const view = libraryView();
    if (view?.kind !== "menu") return null;
    return buildLibraryMenuKey(view.item.projectId, view.chat?.id);
  });
  const isLibraryMenuOpen = createSelector(activeLibraryMenuKey);
  const [newProjectDialog, setNewProjectDialog] = createSignal<{
    readonly focusPath: boolean;
  } | null>(null);
  const [projectName, setProjectName] = createSignal("");
  const [projectNameEdited, setProjectNameEdited] = createSignal(false);
  const [paths, setPaths] = createSignal<readonly import("./NewProjectDialog.js").ProjectFolder[]>(
    [],
  );
  const projectPath = () => paths()[0]?.path ?? "";
  const [baseBranch, setBaseBranch] = createSignal("main");
  const [coordEngine, setCoordEngine] = createSignal<EngineId>("claude");
  const [workerEngine, setWorkerEngine] = createSignal<EngineId>("codex");
  const openProjectDialog = (focusPath = false) => {
    if (!props.canEdit || newProjectDialog()) return;
    setNewProjectDialog({ focusPath });
  };
  let lastOpenNewProjectTick = props.openNewProjectTick ?? 0;
  let lastProjectCreateResetTick = props.projectCreateReset?.tick ?? 0;

  createEffect(() => {
    const tick = props.openNewProjectTick ?? 0;
    if (tick > lastOpenNewProjectTick) {
      lastOpenNewProjectTick = tick;
      openProjectDialog(props.startWithRepository);
    }
  });

  createEffect(() => {
    const reset = props.projectCreateReset;
    if (reset && reset.tick > lastProjectCreateResetTick) {
      lastProjectCreateResetTick = reset.tick;
      if (shouldResetNewProjectForm({ name: projectName(), rootPath: projectPath() }, reset)) {
        setProjectName("");
        setProjectNameEdited(false);
        setPaths([]);
        setNewProjectDialog(null);
      }
    }
  });

  const [newThreadDraftByProject, setNewThreadDraftByProject] =
    props.workerDrafts ?? createSignal<Record<string, NewThreadDraft>>({});
  const [confirmArchiveThreadId, setConfirmArchiveThreadId] = createSignal<string | null>(null);
  createEffect(() => {
    void props.activeProjectId;
    setConfirmArchiveThreadId(null);
  });
  const isSafeToQuickArchive = (wid: string): boolean => {
    if (props.adoptedWorkerIds?.has(wid) === true) return true;
    const treeItem = treeItemById().get(wid);
    if (treeItem?.readOnly === true) return true;
    return (
      props.worktreesByThread[wid] === undefined && treeItem?.thread?.requiresWorktree !== true
    );
  };

  const defaultWorkerEngineFor = (projectId: string): EngineId =>
    projectById().get(projectId)?.defaultWorkerEngine ?? "codex";

  const getNewThreadDraft = (projectId: string): NewThreadDraft =>
    getNewThreadDraftFromMap(
      newThreadDraftByProject(),
      projectId,
      defaultWorkerEngineFor(projectId),
    );

  const updateNewThreadDraft = (projectId: string, patch: Partial<NewThreadDraft>): void => {
    setNewThreadDraftByProject((prev) =>
      patchNewThreadDraftMap(prev, projectId, patch, defaultWorkerEngineFor(projectId)),
    );
  };

  const [trashError, setTrashError] = createSignal<string>();
  const canTrash = () => props.canEdit && props.isConnected;
  const createTrashActions = () => {
    const [trashing, setTrashing] = createSignal<ReadonlySet<string>>(new Set());
    const [clear, setClear] = createSignal<{
      projectId: string;
      ids: readonly string[];
    }>();
    const trash = (ids: readonly string[], command: Parameters<ManageLibrary>[0]) => {
      if (!canTrash() || ids.some((id) => trashing().has(id))) return;
      setTrashing((previous) => new Set([...previous, ...ids]));
      props.onManage(command, (failure) => {
        setTrashing((previous) => {
          const next = new Set(previous);
          for (const id of ids) next.delete(id);
          return next;
        });
        if (failure) setTrashError(failure);
      });
    };
    return { trashing, clear, setClear, trash };
  };
  const {
    trashing: trashingWorkers,
    clear: clearWorkers,
    setClear: setClearWorkers,
    trash: trashWorkers,
  } = createTrashActions();
  const {
    trashing: trashingArenas,
    clear: clearArenas,
    setClear: setClearArenas,
    trash: trashArenas,
  } = createTrashActions();
  const [pastArenasOpenByProject, setPastArenasOpenByProject] = createSignal<
    Record<string, boolean>
  >({});
  const [archivedOpenByProject, setArchivedOpenByProject] = createSignal<Record<string, boolean>>(
    {},
  );
  const [collapsedByProject, setCollapsedByProject] = createSignal<Record<string, boolean>>({});

  createEffect(() => {
    const activePid = props.activeProjectId;
    if (!activePid) {
      return;
    }
    setCollapsedByProject({});
  });

  const effectiveLoadedProjectId = () =>
    props.loadedProjectId !== undefined ? props.loadedProjectId : props.activeProjectId;

  const loadedActiveThreads = createMemo<readonly Thread[]>(() => {
    const lid = effectiveLoadedProjectId();
    if (!lid) {
      return [];
    }
    if (lid === props.activeProjectId) {
      return props.threads;
    }
    const fromMap: Thread[] = [];
    for (const id in props.threadsById) {
      if (!Object.hasOwn(props.threadsById, id)) continue;
      const thread = props.threadsById[id];
      if (thread && thread.projectId === lid) {
        fromMap.push(thread);
      }
    }
    if (fromMap.length > 1) {
      fromMap.sort((a, b) => a.createdAt - b.createdAt);
    }
    if (fromMap.length > 0 || props.loadedProjectId !== undefined) {
      return fromMap;
    }
    return props.threads;
  });

  const treeByProject = createMemo(() =>
    groupProjectTreeThreads({
      projects: props.projects,
      activeProjectId: props.activeProjectId,
      loadedProjectId: effectiveLoadedProjectId(),
      activeThreads: loadedActiveThreads(),
      threadSummaries: props.threadSummaries,
      pendingPermissionCountByThread: props.pendingPermissionCountByThread,
      conflictsByThread: props.conflictsByThread,
    }),
  );

  const projectById = createMemo(() => {
    const map = new Map<string, Project>();
    for (const project of props.projects) {
      map.set(project.id, project);
    }
    return map;
  });

  const [collapsedGroups, setCollapsedGroups] = createSignal(new Set<string>());
  const rows = createMemo(
    () => {
      const grouped = new Map<string, string[]>();
      for (const g of Object.values(props.groups ?? {})) {
        if (!("library" in g && isHidden(g))) grouped.set(g.id, []);
      }
      const other: string[] = [];
      for (const p of props.projects) {
        const list = p.repoGroupId ? grouped.get(p.repoGroupId) : undefined;
        (list ?? other).push(`p:${p.id}`);
      }
      const result: string[] = [];
      for (const [id, ids] of grouped) {
        result.push(`g:${id}`);
        if (!collapsedGroups().has(id)) result.push(...ids);
      }
      if (result.length && other.length) result.push("ungrouped");
      return [...result, ...other];
    },
    undefined,
    {
      equals: areStringListsEqual,
    },
  );

  const treeItemById = createMemo(() => {
    const map = new Map<string, ProjectTreeThreadItem>();
    for (const list of Object.values(treeByProject())) {
      for (const item of list) {
        map.set(item.id, item);
      }
    }
    return map;
  });

  const unfiled = createMemo(
    () => partitionProjectTreeThreads(treeByProject()[CHAT_SCOPE] ?? []).chats.map((c) => c.id),
    undefined,
    { equals: areStringListsEqual },
  );
  const [dragging, setDragging] = createSignal<MovableChat>();
  const [dropTarget, setDropTarget] = createSignal<string>();
  const isDropTarget = createSelector(dropTarget);
  const isActiveProject = createSelector(() => props.activeProjectId);
  const isArenaSelected = createSelector(() => props.selectedArenaId);
  const activeSidebarThreadId = createMemo(() =>
    props.selectedArenaId ? null : props.selectedThreadId,
  );
  const isThreadSelected = createSelector(activeSidebarThreadId);
  const repoById = createMemo(() => {
    const map = new Map<string, ProjectRepository>();
    for (let i = 0; i < props.repositories.length; i += 1) {
      const repo = props.repositories[i];
      if (repo) map.set(repo.id, repo);
    }
    return map;
  });
  const clearDrag = () => {
    setDragging(undefined);
    setDropTarget(undefined);
  };
  const dropZone = (id: string) => ({
    onDragOver: (ev: DragEvent) => {
      const source = dragging();
      if (!source || source.projectId === id) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
      setDropTarget(id);
    },
    onDragLeave: (ev: DragEvent) => {
      if (
        ev.currentTarget instanceof HTMLElement &&
        ev.relatedTarget instanceof Node &&
        ev.currentTarget.contains(ev.relatedTarget)
      )
        return;
      if (dropTarget() === id) setDropTarget(undefined);
    },
    onDrop: (ev: DragEvent) => {
      const source = dragging();
      if (!source) return;
      ev.preventDefault();
      clearDrag();
      if (source.projectId !== id) props.onMoveChat(source, id);
    },
  });

  const isProjectExpanded = (projectId: string) =>
    !(collapsedByProject()[projectId] ?? projectId !== props.activeProjectId);

  const toggleProjectExpanded = (projectId: string) => {
    setCollapsedByProject((prev) => ({
      ...prev,
      [projectId]: isProjectExpanded(projectId),
    }));
  };

  const handleSelectProjectRow = (projectId: string) => {
    setCollapsedByProject((prev) => ({ ...prev, [projectId]: false }));
    props.onSelectProject(projectId);
  };

  const handleCreateProject = (ev: SubmitEvent) => {
    ev.preventDefault();
    if (!props.isConnected || !props.canEdit) {
      return;
    }
    const rootPath = projectPath().trimStart();
    const name = projectName().trim() || inferProjectNameFromPath(rootPath);
    if (!name) {
      return;
    }
    const result = props.onCreateProject({
      additionalRootPaths: paths()
        .slice(1)
        .map((p) => p.path),
      name,
      rootPath,
      defaultBaseBranch: baseBranch().trim() || "main",
      defaultCoordinatorEngine: coordEngine(),
      defaultWorkerEngine: workerEngine(),
    });
    if (result && result.sent === false) {
      return;
    }
    // When parent manages ack-based reset via projectCreateReset, keep form intact until acked.
    if (props.projectCreateReset === undefined) {
      setProjectName("");
      setProjectNameEdited(false);
      setPaths([]);
      setNewProjectDialog(null);
    }
  };

  const workerInput = (projectId: string) => {
    if (!props.canEdit || !props.isConnected || projectId !== props.activeProjectId)
      return undefined;
    return buildWorkerThreadInput(
      projectId,
      effectiveLoadedProjectId(),
      getNewThreadDraft(projectId),
      props.repositories,
    );
  };

  const handleCreateThread = (projectId: string, ev: SubmitEvent) => {
    ev.preventDefault();
    const input = workerInput(projectId);
    if (!input) return;
    props.onCreateThread(input);
    setNewThreadDraftByProject((prev) =>
      resetNewThreadDraftInMap(prev, projectId, defaultWorkerEngineFor(projectId)),
    );
  };

  const connDotClass = () => {
    switch (props.connectionStatus) {
      case "connected":
        return "bg-(--success-fg)";
      case "connecting":
      case "reconnecting":
        return "bg-(--privileged-fg) animate-pulse";
      case "disconnected":
        return "bg-(--danger-fg)";
    }
  };

  const subscriptionList = (): readonly SubscriptionRecord[] => props.subscriptions ?? [];
  const enabledSubscriptionCount = createMemo(() => countEnabledSubscriptions(subscriptionList()));
  const modeLabel = (): ConnectionModeLabel => props.connectionModeLabel ?? "Local";

  const partitionedArenas = createMemo(() => {
    const open: ArenaGroup[] = [];
    const past: ArenaGroup[] = [];
    const openWorkerIds = new Set<string>();
    for (let i = 0; i < props.arenas.length; i += 1) {
      const arena = props.arenas[i];
      if (!arena) continue;
      if (arena.status === "ready" || arena.status === "running") {
        open.push(arena);
        for (let j = 0; j < arena.workerThreadIds.length; j += 1) {
          const workerId = arena.workerThreadIds[j];
          if (workerId !== undefined) {
            openWorkerIds.add(workerId);
          }
        }
      } else if (arena.status === "adopted" || arena.status === "discarded") {
        past.push(arena);
      }
    }
    return { open, past, openWorkerIds };
  });
  const openArenas = () => partitionedArenas().open;
  const pastArenas = () => partitionedArenas().past;
  const openArenaWorkerIds = () => partitionedArenas().openWorkerIds;
  const arenaRow = (arena: ArenaGroup) => (
    <button
      type="button"
      class="ap-nav-row"
      data-arena-item={arena.id}
      data-arena-status={arena.status}
      aria-current={!props.spaceActive && isArenaSelected(arena.id) ? "page" : undefined}
      title={`${arena.title} · ${arena.engines.join(" / ")}`}
      aria-label={tr("Open Arena: {p0}", { p0: arena.title })}
      onClick={() => props.onSelectArena(arena.id)}
    >
      <Icon name={GitCompare} size={15} />
      <span class="min-w-0 flex-1">
        <span class="block truncate">{arena.title}</span>
        <span class="block truncate text-xs text-(--fg-muted)">
          {arena.workerThreadIds.length} {tr("versions ·")} {ARENA_STATUS[arena.status]}
          <Show when={arena.repoId ? repoById().get(arena.repoId) : undefined}>
            {(repo) => ` · ${repositoryName(repo(), props.repositories)}`}
          </Show>
        </span>
      </span>
    </button>
  );

  const threadRow = (id: string) => {
    const unread = () => props.unread?.has(id);
    const item = createMemo(() => treeItemById().get(id), undefined, {
      equals: areTreeItemsVisuallyEqual,
    });
    const selected = () => isThreadSelected(id);
    const branch = () => props.worktreesByThread[id]?.branchName ?? item()?.worktreeBranch;
    const status = () => item()?.status ?? "idle";
    const coordinator = () => item()?.role === "coordinator";
    const chat = () => item()?.role === "chat";
    const provider = () => {
      const row = item();
      return row && row.role !== "coordinator" ? ENGINE_META[row.preferredEngine] : undefined;
    };
    const showStatus = () =>
      !coordinator() && (!chat() || (status() !== "idle" && status() !== "completed"));
    const hasBlockingRequest = () =>
      (item()?.pendingPermissionCount ?? 0) >
      (props.threadSummaries[id]?.pendingInteractiveCount ?? 0);
    const canMove = () =>
      chat() &&
      props.isConnected &&
      props.canEdit &&
      !props.movingChat &&
      !chatMoveBlockedReason(status()) &&
      !hasBlockingRequest();
    const source = (): MovableChat | undefined => {
      const t = item();
      if (t?.role !== "chat") return;
      return {
        id,
        projectId: t.projectId,
        title: t.title,
        ...(t.thread ? { revision: t.thread.revision } : {}),
      };
    };
    const targetLabel = () => {
      const thread = item()?.thread;
      if (thread?.role !== "worker" || thread.projectId !== props.activeProjectId) return undefined;
      if (props.repositories.length <= 1 && props.repositories.some((r) => r.id === thread.repoId))
        return undefined;
      return threadTarget(thread, props.repositories);
    };
    const title = () => item()?.title ?? id;
    const reminder = () => (status() === "archived" ? null : item()?.remindAt);
    const isRestartInterrupted = () => {
      if (status() !== "idle") {
        return false;
      }
      if (item()?.interruptedByRestart === true) {
        return true;
      }
      const latestTurn = props.latestTurnsByThread?.[id];
      return (
        latestTurn?.status === "interrupted" && isRestartInterruptReason(latestTurn.errorDetail)
      );
    };
    const dotStatus = (): Thread["status"] => (isRestartInterrupted() ? "needs_input" : status());
    const statusLabel = () => {
      const time = reminder();
      if (time) return formatReminderTime(time);
      if (isRestartInterrupted()) return tr("Interrupted");
      if (status() === "running")
        return runningLabel(props.latestTurnsByThread?.[id], props.runningNowMs);
      return locale() === "ja" ? tr(status()) : THREAD_LABEL[status()];
    };
    const canArchiveThisWorker = () =>
      !coordinator() &&
      !chat() &&
      status() !== "archived" &&
      status() !== "running" &&
      status() !== "queued" &&
      status() !== "awaiting_permission" &&
      !openArenaWorkerIds().has(id) &&
      item()?.projectId === props.activeProjectId &&
      props.isConnected &&
      props.canArchiveWorkers === true &&
      props.onArchiveWorkers !== undefined;
    const providerSummary = () => {
      const engine = provider();
      return engine ? `${engine.label} · ${statusLabel()}` : undefined;
    };
    const conflicts = () =>
      props.conflictsByThread[id]?.flatMap((c) => c.conflictingFiles).join(", ");
    return (
      <div class="ap-thread-row" data-reminder-thread={reminder() ? id : undefined}>
        <button
          type="button"
          data-thread-item="true"
          data-unread={unread() ? "true" : undefined}
          data-chat-item={chat() ? "true" : undefined}
          data-engine={provider()?.id}
          draggable={canMove()}
          onDragStart={(ev) => {
            const t = source();
            if (!t || !canMove() || !ev.dataTransfer) {
              ev.preventDefault();
              return;
            }
            ev.dataTransfer.effectAllowed = "move";
            ev.dataTransfer.setData("application/x-anyprojects-chat", id);
            setDragging(t);
          }}
          onDragEnd={clearDrag}
          data-thread-id={id}
          data-project-id={item()?.projectId}
          data-reminded-worker={reminder() ? id : undefined}
          data-archived-worker={status() === "archived" ? id : undefined}
          aria-current={!props.spaceActive && selected() ? "page" : undefined}
          title={[
            title(),
            providerSummary(),
            targetLabel(),
            branch(),
            item()?.thread?.remindNote,
            conflicts(),
          ]
            .filter(Boolean)
            .join("\n")}
          onClick={() => {
            const t = item();
            if (t) props.onSelectProjectThread(t.projectId, id);
          }}
        >
          <Show when={provider()} fallback={<Icon name={Blocks} size={15} />}>
            {(engine) => <ProviderIcon engine={engine().id} />}
          </Show>
          <span class="min-w-0 flex-1">
            <span class="flex items-center gap-1.5">
              <Show when={unread()}>
                <span
                  data-unread-dot="true"
                  aria-hidden="true"
                  class="h-2 w-2 shrink-0 rounded-full bg-(--accent-fg)"
                />
              </Show>
              <span
                class="ap-thread-title flex-1 truncate"
                classList={{ "font-semibold text-(--fg-default)": unread() }}
              >
                {coordinator() ? "Coordinator" : title()}
              </span>
              <Show when={unread() && (chat() || coordinator())}>
                <Badge tone="accent" data-unread-badge="true">
                  {tr("New")}
                </Badge>
              </Show>
              <Show when={showStatus() && !(item()?.conflictCount && status() === "completed")}>
                <span class="inline-flex shrink-0" aria-hidden="true">
                  <Show when={reminder()} fallback={<ThreadStatusDot status={dotStatus()} />}>
                    <Icon name={Clock3} size={14} />
                  </Show>
                </span>
              </Show>
            </span>
            <Show when={unread() && !chat() && !coordinator()}>
              <Badge tone="accent" class="mr-1" data-unread-badge="true">
                {tr("New")}
              </Badge>
            </Show>
            <Show
              when={
                (!coordinator() || props.threadSummaries[id]?.pendingInteractiveCount) &&
                item()?.pendingPermissionCount
              }
            >
              {(n) => (
                <Badge tone="accent" class="max-w-full">
                  {props.threadSummaries[id]?.pendingInteractiveCount
                    ? tr("{p0} pending", { p0: n() })
                    : tr(n() === 1 ? "{count} approval" : "{count} approvals", { count: n() })}
                </Badge>
              )}
            </Show>
            <Show when={chat()}>
              <span class="sr-only">{providerSummary()}</span>
            </Show>
            <Show when={!coordinator() && !chat()}>
              <span class="flex text-xs text-(--fg-muted)">
                <span class="truncate">{provider()?.label}</span>
                <span class="max-w-full shrink-0 truncate">&nbsp;· {statusLabel()}</span>
                <span class="flex-1 truncate">
                  {item()?.readOnly ? tr(" · Read only") : ""}
                  <Show when={targetLabel()} keyed>
                    {(target) => `\u00a0· ${target}`}
                  </Show>
                </span>
              </span>
            </Show>
            <Show when={item()?.conflictCount}>
              <span class="ap-worker-conflict">
                {tr("Worktree conflicts ·")} {item()?.conflictCount}
              </span>
            </Show>
          </span>
          <Show when={item()?.conflictCount}>
            <Icon
              name={TriangleAlert}
              size={15}
              class="text-(--danger-fg)"
              aria-label={tr("Worktree conflicts")}
            />
          </Show>
        </button>
        <Show when={chat() && props.canEdit}>
          <button
            type="button"
            class="ap-icon ap-chat-menu"
            aria-label={tr("Chat actions for {p0}", { p0: title() })}
            aria-haspopup="menu"
            aria-expanded={(() => {
              const pid = item()?.projectId;
              return pid !== undefined && isLibraryMenuOpen(buildLibraryMenuKey(pid, id));
            })()}
            title={tr("Chat actions")}
            disabled={!props.isConnected || props.movingChat}
            onClick={(event) => {
              const t = source();
              if (!t) return;
              setLibraryView({
                kind: "menu",
                anchor: event.currentTarget,
                chat: t,
                item: {
                  projectId: t.projectId,
                  name: t.title,
                  target: { kind: "chat", threadId: t.id },
                  version:
                    item()?.thread?.library?.version ??
                    props.threadSummaries[id]?.library?.version ??
                    0,
                },
                blocked: () => !!chatMoveBlockedReason(status()) || hasBlockingRequest(),
              });
            }}
          >
            <Icon name={Ellipsis} size={16} />
          </button>
        </Show>
        <Show when={canTrash() && item()?.role === "worker" && status() === "archived"}>
          <button
            type="button"
            class="ap-icon"
            data-trash-archived-worker={id}
            disabled={trashingWorkers().has(id)}
            aria-label={tr("Move worker to trash: {p0}", { p0: title() })}
            title={tr("Move to trash")}
            onClick={() =>
              trashWorkers([id], {
                type: "ManageLibraryItem",
                target: { kind: "worker", threadId: id },
                projectId: item()?.projectId ?? props.activeProjectId,
                action: { kind: "trash" },
                expectedVersion:
                  item()?.thread?.library?.version ??
                  props.threadSummaries[id]?.library?.version ??
                  0,
              })
            }
          >
            <Icon name={Trash2} size={14} />
          </button>
        </Show>
        <Show when={canArchiveThisWorker()}>
          <Show
            when={confirmArchiveThreadId() === id}
            fallback={
              <button
                type="button"
                class="ap-icon"
                data-archive-worker={id}
                aria-label={tr("Archive worker {p0}", { p0: title() })}
                title={
                  isSafeToQuickArchive(id)
                    ? tr("Archive worker")
                    : tr("Archive unmerged worker (requires confirmation; Git branch preserved)")
                }
                onClick={() => {
                  if (isSafeToQuickArchive(id)) {
                    props.onArchiveWorkers?.(item()?.projectId ?? props.activeProjectId, [id]);
                  } else {
                    setConfirmArchiveThreadId(id);
                  }
                }}
              >
                <Icon name={Archive} size={14} />
              </button>
            }
          >
            <div class="flex shrink-0 items-center gap-1">
              <button
                type="button"
                class="ap-small"
                data-confirm-archive-worker={id}
                title={tr("Archive unmerged worker (worktree removed, Git branch preserved)")}
                onClick={() => {
                  setConfirmArchiveThreadId(null);
                  props.onArchiveWorkers?.(item()?.projectId ?? props.activeProjectId, [id]);
                }}
              >
                {tr("Archive?")}
              </button>
              <button
                type="button"
                class="ap-small"
                data-cancel-archive-worker={id}
                aria-label={tr("Cancel archive")}
                onClick={() => setConfirmArchiveThreadId(null)}
              >
                {tr("Cancel")}
              </button>
            </div>
          </Show>
        </Show>
        <Show when={reminder() && item()?.projectId === props.activeProjectId}>
          <button
            type="button"
            data-reminder-wake={id}
            aria-label={tr("Wake Now: {p0}", { p0: title() })}
            class="ap-link"
            disabled={!props.isConnected || !props.canEdit}
            onClick={() => props.onCancelReminder(id)}
          >
            {tr("Wake")}
          </button>
        </Show>
      </div>
    );
  };

  return (
    <>
      <aside
        id="ap-left"
        tabindex="-1"
        hidden={!props.visible}
        class="ap-sidebar"
        aria-label={tr("Project navigation")}
      >
        <div class="ap-pane-head">
          <img
            src={`${import.meta.env.BASE_URL}anyprojects.svg`}
            width={28}
            height={28}
            class="shrink-0 select-none"
            alt=""
            aria-hidden="true"
            draggable={false}
          />
          <span class="text-base font-semibold tracking-tight">AnyProjects</span>
          <button
            type="button"
            class="ap-icon ml-auto"
            aria-label={tr("Close projects")}
            onClick={props.onClose}
          >
            <Icon name={PanelLeft} size={16} />
          </button>
        </div>
        <nav class="px-3 pt-3" aria-label={tr("Space")}>
          <Button
            class="w-full justify-start"
            variant={props.spaceActive ? "secondary" : "ghost"}
            data-space-nav="true"
            aria-current={props.spaceActive ? "page" : undefined}
            onClick={props.onSpace}
          >
            <Icon name={Blocks} size={16} />
            {tr("Space")}
            <Show when={props.spaceAttention > 0}>
              <Badge
                class="ml-auto"
                tone={props.spaceBlocking ? "privileged" : "accent"}
                aria-live="polite"
                aria-label={tr(
                  props.spaceAttention === 1
                    ? "{p0} project needs attention"
                    : "{p0} projects need attention",
                  { p0: props.spaceAttention },
                )}
              >
                {props.spaceAttention}
              </Badge>
            </Show>
          </Button>
        </nav>
        <div class="ap-scroll min-h-0 flex-1 overflow-y-auto p-3">
          <Show when={props.pool?.multiple() && props.pool}>
            {(pool) => <HostAttentionList pool={pool()} />}
          </Show>
          <section
            aria-label={tr("Chats")}
            class="ap-unfiled"
            data-drop-target={isDropTarget(CHAT_SCOPE)}
            {...dropZone(CHAT_SCOPE)}
          >
            <Show when={props.canEdit}>
              <button
                type="button"
                class="ap-nav-row ap-new-chat"
                onClick={() => props.onNewChat()}
              >
                <Icon name={SquarePen} size={16} /> {tr("New chat")}
              </button>
            </Show>
            <Show when={unfiled().length || dragging()}>
              <div class="ap-heading">
                <h2>{tr("Chats")}</h2>
              </div>
              <For each={unfiled()}>{threadRow}</For>
              <Show when={dragging() && dragging()?.projectId !== CHAT_SCOPE}>
                <span class="block px-2 py-3 text-xs text-(--accent-fg)">
                  {tr("Drop here to remove from project")}
                </span>
              </Show>
            </Show>
          </section>
          <div class="ap-heading">
            <h2>{tr("Projects")}</h2>
            <button
              type="button"
              class="ap-small"
              aria-label={tr("New project")}
              aria-haspopup="dialog"
              disabled={!props.canEdit}
              onClick={() => openProjectDialog()}
            >
              <Icon name={Plus} size={14} />
              {tr("Create new")}
            </button>
          </div>

          <Show when={props.canEdit && props.onGroupDialog}>
            <Button
              size="sm"
              variant="ghost"
              data-group-create=""
              disabled={!props.isConnected}
              onClick={() => props.onGroupDialog?.({ kind: "create" })}
            >
              <Icon name={Plus} size={14} />
              {tr("Create Group")}
            </Button>
          </Show>
          <div data-project-tree="true" class="space-y-2">
            <For each={rows()}>
              {(row) => {
                if (row === "ungrouped")
                  return (
                    <div class="ap-heading">
                      <h2>{tr("Ungrouped")}</h2>
                    </div>
                  );
                const projectId = row.slice(2);
                if (row.startsWith("g:")) {
                  const id = projectId;
                  const group = () => props.groups?.[id];
                  const expanded = () => !collapsedGroups().has(id);
                  const closed = () => props.groupClosedCounts?.[id] ?? 0;
                  return (
                    <div data-group-header={id}>
                      <div class="flex min-w-0 items-center">
                        <Button
                          size="icon"
                          variant="ghost"
                          data-group-toggle={id}
                          aria-label={tr("Toggle Group {p0}", { p0: group()?.name ?? id })}
                          aria-expanded={expanded()}
                          onClick={() =>
                            setCollapsedGroups((prev) => {
                              const next = new Set(prev);
                              if (!next.delete(id)) next.add(id);
                              return next;
                            })
                          }
                        >
                          <Icon
                            name={ChevronDown}
                            size={14}
                            class={expanded() ? "" : "-rotate-90"}
                          />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          class="min-w-0 flex-1 justify-start"
                          data-open-group={id}
                          aria-current={props.selectedGroup === id ? "page" : undefined}
                          title={group()?.name}
                          onClick={() => props.onGroupHome?.(id, false)}
                        >
                          <strong class="truncate">{group()?.name}</strong>
                        </Button>
                        <Show when={props.canEdit}>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={tr("New project in {p0}", { p0: group()?.name ?? id })}
                            onClick={() => props.onGroupHome?.(id, true)}
                          >
                            <Icon name={Plus} size={14} />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-haspopup="menu"
                            aria-label={tr("Group actions for {p0}", { p0: group()?.name ?? id })}
                            onClick={(e) => {
                              const g = group();
                              if (!g || !("version" in g)) return;
                              setLibraryView({
                                kind: "menu",
                                anchor: e.currentTarget,
                                blocked: () => false,
                                item: {
                                  name: g.name,
                                  projectId: GLOBAL_SCOPE,
                                  target: { kind: "repo_group", repoGroupId: id },
                                  version: g.library?.version ?? 0,
                                },
                              });
                            }}
                          >
                            <Icon name={Ellipsis} size={16} />
                          </Button>
                        </Show>
                      </div>
                      <Show when={props.canEdit && closed() > 0}>
                        <Badge data-group-closed="">{tr("✓ {p0} closed", { p0: closed() })}</Badge>
                      </Show>
                    </div>
                  );
                }
                const project = () => projectById().get(projectId);
                const isActive = () => isActiveProject(projectId);
                const expanded = () => isProjectExpanded(projectId);
                const unreadIds = createMemo(() =>
                  Array.from(props.unread ?? []).filter(
                    (id) => props.threadSummaries[id]?.projectId === projectId,
                  ),
                );
                const projectItems = () => treeByProject()[projectId] ?? [];
                const surfaceCount = createMemo(() =>
                  projectItems().reduce(
                    (sum, t) => sum + (props.threadSummaries[t.id]?.pendingInteractiveCount ?? 0),
                    0,
                  ),
                );
                const stats = createMemo(
                  () => computeProjectAggregateStatus(projectItems()),
                  undefined,
                  {
                    equals: areAggregateStatusEqual,
                  },
                );
                const ExpandedProjectThreads = () => {
                  let workerFrame: HTMLSpanElement | undefined;
                  const partitioned = createMemo(() => partitionProjectTreeThreads(projectItems()));
                  const coordinatorIds = createMemo(
                    () => partitioned().coordinators.map((i) => i.id),
                    undefined,
                    { equals: areStringListsEqual },
                  );
                  const chatIds = createMemo(
                    () => partitioned().chats.map((t) => t.id),
                    undefined,
                    {
                      equals: areStringListsEqual,
                    },
                  );
                  const activeWorkerIds = createMemo(
                    () => {
                      const workers = partitioned().activeWorkers;
                      if (workers.length === 0) {
                        return [];
                      }
                      const grouped = isActive() ? openArenaWorkerIds() : null;
                      if (!grouped || grouped.size === 0) {
                        return workers.map((w) => w.id);
                      }
                      const selectedId = props.selectedThreadId;
                      const out: string[] = [];
                      for (let i = 0; i < workers.length; i += 1) {
                        const w = workers[i];
                        if (
                          w &&
                          (!grouped.has(w.id) ||
                            selectedId === w.id ||
                            w.pendingPermissionCount > 0)
                        ) {
                          out.push(w.id);
                        }
                      }
                      return out;
                    },
                    undefined,
                    { equals: areStringListsEqual },
                  );
                  const remindedWorkerIds = createMemo(
                    () => partitioned().remindedWorkers.map((i) => i.id),
                    undefined,
                    { equals: areStringListsEqual },
                  );
                  const archivedWorkerIds = createMemo(
                    () => partitioned().archivedWorkers.map((i) => i.id),
                    undefined,
                    { equals: areStringListsEqual },
                  );
                  const pastArenasOpen = () =>
                    pastArenasOpenByProject()[projectId] ??
                    pastArenas().some((a) => a.id === props.selectedArenaId);
                  const archivedOpen = () => archivedOpenByProject()[projectId] === true;
                  const threadDraft = () => getNewThreadDraft(projectId);
                  const loaded = () => projectId === effectiveLoadedProjectId();

                  return (
                    <div class="ap-threads">
                      <For each={coordinatorIds()}>{threadRow}</For>
                      <Show when={props.canEdit || chatIds().length}>
                        <div class="ap-heading">
                          <span>{tr("Chats")}</span>
                          <Show when={props.canEdit}>
                            <button
                              type="button"
                              class="ap-heading-action"
                              aria-label={tr("New chat in {p0}", {
                                p0: project()?.name ?? projectId,
                              })}
                              title={tr("New chat in {p0}", {
                                p0: project()?.name ?? projectId,
                              })}
                              onClick={() => props.onNewChat(projectId)}
                            >
                              <Icon name={Plus} size={14} />
                            </button>
                          </Show>
                        </div>
                        <For each={chatIds()}>{threadRow}</For>
                      </Show>
                      <div class="ap-heading">
                        <span>
                          {tr("Workers")}
                          <Show when={activeWorkerIds().length > 0}>
                            {" · "}
                            <span data-worker-count="true">{activeWorkerIds().length}</span>
                          </Show>
                        </span>
                        <div class="flex items-center gap-1">
                          <Show
                            when={(() => {
                              if (
                                !isActive() ||
                                !props.isConnected ||
                                props.canArchiveWorkers !== true ||
                                !props.onArchiveWorkers
                              ) {
                                return undefined;
                              }
                              const completedIds = activeWorkerIds().filter((wid) => {
                                const w = treeItemById().get(wid);
                                return (
                                  w?.status === "completed" &&
                                  !openArenaWorkerIds().has(wid) &&
                                  isSafeToQuickArchive(wid)
                                );
                              });
                              return completedIds.length > 0 ? completedIds : undefined;
                            })()}
                          >
                            {(completedIds) => (
                              <button
                                type="button"
                                class="ap-small"
                                data-cleanup-completed-workers={projectId}
                                aria-label={tr("Archive completed workers")}
                                onClick={() => props.onArchiveWorkers?.(projectId, completedIds())}
                              >
                                {tr("Clean up (")}
                                {completedIds().length})
                              </button>
                            )}
                          </Show>
                          <Show when={isActive() && props.canEdit}>
                            <button
                              type="button"
                              class="ap-heading-action"
                              data-new-worker-toggle="true"
                              aria-expanded={threadDraft().open}
                              aria-label={
                                threadDraft().open ? tr("Cancel new worker") : tr("New worker")
                              }
                              title={
                                threadDraft().open ? tr("Cancel new worker") : tr("New worker")
                              }
                              onClick={(ev) => {
                                updateNewThreadDraft(projectId, { open: !threadDraft().open });
                                document.getElementById("new-worker-title")?.focus();
                                if (threadDraft().open) revealInline(ev, workerFrame);
                              }}
                            >
                              <Show
                                when={threadDraft().open}
                                fallback={<Icon name={Plus} size={14} />}
                              >
                                <Icon name={X} size={14} />
                              </Show>
                            </button>
                          </Show>
                        </div>
                      </div>
                      <Show when={isActive() && threadDraft().open}>
                        <form
                          onSubmit={(ev) => handleCreateThread(projectId, ev)}
                          class="relative isolate mb-2 space-y-2 rounded-lg border border-transparent p-2"
                        >
                          <span
                            aria-hidden="true"
                            ref={workerFrame}
                            class="ap-form-frame border border-(--border-subtle) bg-(--bg-canvas)"
                          />
                          <Input
                            type="text"
                            id="new-worker-title"
                            aria-label={tr("Worker task title")}
                            placeholder={tr("Worker task title")}
                            value={threadDraft().title}
                            onInput={(ev) =>
                              updateNewThreadDraft(projectId, { title: ev.currentTarget.value })
                            }
                            class="w-full"
                            required
                          />
                          <ModelPicker
                            scope={projectId}
                            history={props.modelHistory}
                            engineUsage={props.engineUsage}
                            engineCircuits={props.engineCircuits}
                            usageNowMs={props.usageNowMs}
                            value={{
                              engine: threadDraft().engine,
                              model: threadDraft().model || null,
                              effort: threadDraft().effort || null,
                            }}
                            disabled={!props.isConnected || !props.canEdit}
                            remembered={(engine) =>
                              engine === threadDraft().engine
                                ? threadDraft()
                                : threadDraft().modelByEngine?.[engine]
                            }
                            onChoose={(next) =>
                              updateNewThreadDraft(projectId, {
                                engine: next.engine,
                                model: next.model ?? "",
                                effort: next.effort ?? "",
                              })
                            }
                          />
                          <Show
                            when={
                              loaded() && (props.repositories.length > 0 || !!threadDraft().repoId)
                            }
                            fallback={
                              <p class="text-xs text-(--fg-muted)">
                                {loaded()
                                  ? tr("Private workspace · No Git")
                                  : tr("Loading repositories…")}
                              </p>
                            }
                          >
                            <RepositorySelect
                              label={tr("Worker target")}
                              repositories={props.repositories}
                              value={threadDraft().repoId}
                              onChange={(repoId) => updateNewThreadDraft(projectId, { repoId })}
                            />
                          </Show>
                          <Show
                            when={
                              loaded() &&
                              props.repositories.some(
                                (r) =>
                                  r.kind !== "folder" &&
                                  (threadDraft().repoId === undefined
                                    ? r.isPrimary
                                    : r.id === threadDraft().repoId),
                              )
                            }
                          >
                            <label class="flex items-center gap-1.5 text-xs text-(--fg-default) select-none">
                              <input
                                type="checkbox"
                                aria-label={tr("Create Isolated Worktree")}
                                checked={threadDraft().createWorktree}
                                onChange={(ev) =>
                                  updateNewThreadDraft(projectId, {
                                    createWorktree: ev.currentTarget.checked,
                                  })
                                }
                                class="rounded border-(--border-strong) bg-(--bg-well) accent-(--success-fg)"
                              />
                              {tr("Isolated Git Worktree")}
                            </label>
                          </Show>
                          <p class="text-xs leading-snug text-(--fg-muted)">
                            {tr(
                              "This creates a separate conversation without adding a task to the board.",
                            )}
                          </p>
                          <Button
                            size="sm"
                            type="submit"
                            disabled={!workerInput(projectId)}
                            variant="primary"
                            class="w-full h-auto min-h-8 py-1 whitespace-normal"
                          >
                            {tr("Add")}
                          </Button>
                        </form>
                      </Show>

                      <section aria-label={tr("Workers")}>
                        <For each={activeWorkerIds()}>{threadRow}</For>
                      </section>
                      <Show when={isActive() && props.arenas.length}>
                        <section aria-label={tr("Arenas")}>
                          <Show when={openArenas().length > 0}>
                            <div class="ap-heading">{tr("Comparisons")}</div>
                            <For each={openArenas()}>{arenaRow}</For>
                          </Show>
                          <Show when={pastArenas().length}>
                            <div class="ap-tree-disclosure-row">
                              <button
                                type="button"
                                class="ap-tree-toggle flex-1"
                                aria-expanded={pastArenasOpen()}
                                onClick={() =>
                                  setPastArenasOpenByProject((prev) => ({
                                    ...prev,
                                    [projectId]: !pastArenasOpen(),
                                  }))
                                }
                              >
                                <Icon name={ChevronDown} size={13} class="ap-tree-chevron" />
                                <span class="ap-tree-toggle-label">{tr("Past comparisons")}</span>
                                <span class="ap-tree-count">{pastArenas().length}</span>
                              </button>
                              <Show when={canTrash()}>
                                <button
                                  class="ap-tree-trash-btn"
                                  type="button"
                                  data-clear-past-arenas={projectId}
                                  aria-label={tr("Move past comparisons to trash")}
                                  title={tr("Move past comparisons to trash")}
                                  onClick={() =>
                                    setClearArenas({
                                      projectId,
                                      ids: pastArenas().map((a) => a.id),
                                    })
                                  }
                                >
                                  <Icon name={Trash2} size={13.5} />
                                </button>
                              </Show>
                            </div>
                            <Show when={pastArenasOpen()}>
                              <For each={pastArenas()}>
                                {(arena) => (
                                  <div class="ap-thread-row">
                                    {arenaRow(arena)}
                                    <Show when={canTrash()}>
                                      <button
                                        type="button"
                                        class="ap-icon"
                                        data-trash-past-arena={arena.id}
                                        disabled={trashingArenas().has(arena.id)}
                                        aria-label={tr("Move comparison to trash: {p0}", {
                                          p0: arena.title,
                                        })}
                                        title={tr("Move to trash")}
                                        onClick={() =>
                                          trashArenas([arena.id], {
                                            type: "ManageLibraryItem",
                                            target: { kind: "arena", arenaGroupId: arena.id },
                                            projectId: arena.projectId,
                                            action: { kind: "trash" },
                                            expectedVersion: arena.library?.version ?? 0,
                                          })
                                        }
                                      >
                                        <Icon name={Trash2} size={14} />
                                      </button>
                                    </Show>
                                  </div>
                                )}
                              </For>
                            </Show>
                          </Show>
                        </section>
                      </Show>
                      <Show when={remindedWorkerIds().length}>
                        <section aria-label={tr("Reminders")}>
                          <div class="ap-heading">{tr("Reminders")}</div>
                          <For each={remindedWorkerIds()}>{threadRow}</For>
                        </section>
                      </Show>
                      <Show when={archivedWorkerIds().length}>
                        <div class="ap-tree-disclosure-row">
                          <button
                            type="button"
                            class="ap-tree-toggle flex-1"
                            aria-expanded={archivedOpen()}
                            onClick={() =>
                              setArchivedOpenByProject((prev) => ({
                                ...prev,
                                [projectId]: !archivedOpen(),
                              }))
                            }
                          >
                            <Icon name={ChevronDown} size={13} class="ap-tree-chevron" />
                            <span class="ap-tree-toggle-label">{tr("Archived")}</span>
                            <span class="ap-tree-count">{archivedWorkerIds().length}</span>
                          </button>
                          <Show when={canTrash()}>
                            <button
                              class="ap-tree-trash-btn"
                              type="button"
                              data-clear-archived-workers={projectId}
                              aria-label={tr("Move archived workers to trash")}
                              title={tr("Move archived workers to trash")}
                              onClick={() =>
                                setClearWorkers({ projectId, ids: [...archivedWorkerIds()] })
                              }
                            >
                              <Icon name={Trash2} size={13.5} />
                            </button>
                          </Show>
                        </div>
                        <Show when={archivedOpen()}>
                          <For each={archivedWorkerIds()}>{threadRow}</For>
                        </Show>
                      </Show>
                    </div>
                  );
                };

                return (
                  <section
                    data-project-node={projectId}
                    data-drop-target={isDropTarget(projectId)}
                    {...dropZone(projectId)}
                    data-active-project={isActive() ? "true" : "false"}
                  >
                    <div class="ap-folder">
                      <div class="flex min-w-0 flex-1 items-center gap-1.5">
                        <button
                          type="button"
                          class="ap-icon"
                          aria-expanded={expanded()}
                          aria-label={tr("Toggle project {p0}", {
                            p0: project()?.name ?? projectId,
                          })}
                          onClick={() => toggleProjectExpanded(projectId)}
                        >
                          <Show when={expanded()} fallback={<Icon name={Folder} size={16} />}>
                            <Icon name={FolderOpen} size={16} />
                          </Show>
                        </button>
                        <button
                          type="button"
                          class="min-w-0 flex-1 truncate py-2 text-left"
                          classList={{
                            "font-medium": !unreadIds().length,
                            "font-semibold text-(--fg-default)": !!unreadIds().length,
                          }}
                          aria-label={tr("Select project {p0}", {
                            p0: project()?.name ?? projectId,
                          })}
                          title={project()?.name}
                          onClick={() => handleSelectProjectRow(projectId)}
                        >
                          {project()?.name ?? projectId}
                        </button>
                      </div>
                      <div class="flex shrink-0 items-center gap-1">
                        <Show when={(!expanded() || !isActive()) && unreadIds()[0]}>
                          {(id) => (
                            <button
                              type="button"
                              aria-label={tr("{p0} unread threads", { p0: unreadIds().length })}
                              onClick={() => props.onSelectProjectThread(projectId, id())}
                            >
                              <Badge
                                tone="accent"
                                class="items-center gap-1"
                                data-project-unread={projectId}
                              >
                                <span
                                  data-unread-dot="true"
                                  aria-hidden="true"
                                  class="h-2 w-2 shrink-0 rounded-full bg-(--accent-fg)"
                                />
                                {unreadIds().length}
                              </Badge>
                            </button>
                          )}
                        </Show>
                        <Show when={stats().runningCount > 0}>
                          <Badge
                            tone="accent"
                            title={tr("{count} running", { count: stats().runningCount })}
                            class="items-center gap-1 font-mono"
                          >
                            <span class="h-1.5 w-1.5 rounded-full bg-(--accent-fg) animate-pulse" />
                            {stats().runningCount}
                          </Badge>
                        </Show>
                        <Show
                          when={(!isActive() || !expanded()) && stats().pendingPermissionCount > 0}
                        >
                          <button
                            type="button"
                            title={
                              surfaceCount()
                                ? tr("{p0} pending", { p0: stats().pendingPermissionCount })
                                : tr("{p0} awaiting permission — click to review", {
                                    p0: stats().pendingPermissionCount,
                                  })
                            }
                            aria-label={
                              surfaceCount()
                                ? `${project()?.name ?? projectId} · ${tr("{p0} pending", { p0: stats().pendingPermissionCount })}`
                                : tr("Review {p0} pending permissions in {p1}", {
                                    p0: stats().pendingPermissionCount,
                                    p1: project()?.name ?? projectId,
                                  })
                            }
                            onClick={(ev) => {
                              ev.stopPropagation();
                              const awaitingItem = projectItems().find(
                                (entry) => entry.pendingPermissionCount > 0,
                              );
                              if (props.onSelectPermissionTarget) {
                                props.onSelectPermissionTarget(projectId, awaitingItem?.id);
                              } else if (awaitingItem) {
                                props.onSelectProjectThread(projectId, awaitingItem.id);
                              } else {
                                handleSelectProjectRow(projectId);
                              }
                            }}
                            class="ap-permission-button group grid shrink-0 place-items-center"
                          >
                            <Badge tone="privileged" class="ap-project-count">
                              {stats().pendingPermissionCount}
                            </Badge>
                          </button>
                        </Show>
                        <Show when={(!isActive() || !expanded()) && stats().conflictCount > 0}>
                          <Badge
                            title={tr("{count} conflicts", { count: stats().conflictCount })}
                            tone="danger"
                            class="font-mono"
                          >
                            !
                          </Badge>
                        </Show>
                        <Show when={props.canEdit}>
                          <button
                            type="button"
                            class="ap-icon ap-project-menu"
                            aria-label={tr("Project actions for {p0}", {
                              p0: project()?.name ?? projectId,
                            })}
                            title={tr("Project actions")}
                            aria-haspopup="menu"
                            aria-expanded={isLibraryMenuOpen(buildLibraryMenuKey(projectId))}
                            disabled={!props.isConnected || props.movingChat}
                            onClick={(event) => {
                              const p = project();
                              if (!p) return;
                              setLibraryView({
                                kind: "menu",
                                anchor: event.currentTarget,
                                item: {
                                  projectId,
                                  name: p.name,
                                  target: { kind: "project" },
                                  version: p.library?.version ?? 0,
                                },
                                blocked: () =>
                                  stats().runningCount > 0 ||
                                  stats().pendingPermissionCount > surfaceCount(),
                              });
                            }}
                          >
                            <Icon name={Ellipsis} size={16} />
                          </button>
                        </Show>
                      </div>
                    </div>

                    <Show when={expanded()}>
                      <ExpandedProjectThreads />
                    </Show>
                  </section>
                );
              }}
            </For>
          </div>
          <Show when={props.activeProjectId && props.activeProjectId !== CHAT_SCOPE}>
            <section aria-label={tr("Subscriptions")} class="ap-subscriptions">
              <button
                type="button"
                aria-label={tr("Manage Subscriptions")}
                class="ap-nav-row"
                onClick={() => props.onOpenSubscriptions?.()}
              >
                <Icon name={Radio} size={16} />
                {tr("Subscriptions")}
                <span
                  class="ml-auto text-xs text-(--fg-muted)"
                  data-subscription-summary={`${enabledSubscriptionCount()}/${subscriptionList().length}`}
                >
                  {enabledSubscriptionCount()}/{subscriptionList().length}
                </span>
              </button>
              <Show when={subscriptionList().length}>
                <details>
                  <summary class="px-3 py-1 text-xs text-(--fg-muted)">{tr("Sources")}</summary>
                  <For each={subscriptionList()}>
                    {(sub) => (
                      <button
                        type="button"
                        data-sidebar-subscription={sub.id}
                        aria-label={tr("Subscription: {p0}", { p0: sub.name })}
                        onClick={() => props.onOpenSubscriptions?.()}
                        class={`flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-(--bg-canvas) ${
                          sub.enabled ? "text-(--fg-default)" : "text-(--fg-muted)"
                        }`}
                      >
                        <span
                          class={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            sub.lastError
                              ? "bg-(--danger-fg)"
                              : sub.enabled
                                ? "bg-(--success-fg)"
                                : "bg-(--fg-subtle)"
                          }`}
                        />
                        <SubscriptionSourceBadge source={sub.source} />
                        <span class="min-w-0 flex-1 truncate text-xs">{sub.name}</span>
                        <Show when={isUntrustedSubscription(sub)}>
                          <Badge
                            tone="untrusted"
                            title={tr("Untrusted external source")}
                            class="shrink-0 font-mono font-bold"
                          >
                            {tr("UNTRUSTED")}
                          </Badge>
                        </Show>
                      </button>
                    )}
                  </For>
                </details>
              </Show>
            </section>
          </Show>
        </div>
        <footer>
          <Show when={props.canEdit}>
            <div class="ap-library-nav">
              <button
                type="button"
                class="ap-nav-row"
                aria-haspopup="dialog"
                onClick={() => setLibraryView({ kind: "list", status: "archived" })}
              >
                <Icon name={Archive} size={16} />
                {tr("Archive")}
              </button>
              <button
                type="button"
                class="ap-nav-row"
                aria-haspopup="dialog"
                onClick={() => setLibraryView({ kind: "list", status: "trashed" })}
              >
                <Icon name={Trash2} size={16} />
                {tr("Trash")}
              </button>
            </div>
          </Show>
          <TourButton sidebar onOpen={props.onOpenTour} />
          <Show when={props.onOpenUsage}>
            {(openUsage) => {
              const summary = createMemo(() =>
                buildEngineUsageFooterSummary(
                  props.engineUsage ?? null,
                  props.engineCircuits ?? {},
                  props.usageNowMs ?? Date.now(),
                ),
              );
              return (
                <button
                  type="button"
                  class="ap-nav-row ap-usage-trigger"
                  aria-label={
                    summary().alertHeadline
                      ? tr("Engine usage ({p0})", { p0: summary().alertHeadline })
                      : tr("Engine usage")
                  }
                  title={summary().alertHeadline ?? tr("Engine usage")}
                  aria-haspopup="dialog"
                  data-usage-attention={summary().hasAttention ? "true" : "false"}
                  onClick={(ev) => openUsage()(ev.currentTarget)}
                >
                  <Icon name={Gauge} size={16} />
                  <span class="ap-usage-label">{tr("Usage")}</span>
                  <span class="ap-usage-trigger-right">
                    <Show when={summary().compactAlertHeadline ?? summary().alertHeadline}>
                      {(headline) => (
                        <span class="ap-usage-alert-text" data-tone={summary().alertTone}>
                          {headline()}
                        </span>
                      )}
                    </Show>
                    <span class="ap-usage-dots" aria-hidden="true">
                      <For each={summary().indicators}>
                        {(item) => (
                          <span
                            class="ap-usage-dot"
                            data-usage-dot={item.engine}
                            data-tone={item.tone}
                            title={item.label}
                          />
                        )}
                      </For>
                    </span>
                  </span>
                </button>
              );
            }}
          </Show>
          <button type="button" class="ap-nav-row" onClick={() => props.onOpenPanel("settings")}>
            <Icon name={Settings2} size={16} />
            {tr("Settings & status")}
            <Show when={props.unsavedSettings}>
              <span class="ap-unsaved" title={tr("Unsaved project settings draft")} />
            </Show>
          </button>
          <Show when={props.desktopHostsSnapshot}>
            {(snapshot) => {
              const endpoint = () => snapshot().endpoint;
              const hostDisplayName = () =>
                props.pool?.currentLabel()?.name ??
                formatDesktopHostDisplayName({
                  isLocal: endpoint().isLocal,
                  name: endpoint().hostName,
                });
              const tunnelDot = () => {
                const state = endpoint().tunnelState;
                if (state === "starting") return "bg-(--privileged-fg) animate-pulse";
                if (state === "error") return "bg-(--danger-fg)";
                return endpoint().isLocal ? "bg-(--fg-subtle)" : "bg-(--accent-fg)";
              };
              return (
                <button
                  type="button"
                  class="ap-nav-row"
                  data-desktop-host-switcher="true"
                  title={
                    endpoint().errorMessage
                      ? tr("Host: {p0} ({p1})", {
                          p0: hostDisplayName(),
                          p1: endpoint().errorMessage,
                        })
                      : tr("Switch host (current: {p0})", { p0: hostDisplayName() })
                  }
                  onClick={() => props.onOpenDesktopHosts?.()}
                >
                  <Icon name={endpoint().isLocal ? Laptop : Server} size={16} />
                  <span class="min-w-0 flex-1 truncate text-left">{hostDisplayName()}</span>
                  <Show when={!endpoint().isLocal}>
                    <Badge tone="accent" class="font-mono uppercase">
                      {endpoint().tunnelState === "starting"
                        ? "SSH…"
                        : endpoint().tunnelState === "error"
                          ? tr("Err")
                          : tr("Remote")}
                    </Badge>
                  </Show>
                  <span class={`h-2 w-2 shrink-0 rounded-full ${tunnelDot()}`} />
                </button>
              );
            }}
          </Show>
          <button
            type="button"
            class="ap-nav-row"
            title={tr("Remote access and pairing")}
            onClick={() => props.onOpenPanel("remote")}
          >
            <Icon name={Monitor} size={16} />
            <span
              role="status"
              aria-label={tr("Connection Mode")}
              data-connection-mode={modeLabel()}
            >
              {tr(modeLabel())}
            </span>
            <Show when={props.isDraining}>
              <span data-draining-badge="true">{tr("Draining")}</span>
            </Show>
            <span
              class={`ml-auto h-2 w-2 rounded-full ${connDotClass()}`}
              data-connection-status={props.connectionStatus}
              title={`WebSocket: ${tr(props.connectionStatus)}`}
            />
            <span class="sr-only">{tr(props.connectionStatus)}</span>
          </button>
        </footer>
      </aside>
      <Show when={clearArenas()} keyed>
        {(selection) => (
          <ConfirmAction
            title={tr("Move past comparisons to trash")}
            description={tr(
              "Move {p0} past comparisons to trash? You can restore them for 30 days.",
              { p0: selection.ids.length },
            )}
            action={tr("Move to trash")}
            disabled={!canTrash() || selection.ids.some((id) => trashingArenas().has(id))}
            onClose={() => setClearArenas(undefined)}
            onConfirm={() =>
              trashArenas(selection.ids, {
                type: "TrashPastArenas",
                projectId: selection.projectId,
                arenaGroupIds: selection.ids,
              })
            }
          />
        )}
      </Show>
      <Show when={clearWorkers()} keyed>
        {(selection) => (
          <ConfirmAction
            title={tr("Move archived workers to trash")}
            description={tr(
              "Move {p0} archived workers to trash? You can restore them for 30 days.",
              { p0: selection.ids.length },
            )}
            action={tr("Move to trash")}
            disabled={!canTrash() || selection.ids.some((id) => trashingWorkers().has(id))}
            onClose={() => setClearWorkers(undefined)}
            onConfirm={() =>
              trashWorkers(selection.ids, {
                type: "TrashArchivedWorkers",
                projectId: selection.projectId,
                workerThreadIds: selection.ids,
              })
            }
          />
        )}
      </Show>
      <Show when={trashError()}>
        {(failure) => (
          <ConfirmationDialog title={tr("Move to trash")} onClose={() => setTrashError(undefined)}>
            <p role="alert">{failure()}</p>
          </ConfirmationDialog>
        )}
      </Show>
      <Show when={libraryView()} keyed>
        {(initial) => (
          <LazyPanelBoundary
            modal
            title={tr("Couldn't load Library.")}
            onDismiss={() => setLibraryView(undefined)}
          >
            <LibraryDialog
              initial={initial}
              items={props.libraryItems}
              groups={props.groups}
              onGroupDialog={props.onGroupDialog}
              projects={props.projects}
              connected={props.isConnected && props.canEdit}
              onManage={props.onManage}
              onMove={props.onMoveChat}
              onClose={() => setLibraryView(undefined)}
            />
          </LazyPanelBoundary>
        )}
      </Show>
      <Show when={newProjectDialog()} keyed>
        {(dialogState) => (
          <LazyPanelBoundary
            modal
            title={tr("Couldn't load New Project dialog.")}
            onDismiss={() => setNewProjectDialog(null)}
          >
            <NewProjectDialog
              focusPath={dialogState.focusPath}
              projectName={projectName()}
              paths={paths()}
              listDirectory={props.listDirectory}
              {...(props.pickDirectories ? { pickDirectories: props.pickDirectories } : {})}
              baseBranch={baseBranch()}
              coordEngine={coordEngine()}
              workerEngine={workerEngine()}
              creatingProject={props.creatingProject}
              projectCreateError={props.projectCreateError}
              isConnected={props.isConnected}
              canEdit={props.canEdit}
              inferName={inferProjectNameFromPath}
              onProjectNameInput={(value) => {
                setProjectNameEdited(value.trim().length > 0);
                setProjectName(value);
              }}
              onPathsChange={(next) => {
                setPaths(next);
                const path = next[0]?.path ?? "";
                if (!projectNameEdited()) setProjectName(inferProjectNameFromPath(path));
              }}
              onBaseBranchInput={setBaseBranch}
              onCoordEngineChange={setCoordEngine}
              onWorkerEngineChange={setWorkerEngine}
              onSubmit={handleCreateProject}
              onClose={() => setNewProjectDialog(null)}
            />
          </LazyPanelBoundary>
        )}
      </Show>
    </>
  );
}
