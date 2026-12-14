import type {
  ArenaGroup,
  ProjectRepository,
  PullRequestInfo,
  TaskItem,
  TaskStatus,
  Thread,
  ThreadConflictInfo,
} from "@anyprojects/contracts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { groupComparisonTasks } from "../project-activity.js";
import { ConflictBadge, ENGINE_META } from "./EngineBadge.js";
import { repositoryName, threadTarget } from "./RepositoryControls.js";

export type TaskBoardViewMode = "kanban" | "list";

export const PRIMARY_TASK_STATUSES: readonly TaskStatus[] = [
  "queued",
  "in_progress",
  "review",
  "merged",
];

export const ALL_TASK_STATUSES: readonly TaskStatus[] = [
  "queued",
  "in_progress",
  "review",
  "merged",
  "cancelled",
];

export interface TaskStatusMeta {
  readonly status: TaskStatus;
  readonly label: string;
  readonly badgeClass: string;
  readonly dotClass: string;
}

export const TASK_STATUS_META: Record<TaskStatus, TaskStatusMeta> = {
  queued: {
    status: "queued",
    label: "Queued",
    badgeClass: "border-indigo-500/35 bg-indigo-500/15 text-indigo-300",
    dotClass: "bg-indigo-400",
  },
  in_progress: {
    status: "in_progress",
    label: "In Progress",
    badgeClass: "border-sky-500/35 bg-sky-500/15 text-sky-300",
    dotClass: "bg-sky-400",
  },
  review: {
    status: "review",
    label: "Review",
    badgeClass: "border-amber-500/35 bg-amber-500/15 text-amber-300",
    dotClass: "bg-amber-400",
  },
  merged: {
    status: "merged",
    label: "Merged",
    badgeClass: "border-emerald-500/35 bg-emerald-500/15 text-emerald-300",
    dotClass: "bg-emerald-400",
  },
  cancelled: {
    status: "cancelled",
    label: "Cancelled",
    badgeClass: "border-zinc-700 bg-zinc-800/80 text-zinc-400",
    dotClass: "bg-zinc-500",
  },
};

export function groupTasksByStatus(
  tasks: readonly TaskItem[],
  includeCancelled: boolean,
): Record<TaskStatus, TaskItem[]> {
  const grouped: Record<TaskStatus, TaskItem[]> = {
    queued: [],
    in_progress: [],
    review: [],
    merged: [],
    cancelled: [],
  };
  const sorted = [...tasks].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const task of sorted) {
    if (task.status === "cancelled" && !includeCancelled) {
      continue;
    }
    grouped[task.status].push(task);
  }
  return grouped;
}

