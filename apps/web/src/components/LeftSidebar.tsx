import {
  ALL_ENGINE_IDS,
  type ArenaGroup,
  type ArenaStatus,
  type EngineId,
  type Project,
  type ProjectThreadSummary,
  type SubscriptionRecord,
  type Thread,
  type ThreadConflictInfo,
  type ThreadWorktreeInfo,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { ConnectionModeLabel } from "../remote-auth.js";
import type { ConnectionStatus } from "../ws-client.js";
import { formatMiddleTruncate } from "./ChatTimeline.js";
import { ConflictBadge, ENGINE_META, EngineBadge, ThreadStatusDot } from "./EngineBadge.js";
import {
  countEnabledSubscriptions,
  isUntrustedSubscription,
  SubscriptionSourceBadge,
} from "./SubscriptionsPanel.js";

const EFFORT_OPTIONS = ["", "low", "medium", "high", "xhigh"] as const;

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
  readonly activeWorkers: readonly ProjectTreeThreadItem[];
  readonly remindedWorkers: readonly ProjectTreeThreadItem[];
  readonly archivedWorkers: readonly ProjectTreeThreadItem[];
} {
  const coordinators: ProjectTreeThreadItem[] = [];
  const activeWorkers: ProjectTreeThreadItem[] = [];
  const remindedWorkers: ProjectTreeThreadItem[] = [];
  const archivedWorkers: ProjectTreeThreadItem[] = [];

  for (const item of items) {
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

  remindedWorkers.sort(
    (a, b) =>
      (a.remindAt ?? Number.MAX_SAFE_INTEGER) - (b.remindAt ?? Number.MAX_SAFE_INTEGER) ||
      a.id.localeCompare(b.id),
  );

  return { coordinators, activeWorkers, remindedWorkers, archivedWorkers };
}

export function computePendingPermissionCountsForLoadedProject(
  permissions: Readonly<Record<string, { readonly threadId: string; readonly status: string }>>,
  threadsById: Readonly<Record<string, Thread>>,
  loadedProjectId: string | null,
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
      pendingPermissionCount: params.pendingPermissionCountByThread[thread.id] ?? 0,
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
      pendingPermissionCount: summary.pendingPermissionCount,
      conflictCount: summary.conflictCount,
      createdAt: summary.updatedAt,
    };
    const existingList = byProject[summary.projectId];
    if (existingList) {
      existingList.push(summaryItem);
    } else {
      byProject[summary.projectId] = [summaryItem];
    }
  }

  for (const list of Object.values(byProject)) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  return byProject;
}

