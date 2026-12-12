import {
  ALL_ENGINE_IDS,
  type ArenaGroup,
  type ArenaStatus,
  type EngineId,
  type Project,
  type Thread,
  type ThreadConflictInfo,
  type ThreadWorktreeInfo,
} from "@anyprojects/contracts";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { ConnectionStatus } from "../ws-client.js";
import { ConflictBadge, ENGINE_META, EngineBadge, ThreadStatusDot } from "./EngineBadge.js";

const EFFORT_OPTIONS = ["", "low", "medium", "high"] as const;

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
  readonly threads: readonly Thread[];
  readonly threadsById: Readonly<Record<string, Thread>>;
  readonly arenas: readonly ArenaGroup[];
  readonly selectedThreadId: string | null;
  readonly selectedArenaId: string | null;
  readonly inboxPendingCount: number;
  readonly pendingPermissionCountByThread: Readonly<Record<string, number>>;
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly worktreesByThread: Readonly<Record<string, ThreadWorktreeInfo>>;
  readonly isConnected: boolean;
  readonly onSelectProject: (projectId: string) => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onSelectArena: (arenaId: string) => void;
  readonly onCancelReminder: (threadId: string) => void;
  readonly onCreateProject: (input: {
    readonly name: string;
    readonly rootPath: string;
    readonly defaultBaseBranch: string;
    readonly defaultCoordinatorEngine: EngineId;
    readonly defaultWorkerEngine: EngineId;
  }) => void;
  readonly onCreateThread: (input: CreateWorkerThreadInput) => void;
}

