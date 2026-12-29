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
import { Button, Select } from "./ui/index.js";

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
  readonly requests?: import("../work-requests.js").RequestIndex;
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
        class="text-xs leading-relaxed text-(--fg-default) break-words"
      >
        {props.text}
      </p>
      <Show when={clipped()}>
        <Button
          size="sm"
          type="button"
          aria-expanded={expanded()}
          onClick={() => setExpanded(!expanded())}
        >
          {expanded() ? tr("Show less") : tr("Full summary")}
        </Button>
      </Show>
    </div>
  );
}

function TaskCard(props: {
  readonly requestTitle?: string | undefined;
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
        isSelected()
          ? "border-(--accent-border) bg-(--accent-surface)"
          : "border-(--border-subtle) bg-(--bg-canvas)"
      }`}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0 flex-1">
          <h3 class="text-sm font-semibold leading-snug text-(--fg-default) break-words">
            {props.task.title}
          </h3>
          <Show when={props.requestTitle}>
            {(title) => (
              <div data-task-request class="ap-help wrap-anywhere">
                {tr("Request: {p0}", { p0: title() })}
              </div>
            )}
          </Show>
          <Show when={assignedThread()}>
            {(thread) => (
              <div class="mt-1 flex flex-wrap items-center gap-1.5">
                <Show when={workerAttention()}>
                  {(label) => (
                    <Button
                      size="sm"
                      type="button"
                      class="min-w-0 h-auto py-1.5 whitespace-normal text-left text-xs font-medium text-(--privileged-fg)"
                      onClick={() => props.onSelectThread(thread().id)}
                    >
                      {label()}
                    </Button>
                  )}
                </Show>
                <ResumeButton threadId={thread().id} />
                <span class="min-w-0 max-w-full truncate text-xs text-(--fg-muted)">
                  {ENGINE_META[thread().preferredEngine].label} ·{" "}
                  {threadTarget(thread(), props.repositories)}
                  <Show when={thread().title !== props.task.title}> · {thread().title}</Show>
                </span>
              </div>
            )}
          </Show>
        </div>
        <Select
          aria-label={tr("Task Status: {p0}", { p0: props.task.title })}
          value={props.task.status}
          disabled={!props.isConnected}
          onChange={(ev) =>
            props.onUpdateTaskStatus(props.task.id, ev.currentTarget.value as TaskStatus)
          }
          class="px-1.5 py-0.5"
        >
          <For each={ALL_TASK_STATUSES}>
            {(status) => <option value={status}>{TASK_STATUS_META[status].label}</option>}
          </For>
        </Select>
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
                  <Button
                    size="sm"
                    type="button"
                    aria-label={tr("Jump to thread for {p0}", { p0: props.task.title })}
                    onClick={() => props.onSelectThread(threadId())}
                    class="rounded border border-(--border-strong) bg-(--bg-raised) px-2 py-0.5 text-xs font-medium text-(--fg-default) transition-colors hover:bg-(--bg-raised)"
                  >
                    {tr("Conversation")}
                  </Button>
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
                      <Button
                        size="sm"
                        type="button"
                        aria-label={tr("View diff for {p0}", { p0: props.task.title })}
                        onClick={() => openDiff()(threadId())}
                        class="rounded border border-(--accent-border) bg-(--accent-surface) px-2 py-0.5 text-xs font-medium text-(--accent-fg) transition-colors hover:bg-(--accent-surface)"
                      >
                        {tr("Changes")}
                      </Button>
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
                  class="rounded border border-(--accent-border) bg-(--accent-surface) px-2 py-0.5 font-mono text-xs text-(--accent-fg) underline decoration-(--accent-fg) underline-offset-2 hover:bg-(--accent-surface)"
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
      requestTitle={
        (
          props.requests?.thread.get(task.assignedThreadId ?? "") ??
          props.requests?.arena.get(task.arenaGroupId ?? "")
        )?.title
      }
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
          <span class="text-xs font-semibold tracking-tight text-(--fg-default)">
            {tr("Tracked Tasks")}
          </span>
          <span class="rounded-full bg-(--bg-raised) px-1.5 py-0.5 font-mono text-xs text-(--fg-default)">
            {board().count}
          </span>
        </div>

        <ResumeAllButton threadIds={board().normal.map((task) => task.assignedThreadId)} />
        <div
          class="ap-switch-track grid grid-cols-2 gap-1 rounded-md border border-(--border-subtle) bg-(--bg-canvas) p-0.5"
          style={{ "--column": viewMode() === "kanban" ? 0 : 1 }}
        >
          <button
            type="button"
            aria-label={tr("Kanban View")}
            aria-pressed={viewMode() === "kanban"}
            onClick={() => setViewMode("kanban")}
            class={`rounded px-2 py-0.5 text-xs font-medium transition-colors ${
              viewMode() === "kanban"
                ? "bg-(--bg-raised) text-(--fg-default)"
                : "text-(--fg-muted) hover:text-(--fg-default)"
            }`}
          >
            {tr("Kanban")}
          </button>
          <button
            type="button"
            aria-label={tr("List View")}
            aria-pressed={viewMode() === "list"}
            onClick={() => setViewMode("list")}
            class={`rounded px-2 py-0.5 text-xs font-medium transition-colors ${
              viewMode() === "list"
                ? "bg-(--bg-raised) text-(--fg-default)"
                : "text-(--fg-muted) hover:text-(--fg-default)"
            }`}
          >
            {tr("List")}
          </button>
        </div>
      </div>

      <Show when={(board().count > 0 || props.tasks.length > 0) && props.onOpenCoordinatorForTask}>
        {(openCoord) => (
          <Button
            size="sm"
            type="button"
            disabled={!props.isConnected}
            onClick={() => openCoord()()}
            class="ap-link"
            title={tr("Prepare a task request in the main chat")}
          >
            {tr("+ Request a task")}
          </Button>
        )}
      </Show>
      {/* Cancelled Filter */}
      <Show when={cancelledCount() || showCancelled()}>
        <div class="flex items-center justify-between px-0.5">
          <label class="inline-flex items-center gap-1.5 text-xs text-(--fg-muted) select-none">
            <input
              type="checkbox"
              aria-label={tr("Show Cancelled Tasks")}
              checked={showCancelled()}
              onChange={(ev) => setShowCancelled(ev.currentTarget.checked)}
              class="rounded border-(--border-strong) bg-(--bg-well) accent-(--accent-fg)"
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
              <div class="rounded-xl border border-dashed border-(--border-subtle) bg-(--bg-canvas) px-3.5 py-5 text-center space-y-2.5">
                <p class="text-xs leading-relaxed text-(--fg-muted)">
                  {tr(
                    props.tasks.length === 1
                      ? "{count} tracked task is hidden because cancelled tasks are filtered out. Enable Show cancelled to view it."
                      : "All {count} tracked tasks are hidden because cancelled tasks are filtered out. Enable Show cancelled to view them.",
                    { count: props.tasks.length },
                  )}
                </p>
                <Show when={!showCancelled() && cancelledCount() > 0}>
                  <Button
                    size="sm"
                    type="button"
                    onClick={() => setShowCancelled(true)}
                    class="rounded-md border border-(--border-strong) bg-(--bg-raised) px-3 py-1.5 text-xs font-medium text-(--fg-default) transition-colors hover:bg-(--bg-raised)"
                  >
                    {tr("Show cancelled ({p0})", { p0: cancelledCount() })}
                  </Button>
                </Show>
              </div>
            }
          >
            <div class="rounded-xl border border-dashed border-(--border-subtle) bg-(--bg-canvas) px-3.5 py-5 text-center space-y-2.5">
              <p class="text-xs leading-relaxed text-(--fg-default)">
                {tr(
                  "Ask the coordinator to assign a task in the main chat. You can track its progress and review changes here.",
                )}
              </p>
              <Show when={(props.manualWorkerCount ?? 0) > 0}>
                <p class="text-xs text-(--fg-muted)">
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
                  <Button
                    size="sm"
                    type="button"
                    disabled={!props.isConnected}
                    onClick={() => openCoord()()}
                    class="rounded-md bg-(--accent-surface) px-3 py-1.5 text-xs font-medium text-(--fg-default) transition-colors hover:bg-(--accent-surface) disabled:opacity-50"
                  >
                    {tr("Request a task in main chat")}
                  </Button>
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
                  <Show when={props.requests?.arena.get(arena.id)}>
                    {(r) => (
                      <div data-task-request class="ap-help wrap-anywhere">
                        {tr("Request: {p0}", { p0: r().title })}
                      </div>
                    )}
                  </Show>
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
                    <Button
                      size="sm"
                      type="button"
                      aria-pressed={currentColumn() === status}
                      onClick={() => setSelectedColumn(status)}
                    >
                      {TASK_STATUS_META[status].label} · {groupedTasks()[status].length}
                    </Button>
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
                      class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-2.5 space-y-2"
                    >
                      <div class="flex items-center justify-between px-0.5">
                        <div class="flex items-center gap-1.5">
                          <span class={`h-1.5 w-1.5 rounded-full ${meta().dotClass}`} />
                          <span class="text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
                            {meta().label}
                          </span>
                        </div>
                        <span class="font-mono text-xs text-(--fg-muted)">
                          {columnTasks().length}
                        </span>
                      </div>

                      <Show
                        when={columnTasks().length > 0}
                        fallback={
                          <div class="rounded-lg border border-dashed border-(--border-subtle) px-2.5 py-2 text-center text-xs text-(--fg-muted)">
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
