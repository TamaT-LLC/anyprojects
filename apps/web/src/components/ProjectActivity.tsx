import {
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  FileSearch,
  GitCompare,
  Inbox,
  ListChecks,
  MessageSquare,
  ShieldAlert,
  ShieldCheck,
} from "lucide";
import { createMemo, For, Show } from "solid-js";
import {
  chatComparisons,
  nextProjectAction,
  type ProjectActivity,
  THREAD_LABEL,
} from "../project-activity.js";
import { Icon } from "./Icon.js";
import type { RightPaneTab } from "./RightInspector.js";
import { TASK_STATUS_META } from "./TaskBoard.js";

export interface ProjectActions {
  activity: ProjectActivity;
  onOpenPanel: (tab: RightPaneTab, proposals?: boolean) => void;
  onOpenDiff: (threadId: string) => void;
  onSelectArena: (id: string) => void;
  onSelectThread: (id: string) => void;
}

export function NextAction(props: ProjectActions & { threadId: string | null }) {
  const next = createMemo(() => {
    const thread = props.threadId ? props.activity.byId.get(props.threadId) : undefined;
    return nextProjectAction(props.activity, thread?.role === "worker" ? thread.id : undefined);
  });
  function open() {
    const target = next();
    if (!target) return;
    switch (target.kind) {
      case "permission":
      case "limit":
        props.onOpenPanel("inspector");
        queueMicrotask(() => {
          const attribute = target.kind === "limit" ? "data-failover-id" : "data-permission-card";
          const card = Array.from(
            document.querySelectorAll<HTMLElement>(`#ap-right:not([hidden]) [${attribute}]`),
          ).find((element) => element.getAttribute(attribute) === target.id);
          card?.focus({ preventScroll: true });
          card?.scrollIntoView({ block: "nearest" });
        });
        return;
      case "input":
        return props.onSelectThread(target.id);
      case "comparison":
        return props.onSelectArena(target.id);
      case "review":
        return target.id ? props.onOpenDiff(target.id) : props.onOpenPanel("tasks");
      case "context":
        return props.onOpenPanel("context", true);
    }
  }
  return (
    <Show when={next()} keyed>
      {(action) => (
        <Show when={action.kind !== "input" || action.id !== props.threadId}>
          <button
            type="button"
            class="ap-approval"
            data-priority={action.kind}
            data-external={action.kind === "permission" && action.external > 0}
            onClick={open}
          >
            <Icon
              name={
                {
                  permission:
                    action.kind === "permission" && action.external ? ShieldAlert : ShieldCheck,
                  limit: Inbox,
                  input: MessageSquare,
                  comparison: GitCompare,
                  review: FileSearch,
                  context: BookOpen,
                }[action.kind]
              }
              size={16}
            />
            <span class="min-w-0 flex-1 truncate text-left" title={action.label}>
              {action.label}
            </span>
            <span class="shrink-0 font-semibold">{action.action}</span>
            <Icon name={ArrowUpRight} size={14} />
          </button>
        </Show>
      )}
    </Show>
  );
}

export function WorkSummary(props: ProjectActions & { showNext: boolean }) {
  const comparisons = createMemo(() => chatComparisons(props.activity, props.showNext));
  const work = () => props.activity;
  const total = () => work().tasks.length + work().independent.length;
  const rows = createMemo(() =>
    [
      ...work().tasks.map((task) => ({
        title: task.title,
        thread: task.assignedThreadId ? work().byId.get(task.assignedThreadId) : undefined,
        status: TASK_STATUS_META[task.status].label,
        dot: TASK_STATUS_META[task.status].dotClass,
        finished: task.status === "merged",
      })),
      ...work().independent.map((thread) => ({
        title: thread.title,
        thread,
        status: THREAD_LABEL[thread.status],
        dot:
          thread.status === "completed"
            ? "bg-emerald-400"
            : thread.status === "running"
              ? "bg-sky-400"
              : "bg-zinc-400",
        finished: thread.status === "completed",
      })),
    ].sort((a, b) => Number(a.finished) - Number(b.finished)),
  );
  const summary = () =>
    [
      work().inProgress && `${work().inProgress} in progress`,
      work().queued && `${work().queued} queued`,
      work().review.length && `${work().review.length} in review`,
      work().done && `${work().done} done`,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <Show when={total() || comparisons().visible.length}>
      <section class="ap-work" aria-label="Project progress">
        <Show when={total()}>
          <details open={total() > work().done}>
            <summary class="flex items-center gap-2">
              <Icon name={ListChecks} size={17} class="text-sky-300" />
              <span class="font-medium text-zinc-100">Progress</span>
              <span class="min-w-0 flex-1 truncate text-zinc-400">{summary()}</span>
              <Icon name={ChevronDown} size={15} />
            </summary>
            <div class="ap-scroll max-h-52 overflow-y-auto">
              <For each={rows()}>
                {(row) => {
                  const thread = row.thread;
                  const detail = () => thread?.finishSummary || thread?.latestCheckpointSummary;
                  return (
                    <div class="ap-work-row">
                      <button
                        type="button"
                        class="flex min-w-0 flex-1 items-center gap-2 text-left"
                        onClick={() =>
                          thread ? props.onSelectThread(thread.id) : props.onOpenPanel("tasks")
                        }
                      >
                        <span class={`h-1.5 w-1.5 shrink-0 rounded-full ${row.dot}`} />
                        <span class="min-w-0 flex-1">
                          <span class="block truncate" title={row.title}>
                            {row.title}
                          </span>
                          <Show when={detail()}>
                            {(text) => (
                              <span title={text()} class="block truncate text-xs text-zinc-400">
                                {text()}
                              </span>
                            )}
                          </Show>
                        </span>
                        <span class="text-right text-xs text-zinc-400">{row.status}</span>
                      </button>
                      <Show when={thread && !thread.readOnly && thread}>
                        {(t) => (
                          <button
                            type="button"
                            class="ap-link"
                            aria-label={`Review changes for ${row.title}`}
                            onClick={() => props.onOpenDiff(t().id)}
                          >
                            Changes
                          </button>
                        )}
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </details>
        </Show>
        <For each={comparisons().visible}>
          {(arena) => (
            <button class="ap-compare" type="button" onClick={() => props.onSelectArena(arena.id)}>
              <Icon name={GitCompare} size={16} />
              <span class="min-w-0 flex-1 truncate text-left">{arena.title}</span>
              {arena.status === "running"
                ? `${arena.workerThreadIds.filter((id) => work().byId.get(id)?.status === "completed").length} of ${arena.workerThreadIds.length} ready`
                : `Compare ${arena.workerThreadIds.length} versions`}
              <Icon name={ArrowUpRight} size={14} />
            </button>
          )}
        </For>
        <Show when={comparisons().hasMore}>
          <button type="button" class="ap-compare" onClick={() => props.onOpenPanel("tasks")}>
            <Icon name={ListChecks} size={16} />
            View all {comparisons().total} comparisons in Tasks
            <Icon name={ArrowUpRight} size={14} />
          </button>
        </Show>
      </section>
    </Show>
  );
}