export function LeftSidebar(props: LeftSidebarProps) {
  const [showNewProject, setShowNewProject] = createSignal(false);
  const [projectName, setProjectName] = createSignal("");
  const [projectPath, setProjectPath] = createSignal("");
  const [baseBranch, setBaseBranch] = createSignal("main");
  const [coordEngine, setCoordEngine] = createSignal<EngineId>("claude");
  const [workerEngine, setWorkerEngine] = createSignal<EngineId>("codex");

  const [showNewThread, setShowNewThread] = createSignal(false);
  const [threadTitle, setThreadTitle] = createSignal("");
  const [threadEngine, setThreadEngine] = createSignal<EngineId>("codex");
  const [threadModel, setThreadModel] = createSignal("");
  const [threadEffort, setThreadEffort] = createSignal("");
  const [createWorktree, setCreateWorktree] = createSignal(true);

  const coordinatorThreads = createMemo(() =>
    props.threads.filter((t) => t.role === "coordinator"),
  );
  const partitionedWorkers = createMemo(() => partitionWorkerThreads(props.threads));
  const workerThreads = () => partitionedWorkers().activeWorkers;
  const remindedThreads = () => partitionedWorkers().remindedWorkers;
  const archivedThreads = () => partitionedWorkers().archivedWorkers;
  const [showArchivedWorkers, setShowArchivedWorkers] = createSignal(false);

  const handleCreateProject = (ev: SubmitEvent) => {
    ev.preventDefault();
    const name = projectName().trim();
    const rootPath = projectPath().trim();
    if (!name || !rootPath) {
      return;
    }
    props.onCreateProject({
      name,
      rootPath,
      defaultBaseBranch: baseBranch().trim() || "main",
      defaultCoordinatorEngine: coordEngine(),
      defaultWorkerEngine: workerEngine(),
    });
    setProjectName("");
    setProjectPath("");
    setShowNewProject(false);
  };

  const handleCreateThread = (ev: SubmitEvent) => {
    ev.preventDefault();
    const title = threadTitle().trim();
    if (!title) {
      return;
    }
    const model = threadModel().trim();
    const effort = threadEffort().trim();
    props.onCreateThread({
      title,
      preferredEngine: threadEngine(),
      createWorktree: createWorktree(),
      ...(model.length > 0 ? { model } : {}),
      ...(effort.length > 0 ? { effort } : {}),
    });
    setThreadTitle("");
    setThreadModel("");
    setThreadEffort("");
    setCreateWorktree(true);
    setShowNewThread(false);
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

      {/* Project Selector */}
      <div class="border-b border-zinc-800/80 p-3">
        <div class="mb-1.5 flex items-center justify-between">
          <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Project
          </span>
          <button
            type="button"
            onClick={() => setShowNewProject((v) => !v)}
            class="rounded px-1.5 py-0.5 text-[11px] font-medium text-sky-400 hover:bg-zinc-900 hover:text-sky-300"
          >
            {showNewProject() ? "Cancel" : "+ New"}
          </button>
        </div>

        <Show
          when={props.projects.length > 0}
          fallback={
            <div class="rounded-md border border-dashed border-zinc-800 bg-zinc-900/40 px-2.5 py-2 text-[12px] text-zinc-500">
              No projects yet
            </div>
          }
        >
          <select
            aria-label="Active Project"
            value={props.activeProjectId}
            onChange={(ev) => props.onSelectProject(ev.currentTarget.value)}
            class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-[12.5px] font-medium text-zinc-100 outline-none focus:border-sky-500/70"
          >
            <For each={props.projects}>
              {(project) => <option value={project.id}>{project.name}</option>}
            </For>
          </select>
        </Show>

        <Show when={showNewProject()}>
          <form
            onSubmit={handleCreateProject}
            class="mt-2.5 space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/80 p-2.5"
          >
            <input
              type="text"
              placeholder="Project name"
              value={projectName()}
              onInput={(ev) => setProjectName(ev.currentTarget.value)}
              class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[12px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500"
              required
            />
            <input
              type="text"
              placeholder="/path/to/git/repo"
              value={projectPath()}
              onInput={(ev) => setProjectPath(ev.currentTarget.value)}
              class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11.5px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500"
              required
            />
            <div class="grid grid-cols-2 gap-1.5">
              <div>
                <label for="new-project-coordinator-engine" class="block text-[10px] text-zinc-500">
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
                <label for="new-project-worker-engine" class="block text-[10px] text-zinc-500">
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
            <button
              type="submit"
              class="w-full rounded bg-sky-600 px-2 py-1 text-[12px] font-medium text-white hover:bg-sky-500"
            >
              Create Project
            </button>
          </form>
        </Show>
      </div>

      {/* Thread List */}
      <div class="ap-scroll flex-1 overflow-y-auto p-2.5 space-y-4">
        {/* Coordinator Section */}
        <div>
          <div class="mb-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Coordinator
          </div>
          <div class="space-y-1">
            <For each={coordinatorThreads()}>
              {(thread) => {
                const selected = () =>
                  props.selectedArenaId === null && props.selectedThreadId === thread.id;
                const permCount = () => props.pendingPermissionCountByThread[thread.id] ?? 0;
                const conflicts = () =>
                  props.conflictsByThread[thread.id] ?? thread.conflictDetails ?? [];
                return (
                  <button
                    type="button"
                    data-thread-item="true"
                    data-thread-id={thread.id}
                    onClick={() => props.onSelectThread(thread.id)}
                    class={`group flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left transition-colors ${
                      selected()
                        ? "bg-zinc-800/90 text-zinc-50 ring-1 ring-zinc-700/80"
                        : "text-zinc-300 hover:bg-zinc-900/90"
                    }`}
                  >
                    <div class="flex items-center justify-between gap-2">
                      <div class="flex min-w-0 items-center gap-2">
                        <ThreadStatusDot status={thread.status} />
                        <span class="truncate text-[12.5px] font-medium">{thread.title}</span>
                      </div>
                      <div class="flex items-center gap-1">
                        <Show when={props.inboxPendingCount > 0}>
                          <span
                            title={`Coordinator inbox: ${props.inboxPendingCount} pending`}
                            class="rounded-full bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-indigo-300"
                          >
                            {props.inboxPendingCount}
                          </span>
                        </Show>
                        <Show when={permCount() > 0}>
                          <span class="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
                            {permCount()}
                          </span>
                        </Show>
                      </div>
                    </div>
                    <div class="flex items-center justify-between pl-4">
                      <EngineBadge engine={thread.preferredEngine} compact />
                      <span class="font-mono text-[10px] text-zinc-500">{thread.status}</span>
                    </div>
                    <Show when={thread.conflictThreadIds.length > 0 || conflicts().length > 0}>
                      <div class="pl-4 pt-0.5">
                        <ConflictBadge
                          conflictThreadIds={thread.conflictThreadIds}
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
        </div>

        {/* Workers Section */}
        <div>
          <div class="mb-1.5 flex items-center justify-between px-1.5">
            <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Workers ({workerThreads().length})
            </span>
            <Show when={props.activeProjectId !== ""}>
              <button
                type="button"
                onClick={() => setShowNewThread((v) => !v)}
                class="rounded px-1.5 py-0.5 text-[11px] font-medium text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
              >
                {showNewThread() ? "×" : "+ Thread"}
              </button>
            </Show>
          </div>

          <Show when={showNewThread()}>
            <form
              onSubmit={handleCreateThread}
              class="mb-2 space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/80 p-2"
            >
              <input
                type="text"
                placeholder="Worker task title"
                value={threadTitle()}
                onInput={(ev) => setThreadTitle(ev.currentTarget.value)}
                class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[12px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500"
                required
              />
              <div class="flex items-center gap-1.5">
                <select
                  aria-label="New Worker Engine"
                  value={threadEngine()}
                  onChange={(ev) => setThreadEngine(ev.currentTarget.value as EngineId)}
                  class="flex-1 rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-1 text-[11px] text-zinc-200"
                >
                  <For each={ALL_ENGINE_IDS}>
                    {(id) => <option value={id}>{ENGINE_META[id].label}</option>}
                  </For>
                </select>
                <button
                  type="submit"
                  class="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                >
                  Add
                </button>
              </div>
              <div class="grid grid-cols-2 gap-1.5">
                <input
                  type="text"
                  aria-label="New Worker Model"
                  placeholder="Model (optional)"
                  value={threadModel()}
                  onInput={(ev) => setThreadModel(ev.currentTarget.value)}
                  class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-1 font-mono text-[10.5px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500"
                />
                <select
                  aria-label="New Worker Effort"
                  value={threadEffort()}
                  onChange={(ev) => setThreadEffort(ev.currentTarget.value)}
                  class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-1 font-mono text-[10.5px] text-zinc-200"
                >
                  <For each={EFFORT_OPTIONS}>
                    {(opt) => <option value={opt}>{opt === "" ? "Effort: default" : opt}</option>}
                  </For>
                </select>
              </div>
              <label class="flex items-center gap-1.5 text-[11px] text-zinc-300 select-none">
                <input
                  type="checkbox"
                  aria-label="Create Isolated Worktree"
                  checked={createWorktree()}
                  onChange={(ev) => setCreateWorktree(ev.currentTarget.checked)}
                  class="rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
                />
                Isolated Git Worktree
              </label>
            </form>
          </Show>

          <div class="space-y-1">
            <Show
              when={workerThreads().length > 0}
              fallback={
                <p class="px-2 py-1 text-[11.5px] text-zinc-600">No active worker threads</p>
              }
            >
              <For each={workerThreads()}>
                {(thread) => {
                  const selected = () =>
                    props.selectedArenaId === null && props.selectedThreadId === thread.id;
                  const permCount = () => props.pendingPermissionCountByThread[thread.id] ?? 0;
                  const conflicts = () =>
                    props.conflictsByThread[thread.id] ?? thread.conflictDetails ?? [];
                  const worktree = () => props.worktreesByThread[thread.id];
                  return (
                    <button
                      type="button"
                      data-thread-item="true"
                      data-thread-id={thread.id}
                      onClick={() => props.onSelectThread(thread.id)}
                      class={`flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left transition-colors ${
                        selected()
                          ? "bg-zinc-800/90 text-zinc-50 ring-1 ring-zinc-700/80"
                          : "text-zinc-300 hover:bg-zinc-900/90"
                      }`}
                    >
                      <div class="flex items-center justify-between gap-2">
                        <div class="flex min-w-0 items-center gap-2">
                          <ThreadStatusDot status={thread.status} />
                          <span class="truncate text-[12.5px] font-medium">{thread.title}</span>
                        </div>
                        <Show when={permCount() > 0}>
                          <span class="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
                            {permCount()}
                          </span>
                        </Show>
                      </div>
                      <div class="flex items-center justify-between gap-1 pl-4">
                        <EngineBadge engine={thread.preferredEngine} compact />
                        <span class="truncate font-mono text-[10px] text-zinc-500">
                          {worktree()?.branchName ?? thread.origin}
                        </span>
                      </div>
                      <Show when={thread.conflictThreadIds.length > 0 || conflicts().length > 0}>
                        <div class="pl-4 pt-0.5">
                          <ConflictBadge
                            conflictThreadIds={thread.conflictThreadIds}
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
          <Show when={archivedThreads().length > 0}>
            <div class="mt-2">
              <button
                type="button"
                aria-expanded={showArchivedWorkers()}
                onClick={() => setShowArchivedWorkers((v) => !v)}
                class="flex w-full items-center justify-between rounded px-2 py-1 text-[10.5px] font-medium text-zinc-500 hover:bg-zinc-900/70 hover:text-zinc-300"
              >
                <span>Archived ({archivedThreads().length})</span>
                <span class="font-mono text-[10px]">{showArchivedWorkers() ? "−" : "+"}</span>
              </button>
              <Show when={showArchivedWorkers()}>
                <div class="mt-1 space-y-1">
                  <For each={archivedThreads()}>
                    {(thread) => {
                      const selected = () =>
                        props.selectedArenaId === null && props.selectedThreadId === thread.id;
                      return (
                        <button
                          type="button"
                          data-archived-worker={thread.id}
                          onClick={() => props.onSelectThread(thread.id)}
                          class={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] transition-colors ${
                            selected()
                              ? "bg-zinc-800/80 text-zinc-100 ring-1 ring-zinc-700/80"
                              : "text-zinc-400 hover:bg-zinc-900/80 hover:text-zinc-200"
                          }`}
                        >
                          <span class="truncate">{thread.title}</span>
                          <EngineBadge engine={thread.preferredEngine} compact />
                        </button>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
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
      </div>

      {/* Footer Hints */}
      <div class="border-t border-zinc-800/80 px-3 py-2 text-[10.5px] text-zinc-500 flex items-center justify-between">
        <span>ACP Phase 4</span>
        <span class="font-mono text-zinc-600">Claude · Codex · Agy · Grok</span>
      </div>
    </aside>
  );
}
