import type {
  Decision,
  DomainEvent,
  ExecutionPlanNode,
  ReviewVerdict,
  Thread,
  TrustLevel,
  VerificationRun,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildRepairExhaustedDecision,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  findLatestTurnForThread,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  hasInflightVerificationForThread,
  isAutoIntegrationTrain,
  isLocalBaseRef,
  resolveThreadTrustLevel,
} from "../evidence.js";
import {
  findActiveTurnForThread,
  findPrimaryCoordinatorThread,
  makeThreadStatusEvent,
} from "./state-helpers.js";
import { countPendingInboxForThread, findCoalescableInboxIds } from "./subscriptions.js";
import type { DecisionContext, OrchestratorState } from "./types.js";

export function hasManualFanIn(state: OrchestratorState, parent: ExecutionPlanNode) {
  return state.executionPlanNodes[parent.planId]?.some(
    (n) =>
      n.stage === "audit" &&
      n.status !== "cancelled" &&
      n.dependsOn.length > 1 &&
      n.dependsOn.includes(parent.nodeId),
  );
}

export function generatedAudit(state: OrchestratorState, parent: ExecutionPlanNode | undefined) {
  if (parent?.stage !== "implement") return undefined;
  return state.executionPlanNodes[parent.planId]?.find(
    (n) => n.synthesizedForNodeId === parent.nodeId && n.status !== "cancelled",
  );
}

// 再監査で交代した古い担当や、判定提出後のターンは対象にしない。
export function runningGeneratedAudit(state: OrchestratorState, threadId: string) {
  const thread = state.threads[threadId];
  const node = findPlanNode(state, thread?.planId, thread?.planNodeId);
  return node?.synthesizedForNodeId != null &&
    node.assignedThreadId === threadId &&
    node.status === "running"
    ? node
    : undefined;
}

export function reviewNodeUpdate(
  ctx: DecisionContext,
  projectId: string,
  node: ExecutionPlanNode,
  planStatus?: "blocked" | "running" | "completed",
): DomainEvent {
  return {
    eventId: ctx.nextId(),
    projectId,
    repoId: node.repoId,
    aggregateKind: "plan",
    aggregateId: node.planId,
    eventType: "ExecutionPlanNodeUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { planId: node.planId, node, ...(planStatus ? { planStatus } : {}) },
  };
}

export function reviewSafetyFailure(
  state: OrchestratorState,
  run: VerificationRun,
  reviewerId?: string | null,
) {
  if (run.testDelta.outOfScopePaths?.length) return "scope_violation";
  if (
    resolveThreadTrustLevel(state, run.threadId, run.turnId) !== "trusted" ||
    (reviewerId && resolveThreadTrustLevel(state, reviewerId) !== "trusted")
  )
    return "untrusted_thread";
  if (run.testDelta.verificationSurfaceTouched) return "verification_surface_touched";
  if (run.testDelta.upstreamLockedTestsTouched) return "locked_tests_touched";
  return null;
}

export function repairFailure(
  state: OrchestratorState,
  thread: Thread,
  run: VerificationRun,
  verdict: ReviewVerdict,
) {
  if (verdict.independence !== "independent") return "NO_INDEPENDENT_REVIEWER";
  const safety = reviewSafetyFailure(state, run, verdict.reviewerThreadId);
  if (safety) return safety;
  const last = findLatestTurnForThread(state, thread.id);
  const reviewerTurn = findLatestTurnForThread(state, verdict.reviewerThreadId);
  if (
    thread.status === "archived" ||
    state.threads[verdict.reviewerThreadId]?.status === "archived" ||
    thread.status === "failed" ||
    thread.status === "awaiting_permission" ||
    last?.status === "interrupted" ||
    last?.status === "failed" ||
    reviewerTurn?.status === "interrupted" ||
    reviewerTurn?.status === "failed"
  )
    return "review_interrupted";
  if (
    verdict.verdict === "request_changes" &&
    (findPendingDecisionsByThreadAndKind(state, thread.id, "repair_exhausted").length ||
      findActiveTurnForThread(state, thread.id) ||
      hasInflightVerificationForThread(state, thread.id))
  )
    return "review_target_busy";
  if (
    !run.headTreeHash ||
    !run.adoptable ||
    thread.latestCheckpointRef !== run.checkpointRef ||
    state.verificationSpecs[run.repoId]?.specHash !== run.specHash
  )
    return "review_target_changed";
  return null;
}