export function formatReminderTime(remindAt: number | null): string {
  if (remindAt === null || !Number.isFinite(remindAt)) {
    return "Scheduled";
  }
  const date = new Date(remindAt);
  if (Number.isNaN(date.getTime())) {
    return "Scheduled";
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hours}:${minutes}`;
}

function arenaBadgeClass(status: ArenaStatus): string {
  switch (status) {
    case "running":
      return "bg-sky-500/15 text-sky-300 border-sky-500/30";
    case "ready":
      return "bg-indigo-500/15 text-indigo-300 border-indigo-500/30";
    case "adopted":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    case "discarded":
      return "bg-zinc-800 text-zinc-400 border-zinc-700";
  }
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

export interface NewThreadEngineConfig {
  readonly model: string;
  readonly effort: string;
}

export interface NewThreadDraft {
  readonly open: boolean;
  readonly title: string;
  readonly engine: EngineId;
  readonly model: string;
  readonly effort: string;
  readonly modelByEngine?: Readonly<Partial<Record<EngineId, NewThreadEngineConfig>>> | undefined;
  readonly createWorktree: boolean;
}

export const DEFAULT_NEW_THREAD_DRAFT: NewThreadDraft = {
  open: false,
  title: "",
  engine: "codex",
  model: "",
  effort: "",
  createWorktree: true,
};

export function getNewThreadDraftFromMap(
  map: Readonly<Record<string, NewThreadDraft>>,
  projectId: string,
  defaultWorkerEngine: EngineId = "codex",
): NewThreadDraft {
  return (
    map[projectId] ?? {
      ...DEFAULT_NEW_THREAD_DRAFT,
      engine: defaultWorkerEngine,
    }
  );
}

export function patchNewThreadDraftMap(
  map: Readonly<Record<string, NewThreadDraft>>,
  projectId: string,
  patch: Partial<NewThreadDraft>,
  defaultWorkerEngine: EngineId = "codex",
): Record<string, NewThreadDraft> {
  const prev = map[projectId] ?? {
    ...DEFAULT_NEW_THREAD_DRAFT,
    engine: defaultWorkerEngine,
  };
  const nextByEngine: Partial<Record<EngineId, NewThreadEngineConfig>> = {
    ...(prev.modelByEngine ?? {}),
    [prev.engine]: { model: prev.model, effort: prev.effort },
  };
  const nextEngine = patch.engine ?? prev.engine;
  const switchingEngine = patch.engine !== undefined && patch.engine !== prev.engine;
  const restoredForNext = nextByEngine[nextEngine] ?? { model: "", effort: "" };
  const nextModel =
    patch.model !== undefined ? patch.model : switchingEngine ? restoredForNext.model : prev.model;
  const nextEffort =
    patch.effort !== undefined
      ? patch.effort
      : switchingEngine
        ? restoredForNext.effort
        : prev.effort;
  nextByEngine[nextEngine] = { model: nextModel, effort: nextEffort };

  return {
    ...map,
    [projectId]: {
      ...prev,
      ...patch,
      engine: nextEngine,
      model: nextModel,
      effort: nextEffort,
      modelByEngine: patch.modelByEngine ?? nextByEngine,
    },
  };
}

export function resetNewThreadDraftInMap(
  map: Readonly<Record<string, NewThreadDraft>>,
  projectId: string,
  defaultWorkerEngine: EngineId = "codex",
): Record<string, NewThreadDraft> {
  return patchNewThreadDraftMap(
    map,
    projectId,
    {
      open: false,
      title: "",
      engine: defaultWorkerEngine,
      model: "",
      effort: "",
      modelByEngine: {},
      createWorktree: true,
    },
    defaultWorkerEngine,
  );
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
  readonly title: string;
  readonly preferredEngine: EngineId;
  readonly createWorktree: boolean;
  readonly model?: string;
  readonly effort?: string;
}

export interface LeftSidebarProps {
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
  readonly inboxPendingCount: number;
  readonly pendingPermissionCountByThread: Readonly<Record<string, number>>;
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly worktreesByThread: Readonly<Record<string, ThreadWorktreeInfo>>;
  readonly isConnected: boolean;
  readonly openNewProjectTick?: number;
  readonly projectCreateReset?: ProjectCreateResetSignal | null | undefined;
  readonly onSelectProject: (projectId: string) => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onSelectProjectThread: (projectId: string, threadId: string) => void;
  readonly onSelectPermissionTarget?: (projectId: string, threadId?: string) => void;
  readonly onSelectArena: (arenaId: string) => void;
  readonly onCancelReminder: (threadId: string) => void;
  readonly onCreateProject: (input: {
    readonly name: string;
    readonly rootPath: string;
    readonly defaultBaseBranch: string;
    readonly defaultCoordinatorEngine: EngineId;
    readonly defaultWorkerEngine: EngineId;
  }) => { readonly sent?: boolean } | void;
  readonly onCreateThread: (input: CreateWorkerThreadInput) => void;
  // --- Phase 5 (optional for Phase 1-4 callers) ---
  readonly subscriptions?: readonly SubscriptionRecord[] | undefined;
  readonly connectionModeLabel?: ConnectionModeLabel | undefined;
  readonly isDraining?: boolean | undefined;
  readonly onOpenSubscriptions?: (() => void) | undefined;
}

export function LeftSidebar(props: LeftSidebarProps) {
  const [showNewProject, setShowNewProject] = createSignal(false);
  const [projectName, setProjectName] = createSignal("");
  const [projectNameEdited, setProjectNameEdited] = createSignal(false);
  const [projectPath, setProjectPath] = createSignal("");
  const [baseBranch, setBaseBranch] = createSignal("main");
  const [coordEngine, setCoordEngine] = createSignal<EngineId>("claude");
  const [workerEngine, setWorkerEngine] = createSignal<EngineId>("codex");
  let projectPathInput: HTMLInputElement | undefined;
  let lastOpenNewProjectTick = props.openNewProjectTick ?? 0;
  let lastProjectCreateResetTick = props.projectCreateReset?.tick ?? 0;

  createEffect(() => {
    const tick = props.openNewProjectTick ?? 0;
    if (tick > lastOpenNewProjectTick) {
      lastOpenNewProjectTick = tick;
      setShowNewProject(true);
      projectPathInput?.focus();
    }
  });

  createEffect(() => {
    const reset = props.projectCreateReset;
    if (reset && reset.tick > lastProjectCreateResetTick) {
      lastProjectCreateResetTick = reset.tick;
      if (shouldResetNewProjectForm({ name: projectName(), rootPath: projectPath() }, reset)) {
        setProjectName("");
        setProjectNameEdited(false);
        setProjectPath("");
        setShowNewProject(false);
      }
    }
  });

  const [newThreadDraftByProject, setNewThreadDraftByProject] = createSignal<
    Record<string, NewThreadDraft>
  >({});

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

  const partitionedWorkers = createMemo(() => partitionWorkerThreads(props.threads));
  const remindedThreads = () => partitionedWorkers().remindedWorkers;
  const [archivedOpenByProject, setArchivedOpenByProject] = createSignal<Record<string, boolean>>(
    {},
  );
  const [collapsedByProject, setCollapsedByProject] = createSignal<Record<string, boolean>>({});

  createEffect(() => {
    const activePid = props.activeProjectId;
    if (!activePid) {
      return;
    }
    setCollapsedByProject((prev) => (prev[activePid] ? { ...prev, [activePid]: false } : prev));
  });

  const effectiveLoadedProjectId = () =>
    props.loadedProjectId !== undefined ? props.loadedProjectId : props.activeProjectId;

  const loadedActiveThreads = createMemo(() => {
    const lid = effectiveLoadedProjectId();
    if (!lid) {
      return [];
    }
    const fromMap = Object.values(props.threadsById)
      .filter((thread) => thread.projectId === lid)
      .sort((a, b) => a.createdAt - b.createdAt);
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

  const projectIds = createMemo(() => props.projects.map((p) => p.id), undefined, {
    equals: areStringListsEqual,
  });

  const treeItemById = createMemo(() => {
    const map = new Map<string, ProjectTreeThreadItem>();
    for (const list of Object.values(treeByProject())) {
      for (const item of list) {
        map.set(item.id, item);
      }
    }
    return map;
  });

  const isProjectExpanded = (projectId: string) => collapsedByProject()[projectId] !== true;

  const toggleProjectExpanded = (projectId: string) => {
    setCollapsedByProject((prev) => ({
      ...prev,
      [projectId]: prev[projectId] !== true,
    }));
  };

  const handleSelectProjectRow = (projectId: string) => {
    setCollapsedByProject((prev) => ({ ...prev, [projectId]: false }));
    props.onSelectProject(projectId);
  };

  const handleCreateProject = (ev: SubmitEvent) => {
    ev.preventDefault();
    if (!props.isConnected) {
      return;
    }
    const rootPath = projectPath().trim();
    const name = projectName().trim() || inferProjectNameFromPath(rootPath);
    if (!name || !rootPath) {
      return;
    }
    const result = props.onCreateProject({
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
      setProjectPath("");
      setShowNewProject(false);
    }
  };

  const handleCreateThread = (projectId: string, ev: SubmitEvent) => {
    ev.preventDefault();
    if (projectId !== props.activeProjectId) {
      return;
    }
    const draft = getNewThreadDraft(projectId);
    const title = draft.title.trim();
    if (!title) {
      return;
    }
    const model = draft.model.trim();
    const effort = draft.effort.trim();
    props.onCreateThread({
      title,
      preferredEngine: draft.engine,
      createWorktree: draft.createWorktree,
      ...(model.length > 0 ? { model } : {}),
      ...(effort.length > 0 ? { effort } : {}),
    });
    setNewThreadDraftByProject((prev) =>
      resetNewThreadDraftInMap(prev, projectId, defaultWorkerEngineFor(projectId)),
    );
  };

  const connDotClass = () => {
    switch (props.connectionStatus) {
      case "connected":
        return "bg-emerald-400";
      case "connecting":
      case "reconnecting":
        return "bg-amber-400 animate-pulse";
      case "disconnected":
        return "bg-rose-500";
    }
  };

  const subscriptionList = (): readonly SubscriptionRecord[] => props.subscriptions ?? [];
  const enabledSubscriptionCount = createMemo(() => countEnabledSubscriptions(subscriptionList()));
  const modeLabel = (): ConnectionModeLabel => props.connectionModeLabel ?? "Local";
  const modePillClass = () => {
    switch (modeLabel()) {
      case "Local":
        return "border-zinc-700 bg-zinc-900 text-zinc-300";
      case "Remote: Full":
        return "border-sky-500/40 bg-sky-500/15 text-sky-200";
      case "Remote: Supervisor":
        return "border-amber-500/40 bg-amber-500/15 text-amber-200";
    }
  };

  return (
    <aside class="flex h-full w-[260px] shrink-0 flex-col border-r border-zinc-800/90 bg-zinc-950">
      {/* Top Brand Header */}
      <div class="flex h-12 items-center justify-between border-b border-zinc-800/90 px-3.5">
        <div class="flex items-center gap-2">
          <div class="flex h-6 w-6 items-center justify-center rounded-md bg-gradient-to-br from-sky-500 to-indigo-600 text-[11px] font-bold text-white shadow-sm">
            AP
          </div>
          <span class="text-[13px] font-semibold tracking-tight text-zinc-100">AnyProjects</span>
        </div>
        <span
          title={`WebSocket: ${props.connectionStatus}`}
          class={`h-2 w-2 rounded-full ${connDotClass()}`}
        />
      </div>

      {/* Phase 5 connection mode + daemon drain indicator */}
      <div
        role="status"
        aria-label="Connection Mode"
        class="flex items-center justify-between gap-2 border-b border-zinc-800/80 px-3.5 py-1.5"
      >
        <span
          data-connection-mode={modeLabel()}
          class={`truncate rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${modePillClass()}`}
        >
          {modeLabel()}
        </span>
        <Show when={props.isDraining}>
          <span
            data-draining-badge="true"
            class="shrink-0 rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-sky-200"
          >
            Draining
          </span>
        </Show>
      </div>

      {/* Project Tree Header & Create Form */}
      <div class="border-b border-zinc-800/80 p-3">
        <div class="flex items-center justify-between">
          <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Projects ({props.projects.length})
          </span>
          <button
            type="button"
            onClick={() => setShowNewProject((v) => !v)}
            class="rounded px-1.5 py-0.5 text-[11px] font-medium text-sky-400 hover:bg-zinc-900 hover:text-sky-300"
          >
            {showNewProject() ? "Cancel" : "+ New"}
          </button>
        </div>

        <Show when={props.projects.length === 0 && !showNewProject()}>
          <div class="mt-1.5 rounded-md border border-dashed border-zinc-800 bg-zinc-900/40 px-2.5 py-2 text-[12px] text-zinc-500">
            No projects yet
          </div>
        </Show>

        <Show when={showNewProject()}>
          <form
            onSubmit={handleCreateProject}
            class="mt-2.5 space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/80 p-2.5"
          >
            <input
              ref={projectPathInput}
              type="text"
              placeholder="/path/to/git/repo"
              value={projectPath()}
              onInput={(ev) => {
                const nextPath = ev.currentTarget.value;
                setProjectPath(nextPath);
                if (!projectNameEdited()) {
                  setProjectName(inferProjectNameFromPath(nextPath));
                }
              }}
              class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11.5px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500"
              required
            />
            <input
              type="text"
              placeholder="Project name (optional — defaults to folder name)"
              value={projectName()}
              onInput={(ev) => {
                setProjectNameEdited(ev.currentTarget.value.trim().length > 0);
                setProjectName(ev.currentTarget.value);
              }}
              class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[12px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500"
            />
            <details class="rounded border border-zinc-800/80 bg-zinc-950/50 px-2 py-1.5">
              <summary class="cursor-pointer text-[10.5px] font-medium text-zinc-400 select-none hover:text-zinc-200">
                Engines &amp; base branch ({coordEngine()} / {workerEngine()} · {baseBranch()})
              </summary>
              <div class="mt-2 space-y-2">
                <div class="grid grid-cols-2 gap-1.5">
                  <div>
                    <label
                      for="new-project-coordinator-engine"
                      class="block text-[10px] text-zinc-400"
                    >
                      Coordinator
                    </label>
                    <select
                      id="new-project-coordinator-engine"
                      value={coordEngine()}
                      onChange={(ev) => setCoordEngine(ev.currentTarget.value as EngineId)}
                      class="mt-0.5 w-full rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-1 text-[11px] text-zinc-200"
                    >
                      <For each={ALL_ENGINE_IDS}>
                        {(id) => <option value={id}>{ENGINE_META[id].shortLabel}</option>}
                      </For>
                    </select>
                  </div>
                  <div>
                    <label for="new-project-worker-engine" class="block text-[10px] text-zinc-400">
                      Worker
                    </label>
                    <select
                      id="new-project-worker-engine"
                      value={workerEngine()}
                      onChange={(ev) => setWorkerEngine(ev.currentTarget.value as EngineId)}
                      class="mt-0.5 w-full rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-1 text-[11px] text-zinc-200"
                    >
                      <For each={ALL_ENGINE_IDS}>
                        {(id) => <option value={id}>{ENGINE_META[id].shortLabel}</option>}
                      </For>
                    </select>
                  </div>
                </div>
                <input
                  type="text"
                  placeholder="Base branch (main)"
                  value={baseBranch()}
                  onInput={(ev) => setBaseBranch(ev.currentTarget.value)}
                  class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500"
                />
              </div>
            </details>
            <button
              type="submit"
              disabled={!props.isConnected}
              class="w-full rounded bg-sky-600 px-2 py-1.5 text-[12px] font-medium text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              Create Project
            </button>
          </form>
        </Show>
      </div>

      {/* Collapsible Multi-Project Thread Tree & Active Project Sections */}
      <div class="ap-scroll flex-1 overflow-y-auto p-2.5 space-y-4">
        <div data-project-tree="true" class="space-y-2.5">
          <For each={projectIds()}>
            {(projectId) => {
              const project = () => projectById().get(projectId);
              const isActive = () => projectId === props.activeProjectId;
              const expanded = () => isProjectExpanded(projectId);
              const projectItems = () => treeByProject()[projectId] ?? [];
              const partitioned = createMemo(() => partitionProjectTreeThreads(projectItems()));
              const coordinatorIds = createMemo(
                () => partitioned().coordinators.map((i) => i.id),
                undefined,
                { equals: areStringListsEqual },
              );
              const activeWorkerIds = createMemo(
                () => partitioned().activeWorkers.map((i) => i.id),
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
              const stats = createMemo(() => computeProjectAggregateStatus(projectItems()));
              const archivedOpen = () => archivedOpenByProject()[projectId] === true;
              const threadDraft = () => getNewThreadDraft(projectId);

              return (
                <section
                  data-project-node={projectId}
                  data-active-project={isActive() ? "true" : "false"}
                  class={`rounded-lg border transition-colors ${
                    isActive()
                      ? "border-zinc-700/90 bg-zinc-900/50"
                      : "border-zinc-800/70 bg-zinc-950/60"
                  }`}
                >
                  {/* Project Tree Node Header */}
                  <div class="flex items-center justify-between gap-1 px-2 py-1.5">
                    <div class="flex min-w-0 flex-1 items-center gap-1">
                      <button
                        type="button"
                        aria-expanded={expanded()}
                        aria-label={`Toggle project ${project()?.name ?? projectId}`}
                        onClick={() => toggleProjectExpanded(projectId)}
                        class="flex h-5 w-4 shrink-0 items-center justify-center rounded text-[11px] text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
                      >
                        {expanded() ? "▾" : "▸"}
                      </button>
                      <button
                        type="button"
                        aria-label={`Select project ${project()?.name ?? projectId}`}
                        onClick={() => handleSelectProjectRow(projectId)}
                        class={`truncate text-left text-[12px] font-semibold ${
                          isActive() ? "text-zinc-100" : "text-zinc-300 hover:text-zinc-100"
                        }`}
                      >
                        {project()?.name ?? projectId}
                      </button>
                    </div>

                    <div class="flex shrink-0 items-center gap-1">
                      <Show when={stats().runningCount > 0}>
                        <span
                          title={`${stats().runningCount} running`}
                          class="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-sky-300"
                        >
                          <span class="h-1.5 w-1.5 rounded-full bg-sky-400 animate-pulse" />
                          {stats().runningCount}
                        </span>
                      </Show>
                      <Show when={stats().pendingPermissionCount > 0}>
                        <button
                          type="button"
                          title={`${stats().pendingPermissionCount} awaiting permission — click to review`}
                          aria-label={`Review ${stats().pendingPermissionCount} pending permissions in ${project()?.name ?? projectId}`}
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
                          class="rounded-full bg-amber-500/25 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-200 hover:bg-amber-500/35"
                        >
                          {stats().pendingPermissionCount}
                        </button>
                      </Show>
                      <Show when={stats().conflictCount > 0}>
                        <span
                          title={`${stats().conflictCount} conflicts`}
                          class="rounded-full bg-rose-500/20 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-rose-300"
                        >
                          !
                        </span>
                      </Show>
                    </div>
                  </div>

                  {/* Expanded Project Threads */}
                  <Show when={expanded()}>
                    <div class="border-t border-zinc-800/70 px-1.5 pb-2 pt-1.5 space-y-2">
                      {/* Coordinator Row(s) */}
                      <div class="space-y-1">
                        <div class="px-1 text-[9.5px] font-semibold uppercase tracking-wider text-zinc-500">
                          Coordinator
                        </div>
                        <For each={coordinatorIds()}>
                          {(threadId) => {
                            const item = () => treeItemById().get(threadId);
                            const selected = () =>
                              isActive() &&
                              props.selectedArenaId === null &&
                              props.selectedThreadId === threadId;
                            const fullThread = () => item()?.thread;
                            const conflicts = () =>
                              props.conflictsByThread[threadId] ??
                              fullThread()?.conflictDetails ??
                              [];
                            return (
                              <button
                                type="button"
                                data-thread-item="true"
                                data-thread-id={threadId}
                                data-project-id={projectId}
                                onClick={() => props.onSelectProjectThread(projectId, threadId)}
                                class={`group flex w-full flex-col gap-1 rounded-md px-2 py-1.5 text-left transition-colors ${
                                  selected()
                                    ? "bg-zinc-800/90 text-zinc-50 ring-1 ring-zinc-700/80"
                                    : "text-zinc-300 hover:bg-zinc-900/90"
                                }`}
                              >
                                <div class="flex items-center justify-between gap-2">
                                  <div class="flex min-w-0 items-center gap-2">
                                    <ThreadStatusDot status={item()?.status ?? "idle"} />
                                    <span class="truncate text-[12px] font-medium">
                                      {item()?.title ?? ""}
                                    </span>
                                  </div>
                                  <div class="flex items-center gap-1">
                                    <Show when={isActive() && props.inboxPendingCount > 0}>
                                      <span
                                        title={`Coordinator inbox: ${props.inboxPendingCount} pending`}
                                        class="rounded-full bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-indigo-300"
                                      >
                                        {props.inboxPendingCount}
                                      </span>
                                    </Show>
                                    <Show when={(item()?.pendingPermissionCount ?? 0) > 0}>
                                      <span class="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
                                        {item()?.pendingPermissionCount ?? 0}
                                      </span>
                                    </Show>
                                  </div>
                                </div>
                                <div class="flex items-center justify-between pl-4">
                                  <EngineBadge
                                    engine={item()?.preferredEngine ?? "claude"}
                                    compact
                                  />
                                  <span class="font-mono text-[10px] text-zinc-500">
                                    {item()?.status ?? "idle"}
                                  </span>
                                </div>
                                <Show
                                  when={
                                    fullThread() !== undefined &&
                                    ((fullThread()?.conflictThreadIds.length ?? 0) > 0 ||
                                      conflicts().length > 0)
                                  }
                                >
                                  <div class="pl-4 pt-0.5">
                                    <ConflictBadge
                                      conflictThreadIds={fullThread()?.conflictThreadIds ?? []}
                                      conflictDetails={conflicts()}
                                      threads={props.threadsById}
                                      compact
                                    />
                                  </div>
                                </Show>
                              </button>
                            );
                          }}
                        </For>
                      </div>

                      {/* Workers Section */}
                      <div>
                        <div class="mb-1 flex items-center justify-between px-1">
                          <span class="text-[9.5px] font-semibold uppercase tracking-wider text-zinc-500">
                            Workers ({activeWorkerIds().length})
                          </span>
                          <Show when={isActive()}>
                            <button
                              type="button"
                              onClick={() =>
                                updateNewThreadDraft(projectId, { open: !threadDraft().open })
                              }
                              class="rounded px-1.5 py-0.5 text-[11px] font-medium text-sky-300 hover:bg-zinc-900 hover:text-sky-200"
                            >
                              {threadDraft().open ? "×" : "+ Thread"}
                            </button>
                          </Show>
                        </div>

                        <Show when={isActive() && threadDraft().open}>
                          <form
                            onSubmit={(ev) => handleCreateThread(projectId, ev)}
                            class="mb-2 space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/80 p-2"
                          >
                            <input
                              type="text"
                              placeholder="Worker task title"
                              value={threadDraft().title}
                              onInput={(ev) =>
                                updateNewThreadDraft(projectId, { title: ev.currentTarget.value })
                              }
                              class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[12px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500"
                              required
                            />
                            <select
                              aria-label="New Worker Engine"
                              value={threadDraft().engine}
                              onChange={(ev) =>
                                updateNewThreadDraft(projectId, {
                                  engine: ev.currentTarget.value as EngineId,
                                })
                              }
                              class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-1 text-[11.5px] text-zinc-200"
                            >
                              <For each={ALL_ENGINE_IDS}>
                                {(id) => <option value={id}>{ENGINE_META[id].label}</option>}
                              </For>
                            </select>
                            <div class="space-y-1.5">
                              <input
                                type="text"
                                aria-label="New Worker Model"
                                placeholder="Model override (optional)"
                                value={threadDraft().model}
                                onInput={(ev) =>
                                  updateNewThreadDraft(projectId, { model: ev.currentTarget.value })
                                }
                                class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500"
                              />
                              <select
                                aria-label="New Worker Effort"
                                value={threadDraft().effort}
                                onChange={(ev) =>
                                  updateNewThreadDraft(projectId, {
                                    effort: ev.currentTarget.value,
                                  })
                                }
                                class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-1 font-mono text-[11px] text-zinc-200"
                              >
                                <For each={EFFORT_OPTIONS}>
                                  {(opt) => (
                                    <option value={opt}>
                                      {opt === "" ? "Effort: default" : `Effort: ${opt}`}
                                    </option>
                                  )}
                                </For>
                              </select>
                            </div>
                            <label class="flex items-center gap-1.5 text-[11px] text-zinc-300 select-none">
                              <input
                                type="checkbox"
                                aria-label="Create Isolated Worktree"
                                checked={threadDraft().createWorktree}
                                onChange={(ev) =>
                                  updateNewThreadDraft(projectId, {
                                    createWorktree: ev.currentTarget.checked,
                                  })
                                }
                                class="rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
                              />
                              Isolated Git Worktree
                            </label>
                            <p class="text-[10.5px] leading-snug text-zinc-400">
                              Manual workers stay in this sidebar (not tracked on the Coordinator
                              Task Board).
                            </p>
                            <button
                              type="submit"
                              disabled={!props.isConnected}
                              class="w-full rounded bg-emerald-600 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                            >
                              Add
                            </button>
                          </form>
                        </Show>

                        <div class="space-y-1">
                          <Show
                            when={activeWorkerIds().length > 0}
                            fallback={
                              <Show when={remindedWorkerIds().length === 0}>
                                <p class="px-1.5 py-0.5 text-[11px] text-zinc-600">
                                  No active worker threads
                                </p>
                              </Show>
                            }
                          >
                            <For each={activeWorkerIds()}>
                              {(threadId) => {
                                const item = () => treeItemById().get(threadId);
                                const selected = () =>
                                  isActive() &&
                                  props.selectedArenaId === null &&
                                  props.selectedThreadId === threadId;
                                const fullThread = () => item()?.thread;
                                const conflicts = () =>
                                  props.conflictsByThread[threadId] ??
                                  fullThread()?.conflictDetails ??
                                  [];
                                const worktree = () => props.worktreesByThread[threadId];
                                return (
                                  <button
                                    type="button"
                                    data-thread-item="true"
                                    data-thread-id={threadId}
                                    data-project-id={projectId}
                                    onClick={() => props.onSelectProjectThread(projectId, threadId)}
                                    class={`flex w-full flex-col gap-1 rounded-md px-2 py-1.5 text-left transition-colors ${
                                      selected()
                                        ? "bg-zinc-800/90 text-zinc-50 ring-1 ring-zinc-700/80"
                                        : "text-zinc-300 hover:bg-zinc-900/90"
                                    }`}
                                  >
                                    <div class="flex items-center justify-between gap-1.5">
                                      <div class="flex min-w-0 items-center gap-1.5">
                                        <ThreadStatusDot status={item()?.status ?? "idle"} />
                                        <span class="truncate text-[12px] font-medium">
                                          {item()?.title ?? ""}
                                        </span>
                                      </div>
                                      <div class="flex shrink-0 items-center gap-1">
                                        <Show when={item()?.readOnly === true}>
                                          <span class="rounded border border-cyan-500/30 bg-cyan-500/10 px-1 py-0.5 font-mono text-[9px] uppercase text-cyan-300">
                                            ro
                                          </span>
                                        </Show>
                                        <Show when={(item()?.pendingPermissionCount ?? 0) > 0}>
                                          <span class="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
                                            {item()?.pendingPermissionCount ?? 0}
                                          </span>
                                        </Show>
                                      </div>
                                    </div>
                                    <div class="flex items-center justify-between gap-1 pl-3.5">
                                      <EngineBadge
                                        engine={item()?.preferredEngine ?? "codex"}
                                        compact
                                      />
                                      <span class="shrink-0 font-mono text-[11px] text-zinc-300">
                                        {item()?.status ?? "idle"}
                                      </span>
                                    </div>
                                    <Show when={worktree()?.branchName ?? item()?.worktreeBranch}>
                                      {(branch) => (
                                        <div
                                          title={branch()}
                                          class="truncate pl-3.5 font-mono text-[11px] text-zinc-300/90"
                                        >
                                          ⑂ {formatMiddleTruncate(branch(), 24)}
                                        </div>
                                      )}
                                    </Show>
                                    <Show
                                      when={
                                        fullThread() !== undefined &&
                                        ((fullThread()?.conflictThreadIds.length ?? 0) > 0 ||
                                          conflicts().length > 0)
                                      }
                                    >
                                      <div class="pl-3.5 pt-0.5">
                                        <ConflictBadge
                                          conflictThreadIds={fullThread()?.conflictThreadIds ?? []}
                                          conflictDetails={conflicts()}
                                          threads={props.threadsById}
                                          compact
                                        />
                                      </div>
                                    </Show>
                                  </button>
                                );
                              }}
                            </For>
                          </Show>
                        </div>

                        <Show when={remindedWorkerIds().length > 0}>
                          <div class="mt-1.5 space-y-1">
                            <div class="px-1 text-[9.5px] font-semibold uppercase tracking-wider text-violet-400/80">
                              Reminded ({remindedWorkerIds().length})
                            </div>
                            <For each={remindedWorkerIds()}>
                              {(threadId) => {
                                const item = () => treeItemById().get(threadId);
                                const selected = () =>
                                  isActive() &&
                                  props.selectedArenaId === null &&
                                  props.selectedThreadId === threadId;
                                return (
                                  <button
                                    type="button"
                                    data-thread-item="true"
                                    data-thread-id={threadId}
                                    data-project-id={projectId}
                                    data-reminded-worker={threadId}
                                    onClick={() => props.onSelectProjectThread(projectId, threadId)}
                                    class={`flex w-full flex-col gap-1 rounded-md px-2 py-1.5 text-left transition-colors ${
                                      selected()
                                        ? "bg-violet-950/40 text-zinc-50 ring-1 ring-violet-500/40"
                                        : "text-zinc-300 hover:bg-zinc-900/90"
                                    }`}
                                  >
                                    <div class="flex items-center justify-between gap-1.5">
                                      <div class="flex min-w-0 items-center gap-1.5">
                                        <ThreadStatusDot status={item()?.status ?? "reminded"} />
                                        <span class="truncate text-[12px] font-medium">
                                          {item()?.title ?? ""}
                                        </span>
                                      </div>
                                      <Show when={(item()?.pendingPermissionCount ?? 0) > 0}>
                                        <span class="shrink-0 rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
                                          {item()?.pendingPermissionCount ?? 0}
                                        </span>
                                      </Show>
                                    </div>
                                    <div class="flex items-center justify-between gap-1 pl-3.5">
                                      <EngineBadge
                                        engine={item()?.preferredEngine ?? "codex"}
                                        compact
                                      />
                                      <span class="truncate font-mono text-[10px] text-violet-300">
                                        {formatReminderTime(item()?.remindAt ?? null)}
                                      </span>
                                    </div>
                                  </button>
                                );
                              }}
                            </For>
                          </div>
                        </Show>

                        <Show when={archivedWorkerIds().length > 0}>
                          <div class="mt-1.5">
                            <button
                              type="button"
                              aria-expanded={archivedOpen()}
                              onClick={() =>
                                setArchivedOpenByProject((prev) => ({
                                  ...prev,
                                  [projectId]: prev[projectId] !== true,
                                }))
                              }
                              class="flex w-full items-center justify-between rounded px-1.5 py-1 text-[10.5px] font-medium text-zinc-500 hover:bg-zinc-900/70 hover:text-zinc-300"
                            >
                              <span>Archived ({archivedWorkerIds().length})</span>
                              <span class="font-mono text-[10px]">
                                {archivedOpen() ? "−" : "+"}
                              </span>
                            </button>
                            <Show when={archivedOpen()}>
                              <div class="mt-1 space-y-1">
                                <For each={archivedWorkerIds()}>
                                  {(threadId) => {
                                    const item = () => treeItemById().get(threadId);
                                    const selected = () =>
                                      isActive() &&
                                      props.selectedArenaId === null &&
                                      props.selectedThreadId === threadId;
                                    return (
                                      <button
                                        type="button"
                                        data-archived-worker={threadId}
                                        onClick={() =>
                                          props.onSelectProjectThread(projectId, threadId)
                                        }
                                        class={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-[11.5px] transition-colors ${
                                          selected()
                                            ? "bg-zinc-800/80 text-zinc-100 ring-1 ring-zinc-700/80"
                                            : "text-zinc-400 hover:bg-zinc-900/80 hover:text-zinc-200"
                                        }`}
                                      >
                                        <span class="truncate">{item()?.title ?? ""}</span>
                                        <EngineBadge
                                          engine={item()?.preferredEngine ?? "codex"}
                                          compact
                                        />
                                      </button>
                                    );
                                  }}
                                </For>
                              </div>
                            </Show>
                          </div>
                        </Show>
                      </div>
                    </div>
                  </Show>
                </section>
              );
            }}
          </For>
        </div>

        {/* Arenas Section */}
        <section aria-label="Arenas">
          <div class="mb-1.5 flex items-center justify-between px-1.5">
            <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Arenas ({props.arenas.length})
            </span>
          </div>
          <div class="space-y-1">
            <Show
              when={props.arenas.length > 0}
              fallback={<p class="px-2 py-1 text-[11px] text-zinc-600">No arenas yet</p>}
            >
              <For each={props.arenas}>
                {(arena) => {
                  const selected = () => props.selectedArenaId === arena.id;
                  return (
                    <button
                      type="button"
                      data-arena-item={arena.id}
                      data-arena-status={arena.status}
                      aria-label={`Open Arena: ${arena.title}`}
                      onClick={() => props.onSelectArena(arena.id)}
                      class={`flex w-full flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                        selected()
                          ? "bg-indigo-950/60 text-zinc-50 ring-1 ring-indigo-500/50"
                          : "text-zinc-300 hover:bg-zinc-900/90"
                      }`}
                    >
                      <div class="flex items-center justify-between gap-1.5">
                        <span class="truncate text-[12px] font-medium">{arena.title}</span>
                        <span
                          class={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${arenaBadgeClass(
                            arena.status,
                          )}`}
                        >
                          {arena.status}
                        </span>
                      </div>
                      <div class="flex flex-wrap items-center gap-1">
                        <For each={arena.engines}>
                          {(eng) => <EngineBadge engine={eng} compact />}
                        </For>
                      </div>
                    </button>
                  );
                }}
              </For>
            </Show>
          </div>
        </section>

        {/* Reminders Section */}
        <section aria-label="Reminders">
          <div class="mb-1.5 flex items-center justify-between px-1.5">
            <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Reminders ({remindedThreads().length})
            </span>
          </div>
          <div class="space-y-1">
            <Show
              when={remindedThreads().length > 0}
              fallback={<p class="px-2 py-1 text-[11px] text-zinc-600">No scheduled reminders</p>}
            >
              <For each={remindedThreads()}>
                {(thread) => {
                  const selected = () =>
                    props.selectedArenaId === null && props.selectedThreadId === thread.id;
                  return (
                    <div
                      data-reminder-thread={thread.id}
                      class={`rounded-lg border px-2.5 py-2 space-y-1.5 transition-colors ${
                        selected()
                          ? "border-violet-500/50 bg-violet-950/30 text-zinc-100"
                          : "border-zinc-800/80 bg-zinc-900/40 text-zinc-300"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => props.onSelectThread(thread.id)}
                        class="flex w-full items-center justify-between gap-1.5 text-left"
                      >
                        <div class="flex min-w-0 items-center gap-1.5">
                          <ThreadStatusDot status={thread.status} />
                          <span class="truncate text-[12px] font-medium">{thread.title}</span>
                        </div>
                        <EngineBadge engine={thread.preferredEngine} compact />
                      </button>
                      <div class="flex items-center justify-between gap-2 pl-3.5">
                        <span class="truncate font-mono text-[10px] text-violet-300">
                          {formatReminderTime(thread.remindAt)}
                        </span>
                        <button
                          type="button"
                          data-reminder-wake={thread.id}
                          aria-label={`Wake Now: ${thread.title}`}
                          disabled={!props.isConnected}
                          onClick={() => props.onCancelReminder(thread.id)}
                          class="shrink-0 rounded border border-violet-500/40 bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-200 hover:bg-violet-500/25 disabled:opacity-50"
                        >
                          Wake Now
                        </button>
                      </div>
                      <Show when={thread.remindNote}>
                        {(note) => (
                          <div class="truncate pl-3.5 text-[10.5px] text-zinc-400">{note()}</div>
                        )}
                      </Show>
                    </div>
                  );
                }}
              </For>
            </Show>
          </div>
        </section>

        {/* Subscriptions Section (Phase 5) */}
        <section aria-label="Subscriptions">
          <div class="mb-1.5 flex items-center justify-between px-1.5">
            <span
              data-subscription-summary={`${enabledSubscriptionCount()}/${subscriptionList().length}`}
              class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500"
            >
              Subscriptions ({enabledSubscriptionCount()}/{subscriptionList().length})
            </span>
            <Show when={props.onOpenSubscriptions}>
              <button
                type="button"
                aria-label="Manage Subscriptions"
                onClick={() => props.onOpenSubscriptions?.()}
                class="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-sky-400 hover:bg-zinc-900 hover:text-sky-300"
              >
                Manage
              </button>
            </Show>
          </div>
          <div class="space-y-1">
            <Show
              when={subscriptionList().length > 0}
              fallback={<p class="px-2 py-1 text-[11px] text-zinc-600">No subscriptions</p>}
            >
              <For each={subscriptionList()}>
                {(sub) => (
                  <button
                    type="button"
                    data-sidebar-subscription={sub.id}
                    aria-label={`Subscription: ${sub.name}`}
                    onClick={() => props.onOpenSubscriptions?.()}
                    class={`flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-zinc-900/90 ${
                      sub.enabled ? "text-zinc-300" : "text-zinc-500"
                    }`}
                  >
                    <span
                      class={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        sub.lastError
                          ? "bg-rose-400"
                          : sub.enabled
                            ? "bg-emerald-400"
                            : "bg-zinc-600"
                      }`}
                    />
                    <SubscriptionSourceBadge source={sub.source} />
                    <span class="min-w-0 flex-1 truncate text-[11.5px]">{sub.name}</span>
                    <Show when={isUntrustedSubscription(sub)}>
                      <span
                        title="Untrusted external source"
                        class="shrink-0 font-mono text-[9px] font-bold text-rose-300"
                      >
                        UNTRUSTED
                      </span>
                    </Show>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </section>
      </div>

      {/* Footer Hints */}
      <div class="flex items-center justify-between gap-2 border-t border-zinc-800/80 px-3 py-2 text-[10px] text-zinc-500">
        <span class="whitespace-nowrap">ACP Phase 5</span>
        <span class="whitespace-nowrap font-mono text-zinc-600">Claude · Codex · Agy · Grok</span>
      </div>
    </aside>
  );
}