function sanitizeSafeHttpUrl(url: string): string | null {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export interface TaskBoardProps {
  readonly tasks: readonly TaskItem[];
  readonly comparisons: readonly ArenaGroup[];
  readonly onSelectArena: (id: string) => void;
  readonly repositories: readonly ProjectRepository[];
  readonly threads: Readonly<Record<string, Thread>>;
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly prsByThread: Readonly<Record<string, readonly PullRequestInfo[]>>;
  readonly selectedThreadId: string | null;
  readonly isConnected: boolean;
  readonly viewMode?: TaskBoardViewMode | undefined;
  readonly onViewModeChange?: ((mode: TaskBoardViewMode) => void) | undefined;
  readonly showCancelled?: boolean | undefined;
  readonly onShowCancelledChange?: ((show: boolean) => void) | undefined;
  readonly manualWorkerCount?: number | undefined;
  readonly onSelectThread: (threadId: string) => void;
  readonly onUpdateTaskStatus: (taskId: string, status: TaskStatus) => void;
  readonly onOpenCoordinatorForTask?: (() => void) | undefined;
  readonly onOpenThreadDiff?: ((threadId: string) => void) | undefined;
}

function TaskCard(props: {
  readonly task: TaskItem;
  readonly repositories: readonly ProjectRepository[];
  readonly threads: Readonly<Record<string, Thread>>;
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly prsByThread: Readonly<Record<string, readonly PullRequestInfo[]>>;
  readonly selectedThreadId: string | null;
  readonly isConnected: boolean;
  readonly onSelectThread: (threadId: string) => void;
  readonly onUpdateTaskStatus: (taskId: string, status: TaskStatus) => void;
  readonly onOpenThreadDiff?: ((threadId: string) => void) | undefined;
}) {
  const assignedThread = createMemo(() =>
    props.task.assignedThreadId ? props.threads[props.task.assignedThreadId] : undefined,
  );

  const conflicts = createMemo<readonly ThreadConflictInfo[]>(() => {
    const tid = props.task.assignedThreadId;
    if (!tid) {
      return [];
    }
    return props.conflictsByThread[tid] ?? assignedThread()?.conflictDetails ?? [];
  });

  const conflictThreadIds = createMemo<readonly string[]>(
    () => assignedThread()?.conflictThreadIds ?? [],
  );

  const hasConflicts = createMemo(() => conflicts().length > 0 || conflictThreadIds().length > 0);

  const latestPr = createMemo<PullRequestInfo | undefined>(() => {
    const tid = props.task.assignedThreadId;
    if (!tid) {
      return undefined;
    }
    const list = props.prsByThread[tid] ?? [];
    return list[list.length - 1];
  });

  const safePrHref = createMemo(() => {
    const pr = latestPr();
    return pr ? sanitizeSafeHttpUrl(pr.prUrl) : null;
  });

  const checkpointSummary = createMemo(() => {
    const thread = assignedThread();
    if (!thread) {
      return null;
    }
    return thread.finishSummary ?? thread.latestCheckpointSummary ?? null;
  });

  const isSelected = createMemo(
    () =>
      props.task.assignedThreadId !== null &&
      props.task.assignedThreadId === props.selectedThreadId,
  );

  return (
    <article
      data-task-id={props.task.id}
      data-task-status={props.task.status}
      class={`rounded-xl border p-2.5 space-y-2 transition-colors ${
        isSelected() ? "border-sky-500/45 bg-sky-950/20" : "border-zinc-800/90 bg-zinc-900/60"
      }`}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0 flex-1">
          <h3 class="text-sm font-semibold leading-snug text-zinc-100 break-words">
            {props.task.title}
          </h3>
          <Show when={assignedThread()}>
            {(thread) => (
              <div class="mt-1 flex flex-wrap items-center gap-1.5">
                <span class="truncate text-xs text-zinc-400">
                  {ENGINE_META[thread().preferredEngine].label} ·{" "}
                  {threadTarget(thread(), props.repositories)}
                  <Show when={thread().title !== props.task.title}> · {thread().title}</Show>
                </span>
              </div>
            )}
          </Show>
        </div>
        <select
          aria-label={`Task Status: ${props.task.title}`}
          value={props.task.status}
          disabled={!props.isConnected}
          onChange={(ev) =>
            props.onUpdateTaskStatus(props.task.id, ev.currentTarget.value as TaskStatus)
          }
          class="rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-0.5 text-xs text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
        >
          <For each={ALL_TASK_STATUSES}>
            {(status) => <option value={status}>{TASK_STATUS_META[status].label}</option>}
          </For>
        </select>
      </div>

      <Show when={checkpointSummary()}>
        {(summary) => (
          <p class="text-[13px] leading-relaxed text-zinc-300 break-words">{summary()}</p>
        )}
      </Show>

      <Show when={hasConflicts()}>
        <div>
          <ConflictBadge
            conflictThreadIds={conflictThreadIds()}
            conflictDetails={conflicts()}
            threads={props.threads}
            compact
          />
        </div>
      </Show>

      <Show when={assignedThread() || safePrHref()}>
        <div class="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
          <div class="flex flex-wrap items-center gap-1.5">
            <Show when={props.task.assignedThreadId && assignedThread()?.id}>
              {(threadId) => (
                <>
                  <button
                    type="button"
                    aria-label={`Jump to thread for ${props.task.title}`}
                    onClick={() => props.onSelectThread(threadId())}
                    class="rounded border border-zinc-700/80 bg-zinc-800/90 px-2 py-0.5 text-[10.5px] font-medium text-zinc-200 transition-colors hover:bg-zinc-700"
                  >
                    Conversation
                  </button>
                  <Show
                    when={
                      !assignedThread()?.readOnly &&
                      props.repositories.some((r) => r.id === assignedThread()?.repoId) &&
                      props.onOpenThreadDiff
                    }
                  >
                    {(openDiff) => (
                      <button
                        type="button"
                        aria-label={`View diff for ${props.task.title}`}
                        onClick={() => openDiff()(threadId())}
                        class="rounded border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 text-[10.5px] font-medium text-sky-300 transition-colors hover:bg-sky-500/20"
                      >
                        Changes
                      </button>
                    )}
                  </Show>
                </>
              )}
            </Show>

            <Show when={safePrHref()}>
              {(href) => (
                <a
                  href={href()}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10.5px] text-emerald-300 underline decoration-emerald-400/50 underline-offset-2 hover:bg-emerald-500/20"
                >
                  Open PR ↗
                </a>
              )}
            </Show>
          </div>
        </div>
      </Show>
    </article>
  );
}

