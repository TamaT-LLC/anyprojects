import type { TaskItem, TaskStatus } from "@anyprojects/contracts";
import { t as tr } from "../i18n/index.js";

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
    get label() {
      return tr("Queued");
    },
    badgeClass: "border-indigo-500/35 bg-indigo-500/15 text-indigo-300",
    dotClass: "bg-indigo-400",
  },
  in_progress: {
    status: "in_progress",
    get label() {
      return tr("In Progress");
    },
    badgeClass: "border-sky-500/35 bg-sky-500/15 text-sky-300",
    dotClass: "bg-sky-400",
  },
  review: {
    status: "review",
    get label() {
      return tr("Review");
    },
    badgeClass: "border-amber-500/35 bg-amber-500/15 text-amber-300",
    dotClass: "bg-amber-400",
  },
  merged: {
    status: "merged",
    get label() {
      return tr("Merged");
    },
    badgeClass: "border-emerald-500/35 bg-emerald-500/15 text-emerald-300",
    dotClass: "bg-emerald-400",
  },
  cancelled: {
    status: "cancelled",
    get label() {
      return tr("Cancelled");
    },
    badgeClass: "border-zinc-700 bg-zinc-800/80 text-zinc-400",
    dotClass: "bg-zinc-500",
  },
};

function compareUpdatedDesc(a: TaskItem, b: TaskItem): number {
  return b.updatedAt - a.updatedAt;
}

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
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    if (!task || (task.status === "cancelled" && !includeCancelled)) {
      continue;
    }
    grouped[task.status].push(task);
  }
  if (grouped.queued.length > 1) grouped.queued.sort(compareUpdatedDesc);
  if (grouped.in_progress.length > 1) grouped.in_progress.sort(compareUpdatedDesc);
  if (grouped.review.length > 1) grouped.review.sort(compareUpdatedDesc);
  if (grouped.merged.length > 1) grouped.merged.sort(compareUpdatedDesc);
  if (grouped.cancelled.length > 1) grouped.cancelled.sort(compareUpdatedDesc);
  return grouped;
}
