import {
  type CoordinatorInboxItem,
  type CoordinatorPromptIntake,
  getGithubPrOneShotWatch,
  type Permission,
  parseGithubPrWatchRun,
  summarizeExecutionPlan,
  type WorkRequest,
  type WorkRequestReason,
  type WorkRequestView,
} from "@anyprojects/contracts";
import { isVerificationRunInflight } from "./evidence.js";
import type { OrchestratorState, OrchestratorStateIndex } from "./state-machine.js";
import { isTurnActive } from "./turn-status.js";

type Facts = Pick<
  OrchestratorState,
  | "threads"
  | "turns"
  | "executionPlans"
  | "executionPlanNodes"
  | "verificationRuns"
  | "integrationTrains"
  | "workspaceVerificationRuns"
  | "arenas"
  | "decisions"
  | "permissions"
  | "privilegedCommands"
  | "elicitations"
  | "subscriptions"
  | "inboxItems"
  | "promptIntakes"
  | "workRequests"
>;

export function requestThreads(
  state: Pick<Facts, "executionPlanNodes" | "arenas">,
  request: WorkRequest,
) {
  const ids = new Set(request.threadIds);
  for (const id of request.arenaIds)
    for (const wid of state.arenas[id]?.workerThreadIds ?? []) ids.add(wid);
  for (const id of request.planIds)
    for (const node of state.executionPlanNodes[id] ?? [])
      if (node.assignedThreadId) ids.add(node.assignedThreadId);
  return ids;
}

export function belongsToRequest(
  item: CoordinatorInboxItem,
  request: WorkRequest,
  ids: ReadonlySet<string>,
) {
  if (item.projectId && item.projectId !== request.projectId) return false;
  if (item.kind !== "subscription")
    return ids.has(item.refId) || request.arenaIds.includes(item.refId);
  return request.waits.some(
    (wait) =>
      wait.kind === "pr_watch" &&
      (item.subscriptionId === wait.subscriptionId ||
        item.refId.startsWith(`${wait.subscriptionId}:`)) &&
      (!wait.runId ||
        !item.refId.includes(":one_shot:") ||
        item.refId.endsWith(`:one_shot:${wait.runId}`)),
  );
}

export function latestUserMessage(state: Pick<Facts, "promptIntakes">, projectId: string) {
  let latest: CoordinatorPromptIntake | undefined;
  for (const item of Object.values(state.promptIntakes))
    if (item.projectId === projectId && (!latest || item.createdAt >= latest.createdAt))
      latest = item;
  return latest;
}

type ActiveTurns = OrchestratorStateIndex["activeTurnIdsByThread"];

// 履歴を制限した SQLite のスナップショットにも稼働中のターンは全件含まれる。
function indexActiveTurns(state: Facts): ActiveTurns {
  const active = new Map<string, Set<string>>();
  for (const turn of Object.values(state.turns)) {
    if (!isTurnActive(turn.status)) continue;
    const ids = active.get(turn.threadId) ?? new Set<string>();
    ids.add(turn.id);
    active.set(turn.threadId, ids);
  }
  return active;
}

