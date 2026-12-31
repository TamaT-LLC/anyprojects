import {
  type ArenaGroup,
  CHAT_SCOPE,
  classifyAttentionTier,
  type Decision,
  type Elicitation,
  type FailoverSuggestion,
  GLOBAL_SCOPE,
  isUntrustedPermission,
  type Permission,
  type PrivilegedCommandSummary,
  type ProjectThreadSummary,
  type SharedContextDoc,
  type SharedContextDocName,
  type SharedContextProposal,
  type SharedContextState,
  type TaskItem,
  type Thread,
  type WorkRequestView,
} from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";
import { indexRequests, type RequestIndex } from "./work-requests.js";

interface ActivityInput {
  requests?: readonly WorkRequestView[];
  projectId: string;
  threads: readonly Thread[];
  threadSummaries?: Readonly<Record<string, ProjectThreadSummary>> | undefined;
  tasks: readonly TaskItem[];
  arenas: readonly ArenaGroup[];
  proposals: readonly SharedContextProposal[];
  permissions: readonly Permission[];
  privilegedCommands?: readonly PrivilegedCommandSummary[];
  elicitations?: readonly Elicitation[];
  failovers: readonly FailoverSuggestion[];
  decisions?: readonly Decision[];
}

export type ProjectActivity = ReturnType<typeof projectActivity>;

/**
 * Extract only the thread summary entries for `projectId` that can affect `projectActivity`
 * (`interruptedByRestart` on active workers or pending interactive surfaces).
 * Pairing this with `areActivityThreadSummariesEqual` prevents unrelated summary updates
 * (e.g. `updatedAt`, `latestReplyAt`, or other projects' threads) from recomputing the
 * entire project activity tree.
 */
export function pickActivityThreadSummaries(
  summaries: Readonly<Record<string, ProjectThreadSummary>>,
  projectId: string,
): Record<string, ProjectThreadSummary> {
  const out: Record<string, ProjectThreadSummary> = {};
  for (const id in summaries) {
    const summary = summaries[id];
    if (!summary) continue;
    if (projectId !== GLOBAL_SCOPE && summary.projectId !== projectId) continue;
    const pendingInteractiveCount = summary.pendingInteractiveCount ?? 0;
    const hasSurface =
      summary.status !== "archived" &&
      (!summary.library || summary.library.status === "active") &&
      pendingInteractiveCount > 0;
    const isRestartInterrupted = summary.role === "worker" && Boolean(summary.interruptedByRestart);
    if (hasSurface || isRestartInterrupted) {
      // Snapshot plain fields so memo equality compares previous vs next values
      // rather than two references to the same live SolidJS Store proxy.
      out[id] = {
        ...summary,
        ...(summary.library ? { library: { ...summary.library } } : {}),
        ...(summary.pendingInteractive
          ? { pendingInteractive: summary.pendingInteractive.map((item) => ({ ...item })) }
          : {}),
      };
    }
  }
  return out;
}

