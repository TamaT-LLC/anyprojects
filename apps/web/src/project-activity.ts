import {
  type ArenaGroup,
  CHAT_SCOPE,
  type Decision,
  type FailoverSuggestion,
  isUntrustedPermission,
  type Permission,
  type SharedContextDoc,
  type SharedContextDocName,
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
  decisions?: readonly Decision[];
}

export type ProjectActivity = ReturnType<typeof projectActivity>;

// The selected project can change before its snapshot replaces the old one.
export function contextForProject(
  context: SharedContextState,
  projectId: string,
): SharedContextState {
  const docs: Partial<Record<SharedContextDocName, SharedContextDoc>> = {};
  let hasDocs = false;
  for (const doc of Object.values(context.docs)) {
    if (doc && doc.projectId === projectId) {
      docs[doc.docName] = doc;
      hasDocs = true;
    }
  }
  const entries = [];
  for (const entry of context.entries) {
    if (entry.projectId === projectId) entries.push(entry);
  }
  const proposals = [];
  for (const proposal of context.proposals) {
    if (proposal.projectId === projectId) proposals.push(proposal);
  }
  return {
    docs,
    entries,
    proposals,
    overallVersion: hasDocs || entries.length > 0 ? context.overallVersion : 0,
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
  const projectId = input.projectId;
  const threads: Thread[] = [];
  const byId = new Map<string, Thread>();
  for (const t of input.threads) {
    if (t.projectId === projectId) {
      threads.push(t);
      byId.set(t.id, t);
    }
  }

  const actionThreads = new Set<string>();
  const permissions: Permission[] = [];
  let external = 0;
  for (const p of input.permissions) {
    if (p.status === "pending" && byId.has(p.threadId)) {
      permissions.push(p);
      actionThreads.add(p.threadId);
      if (isUntrustedPermission(p)) external += 1;
    }
  }

  const failovers: FailoverSuggestion[] = [];
  for (const f of input.failovers) {
    if (f.projectId === projectId && f.status === "pending") {
      failovers.push(f);
      actionThreads.add(f.threadId);
    }
  }

  const proposals: SharedContextProposal[] = [];
  for (const p of input.proposals) {
    if (p.projectId === projectId && p.status === "pending") {
      proposals.push(p);
    }
  }

  const arenaIds = new Set<string>();
  const readyArenaIds = new Set<string>();
  const activeComparisonIds = new Set<string>();
  const ready: ArenaGroup[] = [];
  const comparing: ArenaGroup[] = [];
  for (const a of input.arenas) {
    if (a.projectId !== projectId) continue;
    arenaIds.add(a.id);
    if (a.status === "ready") {
      ready.push(a);
      readyArenaIds.add(a.id);
      activeComparisonIds.add(a.id);
    } else if (a.status === "running") {
      comparing.push(a);
      activeComparisonIds.add(a.id);
    }
  }

  const permissionIds = new Set(permissions.map((p) => p.id));
  const failoverIds = new Set(failovers.map((f) => f.id));
  const proposalIds = new Set(proposals.map((p) => p.id));
  const decisions: Decision[] = [];
  let extraDecisionsCount = 0;
  for (const d of input.decisions ?? []) {
    if (d.status !== "pending") continue;
    const matchesProject =
      d.projectId === projectId ||
      (projectId === CHAT_SCOPE && d.projectId === null && (!d.threadId || byId.has(d.threadId)));
    if (!matchesProject) continue;
    decisions.push(d);
    const alreadyCounted =
      (d.kind === "permission" && permissionIds.has(d.sourceRefId)) ||
      (d.kind === "failover" && failoverIds.has(d.sourceRefId)) ||
      (d.kind === "context_proposal" && proposalIds.has(d.sourceRefId)) ||
      (d.kind === "adopt" && readyArenaIds.has(d.sourceRefId));
    if (!alreadyCounted) {
      extraDecisionsCount += 1;
    }
  }
  if (decisions.length > 1) {
    decisions.sort((a, b) => a.createdAt - b.createdAt);
  }

  // One comparison can create up to four assignment records. Expose the group once
  // until it closes, then keep the winner's merged task or pending PR review.
  const tasks: TaskItem[] = [];
  const review: TaskItem[] = [];
  const assigned = new Set<string | null>();
  let taskInProgress = 0;
  let taskQueued = 0;
  let taskDone = 0;
  for (const task of input.tasks) {
    if (task.projectId !== projectId) continue;
    assigned.add(task.assignedThreadId);
    if (task.status === "cancelled") continue;
    if (task.arenaGroupId && activeComparisonIds.has(task.arenaGroupId)) continue;
    tasks.push(task);
    if (task.status === "review") review.push(task);
    else if (task.status === "in_progress") taskInProgress += 1;
    else if (task.status === "queued") taskQueued += 1;
    else if (task.status === "merged") taskDone += 1;
  }

  const waiting: Thread[] = [];
  const independent: Thread[] = [];
  let manualWorkerCount = 0;
  let independentInProgress = 0;
  let independentQueued = 0;
  let independentDone = 0;
  for (const t of threads) {
    if (
      (t.status === "needs_input" || t.status === "blocked" || t.status === "failed") &&
      !actionThreads.has(t.id)
    ) {
      waiting.push(t);
    }
    // Side threads can run without a task. Don't count a worker twice or treat an
    // Arena's implementations as independent assignments.
    if (
      t.role === "worker" &&
      !assigned.has(t.id) &&
      t.origin !== "arena" &&
      !t.arenaGroupId &&
      t.status !== "archived" &&
      t.status !== "reminded"
    ) {
      manualWorkerCount += 1;
      if (t.status !== "idle") {
        independent.push(t);
        if (t.status === "running") independentInProgress += 1;
        else if (t.status === "queued") independentQueued += 1;
        else if (t.status === "completed") independentDone += 1;
      }
    }
  }

  return {
    byId,
    manualWorkerCount,
    arenaIds,
    tasks,
    independent,
    ready,
    comparing,
    review,
    waiting,
    proposals,
    permissions,
    external,
    failovers,
    decisions,
    attention:
      permissions.length +
      failovers.length +
      proposals.length +
      ready.length +
      review.length +
      waiting.length +
      extraDecisionsCount,
    inProgress: comparing.length + taskInProgress + independentInProgress,
    queued: taskQueued + independentQueued,
    done: taskDone + independentDone,
  };
}

/** One direct next step; the full list remains available in the project inbox. */
export function nextProjectAction(work: ProjectActivity, currentThreadId?: string) {
  const thread = currentThreadId ? work.byId.get(currentThreadId) : undefined;
  const scopedId = thread && thread.role !== "coordinator" ? thread.id : undefined;

  let permCount = 0;
  let externalCount = 0;
  let firstExternal: Permission | undefined;
  let firstPerm: Permission | undefined;
  for (const p of work.permissions) {
    if (scopedId && p.threadId !== scopedId) continue;
    permCount += 1;
    if (!firstPerm) firstPerm = p;
    if (isUntrustedPermission(p)) {
      externalCount += 1;
      if (!firstExternal) firstExternal = p;
    }
  }
  const first = firstExternal ?? firstPerm;
  if (first)
    return {
      kind: "permission" as const,
      id: first.id,
      external: externalCount,
      label: `${permCount} ${permCount === 1 ? "request needs" : "requests need"} approval${externalCount ? ` · ${externalCount} external` : ""}`,
      action: "Review",
    };

  let limit: FailoverSuggestion | undefined;
  for (const f of work.failovers) {
    if (!scopedId || f.threadId === scopedId) {
      limit = f;
      break;
    }
  }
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