export function deriveWorkRequestView(
  state: Facts,
  request: WorkRequest,
  latest = latestUserMessage(state, request.projectId),
  activeTurns = indexActiveTurns(state),
): WorkRequestView {
  const closeBlockers: string[] = [];
  const plans = request.planIds
    .map((id) => state.executionPlans[id])
    .filter((p) => p !== undefined)
    .filter((p) => p.projectId === request.projectId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const plan =
    plans.find((p) => p.status === "running" && p.hold) ??
    plans.find((p) => p.status === "running") ??
    plans[0];
  let active = false,
    verification = false;
  const view = (
    derivedStatus: WorkRequestView["derivedStatus"],
    reason: WorkRequestReason,
  ): WorkRequestView => ({
    ...request,
    ...(plan
      ? {
          planSummary: summarizeExecutionPlan(
            plan,
            state.executionPlanNodes[plan.id] ?? [],
            active || verification,
          ),
        }
      : {}),
    derivedStatus,
    subStatus: reason,
    statusReason: reason,
    canClose: !request.closure && closeBlockers.length === 0,
    closeBlockers,
    closedSinceLastUserPrompt:
      !!request.closure &&
      (!latest ||
        (request.closure.closedAfterUserMessageId !== undefined
          ? request.closure.closedAfterUserMessageId === latest.userMessageId
          : request.closure.closedAt >= latest.createdAt)),
  });
  if (request.closure) return view("closed", "closed");
  const ids = requestThreads(state, request);
  const turnId = request.latestCoordinatorTurnId ?? request.originTurnId;
  const turn = turnId ? state.turns[turnId] : undefined;
  const coordinatorActive = turn && isTurnActive(turn.status);
  const handling = new Set<string>();
  let pending = false;
  for (const item of Object.values(state.inboxItems)) {
    const queuedNotice = item.status === "pending" && item.wakes;
    const delivered =
      coordinatorActive && item.status === "delivered" && item.deliveredTurnId === turnId;
    if ((!queuedNotice && !delivered) || !belongsToRequest(item, request, ids)) continue;
    pending ||= queuedNotice;
    if (
      item.kind === "worker_question" ||
      item.kind === "worker_failed" ||
      item.kind === "worker_finished"
    )
      handling.add(item.refId);
  }
  const linked = (threadId: string | null, sourceTurnId?: string) =>
    !!threadId &&
    (ids.has(threadId) ||
      (turn?.threadId === threadId && (!sourceTurnId || turn.id === sourceTurnId)));
  let approval = false,
    decision = false,
    compare = false,
    stalled = false,
    queued = false,
    reminded = false,
    watch = false;
  for (const id of ids) {
    const worker = state.threads[id];
    if (worker && ["running", "queued", "awaiting_permission"].includes(worker.status))
      closeBlockers.push(`worker:${id}:${worker.status}`);
    else {
      // finish で Worker の状態が先に変わっても、ターンが終端に達するまで閉じない。
      for (const activeId of activeTurns.get(id) ?? []) {
        closeBlockers.push(`worker_turn:${id}:${activeId}`);
        active = true;
      }
    }
    if (!worker) continue;
    active ||= worker.status === "running";
    approval ||= worker.status === "awaiting_permission";
    queued ||= worker.status === "queued";
    reminded ||= worker.status === "reminded";
    if (worker.pendingVerificationTurnId) {
      verification = true;
      closeBlockers.push(`verification:${worker.pendingVerificationTurnId}`);
    }
    if (
      ["needs_input", "blocked", "failed"].includes(worker.status) &&
      !handling.has(id) &&
      !Array.from(ids).some((other) => state.threads[other]?.routing?.retryOfThreadId === id)
    )
      stalled = true;
  }
  for (const id of request.arenaIds) {
    const arena = state.arenas[id];
    if (arena?.status === "ready" || arena?.status === "running") {
      closeBlockers.push(`arena:${id}:${arena.status}`);
      compare ||= arena.status === "ready";
      active ||= arena.status === "running";
    }
  }
  for (const p of plans) if (p.status === "running") closeBlockers.push(`plan:${p.id}:running`);
  for (const id of request.planIds) {
    for (const node of state.executionPlanNodes[id] ?? []) {
      if (node.status === "running" || node.status === "verifying") {
        verification = true;
        closeBlockers.push(`plan:${id}:${node.nodeId}`);
      }
    }
  }
  for (const run of Object.values(state.verificationRuns))
    if (ids.has(run.threadId) && isVerificationRunInflight(run.status)) {
      closeBlockers.push(`verification:${run.id}`);
      approval ||= run.status === "awaiting_approval";
      verification = true;
    }
  const trainIds = new Set<string>();
  for (const train of Object.values(state.integrationTrains)) {
    if (train.projectId !== request.projectId) continue;
    if (
      !(train.planId && request.planIds.includes(train.planId)) &&
      !train.members.some((member) => ids.has(member.threadId))
    )
      continue;
    // 採用判断は検証終了後も train.id を参照し、blockedThreadIds が空のことがある。
    trainIds.add(train.id);
    if (train.status === "queued" || train.status === "running") {
      verification = true;
      closeBlockers.push(`integration_train:${train.id}`);
    }
  }
  for (const run of Object.values(state.workspaceVerificationRuns)) {
    if (
      run.projectId !== request.projectId ||
      !ids.has(run.threadId) ||
      !isVerificationRunInflight(run.status)
    )
      continue;
    closeBlockers.push(`workspace_verification:${run.id}`);
    approval ||= run.status === "awaiting_approval";
    verification = true;
  }
  for (const wait of request.waits) {
    if (wait.kind !== "pr_watch") continue;
    const sub = state.subscriptions[wait.subscriptionId];
    if (
      !sub?.enabled ||
      sub.projectId !== request.projectId ||
      sub.config.source !== "github_pr" ||
      sub.config.repo.toLowerCase() !== wait.repo.toLowerCase() ||
      getGithubPrOneShotWatch(sub.config)?.prNumber !== wait.prNumber
    )
      continue;
    const run = parseGithubPrWatchRun(sub.cursorStateJson);
    if (run && !run.firedReason && (!wait.runId || wait.runId === run.runId)) {
      watch = true;
      closeBlockers.push(`pr_watch:${sub.id}:${run.runId}`);
    }
  }
  // 同じ Coordinator のターンでも、起動承認は対象の Worker / Arena に限定する。
  const permissionBelongs = (p: Permission) => {
    if (p.origin === "mcp_spawn_worker")
      return ids.has(p.acpRequestId.slice("mcp:spawn_worker:".length));
    if (p.origin === "mcp_fork_arena")
      return request.arenaIds.includes(p.acpRequestId.slice("mcp:fork_arena:".length));
    return linked(p.threadId, p.turnId);
  };
  for (const p of Object.values(state.permissions))
    if (p.status === "pending" && permissionBelongs(p)) {
      approval = true;
      closeBlockers.push(`permission:${p.id}`);
    }
  for (const p of Object.values(state.privilegedCommands))
    if (linked(p.threadId) && ["awaiting_approval", "approved", "started"].includes(p.status)) {
      approval ||= p.status === "awaiting_approval";
      active ||= p.status !== "awaiting_approval";
      closeBlockers.push(`privileged:${p.operationId}`);
    }
  for (const e of Object.values(state.elicitations))
    if (e.status === "pending" && linked(e.threadId, e.turnId)) {
      decision = true;
      closeBlockers.push(`elicitation:${e.id}`);
    }
  for (const d of Object.values(state.decisions)) {
    if (d.status !== "pending" || d.projectId !== request.projectId) continue;
    const plan = request.planIds.some(
      (id) =>
        id === d.sourceRefId ||
        d.blockingScope.blockedNodeIds.some((nodeId) => d.sourceRefId === `${id}:${nodeId}`),
    );
    const train = trainIds.has(d.sourceRefId);
    const arena = request.arenaIds.includes(d.sourceRefId);
    const blocked = d.blockingScope.blockedThreadIds.some((id) => ids.has(id));
    if (d.kind === "plan_approval" && !plan) continue;
    const permission = state.permissions[d.sourceRefId];
    const elicitation = state.elicitations[d.sourceRefId];
    if (permission && !permissionBelongs(permission)) continue;
    if (elicitation && !linked(elicitation.threadId, elicitation.turnId)) continue;
    if (
      !plan &&
      !train &&
      !arena &&
      !blocked &&
      !permission &&
      !elicitation &&
      d.sourceRefId !== turnId
    ) {
      if (d.blockingScope.blockedThreadIds.length || !linked(d.threadId)) continue;
    }
    closeBlockers.push(`decision:${d.id}`);
    // 自動生成された個別質問は、Coordinator が処理できる間も終了は阻止する。
    if (
      d.kind === "question" &&
      d.reason === "needs_input" &&
      d.threadId === d.sourceRefId &&
      handling.has(d.sourceRefId)
    )
      continue;
    approval ||= d.kind === "permission";
    decision ||=
      plan ||
      train ||
      arena ||
      blocked ||
      d.blockingScope.blockedNodeIds.length > 0 ||
      d.kind === "question";
  }
  const held = plan?.status === "running" && plan.hold;
  if (held && (active || verification)) return view("running", active ? "worker" : "verification");
  if (approval) return view("waiting_on_user", "approval");
  if (compare) return view("waiting_on_user", "compare");
  if (decision) return view("waiting_on_user", "decision");
  if (held) return view("waiting_on_user", "held");
  if (request.waits.some((w) => w.kind === "await_reply")) return view("waiting_on_user", "reply");
  if (
    stalled ||
    (turn &&
      ["failed", "interrupted"].includes(turn.status) &&
      !active &&
      !verification &&
      !watch &&
      !pending &&
      !queued &&
      !reminded)
  )
    return view("waiting_on_user", "stopped");
  if (active) return view("running", "worker");
  if (verification) return view("running", "verification");
  if (coordinatorActive) return view("running", "coordinator");
  if (pending) return view("running", "inbox");
  return view(
    "waiting",
    watch ? "pr_watch" : queued ? "queued" : reminded ? "reminded" : "next_step",
  );
}

export function workRequestViews(state: Facts, projectId: string, indexedTurns?: ActiveTurns) {
  const requests = Object.values(state.workRequests).filter((r) => r.projectId === projectId);
  if (!requests.length) return [];
  const latest = latestUserMessage(state, projectId);
  const activeTurns = indexedTurns ?? indexActiveTurns(state);
  return requests.map((r) => deriveWorkRequestView(state, r, latest, activeTurns));
}

export function workRequestChanges(
  before: OrchestratorState,
  after: OrchestratorState,
  projectId: string,
  getIndex: (state: OrchestratorState) => OrchestratorStateIndex,
) {
  if (
    before.workRequests === after.workRequests &&
    before.promptIntakes === after.promptIntakes &&
    before.threads === after.threads &&
    before.turns === after.turns &&
    before.inboxItems === after.inboxItems &&
    before.permissions === after.permissions &&
    before.privilegedCommands === after.privilegedCommands &&
    before.decisions === after.decisions &&
    before.elicitations === after.elicitations &&
    before.arenas === after.arenas &&
    before.executionPlans === after.executionPlans &&
    before.executionPlanNodes === after.executionPlanNodes &&
    before.verificationRuns === after.verificationRuns &&
    before.integrationTrains === after.integrationTrains &&
    before.workspaceVerificationRuns === after.workspaceVerificationRuns &&
    before.subscriptions === after.subscriptions
  )
    return [];
  const views = (state: OrchestratorState) =>
    workRequestViews(state, projectId, getIndex(state).activeTurnIdsByThread);
  const previous = new Map(views(before).map((v) => [v.id, v]));
  return views(after)
    .filter((view) => {
      const prev = previous.get(view.id);
      return (
        !prev ||
        prev.revision !== view.revision ||
        JSON.stringify(prev.planSummary) !== JSON.stringify(view.planSummary) ||
        prev.derivedStatus !== view.derivedStatus ||
        prev.subStatus !== view.subStatus ||
        prev.closedSinceLastUserPrompt !== view.closedSinceLastUserPrompt ||
        prev.closeBlockers.length !== view.closeBlockers.length ||
        prev.closeBlockers.some((b, i) => view.closeBlockers[i] !== b)
      );
    })
    .map((workRequest) => ({ op: "workRequest.upserted" as const, workRequest }));
}
