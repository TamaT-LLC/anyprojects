import type { DomainEvent, IntegrationTrain, TrustLevel } from "@anyprojects/contracts";
import {
  findPlanNode,
  hasInflightVerificationForThread,
  isAutoIntegrationTrain,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { areAllActivePlanNodesVerified, isAutoIntegrationPlan } from "../execution-plan.js";
import { enqueuePlanOutcome, reviewNodeUpdate } from "./review-baton.js";
import type { DecisionContext, OrchestratorState } from "./types.js";

export function autoTrainNode(state: OrchestratorState, train: IntegrationTrain) {
  if (!isAutoIntegrationTrain(state, train)) return;
  const member =
    train.members.find((m) => m.threadId === train.conflictingThreadId) ?? train.members[0];
  return findPlanNode(state, train.planId, member?.nodeId);
}

// 旧メンバーの結果や、修正・再検証中に遅れて届いた結果では採用判断を開かない。
export function currentAutoTrain(state: OrchestratorState, train: IntegrationTrain) {
  if (!train.planId || train.targetNodeId) return false;
  const nodes = state.executionPlanNodes[train.planId] ?? [];
  return (
    state.executionPlans[train.planId]?.status === "running" &&
    isAutoIntegrationPlan(nodes) &&
    areAllActivePlanNodesVerified(nodes) &&
    nodes.filter((n) => n.stage === "implement" && n.status !== "cancelled").length ===
      train.members.length &&
    train.members.every((m) => {
      const node = findPlanNode(state, train.planId, m.nodeId);
      const run = m.verificationRunId ? state.verificationRuns[m.verificationRunId] : undefined;
      return (
        node?.stage === "implement" &&
        node.status === "verified" &&
        node.assignedThreadId === m.threadId &&
        node.verifiedRunId === m.verificationRunId &&
        run?.adoptable &&
        run.checkpointRef === m.checkpointRef &&
        run.headTreeHash === m.headTreeHash &&
        !hasInflightVerificationForThread(state, m.threadId)
      );
    })
  );
}

export function settleAutoTrain(
  state: OrchestratorState,
  ctx: DecisionContext,
  train: IntegrationTrain,
  events: DomainEvent[],
  reason: string,
) {
  const node = autoTrainNode(state, train);
  if (!node?.assignedThreadId) return;
  const worker = state.threads[node.assignedThreadId];
  const passed = train.status === "passed" && train.adoptable;
  events.push(
    reviewNodeUpdate(
      ctx,
      train.projectId,
      passed ? node : { ...node, status: "blocked" },
      passed ? "completed" : "blocked",
    ),
  );
  if (worker) {
    const trust: TrustLevel = train.members.some(
      (m) => resolveThreadTrustLevel(state, m.threadId) === "untrusted",
    )
      ? "untrusted"
      : "trusted";
    enqueuePlanOutcome(
      state,
      ctx,
      worker,
      trust,
      passed ? "worker_finished" : "worker_failed",
      `[integration train:${train.id}] ${reason} (${train.members.length} workers)`,
      events,
    );
  }
}