export function stopUnfinishedReview(
  state: OrchestratorState,
  ctx: DecisionContext,
  audit: ExecutionPlanNode,
  reason: "turn_interrupted" | "turn_failed" | "review_missing_verdict",
  events: DomainEvent[],
  summary?: string,
) {
  const parent = findPlanNode(state, audit.planId, audit.synthesizedForNodeId);
  if (!parent) throw new OrchestratorError("INVALID_STATE", "Generated audit requires a parent.");
  // 再起動時に検証記録を復元できなくても、再開の対象は親の実装 Worker とする。
  const run = parent.verifiedRunId ? state.verificationRuns[parent.verifiedRunId] : undefined;
  stopReview(state, ctx, parent, audit, run ?? null, reason, events, summary);
}

export function stopReview(
  state: OrchestratorState,
  ctx: DecisionContext,
  parent: ExecutionPlanNode,
  audit: ExecutionPlanNode | undefined,
  run: VerificationRun | null,
  reason: string,
  events: DomainEvent[],
  evidence?: ReviewVerdict | string,
) {
  const threadId = run?.threadId ?? parent.assignedThreadId;
  const thread = threadId && state.threads[threadId];
  if (!thread)
    throw new OrchestratorError(
      "INVALID_STATE",
      "Generated audit requires an implementation worker.",
    );
  const { projectId } = thread;
  for (const old of findPendingDecisionsByThreadAndKind(state, thread.id, "adopt")) {
    emitInvalidateDecision(ctx, old, "superseded", reason, events);
  }
  events.push(
    reviewNodeUpdate(
      ctx,
      projectId,
      { ...parent, status: "blocked" },
      audit ? undefined : "blocked",
    ),
  );
  if (audit)
    events.push(
      reviewNodeUpdate(
        ctx,
        projectId,
        { ...audit, status: "blocked", assignedThreadId: null },
        "blocked",
      ),
    );
  if (findPendingDecisionsByThreadAndKind(state, thread.id, "repair_exhausted").length) return;
  const trustLevel =
    reason === "untrusted_thread" ||
    (audit?.assignedThreadId &&
      resolveThreadTrustLevel(state, audit.assignedThreadId) === "untrusted")
      ? "untrusted"
      : resolveThreadTrustLevel(state, thread.id, run?.turnId);
  const halt = buildRepairExhaustedDecision(state, ctx, thread, run, reason, trustLevel);
  emitUpsertDecisionEvent(
    ctx,
    {
      ...halt,
      sourceRefId: audit ? `${audit.planId}:${audit.nodeId}` : halt.sourceRefId,
      evidence: {
        ...halt.evidence,
        summary: typeof evidence === "string" ? evidence : (evidence?.summary ?? reason),
        ...(typeof evidence === "object" ? { reviewVerdictId: evidence.id } : {}),
      },
      options: halt.options.map((o) =>
        audit && o.id === "steer"
          ? {
              ...o,
              consequenceSummary: "Resume with manual guidance and reset the review repair budget",
            }
          : o,
      ),
    },
    events,
  );
  const detail = typeof evidence === "string" ? ` — ${evidence}` : "";
  enqueuePlanOutcome(
    state,
    ctx,
    thread,
    trustLevel,
    "worker_failed",
    `[review stopped] ${audit?.nodeId ?? parent.nodeId}: ${reason}${detail}`,
    events,
  );
}

export function enqueuePlanOutcome(
  state: OrchestratorState,
  ctx: DecisionContext,
  thread: Thread,
  trustLevel: TrustLevel,
  kind: "worker_finished" | "worker_failed",
  summary: string,
  events: DomainEvent[],
) {
  const { projectId } = thread;
  const coord = findPrimaryCoordinatorThread(state, projectId);
  if (!coord) return;
  const supersededItemIds = findCoalescableInboxIds(state, coord.id, kind, thread.id);
  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: coord.id,
    eventType: "InboxItemEnqueued",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      item: {
        id: ctx.nextId(),
        projectId,
        threadId: coord.id,
        kind,
        refId: thread.id,
        refRev: thread.revision,
        wakes: true,
        trustLevel,
        status: "pending",
        deliveredTurnId: null,
        createdSeq: 0,
        summary,
      },
      supersededItemIds,
      pendingCount: countPendingInboxForThread(state, coord.id, new Set(supersededItemIds)) + 1,
    },
  });
}

