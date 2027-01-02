import {
  type Command,
  type DomainEvent,
  type ProjectIntakeReceipt as Intake,
  type IntakeSettlement,
  isGitOid,
  isHidden,
  type WorkRequest,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import { requestThreads } from "../work-request-view.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import { getStateIndex } from "./state-index.js";
import { countPendingInboxForThread } from "./subscriptions.js";
import type {
  DecisionContext as Context,
  DecisionResult,
  OrchestratorState as State,
} from "./types.js";

export function isDeliverable(item: Intake) {
  return (
    !item.deliveredTurnId &&
    (item.holdStatus == null || item.holdStatus === "ready" || item.holdStatus === "released")
  );
}

export function isPredecessor(state: State, item: Intake) {
  const receipt = state.groupDispatchReceipts[item.dispatchId];
  return (
    receipt?.deliveries.some((d) => {
      const next = state.projectIntakeReceipts[JSON.stringify([d.projectId, item.dispatchId])];
      return next?.afterIntakeIds.includes(item.id);
    }) ?? false
  );
}

function base(ctx: Context, i: Intake) {
  return {
    projectId: i.projectId,
    aggregateKind: "project",
    aggregateId: i.id,
    repoId: null,
    eventId: ctx.nextId(),
    commandId: ctx.commandId,
    eventVersion: 1,
    createdAt: ctx.now,
  } as const;
}

export function intakeInbox(state: State, ctx: Context, i: Intake, summary?: string): DomainEvent {
  const { id, projectId, coordinatorThreadId: threadId } = i;
  return {
    ...base(ctx, i),
    aggregateKind: "thread",
    aggregateId: threadId,
    eventType: "InboxItemEnqueued",
    payload: {
      item: {
        id,
        threadId,
        projectId,
        kind: "user_message",
        refId: id,
        refRev: 1,
        trustLevel: "trusted",
        status: "pending",
        wakes: true,
        deliveredTurnId: null,
        createdSeq: 0,
        ...(summary ? { summary } : {}),
      },
      supersededItemIds: [],
      pendingCount: countPendingInboxForThread(state, threadId) + 1,
    },
  };
}

function canResolve(state: State, i: Intake, groupId: string) {
  const receipt = state.groupDispatchReceipts[i.dispatchId];
  const project = state.projects[i.projectId];
  const coord = state.threads[i.coordinatorThreadId];
  const group = state.repoGroups[groupId];
  return (
    i.holdStatus === "held" &&
    !i.deliveredTurnId &&
    !state.inboxItems[i.id] &&
    !!group &&
    !isHidden(group) &&
    !!project &&
    !isHidden(project) &&
    project.repoGroupId === groupId &&
    coord?.projectId === project.id &&
    coord.role === "coordinator" &&
    coord.status !== "archived" &&
    !isHidden(coord) &&
    receipt?.repoGroupId === groupId &&
    receipt.originKind === "group_coordinator" &&
    !!i.originMessageId &&
    receipt.originMessageId === i.originMessageId &&
    receipt.deliveries.some(
      (d) =>
        d.projectId === i.projectId && d.coordinatorThreadId === coord.id && d.intakeId === i.id,
    )
  );
}

function identity(i: Intake) {
  return { intakeId: i.id, dispatchId: i.dispatchId };
}

function release(state: State, ctx: Context, i: Intake, manual: boolean): DomainEvent[] {
  const cause = manual
    ? ({ actor: "user", reason: "manual" } as const)
    : ({ actor: "orchestrator", reason: "all_succeeded" } as const);
  return [
    { ...base(ctx, i), eventType: "ProjectIntakeReleased", payload: { ...identity(i), ...cause } },
    intakeInbox(state, ctx, i),
  ];
}

export function manualReservation(
  state: State,
  cmd: Extract<Command, { type: "ReleaseProjectIntake" | "CancelProjectIntakeReservation" }>,
  ctx: Context,
) {
  const item = Object.values(state.projectIntakeReceipts).find(
    (i) => i.id === cmd.intakeId && i.projectId === cmd.projectId,
  );
  if (!item || !canResolve(state, item, cmd.repoGroupId))
    throw new OrchestratorError("INVALID_STATE", "予約状態または所属が変更されました", {
      reason: "INTAKE_NOT_HELD",
    });
  return finalizeDecision(
    state,
    cmd.type === "ReleaseProjectIntake"
      ? release(state, ctx, item, true)
      : [
          {
            ...base(ctx, item),
            eventType: "ProjectIntakeReservationCancelled",
            payload: { ...identity(item), actor: "user" },
          },
        ],
    [],
  );
}

// 明示的な発話の紐付けと起点だけを使う。同じターンで報告・更新した別件は対象外。
function linkedRequest(state: State, i: Intake) {
  if (!i.deliveredTurnId || state.turns[i.deliveredTurnId]?.threadId !== i.coordinatorThreadId)
    return;
  const ids = new Set<string>();
  for (const prompt of Object.values(state.promptIntakes)) {
    if (prompt.turnId !== i.deliveredTurnId || prompt.projectId !== i.projectId) continue;
    if (prompt.status !== "linked" || !prompt.workRequestId) return;
    ids.add(prompt.workRequestId);
    if (prompt.targetWorkRequestId) ids.add(prompt.targetWorkRequestId);
  }
  for (const request of Object.values(state.workRequests))
    if (request.projectId === i.projectId && request.originTurnId === i.deliveredTurnId)
      ids.add(request.id);
  if (ids.size !== 1) return;
  const [id] = ids;
  const request = id && state.workRequests[id];
  return request && request.projectId === i.projectId ? request : undefined;
}

function untrustedProjects(state: State) {
  const projects = new Set<string>();
  for (const turn of Object.values(state.turns)) {
    if (turn.trustLevel !== "untrusted") continue;
    const t = state.threads[turn.threadId];
    if (t) projects.add(t.projectId);
  }
  for (const item of Object.values(state.inboxItems))
    if (item.trustLevel === "untrusted" && item.projectId) projects.add(item.projectId);
  return projects;
}

export function landingKey(repoId: string, threadId: string, checkpointRef: string) {
  return JSON.stringify([repoId, threadId, checkpointRef]);
}

// 変更がないと確認できた調査と、各変更の着地を確認できた作業だけを通す。
function allChangesLanded(state: State, request: WorkRequest) {
  for (const id of requestThreads(state, request)) {
    const t = state.threads[id];
    if (!t || t.projectId !== request.projectId) return false;
    const arena = t.arenaGroupId && state.arenas[t.arenaGroupId];
    if (
      arena &&
      (arena.status === "discarded" || (arena.winnerThreadId && arena.winnerThreadId !== id))
    )
      continue;
    const wt = state.worktrees[id];
    const repoId = wt?.repoId ?? t.repoId;
    const ref = t.latestCheckpointRef;
    // mergedAt は観測時刻。PR の存在や時刻だけでは最新の変更が含まれると判断できない。
    if (repoId && ref && state.landedCheckpoints?.[landingKey(repoId, id, ref)]) continue;
    if (state.prs[id]?.some((p) => p.repoId === repoId && (!wt || p.branchName === wt.branchName)))
      return false;
    if (t.readOnly || (!repoId && !t.requiresWorktree && !ref)) continue;
    if (repoId && state.repositories[repoId]?.kind === "folder") continue;
    const diff = ref && state.checkpointPathsByRef[ref];
    if (!diff || diff.unreadable || diff.paths.length) return false;
  }
  return true;
}

function settlement(
  state: State,
  i: Intake,
  untrusted: ReadonlySet<string>,
): IntakeSettlement | undefined {
  const request = linkedRequest(state, i);
  const outcome = request?.closure?.outcome;
  if (!request || !outcome) return;
  if (untrusted.has(i.projectId)) return "blocked_untrusted";
  if (outcome === "failed" || outcome === "cancelled") return outcome;
  if (
    outcome === "completed" &&
    (i.releaseGate === "work_completed" || allChangesLanded(state, request))
  )
    return "succeeded";
}

// 同じ配送の最大 8 件だけを辿る。復元・再送では実行せず、観測した事実と一緒に確定する。
export function settleIntakes(result: DecisionResult, ctx: Context): DecisionResult {
  const state = result.nextState;
  const dispatches = new Set<string>();
  for (const e of result.events) {
    if (
      e.eventType !== "WorkRequestUpserted" &&
      e.eventType !== "CoordinatorPromptIntakeUpserted" &&
      e.eventType !== "PullRequestMerged" &&
      e.eventType !== "RepositoryBaseAdvanced" &&
      !(e.eventType === "TurnRequested" && e.payload.turn.trustLevel === "untrusted") &&
      !(e.eventType === "InboxItemEnqueued" && e.payload.item.trustLevel === "untrusted")
    )
      continue;
    for (const key of getStateIndex(state).intakeKeysByProject.get(e.projectId) ?? []) {
      const i = state.projectIntakeReceipts[key];
      if (
        i?.deliveredTurnId &&
        !i.settledOutcome &&
        i.originKind === "group_coordinator" &&
        isPredecessor(state, i)
      )
        dispatches.add(i.dispatchId);
    }
  }
  if (!dispatches.size) return result;
  const untrusted = untrustedProjects(state);
  const events: DomainEvent[] = [];
  let next = state;
  for (const dispatchId of dispatches) {
    const offset = events.length;
    const receipt = state.groupDispatchReceipts[dispatchId];
    if (!receipt) continue;
    const byId = new Map<string, Intake>();
    for (const d of receipt.deliveries) {
      const i = state.projectIntakeReceipts[JSON.stringify([d.projectId, dispatchId])];
      if (i?.id === d.intakeId && i.originMessageId === receipt.originMessageId) byId.set(i.id, i);
    }
    const predecessors = new Set([...byId.values()].flatMap((i) => i.afterIntakeIds));
    const succeeded = new Set<string>();
    for (const id of predecessors) {
      const i = byId.get(id);
      if (!i || i.settledOutcome || !i.deliveredTurnId) continue;
      const outcome = settlement(state, i, untrusted);
      if (!outcome) continue;
      events.push({
        ...base(ctx, i),
        eventType: "ProjectIntakeSettled",
        payload: { ...identity(i), settledOutcome: outcome, settledAt: ctx.now },
      });
      if (outcome === "succeeded") succeeded.add(id);
    }
    next = applyEventsToState(next, events.slice(offset));
    for (const i of byId.values()) {
      if (
        !i.afterIntakeIds.some((id) => succeeded.has(id)) ||
        !canResolve(next, i, receipt.repoGroupId)
      )
        continue;
      if (
        !i.afterIntakeIds.every((id) => {
          const p = byId.get(id);
          return (
            p &&
            !untrusted.has(p.projectId) &&
            (p.settledOutcome === "succeeded" || succeeded.has(id))
          );
        })
      )
        continue;
      const released = release(next, ctx, i, false);
      events.push(...released);
      next = applyEventsToState(next, released);
    }
  }
  return events.length
    ? { ...result, events: [...result.events, ...events], nextState: next }
    : result;
}

function* pendingLandingRequests(state: State, projectId: string) {
  for (const key of getStateIndex(state).intakeKeysByProject.get(projectId) ?? []) {
    const item = state.projectIntakeReceipts[key];
    if (
      !item ||
      item.settledOutcome ||
      item.releaseGate !== "landed" ||
      !isPredecessor(state, item)
    )
      continue;
    const request = linkedRequest(state, item);
    if (request) yield request;
  }
}

// 監視対象の PR と、未決済の先行作業に紐づいた Worker の組だけを Git で検査する。
export function prLandingCandidates(state: State, projectId: string, prUrl: string) {
  const candidates = new Map<string, { rootPath: string; ref: string }>();
  for (const request of pendingLandingRequests(state, projectId)) {
    for (const id of requestThreads(state, request)) {
      const thread = state.threads[id];
      const ref = thread?.latestCheckpointRef;
      const wt = state.worktrees[id];
      const repoId = wt?.repoId ?? thread?.repoId;
      const repo = repoId && state.repositories[repoId];
      if (
        !ref ||
        !repo ||
        repo.projectId !== projectId ||
        thread?.projectId !== projectId ||
        ref === wt?.baseCommit ||
        !state.prs[id]?.some(
          (p) =>
            p.repoId === repo.id &&
            p.threadId === id &&
            p.createdAt >= request.createdAt &&
            p.mergedAt === undefined &&
            (!wt || p.branchName === wt.branchName) &&
            p.prUrl.replace(/\/$/, "").toLowerCase() === prUrl,
        )
      )
        continue;
      candidates.set(landingKey(repo.id, id, ref), { rootPath: repo.rootPath, ref });
    }
  }
  return candidates;
}

// 非同期照合中にチェックポイントや監視対象が変わった場合、古い証拠を引き継がない。
export function recordPrLanding(state: State, result: DecisionResult, ctx: Context) {
  const proof = ctx.mergedPr;
  if (!proof) return result;
  const events = result.events.map((e): DomainEvent => {
    if (e.eventType !== "PullRequestMerged") return e;
    const { pr } = e.payload;
    const ref = state.threads[pr.threadId]?.latestCheckpointRef;
    if (!ref || pr.prUrl.replace(/\/$/, "").toLowerCase() !== proof.prUrl) return e;
    const key = landingKey(pr.repoId, pr.threadId, ref);
    if (!proof.keys.has(key) || !prLandingCandidates(state, e.projectId, proof.prUrl).has(key))
      return e;
    return { ...e, payload: { pr, landing: { key, headOid: proof.headOid } } };
  });
  return finalizeDecision(state, events, result.outboxEffects);
}

// Git の照合対象を、未決済の先行に対応する Worker と固定チェックポイントに限定する。
export function landingCandidates(
  state: State,
  cmd: Extract<Command, { type: "ObserveRepositoryBase" }>,
) {
  const candidates = new Map<string, Set<string>>();
  const repo = state.repositories[cmd.repoId];
  const branch = repo?.defaultBaseBranch.replace(/^refs\/heads\//, "");
  if (
    !repo ||
    repo.projectId !== cmd.projectId ||
    cmd.baseBranch !== branch ||
    cmd.baseRef !== `refs/heads/${branch}` ||
    !isGitOid(cmd.currentBaseSha)
  )
    return candidates;
  for (const request of pendingLandingRequests(state, cmd.projectId)) {
    for (const id of requestThreads(state, request)) {
      const t = state.threads[id];
      const ref = t?.latestCheckpointRef;
      const wt = state.worktrees[id];
      if (
        !ref ||
        t?.projectId !== cmd.projectId ||
        (wt?.repoId ?? t.repoId) !== repo.id ||
        ref === wt?.baseCommit
      )
        continue;
      const landing = landingKey(repo.id, id, ref);
      if (state.landedCheckpoints?.[landing]) continue;
      const commits = new Set<string>();
      if (ref.startsWith("refs/anyprojects/checkpoints/") || isGitOid(ref)) commits.add(ref);
      for (const run of Object.values(state.verificationRuns)) {
        if (
          run.projectId !== cmd.projectId ||
          run.threadId !== id ||
          run.repoId !== repo.id ||
          run.checkpointRef !== ref ||
          run.status !== "passed" ||
          !run.adoptable ||
          run.requestedScope !== "full_adoptable"
        )
          continue;
        if (isGitOid(run.verifiedCommitSha) && run.verifiedCommitSha !== run.baseSha)
          commits.add(run.verifiedCommitSha);
        for (const decision of Object.values(state.decisions)) {
          const a = decision.evidence?.verifiedAdoption;
          if (
            a?.verificationRunId === run.id &&
            a.repoId === repo.id &&
            decision.projectId === cmd.projectId &&
            decision.threadId === id &&
            decision.kind === "adopt" &&
            decision.status === "resolved" &&
            isGitOid(a.adoptedCommit) &&
            a.adoptedCommit !== run.baseSha
          )
            commits.add(a.adoptedCommit);
        }
      }
      for (const train of Object.values(state.integrationTrains)) {
        if (
          train.projectId === cmd.projectId &&
          train.repoId === repo.id &&
          train.status === "adopted" &&
          !train.prUrl &&
          train.adoptable &&
          isGitOid(train.adoptedCommit) &&
          train.adoptedCommit !== train.baseSha &&
          train.members.some((m) => m.threadId === id && m.checkpointRef === ref)
        )
          commits.add(train.adoptedCommit);
      }
      if (commits.size) candidates.set(landing, commits);
    }
  }
  return candidates;
}
