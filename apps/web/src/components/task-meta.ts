import type { TaskItem, TaskStatus } from "@anyprojects/contracts";
import { t as tr } from "../i18n/index.js";
import type { BadgeProps } from "./ui/index.js";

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
  readonly tone: NonNullable<BadgeProps["tone"]>;
  readonly dotClass: string;
}

export const TASK_STATUS_META: Record<TaskStatus, TaskStatusMeta> = {
  queued: {
    status: "queued",
    get label() {
      return tr("Queued");
    },
    tone: "accent",
    dotClass: "bg-(--accent-fg)",
  },
  in_progress: {
    status: "in_progress",
    get label() {
      return tr("In Progress");
    },
    tone: "accent",
    dotClass: "bg-(--accent-fg)",
  },
  review: {
    status: "review",
    get label() {
      return tr("Review");
    },
    tone: "accent",
    dotClass: "bg-(--accent-fg)",
  },
  merged: {
    status: "merged",
    get label() {
      return tr("Merged");
    },
    tone: "success",
    dotClass: "bg-(--success-fg)",
  },
  cancelled: {
    status: "cancelled",
    get label() {
      return tr("Cancelled");
    },
    tone: "neutral",
    dotClass: "bg-(--fg-subtle)",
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