export function handleGeneratedReview(
  state: OrchestratorState,
  ctx: DecisionContext,
  audit: ExecutionPlanNode,
  verdict: ReviewVerdict,
  events: DomainEvent[],
): "approved" | "stopped" | ExecutionPlanNode {
  const parent = findPlanNode(state, audit.planId, audit.synthesizedForNodeId);
  const thread = state.threads[verdict.targetThreadId];
  const run = parent?.verifiedRunId && state.verificationRuns[parent.verifiedRunId];
  if (!parent || !thread || !run)
    throw new OrchestratorError("INVALID_STATE", "Generated audit requires a verified parent.");
  const plan = state.executionPlans[audit.planId];
  const reason = repairFailure(state, thread, run, verdict);
  if (verdict.verdict === "approve" && !reason) return "approved";
  const rejected = audit.rejectedHeadTreeHashes ?? [];
  const remaining = audit.reviewRepairRemaining ?? 0;
  const stop =
    reason ??
    (plan?.status !== "running"
      ? "review_plan_inactive"
      : run.headTreeHash && rejected.includes(run.headTreeHash)
        ? "review_no_progress"
        : remaining <= 0
          ? "review_repair_exhausted"
          : null);
  const nextAudit = {
    ...audit,
    rejectedHeadTreeHashes:
      verdict.verdict === "request_changes" && run.headTreeHash
        ? [...new Set([...rejected, run.headTreeHash])]
        : rejected,
  };
  if (stop) {
    stopReview(state, ctx, parent, nextAudit, run, stop, events, verdict);
    return "stopped";
  }
  // 判定の受領と燃料の予約を同じトランザクションに含める。実行中の ACP ターンは終了まで枠を占める。
  for (const old of findPendingDecisionsByThreadAndKind(state, thread.id, "adopt")) {
    emitInvalidateDecision(ctx, old, "superseded", "review_requested_changes", events);
  }
  const ready = { ...parent, status: "ready" as const };
  events.push(
    makeThreadStatusEvent(ctx, run.projectId, verdict.reviewerThreadId, "completed"),
    reviewNodeUpdate(ctx, run.projectId, ready),
    reviewNodeUpdate(ctx, run.projectId, {
      ...nextAudit,
      status: "pending",
      verifiedRunId: null,
      reviewRepairRemaining: remaining - 1,
    }),
  );
  return ready;
}

export function resetReviewBudget(
  state: OrchestratorState,
  ctx: DecisionContext,
  parent: ExecutionPlanNode,
  decision: Decision,
  events: DomainEvent[],
) {
  const audit = generatedAudit(state, parent);
  const train = state.integrationTrains[decision.sourceRefId];
  const trainRepair = isAutoIntegrationTrain(state, train) && train.planId === parent.planId;
  if (
    !decision.projectId ||
    !audit ||
    (!trainRepair &&
      (audit.status !== "blocked" || decision.sourceRefId !== `${parent.planId}:${audit.nodeId}`))
  )
    return;
  events.push(
    reviewNodeUpdate(ctx, decision.projectId, {
      ...audit,
      status: "pending",
      assignedThreadId: null,
      verifiedRunId: null,
      reviewRepairRemaining: audit.maxReviewRounds ?? 0,
    }),
  );
}

// audit.verifiedRunId は実際に監査した run。Base が複数回進んでも判定の証拠は書き換えない。
export function carriedApproval(
  state: OrchestratorState,
  audit: ExecutionPlanNode,
  previous: VerificationRun | undefined,
  run: VerificationRun,
) {
  const defaultRef = `refs/heads/${state.repositories[run.repoId]?.defaultBaseBranch}`;
  if (
    audit.status !== "verified" ||
    !audit.synthesizedForNodeId ||
    !audit.assignedThreadId ||
    !previous?.adoptable ||
    previous.threadId !== run.threadId ||
    !run.adoptable ||
    !run.headTreeHash ||
    run.headTreeHash !== previous.headTreeHash ||
    run.specHash !== previous.specHash ||
    run.checkpointRef !== previous.checkpointRef ||
    !isLocalBaseRef(run.baseRef, run.baseTarget) ||
    !isLocalBaseRef(previous.baseRef, previous.baseTarget) ||
    !run.baseSha ||
    !previous.baseSha ||
    run.baseSha === previous.baseSha ||
    (run.baseRef ?? defaultRef) !== (previous.baseRef ?? defaultRef) ||
    reviewSafetyFailure(state, run, audit.assignedThreadId)
  )
    return;
  const reviewed = audit.verifiedRunId ? state.verificationRuns[audit.verifiedRunId] : previous;
  if (
    !reviewed?.adoptable ||
    reviewed.threadId !== run.threadId ||
    reviewed.headTreeHash !== run.headTreeHash ||
    reviewed.specHash !== run.specHash ||
    reviewSafetyFailure(state, reviewed)
  )
    return;
  return Object.values(state.reviewVerdicts).find(
    (v) =>
      v.reviewerThreadId === audit.assignedThreadId &&
      v.targetThreadId === run.threadId &&
      v.targetTreeHash === reviewed.mergedTreeHash &&
      v.independence === "independent" &&
      v.verdict === "approve",
  );
}
