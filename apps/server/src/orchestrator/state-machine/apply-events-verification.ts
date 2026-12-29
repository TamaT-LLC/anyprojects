import type { DomainEvent, ExecutionPlanNode } from "@anyprojects/contracts";
import type { EventDraft } from "./event-draft.js";
export function applyRepositoryVerificationSpecUpdated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "RepositoryVerificationSpecUpdated" }>,
): void {
  const { spec } = event.payload;
  draft.mutVerificationSpecs()[spec.repoId] = spec;
}

export function applyRepositoryBaseAdvanced(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "RepositoryBaseAdvanced" }>,
): void {
  draft.mutRepoBaseShaByRepoId()[event.payload.repoId] = event.payload.currentBaseSha;
}

export function applyManualCheckpointCaptured(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ManualCheckpointCaptured" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (existing) {
    draft.mutThreads()[existing.id] = {
      ...existing,
      latestCheckpointRef: event.payload.checkpointRef,
      updatedAt: event.payload.capturedAt,
    };
  }
}

export function applyVerificationRun(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "VerificationQueued" | "VerificationRecorded" }>,
): void {
  const { run } = event.payload;
  draft.mutVerificationRuns()[run.id] = run;
}

export function applyVerificationStarted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "VerificationStarted" }>,
): void {
  const existing = draft.verificationRuns[event.payload.runId];
  if (existing) {
    draft.mutVerificationRuns()[existing.id] = {
      ...existing,
      status: "running",
      baseRef: event.payload.baseRef,
      baseSha: event.payload.baseSha,
      headTreeHash: event.payload.headTreeHash,
      ...(event.payload.checkpointRef ? { checkpointRef: event.payload.checkpointRef } : {}),
      startedAt: event.payload.startedAt,
    };
  }
}

export function applyVerificationApprovalRequested(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "VerificationApprovalRequested" }>,
): void {
  const existing = draft.verificationRuns[event.payload.runId];
  if (existing) {
    draft.mutVerificationRuns()[existing.id] = {
      ...existing,
      status: "awaiting_approval",
      mergedTreeHash: event.payload.mergedTreeHash,
      verifiedCommitSha: event.payload.verifiedCommitSha,
      testDelta: event.payload.testDelta,
      sandboxMode: event.payload.sandboxMode,
    };
  }
}

export function applyVerificationInterrupted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "VerificationInterrupted" }>,
): void {
  const existing = draft.verificationRuns[event.payload.runId];
  if (existing) {
    draft.mutVerificationRuns()[existing.id] = {
      ...existing,
      status: "interrupted",
      errorKind: event.payload.reason,
      endedAt: event.payload.endedAt,
    };
  }
}

export function applyReviewVerdictRecorded(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ReviewVerdictRecorded" }>,
): void {
  const { verdict } = event.payload;
  draft.mutReviewVerdicts()[verdict.id] = verdict;
}

export function applyRepairTurnScheduled(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "RepairTurnScheduled" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (existing) {
    draft.mutThreads()[existing.id] = {
      ...existing,
      repairAttemptsSinceUser: event.payload.attempt,
      updatedAt: event.createdAt,
    };
  }
}

export function applyDecisionUpserted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "DecisionUpserted" }>,
): void {
  const { decision } = event.payload;
  draft.mutDecisions()[decision.id] = decision;
}

export function applyDecisionResolved(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "DecisionResolved" }>,
): void {
  const { decision } = event.payload;
  draft.mutDecisions()[decision.id] = decision;
  if (
    decision.kind === "repair_exhausted" &&
    decision.threadId &&
    event.payload.optionId !== "dismiss"
  ) {
    const existing = draft.threads[decision.threadId];
    if (existing && (existing.repairAttemptsSinceUser ?? 0) !== 0) {
      draft.mutThreads()[existing.id] = {
        ...existing,
        repairAttemptsSinceUser: 0,
        updatedAt: event.payload.resolvedAt,
      };
    }
  }
}

export function applyDecisionInvalidated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "DecisionInvalidated" }>,
): void {
  const existing = draft.decisions[event.payload.decisionId];
  if (existing) {
    draft.mutDecisions()[existing.id] = {
      ...existing,
      status: event.payload.status,
      reason: event.payload.reason,
      resolvedAt: event.payload.invalidatedAt,
    };
  }
}

function normalizeRepairReservation(node: ExecutionPlanNode): ExecutionPlanNode {
  const pendingRepairRunId = node.status === "ready" ? (node.pendingRepairRunId ?? null) : null;
  return node.pendingRepairRunId === pendingRepairRunId ? node : { ...node, pendingRepairRunId };
}

export function applyExecutionPlan(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ExecutionPlanSubmitted" | "ExecutionPlanPatched" }>,
): void {
  const { plan, nodes } = event.payload;
  draft.mutExecutionPlans()[plan.id] = plan;
  draft.mutExecutionPlanNodes()[plan.id] = nodes.map(normalizeRepairReservation);
  for (const node of nodes) {
    if (node.assignedThreadId) {
      const existing = draft.threads[node.assignedThreadId];
      if (existing && (existing.planId !== plan.id || existing.planNodeId !== node.nodeId)) {
        draft.mutThreads()[existing.id] = {
          ...existing,
          planId: plan.id,
          planNodeId: node.nodeId,
          updatedAt: event.createdAt,
        };
      }
    }
  }
}

export function applyExecutionPlanApproved(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ExecutionPlanApproved" }>,
): void {
  const existing = draft.executionPlans[event.payload.planId];
  if (existing) {
    draft.mutExecutionPlans()[existing.id] = {
      ...existing,
      status: "running",
      revision: event.payload.revision,
      permissionEnvelope: event.payload.permissionEnvelope,
      updatedAt: event.payload.approvedAt,
    };
  }
}

export function applyExecutionPlanNodeUpdated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ExecutionPlanNodeUpdated" }>,
): void {
  const { planId, node: updated, planStatus } = event.payload;
  const node = normalizeRepairReservation(updated);
  const existingNodes = draft.executionPlanNodes[planId] ?? [];
  const idxFound = existingNodes.findIndex((n) => n.nodeId === node.nodeId);
  draft.mutExecutionPlanNodes()[planId] =
    idxFound >= 0
      ? existingNodes.map((n, i) => (i === idxFound ? node : n))
      : [...existingNodes, node];
  if (planStatus !== undefined) {
    const existingPlan = draft.executionPlans[planId];
    if (existingPlan) {
      draft.mutExecutionPlans()[planId] = {
        ...existingPlan,
        status: planStatus,
        ...(planStatus === "completed" || planStatus === "cancelled" ? { hold: false } : {}),
        updatedAt: event.createdAt,
      };
    }
  }
  if (node.assignedThreadId) {
    const existing = draft.threads[node.assignedThreadId];
    if (existing && (existing.planId !== planId || existing.planNodeId !== node.nodeId)) {
      draft.mutThreads()[existing.id] = {
        ...existing,
        planId,
        planNodeId: node.nodeId,
        updatedAt: event.createdAt,
      };
    }
  }
}

export function applyIntegrationTrainUpdated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "IntegrationTrainUpdated" }>,
): void {
  const { train } = event.payload;
  draft.mutIntegrationTrains()[train.id] = train;
}

export function applyWorkspaceVerificationRecorded(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "WorkspaceVerificationRecorded" }>,
): void {
  const { run } = event.payload;
  draft.mutWorkspaceVerificationRuns()[run.id] = run;
}
