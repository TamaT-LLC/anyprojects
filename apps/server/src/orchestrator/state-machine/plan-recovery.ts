import type {
  Decision,
  DomainEvent,
  ExecutionPlanNode,
  ReviewVerdict,
} from "@anyprojects/contracts";
import {
  emitUpsertDecisionEvent,
  findPlanNode,
  hasInflightVerificationForThread,
} from "../evidence.js";
import type { DecisionContext, OrchestratorState } from "./types.js";

// 再監査では別の Worker を割り当てる。Steer で Decision が解決済みになっても
// 現在の担当が出した差し戻しは、新しいツリーの検証が済むまで有効。
export function auditChangeRequest(
  state: OrchestratorState,
  node: ExecutionPlanNode,
): ReviewVerdict | undefined {
  if (node.stage !== "audit" || !node.assignedThreadId) return undefined;
  return Object.values(state.reviewVerdicts).find(
    (v) => v.reviewerThreadId === node.assignedThreadId && v.verdict === "request_changes",
  );
}

export function isAuditFixTarget(state: OrchestratorState, node: ExecutionPlanNode): boolean {
  return (
    node.stage === "implement" &&
    node.status === "verified" &&
    (state.executionPlanNodes[node.planId] ?? []).some(
      (audit) =>
        audit.status === "blocked" &&
        audit.dependsOn.includes(node.nodeId) &&
        auditChangeRequest(state, audit),
    )
  );
}

export function hasOtherPlanBlocker(state: OrchestratorState, node: ExecutionPlanNode): boolean {
  return (state.executionPlanNodes[node.planId] ?? []).some(
    (other) =>
      other.nodeId !== node.nodeId &&
      other.status === "blocked" &&
      !auditChangeRequest(state, other),
  );
}

// 検証の追従が連続することがあるため、直前の run ではなく差し戻し時点の
// 証拠と比較する。fan-in の最後に検証を終えた親が修正した親とは限らない。
export function hasVerifiedAuditFix(
  state: OrchestratorState,
  audit: ExecutionPlanNode,
  rejection: ReviewVerdict,
): boolean {
  const decision = Object.values(state.decisions).find(
    (d) => d.kind === "adopt" && d.evidence?.reviewVerdictId === rejection.id,
  );
  const train =
    audit.dependsOn.length > 1
      ? ((decision && state.integrationTrains[decision.sourceRefId]) ??
        Object.values(state.integrationTrains).find(
          (t) =>
            t.planId === audit.planId &&
            t.targetNodeId === audit.nodeId &&
            t.combinedTreeHash === rejection.targetTreeHash &&
            t.status === "passed",
        ))
      : undefined;
  let changed = false;
  for (const id of audit.dependsOn) {
    const parent = findPlanNode(state, audit.planId, id);
    if (
      !parent?.verifiedRunId ||
      parent.status !== "verified" ||
      !parent.assignedThreadId ||
      hasInflightVerificationForThread(state, parent.assignedThreadId)
    )
      return false;
    const run = state.verificationRuns[parent.verifiedRunId];
    if (!run?.adoptable || !run.headTreeHash) return false;
    const rejectedHead =
      audit.dependsOn.length > 1
        ? train?.members.find((m) => m.threadId === parent.assignedThreadId)?.headTreeHash
        : (decision?.evidence?.headTreeHash ??
          Object.values(state.verificationRuns).find(
            (r) =>
              r.threadId === rejection.targetThreadId &&
              r.adoptable &&
              r.mergedTreeHash === rejection.targetTreeHash,
          )?.headTreeHash);
    if (!rejectedHead) return false;
    if (rejectedHead !== run.headTreeHash) changed = true;
  }
  return changed;
}

// 古い合成ツリーの採用操作は残さず、同じ Decision から修正指示だけを送れるようにする。
export function retainAuditSteer(
  state: OrchestratorState,
  ctx: DecisionContext,
  decision: Decision,
  events: DomainEvent[],
): boolean {
  const id = decision.evidence?.reviewVerdictId;
  const verdict = id ? state.reviewVerdicts[id] : undefined;
  if (verdict?.verdict !== "request_changes") return false;
  const reviewer = state.threads[verdict.reviewerThreadId];
  const audit = findPlanNode(state, reviewer?.planId, reviewer?.planNodeId);
  if (audit?.status !== "blocked" || audit.assignedThreadId !== verdict.reviewerThreadId)
    return false;
  const options = decision.options.filter((o) => o.id === "steer");
  if (!options.length) return false;
  if (options.length !== decision.options.length) {
    emitUpsertDecisionEvent(ctx, { ...decision, options, recommendedOptionId: null }, events);
  }
  return true;
}

// 復帰できるノードの更新を積み、親 Plan も再開して待機ノードを起動できる場合に true を返す。
export function resumePlanNode(
  state: OrchestratorState,
  ctx: DecisionContext,
  node: ExecutionPlanNode,
  status: "running" | "verifying",
  events: DomainEvent[],
): boolean {
  const plan = state.executionPlans[node.planId];
  if (
    !plan ||
    plan.status === "cancelled" ||
    node.status === "cancelled" ||
    auditChangeRequest(state, node)
  )
    return false;
  const reopen = plan.status === "blocked" && !hasOtherPlanBlocker(state, node);
  events.push({
    eventId: ctx.nextId(),
    projectId: plan.projectId,
    repoId: node.repoId,
    aggregateKind: "plan",
    aggregateId: node.planId,
    eventType: "ExecutionPlanNodeUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      planId: node.planId,
      node: { ...node, status },
      ...(reopen ? { planStatus: "running" as const } : {}),
    },
  });
  return reopen;
}
