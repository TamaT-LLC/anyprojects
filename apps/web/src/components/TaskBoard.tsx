import type {
  ArenaGroup,
  ProjectRepository,
  ProjectThreadSummary,
  PullRequestInfo,
  TaskItem,
  TaskStatus,
  Thread,
  ThreadConflictInfo,
} from "@anyprojects/contracts";
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { groupComparisonTasks, workerAttentionLabel } from "../project-activity.js";
import { ConflictBadge, collectConflictFiles, ENGINE_META } from "./EngineBadge.js";
import { ResumeAllButton, ResumeButton } from "./ProjectActivity.js";
import { repositoryName, threadTarget } from "./RepositoryControls.js";
import {
  ALL_TASK_STATUSES,
  groupTasksByStatus,
  PRIMARY_TASK_STATUSES,
  TASK_STATUS_META,
  type TaskBoardViewMode,
} from "./task-meta.js";

export {
  ALL_TASK_STATUSES,
  groupTasksByStatus,
  PRIMARY_TASK_STATUSES,
  TASK_STATUS_META,
  type TaskBoardViewMode,
  type TaskStatusMeta,
} from "./task-meta.js";

const SAFE_HTTP_URL_RE = /^https?:\/\//i;
const TASK_STATUS_PRIORITY: Record<TaskStatus, number> = {
  review: 0,
  in_progress: 1,
  queued: 2,
  merged: 3,
  cancelled: 4,
};

function sanitizeSafeHttpUrl(url: string): string | null {
  const trimmed = url.trim();
  if (SAFE_HTTP_URL_RE.test(trimmed)) {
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
  readonly threadSummaries?: Readonly<Record<string, ProjectThreadSummary>> | undefined;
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

function TaskSummary(props: { text: string }) {
  let paragraph!: HTMLParagraphElement;
  const [expanded, setExpanded] = createSignal(false);
  const [clipped, setClipped] = createSignal(false);
  onMount(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!expanded()) setClipped(paragraph.scrollHeight > paragraph.clientHeight + 1);
    });
    observer.observe(paragraph);
    onCleanup(() => observer.disconnect());
  });
  return (
    <div class="ap-task-summary">
      <p
        ref={paragraph}
        data-expanded={expanded()}
        class="text-[13px] leading-relaxed text-zinc-300 break-words"
      >
        {props.text}
      </p>
      <Show when={clipped()}>
        <button type="button" aria-expanded={expanded()} onClick={() => setExpanded(!expanded())}>
          {expanded() ? tr("Show less") : tr("Full summary")}
        </button>
      </Show>
    </div>
  );
}

