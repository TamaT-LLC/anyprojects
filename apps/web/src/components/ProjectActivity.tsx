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
import { createContext, createMemo, For, Show, useContext } from "solid-js";
import { t as tr } from "../i18n/index.js";
import {
  chatComparisons,
  isOpenRequest,
  type ProjectAction,
  type ProjectActivity,
  THREAD_LABEL,
  waitingThreadLabel,
  workerAttentionLabel,
} from "../project-activity.js";
import { Icon } from "./Icon.js";
import type { RightPaneTab } from "./RightInspector.js";
import { TASK_STATUS_META } from "./task-meta.js";
import { Badge, Button, Card } from "./ui/index.js";

export interface ResumeActions {
  interrupted: (id: string) => boolean;
  canResume: (id: string) => boolean;
  onResumeInterruptedThread: (threadId: string) => void;
  onResumeAllInterrupted: (threadIds: readonly string[]) => void;
}

export const ResumeContext = createContext<ResumeActions>();

export function ResumeButton(props: { threadId: string | undefined }) {
  const actions = useContext(ResumeContext);
  if (!actions) return null;
  return (
    <Show when={props.threadId && actions.interrupted(props.threadId) && props.threadId}>
      {(id) => (
        <button
          type="button"
          class="ap-link shrink-0 disabled:opacity-50"
          disabled={!actions.canResume(id())}
          onClick={(event) => {
            if (event.detail < 2) actions.onResumeInterruptedThread(id());
          }}
        >
          {tr("Resume")}
        </button>
      )}
    </Show>
  );
}

export function ResumeAllButton(props: { threadIds: readonly (string | null | undefined)[] }) {
  const actions = useContext(ResumeContext);
  if (!actions) return null;
  const ids = createMemo(() =>
    [...new Set(props.threadIds)].filter((id): id is string => !!id && actions.canResume(id)),
  );
  return (
    <Show when={ids().length >= 2}>
      <button
        type="button"
        class="ap-link shrink-0 text-xs"
        onClick={(event) => {
          event.preventDefault();
          if (event.detail < 2) actions.onResumeAllInterrupted(ids());
        }}
      >
        {tr("Resume all ({p0})", { p0: ids().length })}
      </button>
    </Show>
  );
}

function countCompletedWorkers(
  workerThreadIds: readonly string[],
  byId: ReadonlyMap<string, { readonly status: string }>,
): number {
  let count = 0;
  for (let i = 0; i < workerThreadIds.length; i += 1) {
    const id = workerThreadIds[i];
    if (id !== undefined && byId.get(id)?.status === "completed") {
      count += 1;
    }
  }
  return count;
}

export interface ProjectActions {
  activity: ProjectActivity;
  onOpenPanel: (tab: RightPaneTab, proposals?: boolean) => void;
  onOpenDiff: (threadId: string) => void;
  onSelectArena: (id: string) => void;
  onSelectThread: (id: string) => void;
}

const actionIcons = {
  privileged: ShieldAlert,
  permission: ShieldCheck,
  interactive: Inbox,
  question: MessageSquare,
  limit: Inbox,
  input: MessageSquare,
  comparison: GitCompare,
  review: FileSearch,
  context: BookOpen,
  decision: Inbox,
} as const;