export function areActivityThreadSummariesEqual(
  a: Readonly<Record<string, ProjectThreadSummary>>,
  b: Readonly<Record<string, ProjectThreadSummary>>,
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i] as string;
    const sa = a[key];
    const sb = b[key];
    if (!sa || !sb) return false;
    if (
      sa.projectId !== sb.projectId ||
      sa.status !== sb.status ||
      sa.role !== sb.role ||
      sa.title !== sb.title ||
      (sa.library?.status ?? "active") !== (sb.library?.status ?? "active") ||
      Boolean(sa.interruptedByRestart) !== Boolean(sb.interruptedByRestart) ||
      (sa.pendingInteractiveCount ?? 0) !== (sb.pendingInteractiveCount ?? 0)
    ) {
      return false;
    }
    const surfA = sa.pendingInteractive;
    const surfB = sb.pendingInteractive;
    if (surfA !== surfB) {
      if (!surfA || !surfB || surfA.length !== surfB.length) return false;
      for (let j = 0; j < surfA.length; j += 1) {
        if (
          surfA[j]?.id !== surfB[j]?.id ||
          surfA[j]?.threadId !== surfB[j]?.threadId ||
          surfA[j]?.surfaceId !== surfB[j]?.surfaceId ||
          surfA[j]?.revision !== surfB[j]?.revision ||
          surfA[j]?.submittedRevision !== surfB[j]?.submittedRevision ||
          surfA[j]?.title !== surfB[j]?.title ||
          Boolean(surfA[j]?.untrusted) !== Boolean(surfB[j]?.untrusted)
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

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
  const curationProposals =
    context.curationProposals?.filter((p) => p.projectId === projectId) ?? [];
  const latest = context.latestAppliedCuration;
  return {
    ...(curationProposals.length
      ? {
          curationProposals,
          latestAppliedCuration:
            latest && curationProposals.some((p) => p.id === latest.proposalId) ? latest : null,
        }
      : {}),
    ...(context.lastRewriteVersion !== undefined
      ? { lastRewriteVersion: hasDocs || entries.length ? context.lastRewriteVersion : 0 }
      : {}),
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

export function workerAttentionLabel(
  thread: Thread | undefined,
  summaries?: ActivityInput["threadSummaries"],
) {
  if (thread?.role !== "worker") return null;
  switch (thread.status) {
    case "failed":
      return tr("Failed — open worker");
    case "blocked":
      return tr("Blocked — open worker");
    case "needs_input":
      return tr("Needs input");
    case "awaiting_permission":
      return tr("Waiting for approval");
    case "idle":
      return summaries?.[thread.id]?.interruptedByRestart ? tr("Interrupted — resume") : null;
    default:
      return null;
  }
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
  const surfaceThreads = Object.values(input.threadSummaries ?? {}).filter(
    (t) =>
      (projectId === GLOBAL_SCOPE || t.projectId === projectId) &&
      t.status !== "archived" &&
      (!t.library || t.library.status === "active") &&
      t.pendingInteractiveCount,
  );
  const pendingInteractive = surfaceThreads.flatMap((t) => t.pendingInteractive ?? []);
  const pendingInteractiveCount = surfaceThreads.reduce(
    (sum, t) => sum + (t.pendingInteractiveCount ?? 0),
    0,
  );
  // 操作画面が代替するのは入力待ちだけ。失敗・停止・再開の導線は残す。
  for (const t of surfaceThreads) {
    if (byId.get(t.id)?.status === "needs_input") actionThreads.add(t.id);
  }
  const privilegedCommands = (input.privilegedCommands ?? []).filter(
    (command) => command.projectId === projectId && byId.has(command.threadId),
  );
  const pendingPrivileged = privilegedCommands.filter(
    (command) => command.status === "awaiting_approval",
  );
  for (const command of pendingPrivileged) actionThreads.add(command.threadId);
  const permissions: Permission[] = [];
  let external = 0;
  for (const p of input.permissions) {
    if (p.status === "pending" && byId.has(p.threadId)) {
      permissions.push(p);
      actionThreads.add(p.threadId);
      if (isUntrustedPermission(p)) external += 1;
    }
  }

  const elicitations: Elicitation[] = [];
  let externalElicitations = 0;
  for (const e of input.elicitations ?? []) {
    if (e.status === "pending" && byId.has(e.threadId)) {
      elicitations.push(e);
      actionThreads.add(e.threadId);
      if (e.trustLevel === "untrusted") externalElicitations += 1;
    }
  }
  if (elicitations.length > 1) {
    elicitations.sort((a, b) => a.createdAt - b.createdAt);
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
  const elicitationIds = new Set(elicitations.map((e) => e.id));
  const failoverIds = new Set(failovers.map((f) => f.id));
  const proposalIds = new Set(proposals.map((p) => p.id));
  const decisions: Decision[] = [];
  let blockingDecisionsCount = 0;
  let advisoryDecisionsCount = 0;
  for (const d of input.decisions ?? []) {
    if (d.status !== "pending") continue;
    const matchesProject =
      d.projectId === projectId ||
      (projectId === CHAT_SCOPE && d.projectId === null && (!d.threadId || byId.has(d.threadId)));
    if (!matchesProject) continue;
    decisions.push(d);
    if (
      d.kind === "question" &&
      d.reason !== "routing_recommendation" &&
      d.reason !== "elicitation"
    ) {
      for (const id of [d.threadId, ...d.blockingScope.blockedThreadIds]) {
        if (!id) continue;
        const worker = byId.get(id);
        if (
          worker?.role === "worker" &&
          (worker.status === "blocked" || worker.status === "needs_input")
        )
          actionThreads.add(id);
      }
    }
    const alreadyCounted =
      (d.kind === "permission" && permissionIds.has(d.sourceRefId)) ||
      (d.kind === "question" && d.reason === "elicitation" && elicitationIds.has(d.sourceRefId)) ||
      (d.kind === "failover" && failoverIds.has(d.sourceRefId)) ||
      (d.kind === "context_proposal" && proposalIds.has(d.sourceRefId)) ||
      (d.kind === "adopt" && readyArenaIds.has(d.sourceRefId));
    if (!alreadyCounted) {
      if (
        classifyAttentionTier({
          kind: "decision_requested",
          decisionKind: d.kind,
          decisionReason: d.reason ?? "",
        }) === "briefing"
      )
        advisoryDecisionsCount++;
      else blockingDecisionsCount++;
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
    const assignedThread = task.assignedThreadId ? byId.get(task.assignedThreadId) : undefined;
    if (assignedThread?.status === "archived" && task.status !== "merged") continue;
    if (task.status === "review") {
      if (assignedThread?.readOnly) taskDone += 1;
      else review.push(task);
    } else if (task.status === "in_progress") {
      if (!workerAttentionLabel(assignedThread, input.threadSummaries)) taskInProgress += 1;
    } else if (task.status === "queued") taskQueued += 1;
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
      (t.role === "worker"
        ? workerAttentionLabel(t, input.threadSummaries)
        : t.status === "needs_input" || t.status === "blocked" || t.status === "failed") &&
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

  const blockingAttention =
    pendingInteractiveCount +
    pendingPrivileged.length +
    permissions.length +
    elicitations.length +
    failovers.length +
    waiting.length +
    ready.length +
    blockingDecisionsCount;
  const advisoryAttention = proposals.length + review.length + advisoryDecisionsCount;
  return {
    byId,
    requests: indexRequests(input.requests ?? [], projectId, threads),
    threadSummaries: input.threadSummaries,
    manualWorkerCount,
    arenaIds,
    tasks,
    independent,
    ready,
    comparing,
    review,
    waiting,
    proposals,
    privilegedCommands,
    pendingPrivileged,
    permissions,
    elicitations,
    external,
    externalElicitations,
    failovers,
    decisions,
    pendingInteractive,
    pendingInteractiveCount,
    blockingAttention,
    advisoryAttention,
    attention: blockingAttention + advisoryAttention,
    inProgress: comparing.length + taskInProgress + independentInProgress,
    queued: taskQueued + independentQueued,
    done: taskDone + independentDone,
  };
}

/** One direct next step; the full list remains available in the project inbox. */
export function nextProjectAction(work: ProjectActivity, currentThreadId?: string) {
  const thread = currentThreadId ? work.byId.get(currentThreadId) : undefined;
  const scopedId = thread && thread.role !== "coordinator" ? thread.id : undefined;

  // Coordinator 自身の要求はチャットに表示されるため、別スレッドの承認待ちを優先する。
  const privileged = scopedId
    ? work.pendingPrivileged.find((command) => command.threadId === scopedId)
    : (work.pendingPrivileged.find((command) => command.threadId !== currentThreadId) ??
      work.pendingPrivileged[0]);
  if (privileged)
    return {
      kind: "privileged" as const,
      threadId: privileged.threadId,
      priority: "blocking" as const,
      id: privileged.operationId,
      label: tr("Privileged command"),
      action: tr("Workspace decisions"),
    };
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
      threadId: first.threadId,
      priority: "blocking" as const,
      id: first.id,
      external: externalCount,
      label: tr(
        permCount === 1
          ? "{count} request needs approval{external}"
          : "{count} requests need approval{external}",
        {
          count: permCount,
          external: externalCount ? tr(" · {p0} external", { p0: externalCount }) : "",
        },
      ),
      action: tr("Review"),
    };

  let elicitCount = 0;
  let externalElicitCount = 0;
  let firstExternalElicit: Elicitation | undefined;
  let firstElicit: Elicitation | undefined;
  for (const e of work.elicitations) {
    if (scopedId && e.threadId !== scopedId) continue;
    // Active thread already renders ElicitationPromptDock directly above the composer.
    if (currentThreadId && e.threadId === currentThreadId) continue;
    elicitCount += 1;
    if (!firstElicit) firstElicit = e;
    if (e.trustLevel === "untrusted") {
      externalElicitCount += 1;
      if (!firstExternalElicit) firstExternalElicit = e;
    }
  }
  const chosenElicit = firstExternalElicit ?? firstElicit;
  if (chosenElicit) {
    const targetTitle = work.byId.get(chosenElicit.threadId)?.title;
    return {
      kind: "question" as const,
      priority: "blocking" as const,
      id: chosenElicit.id,
      threadId: chosenElicit.threadId,
      external: externalElicitCount,
      label:
        elicitCount === 1 && targetTitle
          ? tr("Question waiting · {p0}{p1}", {
              p0: targetTitle,
              p1: externalElicitCount ? tr(" · external") : "",
            })
          : tr(
              elicitCount === 1
                ? "{count} question needs an answer{external}"
                : "{count} questions need an answer{external}",
              {
                count: elicitCount,
                external: externalElicitCount
                  ? tr(" · {p0} external", { p0: externalElicitCount })
                  : "",
              },
            ),
      action: tr("Answer"),
    };
  }

  const surface = work.pendingInteractive.find((item) => !scopedId || item.threadId === scopedId);
  if (surface)
    return {
      kind: "interactive" as const,
      threadId: surface.threadId,
      priority: "blocking" as const,
      id: surface.id,
      label: `${tr("Interactive Surfaces")} · ${surface.title}`,
      action: tr("Inbox"),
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
      threadId: limit.threadId,
      priority: "blocking" as const,
      id: limit.id,
      label: tr("An engine reached its usage limit"),
      action: tr("Review options"),
    };
  if (scopedId) return null;
  const waiting = work.waiting.find((t) => t.id !== currentThreadId);
  if (waiting)
    return {
      kind: "input" as const,
      priority: "blocking" as const,
      id: waiting.id,
      label: `${waitingThreadLabel(waiting)} · ${waiting.title}`,
      action: tr("Workspace decisions"),
    };
  const comparison = work.ready[0];
  if (comparison)
    return {
      kind: "comparison" as const,
      priority: "blocking" as const,
      id: comparison.id,
      label: comparison.title,
      action: tr("Compare {p0} versions", { p0: comparison.workerThreadIds.length }),
    };
  const decisionPriority = (d: Decision) =>
    classifyAttentionTier({
      kind: "decision_requested",
      decisionKind: d.kind,
      decisionReason: d.reason ?? "",
    }) === "briefing"
      ? ("advisory" as const)
      : ("blocking" as const);
  const decision =
    work.decisions?.find((d) => decisionPriority(d) === "blocking") ?? work.decisions?.[0];
  if (decision)
    return {
      kind: "decision" as const,
      id: decision.id,
      priority: decisionPriority(decision),
      label: tr("Workspace decisions"),
      action: tr("Review"),
    };
  const task = work.review[0];
  if (task)
    return {
      kind: "review" as const,
      priority: "advisory" as const,
      id:
        task.assignedThreadId && work.byId.has(task.assignedThreadId)
          ? task.assignedThreadId
          : null,
      label: tr("Ready for review · {p0}", { p0: task.title }),
      action: tr("Review"),
    };
  if (work.proposals.length)
    return {
      kind: "context" as const,
      priority: "advisory" as const,
      label: tr(
        work.proposals.length === 1
          ? "{count} proposed update to project context"
          : "{count} proposed updates to project context",
        { count: work.proposals.length },
      ),
      action: tr("Review"),
    };
  return null;
}

export type ProjectAction = ReturnType<typeof nextProjectAction>;

export function actionRequest(requests: RequestIndex, action: ProjectAction) {
  if (!action || action.kind === "context") return;
  if (action.kind === "comparison") return requests.arena.get(action.id);
  const linked = requests.blocker.get(
    `${action.kind === "question" ? "elicitation" : action.kind}:${action.id}`,
  );
  if (linked || action.kind === "decision") return linked;
  return requests.thread.get(("threadId" in action ? action.threadId : action.id) ?? "");
}

export function isOpenRequest(request: WorkRequestView | undefined) {
  return request !== undefined && request.derivedStatus !== "closed";
}

/** Keep long queues from pushing the conversation off screen. The Tasks view lists all groups. */
export function chatComparisons(work: ProjectActivity, next: ProjectAction) {
  const groups = [...work.ready, ...work.comparing].filter(
    (a) => !isOpenRequest(work.requests?.arena.get(a.id)),
  );
  // An Arena already offered above the composer takes one of the two visible slots.
  const offset = next?.kind === "comparison" && groups[0]?.id === next.id ? 1 : 0;
  const limit = next?.kind === "comparison" && !offset ? 1 : 2;
  return {
    visible: groups.slice(offset, limit),
    total: groups.length,
    hasMore: groups.length > limit,
  };
}

export const THREAD_LABEL = {
  get idle() {
    return tr("Idle");
  },
  get running() {
    return tr("Running");
  },
  get queued() {
    return tr("Queued");
  },
  get needs_input() {
    return tr("Needs input");
  },
  get blocked() {
    return tr("Blocked");
  },
  get failed() {
    return tr("Failed");
  },
  get awaiting_permission() {
    return tr("Needs approval");
  },
  get completed() {
    return tr("Completed");
  },
  get reminded() {
    return tr("Reminded");
  },
  get archived() {
    return tr("Archived");
  },
} as const;

export function waitingThreadLabel(thread: Thread) {
  return thread.status === "idle" ? tr("Interrupted") : THREAD_LABEL[thread.status];
}
