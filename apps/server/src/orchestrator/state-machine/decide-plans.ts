import type {
  Command,
  DomainEvent,
  ExecutionPlan,
  ExecutionPlanPendingPatch,
  OutboxEffect,
  PermissionEnvelope,
  TrustLevel,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildPlanApprovalDecision,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
} from "../evidence.js";
import { validateExecutionPlanSpec } from "../execution-plan.js";
import { finalizeDecision } from "./apply-events.js";
import { buildValidatedPlanPatchResult } from "./plan-execution.js";
import { findActiveTurnForThread, findPrimaryRepo } from "./state-helpers.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";
import { mergeExtraAllowedCommands } from "./verification.js";

export function decideSubmitExecutionPlan(
  state: OrchestratorState,
  command: Extract<Command, { type: "SubmitExecutionPlan" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  if (state.executionPlans[command.planId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `ExecutionPlan ${command.planId} already exists`);
  }
  const coord = state.threads[command.coordinatorThreadId];
  if (!coord || coord.projectId !== command.projectId || coord.role !== "coordinator") {
    throw new OrchestratorError(
      "FORBIDDEN",
      `Caller thread ${command.coordinatorThreadId} is not a coordinator in project ${command.projectId}`,
    );
  }
  const title = command.title.trim();
  const goal = command.goal.trim();
  if (title.length === 0 || goal.length === 0) {
    throw new OrchestratorError("INVALID_STATE", "Execution plan title and goal must be non-empty");
  }

  const primaryRepo = findPrimaryRepo(state, command.projectId);
  const validation = validateExecutionPlanSpec({
    projectId: command.projectId,
    planId: command.planId,
    ...(command.template !== undefined ? { template: command.template } : {}),
    ...(command.planVersion !== undefined ? { planVersion: command.planVersion } : {}),
    nodes: command.nodes,
    ...(command.allowedRepoIds !== undefined ? { allowedRepoIds: command.allowedRepoIds } : {}),
    repositories: state.repositories,
    verificationSpecs: state.verificationSpecs,
    primaryRepoId: primaryRepo?.id ?? null,
  });
  if (!validation.ok) {
    throw new OrchestratorError("INVALID_STATE", `${validation.code}: ${validation.message}`, {
      reason: validation.code,
    });
  }

  const permissionEnvelope: PermissionEnvelope = {
    allowedRepoIds: validation.allowedRepoIds,
    allowWorktreeMutations: true,
    allowedVerificationSpecHashes: validation.allowedVerificationSpecHashes,
    extraAllowedCommands: mergeExtraAllowedCommands([], command.extraAllowedCommands),
  };

  const plan: ExecutionPlan = {
    id: command.planId,
    projectId: command.projectId,
    coordinatorThreadId: command.coordinatorThreadId,
    title,
    goal,
    template: validation.template,
    status: "awaiting_approval",
    permissionEnvelope,
    revision: 1,
    planVersion: validation.planVersion,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "plan",
    aggregateId: plan.id,
    eventType: "ExecutionPlanSubmitted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { plan, nodes: validation.nodes },
  });

  const coordActiveTurn = findActiveTurnForThread(state, coord.id);
  const trustLevel: TrustLevel =
    command.trustLevel === "untrusted" || coordActiveTurn?.trustLevel === "untrusted"
      ? "untrusted"
      : "trusted";
  const decisionId = command.decisionId ?? ctx.nextId();
  emitUpsertDecisionEvent(
    ctx,
    buildPlanApprovalDecision({
      state,
      ctx,
      decisionId,
      plan,
      nodes: validation.nodes,
      trustLevel,
      isPatch: false,
    }),
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideProposePlanPatch(
  state: OrchestratorState,
  command: Extract<Command, { type: "ProposePlanPatch" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const plan = state.executionPlans[command.planId];
  if (!plan || plan.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `ExecutionPlan ${command.planId} not found in project ${command.projectId}`,
    );
  }
  if (command.coordinatorThreadId !== undefined) {
    const caller = state.threads[command.coordinatorThreadId];
    if (!caller || caller.projectId !== command.projectId || caller.role !== "coordinator") {
      throw new OrchestratorError(
        "FORBIDDEN",
        `Caller thread ${command.coordinatorThreadId} is not a coordinator in project ${command.projectId}`,
      );
    }
  }
  if (plan.status === "cancelled" || plan.status === "completed") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot patch ExecutionPlan ${plan.id} in status "${plan.status}"`,
    );
  }
  if (plan.revision !== command.expectedRevision) {
    throw new OrchestratorError(
      "VERSION_CONFLICT",
      `Plan revision conflict on ${plan.id}: expected ${command.expectedRevision}, current is ${plan.revision}`,
      { currentRevision: plan.revision, expectedRevision: command.expectedRevision },
    );
  }
  const patchReason = command.reason.trim();
  if (patchReason.length === 0) {
    throw new OrchestratorError("INVALID_STATE", "Plan patch reason must be non-empty");
  }

  const existingNodes = state.executionPlanNodes[plan.id] ?? [];
  const cancelIds = (command.cancelNodeIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const addNodes = command.addNodes ?? [];
  if (cancelIds.length === 0 && addNodes.length === 0) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "ProposePlanPatch requires at least one node in addNodes or cancelNodeIds",
    );
  }

  const validatedPatch = buildValidatedPlanPatchResult({
    state,
    projectId: command.projectId,
    plan,
    existingNodes,
    addNodes,
    cancelNodeIds: cancelIds,
  });

  let decisionPlan = plan;
  let decisionNodes = existingNodes;
  let deferredPatch: ExecutionPlanPendingPatch | null = null;
  if (plan.status === "awaiting_approval") {
    decisionPlan = {
      ...plan,
      revision: plan.revision + 1,
      permissionEnvelope: {
        ...plan.permissionEnvelope,
        allowedRepoIds: validatedPatch.updatedAllowedRepoIds,
        allowedVerificationSpecHashes: validatedPatch.updatedSpecHashes,
      },
      updatedAt: ctx.now,
    };
    decisionNodes = [...validatedPatch.mergedNodes];
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "plan",
      aggregateId: plan.id,
      eventType: "ExecutionPlanPatched",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        plan: decisionPlan,
        nodes: decisionNodes,
        reason: patchReason,
      },
    });
  } else {
    deferredPatch = {
      baseRevision: plan.revision,
      reason: patchReason,
      addNodes: addNodes.map((n) => ({
        nodeId: n.nodeId.trim(),
        stage: n.stage,
        title: n.title,
        prompt: n.prompt,
        ...(n.repoId !== undefined ? { repoId: n.repoId } : {}),
        ...(n.dependsOn !== undefined ? { dependsOn: n.dependsOn } : {}),
        ...(n.scopeHints !== undefined ? { scopeHints: n.scopeHints } : {}),
        ...(n.lockUpstreamTests !== undefined ? { lockUpstreamTests: n.lockUpstreamTests } : {}),
        ...(n.requestedSlot !== undefined ? { requestedSlot: n.requestedSlot } : {}),
        ...(n.review !== undefined ? { review: n.review } : {}),
        ...(n.proofMode !== undefined ? { proofMode: n.proofMode } : {}),
        ...(n.reproCommandIds !== undefined ? { reproCommandIds: n.reproCommandIds } : {}),
      })),
      cancelNodeIds: validatedPatch.cancelNodeIds,
    };
  }

  const prevPendingApproval = findPendingDecisionBySourceRef(state, "plan_approval", plan.id);
  if (prevPendingApproval) {
    emitInvalidateDecision(
      ctx,
      prevPendingApproval,
      "superseded",
      "superseded_by_plan_patch",
      events,
    );
  }

  const coordId = command.coordinatorThreadId ?? plan.coordinatorThreadId;
  const coordActiveTurn = findActiveTurnForThread(state, coordId);
  const trustLevel: TrustLevel =
    command.trustLevel === "untrusted" || coordActiveTurn?.trustLevel === "untrusted"
      ? "untrusted"
      : "trusted";
  const decisionId = command.decisionId ?? ctx.nextId();
  emitUpsertDecisionEvent(
    ctx,
    buildPlanApprovalDecision({
      state,
      ctx,
      decisionId,
      plan: decisionPlan,
      nodes: decisionNodes,
      trustLevel,
      isPatch: true,
      patchReason,
      ...(deferredPatch ? { planPatch: deferredPatch } : {}),
    }),
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}
