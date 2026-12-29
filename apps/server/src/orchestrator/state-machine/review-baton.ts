import type {
  Decision,
  DomainEvent,
  ExecutionPlanNode,
  OutboxEffect,
  ReviewVerdict,
  Thread,
  VerificationRun,
} from "@anyprojects/contracts";
import {
  buildRepairExhaustedDecision,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  findLatestTurnForThread,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  hasInflightVerificationForThread,
  isLocalBaseRef,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { applyEventsToState } from "./apply-events.js";
import { decideSteerWorker } from "./decide-workers-and-tasks.js";
import {
  countRunningWorkers,
  findActiveTurnForThread,
  makeThreadStatusEvent,
} from "./state-helpers.js";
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

function nodeUpdate(
  ctx: DecisionContext,
  projectId: string,
  node: ExecutionPlanNode,
  planStatus?: "blocked",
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
  if (
    resolveThreadTrustLevel(state, run.threadId, run.turnId) !== "trusted" ||
    (reviewerId && resolveThreadTrustLevel(state, reviewerId) !== "trusted")
  )
    return "untrusted_thread";
  if (run.testDelta.verificationSurfaceTouched) return "verification_surface_touched";
  if (run.testDelta.upstreamLockedTestsTouched) return "locked_tests_touched";
  return null;
}

function repairFailure(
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
    findPendingDecisionsByThreadAndKind(state, thread.id, "repair_exhausted").length ||
    findActiveTurnForThread(state, thread.id) ||
    hasInflightVerificationForThread(state, thread.id)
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

export function stopReview(
  state: OrchestratorState,
  ctx: DecisionContext,
  parent: ExecutionPlanNode,
  audit: ExecutionPlanNode,
  run: VerificationRun,
  reason: string,
  events: DomainEvent[],
  verdict?: ReviewVerdict,
) {
  const thread = state.threads[run.threadId];
  if (!thread) return;
  for (const old of findPendingDecisionsByThreadAndKind(state, thread.id, "adopt")) {
    emitInvalidateDecision(ctx, old, "superseded", reason, events);
  }
  events.push(
    nodeUpdate(ctx, run.projectId, { ...parent, status: "blocked" }),
    nodeUpdate(
      ctx,
      run.projectId,
      { ...audit, status: "blocked", assignedThreadId: null },
      "blocked",
    ),
  );
  if (findPendingDecisionsByThreadAndKind(state, thread.id, "repair_exhausted").length) return;
  const halt = buildRepairExhaustedDecision(
    state,
    ctx,
    thread,
    run,
    reason,
    reason === "untrusted_thread" ? "untrusted" : resolveThreadTrustLevel(state, thread.id),
  );
  emitUpsertDecisionEvent(
    ctx,
    {
      ...halt,
      sourceRefId: `${audit.planId}:${audit.nodeId}`,
      evidence: {
        ...halt.evidence,
        summary: verdict?.summary ?? reason,
        ...(verdict ? { reviewVerdictId: verdict.id } : {}),
      },
      options: halt.options.map((o) =>
        o.id === "steer"
          ? {
              ...o,
              consequenceSummary: "Resume with manual guidance and reset the review repair budget",
            }
          : o,
      ),
    },
    events,
  );
}

// ready の既存 Worker は新規 spawn せず、永続化済みの判定から同じ修正指示を復元する。
export function launchReviewRepair(
  state: OrchestratorState,
  ctx: DecisionContext,
  parent: ExecutionPlanNode,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): OrchestratorState {
  const audit = generatedAudit(state, parent);
  const thread = parent.assignedThreadId && state.threads[parent.assignedThreadId];
  const run = parent.verifiedRunId && state.verificationRuns[parent.verifiedRunId];
  const plan = state.executionPlans[parent.planId];
  if (!thread || !run || !audit || audit.status !== "pending" || plan?.status !== "running")
    return state;
  const verdict = Object.values(state.reviewVerdicts).find(
    (v) =>
      v.reviewerThreadId === audit.assignedThreadId &&
      v.verdict === "request_changes" &&
      v.targetThreadId === thread.id &&
      v.targetTreeHash === run.mergedTreeHash,
  );
  const follow: DomainEvent[] = [];
  const reason = verdict && repairFailure(state, thread, run, verdict);
  if (!verdict || reason) {
    stopReview(state, ctx, parent, audit, run, reason ?? "review_target_changed", follow, verdict);
  } else {
    if (
      countRunningWorkers(state, plan.projectId) >=
      (state.projects[plan.projectId]?.maxConcurrentWorkers ?? 0)
    )
      return state;
    const feedbackPrompt = [
      "独立レビューの指摘を確認し、この作業範囲で修正して finish を呼んでください。",
      verdict.summary,
      ...verdict.findings.map(
        (f) =>
          `[${f.severity}] ${f.file ?? ""}${f.line != null ? `:${f.line}` : ""} ${f.message}${f.suggestion ? `\n提案: ${f.suggestion}` : ""}`,
      ),
    ].join("\n");
    follow.push(
      nodeUpdate(ctx, plan.projectId, { ...parent, status: "running" }),
      nodeUpdate(ctx, plan.projectId, { ...audit, assignedThreadId: null }),
    );
    const repair = decideSteerWorker(
      applyEventsToState(state, follow),
      {
        type: "SteerWorker",
        projectId: plan.projectId,
        workerThreadId: thread.id,
        turnId: ctx.nextId(),
        userMessageId: ctx.nextId(),
        feedbackPrompt,
      },
      ctx,
    );
    follow.push(...repair.events);
    outboxEffects.push(...repair.outboxEffects);
  }
  events.push(...follow);
  return applyEventsToState(state, follow);
}

export function handleGeneratedReview(
  state: OrchestratorState,
  ctx: DecisionContext,
  audit: ExecutionPlanNode,
  verdict: ReviewVerdict,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): boolean {
  const parent = findPlanNode(state, audit.planId, audit.synthesizedForNodeId);
  const thread = state.threads[verdict.targetThreadId];
  const run = parent?.verifiedRunId && state.verificationRuns[parent.verifiedRunId];
  if (!parent || !thread || !run || verdict.verdict === "comment") return true;
  const plan = state.executionPlans[audit.planId];
  const reason = repairFailure(state, thread, run, verdict);
  if (verdict.verdict === "approve" && !reason) return false;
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
    return true;
  }
  // 判定の受領と燃料の予約を同じトランザクションに含める。実行中の ACP ターンは終了まで枠を占める。
  for (const old of findPendingDecisionsByThreadAndKind(state, thread.id, "adopt")) {
    emitInvalidateDecision(ctx, old, "superseded", "review_requested_changes", events);
  }
  const ready = { ...parent, status: "ready" as const };
  events.push(
    makeThreadStatusEvent(ctx, run.projectId, verdict.reviewerThreadId, "completed"),
    nodeUpdate(ctx, run.projectId, ready),
    nodeUpdate(ctx, run.projectId, {
      ...nextAudit,
      status: "pending",
      verifiedRunId: null,
      reviewRepairRemaining: remaining - 1,
    }),
  );
  launchReviewRepair(applyEventsToState(state, events), ctx, ready, events, outboxEffects);
  return true;
}

export function resetReviewBudget(
  state: OrchestratorState,
  ctx: DecisionContext,
  parent: ExecutionPlanNode,
  decision: Decision,
  events: DomainEvent[],
) {
  const audit = generatedAudit(state, parent);
  if (
    !decision.projectId ||
    audit?.status !== "blocked" ||
    decision.sourceRefId !== `${parent.planId}:${audit.nodeId}`
  )
    return;
  events.push(
    nodeUpdate(ctx, decision.projectId, {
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
