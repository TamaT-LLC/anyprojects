import type { Thread, WorkRequestReason, WorkRequestView } from "@anyprojects/contracts";
import { createContext } from "solid-js";
import { type TranslationKey, t as tr } from "./i18n/index.js";

export type PlanSummary = NonNullable<WorkRequestView["planSummary"]>;

export const PlanControlContext = createContext<{
  canManage: boolean;
  summaryFor: (planId: string) => PlanSummary | undefined;
  setHold: (projectId: string, planId: string, hold: boolean) => void;
}>();

export const statusLabel = {
  waiting_on_user: "Needs you",
  running: "In progress",
  waiting: "Waiting",
  closed: "Completed",
} as const satisfies Record<WorkRequestView["derivedStatus"], TranslationKey>;

export const reasonLabel = {
  approval: "Waiting for approval",
  decision: "Waiting for a decision",
  compare: "Choose in Compare",
  reply: "Waiting for a reply",
  stopped: "Work stopped",
  held: "Paused at boundary",
  worker: "Running",
  coordinator: "Running",
  verification: "Verifying",
  inbox: "Handing over",
  pr_watch: "Watching PR",
  queued: "Queued",
  reminded: "Waiting for reminder",
  next_step: "Waiting for next step",
  closed: "Completed",
} as const satisfies Record<WorkRequestReason, TranslationKey>;

const blockers = {
  permission: "Approval",
  privileged: "Privileged command",
  elicitation: "Question",
  decision: "Decision",
  arena: "Compare",
  worker: "Worker",
  worker_turn: "Active Worker",
  plan: "Execution plan",
  verification: "Verifying",
  workspace_verification: "Verifying",
  integration_train: "Integration",
  pr_watch: "Watching PR",
  next: "Next",
} as const satisfies Record<string, TranslationKey>;

export function closeExplanation(reasons: readonly string[]) {
  const labels = reasons.map((reason) => {
    const kind = reason.split(":")[0] ?? "";
    const key = Object.hasOwn(blockers, kind) ? blockers[kind as keyof typeof blockers] : undefined;
    return tr(key ?? "Other pending work");
  });
  return tr("Cannot close yet: {p0}", { p0: [...new Set(labels)].join(" · ") });
}

const priority = { waiting_on_user: 0, running: 1, waiting: 2, closed: 3 };

export function indexRequests(
  input: readonly WorkRequestView[],
  projectId: string,
  threads: readonly Thread[],
) {
  const all = input
    .filter((r) => r.projectId === projectId)
    .sort(
      (a, b) =>
        priority[a.derivedStatus] - priority[b.derivedStatus] ||
        b.updatedAt - a.updatedAt ||
        a.id.localeCompare(b.id),
    );
  const thread = new Map<string, WorkRequestView>();
  const arena = new Map<string, WorkRequestView>();
  const plan = new Map<string, WorkRequestView>();
  const origin = new Map<string, WorkRequestView[]>();
  const blocker = new Map<string, WorkRequestView>();
  for (const r of all) {
    for (const id of r.threadIds) if (!thread.has(id)) thread.set(id, r);
    for (const id of r.arenaIds) if (!arena.has(id)) arena.set(id, r);
    for (const id of r.planIds) if (!plan.has(id)) plan.set(id, r);
    for (const key of r.closeBlockers) if (!blocker.has(key)) blocker.set(key, r);
    if (r.originMessageId) {
      const list = origin.get(r.originMessageId) ?? [];
      list.push(r);
      origin.set(r.originMessageId, list);
    }
  }
  for (const t of threads) {
    const owner = (t.planId && plan.get(t.planId)) || (t.arenaGroupId && arena.get(t.arenaGroupId));
    if (owner && !thread.has(t.id)) thread.set(t.id, owner);
  }
  return { all, thread, arena, origin, blocker };
}

export type RequestIndex = ReturnType<typeof indexRequests>;
