import {
  type ArenaGroup,
  type FailoverSuggestion,
  isUntrustedPermission,
  type Permission,
  type SharedContextProposal,
  type SharedContextState,
  type TaskItem,
  type Thread,
} from "@anyprojects/contracts";

interface ActivityInput {
  projectId: string;
  threads: readonly Thread[];
  tasks: readonly TaskItem[];
  arenas: readonly ArenaGroup[];
  proposals: readonly SharedContextProposal[];
  permissions: readonly Permission[];
  failovers: readonly FailoverSuggestion[];
}

export type ProjectActivity = ReturnType<typeof projectActivity>;

// The selected project can change before its snapshot replaces the old one.
export function contextForProject(
  context: SharedContextState,
  projectId: string,
): SharedContextState {
  const belongs = (item: { projectId: string }) => item.projectId === projectId;
  const docs = Object.values(context.docs).filter(belongs);
  const entries = context.entries.filter(belongs);
  return {
    docs: Object.fromEntries(docs.map((doc) => [doc.docName, doc])),
    entries,
    proposals: context.proposals.filter(belongs),
    overallVersion: docs.length || entries.length ? context.overallVersion : 0,
  };
}

/** Display an active comparison once, retaining each assignment for drill-down. */
export function groupComparisonTasks(tasks: readonly TaskItem[], arenas: readonly ArenaGroup[]) {
  const normal: TaskItem[] = [];
  const groups = new Map<string, TaskItem[]>();
  for (const arena of arenas) {
    if (arena.status === "running" || arena.status === "ready") groups.set(arena.id, []);
  }
  for (const task of tasks) {
    const group = task.arenaGroupId ? groups.get(task.arenaGroupId) : undefined;
    if (group) group.push(task);
    else normal.push(task);
  }
  return { normal, groups, count: normal.length + groups.size };
}

// A user's inbox contains decisions. The coordinator's inbox is a separate queue of
// machine notifications and must never contribute to this number.
export function projectActivity(input: ActivityInput) {
  const belongs = (item: { projectId: string }) => item.projectId === input.projectId;
  const threads = input.threads.filter(belongs);
  const byId = new Map(threads.map((t) => [t.id, t]));
  const permissions = input.permissions.filter(
    (p) => p.status === "pending" && byId.has(p.threadId),
  );
  const failovers = input.failovers.filter((f) => belongs(f) && f.status === "pending");
  const proposals = input.proposals.filter((p) => belongs(p) && p.status === "pending");
  const arenas = input.arenas.filter(belongs);
  const arenaIds = new Set(arenas.map((a) => a.id));
  const ready = arenas.filter((a) => a.status === "ready");
  const comparing = arenas.filter((a) => a.status === "running");
  const allTasks = input.tasks.filter(belongs);
  // One comparison can create up to four assignment records. Expose the group once
  // until it closes, then keep the winner's merged task or pending PR review.
  const { normal: tasks } = groupComparisonTasks(
    allTasks.filter((task) => task.status !== "cancelled"),
    arenas,
  );
  const review = tasks.filter((t) => t.status === "review");
  const actionThreads = new Set([
    ...failovers.map((f) => f.threadId),
    ...permissions.map((p) => p.threadId),
  ]);
  const waiting = threads.filter(
    (t) =>
      (t.status === "needs_input" || t.status === "blocked" || t.status === "failed") &&
      !actionThreads.has(t.id),
  );
  // Side threads can run without a task. Don't count a worker twice or treat an
  // Arena's implementations as independent assignments.
  const assigned = new Set(allTasks.map((t) => t.assignedThreadId));
  const manualWorkers = threads.filter(
    (t) =>
      t.role === "worker" &&
      !assigned.has(t.id) &&
      t.origin !== "arena" &&
      !t.arenaGroupId &&
      t.status !== "archived" &&
      t.status !== "reminded",
  );
  const independent = manualWorkers.filter((t) => t.status !== "idle");
  return {
    byId,
    manualWorkerCount: manualWorkers.length,
    arenaIds,
    tasks,
    independent,
    ready,
    comparing,
    review,
    waiting,
    proposals,
    permissions,
    external: permissions.filter(isUntrustedPermission).length,
    failovers,
    attention:
      permissions.length +
      failovers.length +
      proposals.length +
      ready.length +
      review.length +
      waiting.length,
    inProgress:
      comparing.length +
      tasks.filter((t) => t.status === "in_progress").length +
      independent.filter((t) => t.status === "running").length,
    queued:
      tasks.filter((t) => t.status === "queued").length +
      independent.filter((t) => t.status === "queued").length,
    done:
      tasks.filter((t) => t.status === "merged").length +
      independent.filter((t) => t.status === "completed").length,
  };
}

/** One direct next step; the full list remains available in the project inbox. */
export function nextProjectAction(work: ProjectActivity, currentThreadId?: string) {
  const thread = currentThreadId ? work.byId.get(currentThreadId) : undefined;
  const scopedId = thread && thread.role !== "coordinator" ? thread.id : undefined;
  const belongs = (item: { threadId: string }) => !scopedId || item.threadId === scopedId;
  const requests = work.permissions.filter(belongs);
  const external = requests.filter(isUntrustedPermission);
  const first = external[0] ?? requests[0];
  const count = requests.length;
  if (first)
    return {
      kind: "permission" as const,
      id: first.id,
      external: external.length,
      label: `${count} ${count === 1 ? "request needs" : "requests need"} approval${external.length ? ` · ${external.length} external` : ""}`,
      action: "Review",
    };
  const limit = work.failovers.find(belongs);
  if (limit)
    return {
      kind: "limit" as const,
      id: limit.id,
      label: "An engine reached its usage limit",
      action: "Review options",
    };
  if (scopedId) return null;
  const waiting = work.waiting.find((t) => t.id !== currentThreadId);
  if (waiting)
    return {
      kind: "input" as const,
      id: waiting.id,
      label: `${THREAD_LABEL[waiting.status]} · ${waiting.title}`,
      action: "Open chat",
    };
  const comparison = work.ready[0];
  if (comparison)
    return {
      kind: "comparison" as const,
      id: comparison.id,
      label: comparison.title,
      action: `Compare ${comparison.workerThreadIds.length} versions`,
    };
  const task = work.review[0];
  if (task)
    return {
      kind: "review" as const,
      id:
        task.assignedThreadId && work.byId.has(task.assignedThreadId)
          ? task.assignedThreadId
          : null,
      label: `Ready for review · ${task.title}`,
      action: "Review",
    };
  if (work.proposals.length)
    return {
      kind: "context" as const,
      label: `${work.proposals.length} proposed ${work.proposals.length === 1 ? "update" : "updates"} to project context`,
      action: "Review",
    };
  return null;
}

export type ProjectAction = ReturnType<typeof nextProjectAction>;

/** Keep long queues from pushing the conversation off screen. The Tasks view lists all groups. */
export function chatComparisons(work: ProjectActivity, next: ProjectAction) {
  const groups = [...work.ready, ...work.comparing];
  // An Arena already offered above the composer takes one of the two visible slots.
  const offset = next?.kind === "comparison" ? 1 : 0;
  return {
    visible: groups.slice(offset, 2),
    total: groups.length,
    hasMore: groups.length > 2,
  };
}

export const THREAD_LABEL = {
  idle: "Idle",
  running: "Running",
  queued: "Queued",
  needs_input: "Needs input",
  blocked: "Blocked",
  failed: "Failed",
  awaiting_permission: "Needs approval",
  completed: "Completed",
  reminded: "Reminded",
  archived: "Archived",
} as const;