export function NextAction(
  props: Omit<ProjectActions, "activity"> & {
    next: ProjectAction;
    requestTitle?: string | undefined;
  },
) {
  const external = () => {
    const action = props.next;
    return (action?.kind === "permission" || action?.kind === "question") && action.external > 0;
  };
  function open() {
    const target = props.next;
    if (!target) return;
    switch (target.kind) {
      case "interactive":
      case "privileged":
        return props.onOpenPanel("inspector");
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
      case "question":
      case "input":
      case "decision":
        return props.onOpenPanel("inspector");
      case "comparison":
        return props.onSelectArena(target.id);
      case "review":
        return target.id ? props.onOpenDiff(target.id) : props.onOpenPanel("tasks");
      case "context":
        return props.onOpenPanel("inspector");
    }
  }
  return (
    <Show when={props.next}>
      {(action) => (
        <Card
          padding="sm"
          class="mb-2"
          data-next-action-card="true"
          tone={action().priority === "blocking" ? "privileged" : "inset"}
        >
          <Show when={props.requestTitle}>
            {(title) => (
              <div data-action-request class="ap-help min-w-0 truncate" title={title()}>
                {tr("Request: {p0}", { p0: title() })}
              </div>
            )}
          </Show>
          <Button
            variant="ghost"
            class="w-full min-w-0"
            data-priority={action().kind}
            title={action().action}
            data-external={external()}
            onClick={open}
          >
            {/* Recreate just the SVG when its glyph changes. Keep the focused button in place. */}
            <Show when={external() ? ShieldAlert : actionIcons[action().kind]} keyed>
              {(icon) => <Icon name={icon} size={16} />}
            </Show>
            <span class="min-w-0 flex-1 truncate text-left" title={action().label}>
              {action().label}
            </span>
            <Badge tone={action().priority === "blocking" ? "privileged" : "neutral"}>
              {action().priority === "blocking" ? tr("Action needed") : tr("Suggestion")}
            </Badge>
            <Icon name={ArrowUpRight} size={14} />
          </Button>
        </Card>
      )}
    </Show>
  );
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function WorkSummary(
  props: ProjectActions & {
    next: ProjectAction;
    onToggleProgress?: (details: HTMLDetailsElement) => void;
  },
) {
  const comparisons = createMemo(() => chatComparisons(props.activity, props.next));
  const work = () => props.activity;
  const rowsData = createMemo(() => {
    const list = [];
    let running = 0;
    let queued = 0;
    for (const task of work().tasks) {
      if (
        task.assignedThreadId &&
        isOpenRequest(work().requests?.thread.get(task.assignedThreadId))
      )
        continue;
      if (task.status !== "in_progress" && task.status !== "queued") continue;
      const thread = task.assignedThreadId ? work().byId.get(task.assignedThreadId) : undefined;
      if (thread?.status === "completed" || thread?.status === "archived") continue;
      const meta = TASK_STATUS_META[task.status];
      const needsAttention =
        task.status === "in_progress" && workerAttentionLabel(thread, work().threadSummaries);
      list.push({
        id: `task:${task.id}`,
        title: task.title,
        thread,
        status: needsAttention && thread ? waitingThreadLabel(thread) : meta.label,
        dot: meta.dotClass,
      });
      if (task.status === "queued") queued += 1;
      else if (!needsAttention) running += 1;
    }
    for (const thread of work().independent) {
      if (isOpenRequest(work().requests?.thread.get(thread.id))) continue;
      if (thread.status === "completed" || thread.status === "archived") continue;
      list.push({
        id: `thread:${thread.id}`,
        title: thread.title,
        thread,
        status: THREAD_LABEL[thread.status],
        dot: thread.status === "running" ? "bg-(--accent-fg)" : "bg-(--fg-subtle)",
      });
      if (thread.status === "running") running += 1;
      else if (thread.status === "queued") queued += 1;
    }
    const attention = list.length - running - queued;
    const summary = [
      running && tr("{p0} in progress", { p0: running }),
      queued && tr("{p0} queued", { p0: queued }),
      attention && tr("{p0} needs attention", { p0: attention }),
    ]
      .filter(Boolean)
      .join(" · ");

    const ids: string[] = new Array(list.length);
    const byId = new Map<string, (typeof list)[number]>();
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      if (!entry) continue;
      ids[i] = entry.id;
      byId.set(entry.id, entry);
    }
    return { ids, byId, summary };
  });
  const rowIds = createMemo(() => rowsData().ids, undefined, { equals: areStringArraysEqual });
  return (
    <Show when={rowIds().length || comparisons().visible.length}>
      <section class="ap-work" aria-label={tr("Project progress")}>
        <Show when={rowIds().length}>
          <details
            open={
              !(typeof window !== "undefined" && window.matchMedia?.("(width < 640px)")?.matches)
            }
          >
            <summary
              class="flex items-center gap-2"
              on:click={(event) => {
                // A nested Resume all button handles its own activation.
                if (
                  event.defaultPrevented ||
                  (event.target instanceof Element && event.target.closest("button"))
                )
                  return;
                const details = event.currentTarget.closest("details");
                if (details) props.onToggleProgress?.(details);
              }}
            >
              <Icon name={ListChecks} size={17} class="text-(--accent-fg)" />
              <span class="font-medium text-(--fg-default)">{tr("Progress")}</span>
              <span class="min-w-0 flex-1 truncate text-(--fg-muted)">{rowsData().summary}</span>
              <ResumeAllButton
                threadIds={rowIds().map((id) => rowsData().byId.get(id)?.thread?.id)}
              />
              <Icon name={ChevronDown} size={15} />
            </summary>
            <div class="ap-scroll max-h-52 overflow-y-auto">
              <For each={rowIds()}>
                {(rowId) => {
                  const row = () => rowsData().byId.get(rowId);
                  const thread = () => row()?.thread;
                  const detail = () => {
                    const t = thread();
                    return t?.finishSummary || t?.latestCheckpointSummary;
                  };
                  return (
                    <Show when={row()}>
                      {(current) => (
                        <div class="ap-work-row">
                          <button
                            type="button"
                            class="flex min-w-0 flex-1 items-center gap-2 text-left"
                            onClick={() => {
                              const t = thread();
                              if (t) {
                                props.onSelectThread(t.id);
                              } else {
                                props.onOpenPanel("tasks");
                              }
                            }}
                          >
                            <span class={`h-1.5 w-1.5 shrink-0 rounded-full ${current().dot}`} />
                            <span class="min-w-0 flex-1">
                              <span class="block truncate" title={current().title}>
                                {current().title}
                              </span>
                              <Show when={detail()}>
                                {(text) => (
                                  <span
                                    title={text()}
                                    class="block truncate text-xs text-(--fg-muted)"
                                  >
                                    {text()}
                                  </span>
                                )}
                              </Show>
                            </span>
                            <span class="text-right text-xs text-(--fg-muted)">
                              {current().status}
                            </span>
                          </button>
                          <ResumeButton threadId={thread()?.id} />
                          <Show
                            when={(() => {
                              const t = thread();
                              return t &&
                                t.status !== "archived" &&
                                t.repoId !== null &&
                                !t.readOnly
                                ? t
                                : false;
                            })()}
                          >
                            {(t) => (
                              <button
                                type="button"
                                class="ap-link"
                                aria-label={tr("Review changes for {p0}", { p0: current().title })}
                                onClick={() => props.onOpenDiff(t().id)}
                              >
                                {tr("Changes")}
                              </button>
                            )}
                          </Show>
                        </div>
                      )}
                    </Show>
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
                ? tr("{p0} of {p1} ready", {
                    p0: countCompletedWorkers(arena.workerThreadIds, work().byId),
                    p1: arena.workerThreadIds.length,
                  })
                : tr("Compare {p0} versions", { p0: arena.workerThreadIds.length })}
              <Icon name={ArrowUpRight} size={14} />
            </button>
          )}
        </For>
        <Show when={comparisons().hasMore}>
          <button type="button" class="ap-compare" onClick={() => props.onOpenPanel("tasks")}>
            <Icon name={ListChecks} size={16} />
            {tr("View all {p0} comparisons in Tasks", { p0: comparisons().total })}
            <Icon name={ArrowUpRight} size={14} />
          </button>
        </Show>
      </section>
    </Show>
  );
}