export function TaskBoard(props: TaskBoardProps) {
  const [localViewMode, setLocalViewMode] = createSignal<TaskBoardViewMode>("kanban");
  const [localShowCancelled, setLocalShowCancelled] = createSignal(false);

  const viewMode = () => props.viewMode ?? localViewMode();
  const setViewMode = (mode: TaskBoardViewMode) => {
    if (props.onViewModeChange) {
      props.onViewModeChange(mode);
    } else {
      setLocalViewMode(mode);
    }
  };

  const showCancelled = () => props.showCancelled ?? localShowCancelled();
  const setShowCancelled = (next: boolean) => {
    if (props.onShowCancelledChange) {
      props.onShowCancelledChange(next);
    } else {
      setLocalShowCancelled(next);
    }
  };

  const visibleStatuses = createMemo<readonly TaskStatus[]>(() =>
    showCancelled() ? ALL_TASK_STATUSES : PRIMARY_TASK_STATUSES,
  );

  const visibleFlatTasks = createMemo(() =>
    [...props.tasks]
      .filter((task) => showCancelled() || task.status !== "cancelled")
      .sort((a, b) => {
        const priority = { review: 0, in_progress: 1, queued: 2, merged: 3, cancelled: 4 };
        return priority[a.status] - priority[b.status] || b.updatedAt - a.updatedAt;
      }),
  );

  const board = createMemo(() => groupComparisonTasks(visibleFlatTasks(), props.comparisons));
  const groupedTasks = createMemo(() => groupTasksByStatus(board().normal, showCancelled()));
  const renderCard = (task: TaskItem) => (
    <TaskCard
      task={task}
      repositories={props.repositories}
      threads={props.threads}
      conflictsByThread={props.conflictsByThread}
      prsByThread={props.prsByThread}
      selectedThreadId={props.selectedThreadId}
      isConnected={props.isConnected}
      onSelectThread={props.onSelectThread}
      onUpdateTaskStatus={props.onUpdateTaskStatus}
      onOpenThreadDiff={props.onOpenThreadDiff}
    />
  );

  const cancelledCount = createMemo(
    () => props.tasks.filter((task) => task.status === "cancelled").length,
  );

  return (
    <section aria-label="Shared Task Board" class="space-y-3">
      {/* Header & Controls */}
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5">
          <span class="text-[12px] font-semibold tracking-tight text-zinc-100">Tracked Tasks</span>
          <span class="rounded-full bg-zinc-800 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-300">
            {board().count}
          </span>
        </div>

        <div class="flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 p-0.5">
          <button
            type="button"
            aria-label="Kanban View"
            aria-pressed={viewMode() === "kanban"}
            onClick={() => setViewMode("kanban")}
            class={`rounded px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
              viewMode() === "kanban"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Kanban
          </button>
          <button
            type="button"
            aria-label="List View"
            aria-pressed={viewMode() === "list"}
            onClick={() => setViewMode("list")}
            class={`rounded px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
              viewMode() === "list"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            List
          </button>
        </div>
      </div>

      <Show when={(board().count > 0 || props.tasks.length > 0) && props.onOpenCoordinatorForTask}>
        {(openCoord) => (
          <button
            type="button"
            disabled={!props.isConnected}
            onClick={() => openCoord()()}
            class="ap-link"
            title="Prepare a task request in the main chat"
          >
            + Request a task
          </button>
        )}
      </Show>
      {/* Cancelled Filter */}
      <Show when={cancelledCount() || showCancelled()}>
        <div class="flex items-center justify-between px-0.5">
          <label class="inline-flex items-center gap-1.5 text-[11px] text-zinc-400 select-none">
            <input
              type="checkbox"
              aria-label="Show Cancelled Tasks"
              checked={showCancelled()}
              onChange={(ev) => setShowCancelled(ev.currentTarget.checked)}
              class="rounded border-zinc-700 bg-zinc-950 accent-sky-500"
            />
            Show cancelled ({cancelledCount()})
          </label>
        </div>
      </Show>
      <Show
        when={board().count > 0}
        fallback={
          <Show
            when={props.tasks.length === 0}
            fallback={
              <div class="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-3.5 py-5 text-center space-y-2.5">
                <p class="text-[12px] leading-relaxed text-zinc-400">
                  All {props.tasks.length} tracked task{props.tasks.length === 1 ? "" : "s"} are
                  hidden because cancelled tasks are filtered out. Enable{" "}
                  <span class="font-medium text-zinc-200">Show cancelled</span> to view them.
                </p>
                <Show when={!showCancelled() && cancelledCount() > 0}>
                  <button
                    type="button"
                    onClick={() => setShowCancelled(true)}
                    class="rounded-md border border-zinc-700 bg-zinc-800/90 px-3 py-1.5 text-[11.5px] font-medium text-zinc-100 transition-colors hover:bg-zinc-700"
                  >
                    Show cancelled ({cancelledCount()})
                  </button>
                </Show>
              </div>
            }
          >
            <div class="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-3.5 py-5 text-center space-y-2.5">
              <p class="text-[12px] leading-relaxed text-zinc-300">
                Ask the coordinator to assign a task in the main chat. You can track its progress
                and review changes here.
              </p>
              <Show when={(props.manualWorkerCount ?? 0) > 0}>
                <p class="text-[11px] text-zinc-400">
                  {props.manualWorkerCount} manual worker
                  {props.manualWorkerCount === 1 ? "" : "s"} active in the left sidebar.
                </p>
              </Show>
              <Show when={props.onOpenCoordinatorForTask}>
                {(openCoord) => (
                  <button
                    type="button"
                    disabled={!props.isConnected}
                    onClick={() => openCoord()()}
                    class="rounded-md bg-sky-600/90 px-3 py-1.5 text-[11.5px] font-medium text-white transition-colors hover:bg-sky-500 disabled:opacity-50"
                  >
                    Request a task in main chat
                  </button>
                )}
              </Show>
            </div>
          </Show>
        }
      >
        <For each={props.comparisons}>
          {(arena) => {
            const assignments = () => board().groups.get(arena.id) ?? [];
            return (
              <section class="ap-task-comparison">
                <button type="button" onClick={() => props.onSelectArena(arena.id)}>
                  <strong>{arena.title}</strong>
                  <span>
                    {arena.status === "ready" ? "Compare" : "Follow"} {arena.workerThreadIds.length}{" "}
                    versions
                    <Show when={props.repositories.find((r) => r.id === arena.repoId)}>
                      {(repo) => ` · ${repositoryName(repo(), props.repositories)}`}
                    </Show>{" "}
                    →
                  </span>
                </button>
                <Show when={assignments().length}>
                  <details>
                    <summary>Individual tasks ({assignments().length})</summary>
                    <For each={assignments()}>{renderCard}</For>
                  </details>
                </Show>
              </section>
            );
          }}
        </For>
        <Show when={board().normal.length > 0}>
          <Show
            when={viewMode() === "kanban"}
            fallback={
              <div class="space-y-2" data-task-board-view="list">
                <For each={board().normal}>{renderCard}</For>
              </div>
            }
          >
            <div class="space-y-3" data-task-board-view="kanban">
              <For each={visibleStatuses()}>
                {(status) => {
                  const columnTasks = () => groupedTasks()[status];
                  const meta = () => TASK_STATUS_META[status];
                  return (
                    <div
                      data-task-column={status}
                      class="rounded-xl border border-zinc-800/80 bg-zinc-900/30 p-2.5 space-y-2"
                    >
                      <div class="flex items-center justify-between px-0.5">
                        <div class="flex items-center gap-1.5">
                          <span class={`h-1.5 w-1.5 rounded-full ${meta().dotClass}`} />
                          <span class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                            {meta().label}
                          </span>
                        </div>
                        <span class="font-mono text-[10px] text-zinc-500">
                          {columnTasks().length}
                        </span>
                      </div>

                      <Show
                        when={columnTasks().length > 0}
                        fallback={
                          <div class="rounded-lg border border-dashed border-zinc-800/70 px-2.5 py-2 text-center text-[11px] text-zinc-600">
                            Empty
                          </div>
                        }
                      >
                        <div class="space-y-2">
                          <For each={columnTasks()}>{renderCard}</For>
                        </div>
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </Show>
      </Show>
    </section>
  );
}