function TaskCard(props: {
  readonly task: TaskItem;
  readonly repositories: readonly ProjectRepository[];
  readonly threads: Readonly<Record<string, Thread>>;
  readonly threadSummaries?: Readonly<Record<string, ProjectThreadSummary>> | undefined;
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

  const navigableThreadId = () => {
    const thread = assignedThread();
    return thread?.status === "archived" ? undefined : thread?.id;
  };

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

  const conflictList = createMemo(() => {
    const files = collectConflictFiles(conflicts());
    if (files.length) return { unit: "file", entries: files };
    const ids = new Set([...conflictThreadIds(), ...conflicts().map((c) => c.conflictingThreadId)]);
    return { unit: "thread", entries: Array.from(ids, (id) => props.threads[id]?.title || id) };
  });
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

  const workerAttention = createMemo(() =>
    props.task.status === "in_progress"
      ? workerAttentionLabel(assignedThread(), props.threadSummaries)
      : null,
  );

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
                <Show when={workerAttention()}>
                  {(label) => (
                    <button
                      type="button"
                      class="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25"
                      onClick={() => props.onSelectThread(thread().id)}
                    >
                      {label()}
                    </button>
                  )}
                </Show>
                <ResumeButton threadId={thread().id} />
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
          aria-label={tr("Task Status: {p0}", { p0: props.task.title })}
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

      <Show when={checkpointSummary()}>{(summary) => <TaskSummary text={summary()} />}</Show>

      <Show when={hasConflicts()}>
        <div class="ap-task-conflicts">
          <details>
            <summary>
              {conflictList().unit === "file"
                ? tr(
                    conflictList().entries.length === 1
                      ? "Conflicts · {count} file"
                      : "Conflicts · {count} files",
                    { count: conflictList().entries.length },
                  )
                : tr(
                    conflictList().entries.length === 1
                      ? "Conflicts · {count} thread"
                      : "Conflicts · {count} threads",
                    { count: conflictList().entries.length },
                  )}
            </summary>
            <ul>
              <For each={conflictList().entries}>{(entry) => <li>{entry}</li>}</For>
            </ul>
          </details>
          <ConflictBadge
            conflictThreadIds={conflictThreadIds()}
            conflictDetails={conflicts()}
            threads={props.threads}
            compact
          />
        </div>
      </Show>

      <Show when={navigableThreadId() || safePrHref()}>
        <div class="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
          <div class="flex flex-wrap items-center gap-1.5">
            <Show when={navigableThreadId()}>
              {(threadId) => (
                <>
                  <button
                    type="button"
                    aria-label={tr("Jump to thread for {p0}", { p0: props.task.title })}
                    onClick={() => props.onSelectThread(threadId())}
                    class="rounded border border-zinc-700/80 bg-zinc-800/90 px-2 py-0.5 text-[10.5px] font-medium text-zinc-200 transition-colors hover:bg-zinc-700"
                  >
                    {tr("Conversation")}
                  </button>
                  <Show
                    when={
                      !assignedThread()?.readOnly &&
                      props.repositories.some(
                        (r) => r.kind !== "folder" && r.id === assignedThread()?.repoId,
                      ) &&
                      props.onOpenThreadDiff
                    }
                  >
                    {(openDiff) => (
                      <button
                        type="button"
                        aria-label={tr("View diff for {p0}", { p0: props.task.title })}
                        onClick={() => openDiff()(threadId())}
                        class="rounded border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 text-[10.5px] font-medium text-sky-300 transition-colors hover:bg-sky-500/20"
                      >
                        {tr("Changes")}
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
                  {tr("Open PR ↗")}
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

  const visibleFlatTasks = createMemo(() => {
    const includeCancelled = showCancelled();
    const list = includeCancelled
      ? [...props.tasks]
      : props.tasks.filter((task) => task.status !== "cancelled");
    if (list.length > 1) {
      list.sort(
        (a, b) =>
          TASK_STATUS_PRIORITY[a.status] - TASK_STATUS_PRIORITY[b.status] ||
          b.updatedAt - a.updatedAt,
      );
    }
    return list;
  });

  const board = createMemo(() => groupComparisonTasks(visibleFlatTasks(), props.comparisons));
  const groupedTasks = createMemo(() => groupTasksByStatus(board().normal, showCancelled()));
  const [selectedColumn, setSelectedColumn] = createSignal<TaskStatus>();
  const occupied = createMemo(() =>
    visibleStatuses().filter((status) => groupedTasks()[status].length > 0),
  );
  const currentColumn = () => {
    const selected = selectedColumn();
    return selected && occupied().includes(selected) ? selected : occupied()[0];
  };
  const renderCard = (task: TaskItem) => (
    <TaskCard
      task={task}
      repositories={props.repositories}
      threads={props.threads}
      threadSummaries={props.threadSummaries}
      conflictsByThread={props.conflictsByThread}
      prsByThread={props.prsByThread}
      selectedThreadId={props.selectedThreadId}
      isConnected={props.isConnected}
      onSelectThread={props.onSelectThread}
      onUpdateTaskStatus={props.onUpdateTaskStatus}
      onOpenThreadDiff={props.onOpenThreadDiff}
    />
  );

  const cancelledCount = createMemo(() => {
    let count = 0;
    for (let i = 0; i < props.tasks.length; i += 1) {
      if (props.tasks[i]?.status === "cancelled") {
        count += 1;
      }
    }
    return count;
  });

  return (
    <section aria-label={tr("Shared Task Board")} class="space-y-3">
      {/* Header & Controls */}
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-1.5">
          <span class="text-[12px] font-semibold tracking-tight text-zinc-100">
            {tr("Tracked Tasks")}
          </span>
          <span class="rounded-full bg-zinc-800 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-300">
            {board().count}
          </span>
        </div>

        <ResumeAllButton threadIds={board().normal.map((task) => task.assignedThreadId)} />
        <div
          class="ap-switch-track grid grid-cols-2 gap-1 rounded-md border border-zinc-800 bg-zinc-900 p-0.5"
          style={{ "--column": viewMode() === "kanban" ? 0 : 1 }}
        >
          <button
            type="button"
            aria-label={tr("Kanban View")}
            aria-pressed={viewMode() === "kanban"}
            onClick={() => setViewMode("kanban")}
            class={`rounded px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
              viewMode() === "kanban"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {tr("Kanban")}
          </button>
          <button
            type="button"
            aria-label={tr("List View")}
            aria-pressed={viewMode() === "list"}
            onClick={() => setViewMode("list")}
            class={`rounded px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
              viewMode() === "list"
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {tr("List")}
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
            title={tr("Prepare a task request in the main chat")}
          >
            {tr("+ Request a task")}
          </button>
        )}
      </Show>
      {/* Cancelled Filter */}
      <Show when={cancelledCount() || showCancelled()}>
        <div class="flex items-center justify-between px-0.5">
          <label class="inline-flex items-center gap-1.5 text-[11px] text-zinc-400 select-none">
            <input
              type="checkbox"
              aria-label={tr("Show Cancelled Tasks")}
              checked={showCancelled()}
              onChange={(ev) => setShowCancelled(ev.currentTarget.checked)}
              class="rounded border-zinc-700 bg-zinc-950 accent-sky-500"
            />
            {tr("Show cancelled ({p0})", { p0: cancelledCount() })}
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
                  {tr(
                    props.tasks.length === 1
                      ? "{count} tracked task is hidden because cancelled tasks are filtered out. Enable Show cancelled to view it."
                      : "All {count} tracked tasks are hidden because cancelled tasks are filtered out. Enable Show cancelled to view them.",
                    { count: props.tasks.length },
                  )}
                </p>
                <Show when={!showCancelled() && cancelledCount() > 0}>
                  <button
                    type="button"
                    onClick={() => setShowCancelled(true)}
                    class="rounded-md border border-zinc-700 bg-zinc-800/90 px-3 py-1.5 text-[11.5px] font-medium text-zinc-100 transition-colors hover:bg-zinc-700"
                  >
                    {tr("Show cancelled ({p0})", { p0: cancelledCount() })}
                  </button>
                </Show>
              </div>
            }
          >
            <div class="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-3.5 py-5 text-center space-y-2.5">
              <p class="text-[12px] leading-relaxed text-zinc-300">
                {tr(
                  "Ask the coordinator to assign a task in the main chat. You can track its progress and review changes here.",
                )}
              </p>
              <Show when={(props.manualWorkerCount ?? 0) > 0}>
                <p class="text-[11px] text-zinc-400">
                  {tr(
                    props.manualWorkerCount === 1
                      ? "{count} manual worker active in the left sidebar."
                      : "{count} manual workers active in the left sidebar.",
                    { count: props.manualWorkerCount },
                  )}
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
                    {tr("Request a task in main chat")}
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
                    {arena.status === "ready"
                      ? tr("Compare {p0} versions", { p0: arena.workerThreadIds.length })
                      : tr("Follow {count} versions", { count: arena.workerThreadIds.length })}
                    <Show when={props.repositories.find((r) => r.id === arena.repoId)}>
                      {(repo) => ` · ${repositoryName(repo(), props.repositories)}`}
                    </Show>{" "}
                    →
                  </span>
                </button>
                <Show when={assignments().length}>
                  <details>
                    <summary>{tr("Individual tasks ({p0})", { p0: assignments().length })}</summary>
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
              <fieldset class="ap-task-filters" aria-label={tr("Filter tasks by status")}>
                <For each={occupied()}>
                  {(status) => (
                    <button
                      type="button"
                      aria-pressed={currentColumn() === status}
                      onClick={() => setSelectedColumn(status)}
                    >
                      {TASK_STATUS_META[status].label} · {groupedTasks()[status].length}
                    </button>
                  )}
                </For>
              </fieldset>
              <For each={visibleStatuses()}>
                {(status) => {
                  const columnTasks = () => groupedTasks()[status];
                  const meta = () => TASK_STATUS_META[status];
                  return (
                    <div
                      data-task-column={status}
                      data-current={currentColumn() === status}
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
                            {tr("Empty")}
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
