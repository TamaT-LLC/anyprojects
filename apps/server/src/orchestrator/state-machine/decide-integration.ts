import type {
  Command,
  DomainEvent,
  ExecutionPlan,
  ExecutionPlanNode,
  IntegrationTrain,
  IntegrationTrainMember,
  OutboxEffect,
  TrustLevel,
  VerificationRun,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildIntegrationTrainAdoptDecision,
  buildIntegrationTrainPermissionDecision,
  buildIntegrationTrainRepairDecision,
  buildQueuedVerificationRun,
  emitInvalidateDecision,
  emitResolveDecisionEvent,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
  findPlanNode,
  getRepoVerificationSpec,
  hasInflightVerificationForThread,
  isAutoIntegrationTrain,
  isLocalBaseRef,
  isVerificationRunInflight,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { emitThreadsAndTasksMerged } from "./adoption.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import { emitMediaArtifactsRecorded } from "./media-events.js";
import {
  markPlanNodeReady,
  spawnPlanNodeWorker,
  trainMatchesAuditParents,
} from "./plan-execution.js";
import { auditChangeRequest } from "./plan-recovery.js";
import { emitAdoptedRoutingOutcomes } from "./routing.js";
import { countRunningWorkers, selectGitRepository } from "./state-helpers.js";
import { currentAutoTrain, settleAutoTrain } from "./swarm-train.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";
import { emitVerificationInterrupted, queueBaseReverification } from "./verification.js";

export function decideRequestIntegrationTrainApproval(
  state: OrchestratorState,
  command: Extract<Command, { type: "RequestIntegrationTrainApproval" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const existingTrain = state.integrationTrains[command.trainId];
  if (!existingTrain || existingTrain.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `IntegrationTrain ${command.trainId} not found in project ${command.projectId}`,
    );
  }
  if (
    isAutoIntegrationTrain(state, existingTrain) &&
    existingTrain.status !== "queued" &&
    existingTrain.status !== "running"
  )
    return finalizeDecision(state, events, outboxEffects);
  const effectiveSpecHash = command.specHash ?? existingTrain.specHash;
  const effectiveBaseTarget: "local" | "remote" =
    command.baseTarget ??
    existingTrain.baseTarget ??
    (command.baseRef?.startsWith("refs/remotes/") ? "remote" : "local");
  const awaitingRun: VerificationRun = {
    ...buildQueuedVerificationRun({
      id: command.runId,
      projectId: command.projectId,
      repoId: command.repoId,
      threadId: command.threadId,
      turnId: null,
      checkpointRef: `refs/anyprojects/trains/${command.projectId}/${command.trainId}`,
      specHash: effectiveSpecHash,
      requestedScope: "full_adoptable",
      baseRef: command.baseRef,
      baseTarget: effectiveBaseTarget,
      startedAt: ctx.now,
    }),
    baseSha: command.baseSha,
    headTreeHash: command.combinedTreeHash,
    mergedTreeHash: command.combinedTreeHash,
    verifiedCommitSha: command.verifiedCommitSha,
    testDelta: command.testDelta,
    sandboxMode: command.sandboxMode,
    status: "awaiting_approval",
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: command.repoId,
    aggregateKind: "verification",
    aggregateId: awaitingRun.id,
    eventType: "VerificationQueued",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { run: awaitingRun },
  });
  const updatedTrain: IntegrationTrain = {
    ...existingTrain,
    baseTarget: effectiveBaseTarget,
    baseRef: command.baseRef,
    baseSha: command.baseSha,
    combinedTreeHash: command.combinedTreeHash,
    verifiedCommitSha: command.verifiedCommitSha,
    verificationRunId: awaitingRun.id,
    specHash: effectiveSpecHash,
    status: "running",
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: command.repoId,
    aggregateKind: "verification",
    aggregateId: updatedTrain.id,
    eventType: "IntegrationTrainUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { train: updatedTrain },
  });
  const prevApproval = findPendingDecisionBySourceRef(state, "permission", updatedTrain.id);
  if (prevApproval) {
    emitInvalidateDecision(ctx, prevApproval, "superseded", "superseded_by_new_approval", events);
  }
  let trustLevel: TrustLevel = "trusted";
  for (const member of updatedTrain.members) {
    if (resolveThreadTrustLevel(state, member.threadId) === "untrusted") {
      trustLevel = "untrusted";
      break;
    }
  }
  const decisionId = command.decisionId ?? ctx.nextId();
  emitUpsertDecisionEvent(
    ctx,
    buildIntegrationTrainPermissionDecision({
      state,
      ctx,
      decisionId,
      train: updatedTrain,
      runId: awaitingRun.id,
      baseSha: command.baseSha,
      combinedTreeHash: command.combinedTreeHash,
      sandboxMode: command.sandboxMode,
      reason: command.reason,
      trustLevel,
      verificationSurfaceTouched: command.testDelta.verificationSurfaceTouched,
    }),
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordIntegrationTrain(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordIntegrationTrain" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const automatic = isAutoIntegrationTrain(state, command.train);
  const train: IntegrationTrain =
    automatic &&
    command.train.status === "passed" &&
    (!command.train.adoptable ||
      command.train.specHash !== state.verificationSpecs[command.train.repoId]?.specHash)
      ? { ...command.train, status: "error", adoptable: false }
      : command.train;
  const previous = state.integrationTrains[train.id];
  if (automatic && previous?.status !== "queued" && previous?.status !== "running")
    return finalizeDecision(state, events, outboxEffects);
  if (command.verificationRun) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: command.verificationRun.repoId,
      aggregateKind: "verification",
      aggregateId: command.verificationRun.id,
      eventType: "VerificationRecorded",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { run: command.verificationRun },
    });
  } else {
    const linkedRun = previous?.verificationRunId
      ? state.verificationRuns[previous.verificationRunId]
      : undefined;
    if (linkedRun && isVerificationRunInflight(linkedRun.status)) {
      emitVerificationInterrupted(ctx, linkedRun, "integration_train_halted", events);
    }
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: train.repoId,
    aggregateKind: "verification",
    aggregateId: train.id,
    eventType: "IntegrationTrainUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { train },
  });
  if (command.mediaArtifacts && command.mediaArtifacts.length > 0) {
    const trainThreadId =
      command.verificationRun?.threadId ?? train.members[0]?.threadId ?? `train-${train.id}`;
    emitMediaArtifactsRecorded(
      ctx,
      command.projectId,
      train.repoId,
      trainThreadId,
      command.mediaArtifacts,
      command.verificationRun?.endedAt ?? train.updatedAt,
      events,
    );
  }
  let workingState = applyEventsToState(state, events);
  if (automatic) {
    const observed = state.repoBaseShaByRepoId[train.repoId];
    const staleBase =
      isLocalBaseRef(train.baseRef, train.baseTarget) &&
      observed &&
      train.baseSha &&
      observed !== train.baseSha;
    if (!currentAutoTrain(workingState, train) || staleBase) {
      if (staleBase) {
        for (const member of train.members) {
          const run = member.verificationRunId && state.verificationRuns[member.verificationRunId];
          const thread = state.threads[member.threadId];
          if (
            run &&
            thread &&
            thread.latestCheckpointRef === run.checkpointRef &&
            run.baseSha !== observed &&
            findPlanNode(state, train.planId, member.nodeId)?.verifiedRunId === run.id
          )
            queueBaseReverification(workingState, ctx, thread, run, events, outboxEffects);
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }
  }
  if (train.status === "passed" && train.adoptable) {
    if (train.planId && train.targetNodeId) {
      const plan = workingState.executionPlans[train.planId];
      const targetNode = findPlanNode(workingState, train.planId, train.targetNodeId);
      const planNodes = workingState.executionPlanNodes[train.planId] ?? [];
      const nodeById = new Map(planNodes.map((n) => [n.nodeId, n]));
      const parentsReady =
        targetNode?.dependsOn.every((depId) => {
          const parent = nodeById.get(depId);
          return (
            parent?.status === "verified" &&
            (!parent.assignedThreadId ||
              !hasInflightVerificationForThread(workingState, parent.assignedThreadId))
          );
        }) === true;
      if (
        plan &&
        plan.projectId === command.projectId &&
        plan.status === "running" &&
        targetNode &&
        targetNode.stage === "audit" &&
        targetNode.assignedThreadId === null &&
        parentsReady &&
        trainMatchesAuditParents(workingState, targetNode, train) &&
        (targetNode.status === "pending" ||
          targetNode.status === "ready" ||
          targetNode.status === "verifying")
      ) {
        const capProject = workingState.projects[command.projectId];
        if (
          !capProject ||
          countRunningWorkers(workingState, command.projectId) < capProject.maxConcurrentWorkers
        ) {
          workingState = spawnPlanNodeWorker(
            workingState,
            ctx,
            command.projectId,
            plan,
            targetNode,
            events,
            outboxEffects,
            {
              fromCommitOverride: train.verifiedCommitSha,
              train,
            },
          );
        } else {
          workingState = markPlanNodeReady(workingState, ctx, plan, targetNode, events);
        }
      }
    } else {
      if (automatic) settleAutoTrain(workingState, ctx, train, events, "integration_train_passed");
      const prevAdopt = findPendingDecisionBySourceRef(workingState, "adopt", train.id);
      if (prevAdopt) {
        emitInvalidateDecision(
          ctx,
          prevAdopt,
          "superseded",
          "superseded_by_new_train_result",
          events,
        );
      }
      let trustLevel: TrustLevel = "trusted";
      for (const member of train.members) {
        if (resolveThreadTrustLevel(workingState, member.threadId) === "untrusted") {
          trustLevel = "untrusted";
          break;
        }
      }
      emitUpsertDecisionEvent(
        ctx,
        buildIntegrationTrainAdoptDecision({
          state: workingState,
          ctx,
          train,
          trustLevel,
        }),
        events,
      );
      workingState = applyEventsToState(state, events);
    }
  } else if (
    train.status === "unmergeable" ||
    train.status === "failed" ||
    train.status === "error"
  ) {
    if (train.planId && train.targetNodeId) {
      const targetNode = findPlanNode(workingState, train.planId, train.targetNodeId);
      if (
        targetNode &&
        targetNode.status !== "verified" &&
        targetNode.status !== "cancelled" &&
        !auditChangeRequest(workingState, targetNode)
      ) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: targetNode.repoId,
          aggregateKind: "plan",
          aggregateId: train.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: train.planId,
            node: { ...targetNode, status: "blocked" },
            planStatus: "blocked",
          },
        });
      }
    }
    const prevHalt = findPendingDecisionBySourceRef(workingState, "repair_exhausted", train.id);
    if (prevHalt) {
      emitInvalidateDecision(ctx, prevHalt, "superseded", "superseded_by_new_halt", events);
    }
    let trustLevel: TrustLevel = "trusted";
    for (const member of train.members) {
      if (resolveThreadTrustLevel(workingState, member.threadId) === "untrusted") {
        trustLevel = "untrusted";
        break;
      }
    }
    const haltReason =
      train.status === "unmergeable" ? "integration_train_conflict" : "integration_train_failed";
    if (automatic) settleAutoTrain(workingState, ctx, train, events, haltReason);
    emitUpsertDecisionEvent(
      ctx,
      buildIntegrationTrainRepairDecision({
        state: workingState,
        ctx,
        train,
        reason: haltReason,
        trustLevel,
      }),
      events,
    );
    workingState = applyEventsToState(state, events);
  }
  return { events, outboxEffects, nextState: workingState };
}

export function decideFinalizeIntegrationTrainAdoption(
  state: OrchestratorState,
  command: Extract<Command, { type: "FinalizeIntegrationTrainAdoption" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const existingTrain = state.integrationTrains[command.trainId];
  if (!existingTrain || existingTrain.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `IntegrationTrain ${command.trainId} not found in project ${command.projectId}`,
    );
  }
  const updatedTrain: IntegrationTrain = {
    ...existingTrain,
    status: "adopted",
    ...(command.adoptedCommit !== undefined ? { adoptedCommit: command.adoptedCommit } : {}),
    ...(command.prUrl !== undefined ? { prUrl: command.prUrl } : {}),
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: existingTrain.repoId,
    aggregateKind: "verification",
    aggregateId: existingTrain.id,
    eventType: "IntegrationTrainUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { train: updatedTrain },
  });
  if (command.decisionResolution) {
    const decision = state.decisions[command.decisionResolution.decisionId];
    if (decision && decision.status === "pending") {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: existingTrain.repoId,
        aggregateKind: "decision",
        aggregateId: decision.id,
        eventType: "DecisionResolved",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          decision: {
            ...decision,
            status: "resolved",
            chosenOptionId: command.decisionResolution.optionId,
            responseNote: command.decisionResolution.responseNote ?? null,
            resolvedAt: ctx.now,
          },
          optionId: command.decisionResolution.optionId,
          responseNote: command.decisionResolution.responseNote ?? null,
          recordToDecisionsDoc: command.decisionResolution.recordToDecisionsDoc ?? false,
          resolvedAt: ctx.now,
        },
      });
    }
  }
  if (command.strategy !== "pr" && !command.prUrl && command.adoptedCommit) {
    emitThreadsAndTasksMerged(
      state,
      ctx,
      command.projectId,
      existingTrain.members.map((m) => m.threadId),
      events,
    );
  }
  emitAdoptedRoutingOutcomes(
    state,
    ctx,
    command.projectId,
    existingTrain.members.map((m) => m.threadId),
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordCrossRepoLinkedPrs(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordCrossRepoLinkedPrs" }>,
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
  const nodes = state.executionPlanNodes[plan.id] ?? [];
  const updatedPlan: ExecutionPlan = {
    ...plan,
    linkedPrUrlsByRepoId: {
      ...(plan.linkedPrUrlsByRepoId ?? {}),
      ...command.linkedPrUrlsByRepoId,
    },
    updatedAt: ctx.now,
  };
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
      plan: updatedPlan,
      nodes,
      reason: "cross_repo_linked_prs",
    },
  });
  const pendingCrossRepoAdopt = findPendingDecisionBySourceRef(state, "adopt", plan.id);
  if (pendingCrossRepoAdopt && pendingCrossRepoAdopt.reason === "cross_repo_plan_verified") {
    const prOption = pendingCrossRepoAdopt.options.find(
      (o) => o.action === "pr" || o.id === "create_linked_prs" || o.id === "pr",
    );
    emitResolveDecisionEvent(
      ctx,
      pendingCrossRepoAdopt,
      prOption?.id ?? "create_linked_prs",
      null,
      false,
      events,
    );
  }
  const adoptedThreadIds = nodes
    .filter((n) => n.status !== "cancelled" && n.stage !== "audit" && n.assignedThreadId)
    .map((n) => n.assignedThreadId as string);
  emitAdoptedRoutingOutcomes(state, ctx, command.projectId, adoptedThreadIds, events);
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordCrossRepoRepoAdopted(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordCrossRepoRepoAdopted" }>,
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
  if (command.trainId) {
    const existingTrain = state.integrationTrains[command.trainId];
    if (
      existingTrain &&
      existingTrain.projectId === command.projectId &&
      existingTrain.status !== "adopted"
    ) {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: existingTrain.repoId,
        aggregateKind: "verification",
        aggregateId: existingTrain.id,
        eventType: "IntegrationTrainUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          train: {
            ...existingTrain,
            status: "adopted",
            adoptedCommit: command.adoptedCommit,
            updatedAt: ctx.now,
          },
        },
      });
    }
  }
  emitThreadsAndTasksMerged(state, ctx, command.projectId, command.threadIds, events);
  const decision = state.decisions[command.decisionId];
  if (decision && decision.status === "pending") {
    const prevCommits = decision.evidence?.adoptedCommitsByRepoId ?? {};
    const nextCommits: Record<string, string> = {
      ...prevCommits,
      [command.repoId]: command.adoptedCommit,
    };
    const adoptedSummary = Object.entries(nextCommits)
      .map(([rId, sha]) => `${rId}@${sha.slice(0, 7)}`)
      .join(", ");
    const baseSummary = decision.evidence?.summary
      ? decision.evidence.summary.replace(/\s*\(Already adopted: [^)]+\)$/, "")
      : `Cross-repo plan "${plan.title}" verified`;
    emitUpsertDecisionEvent(
      ctx,
      {
        ...decision,
        evidence: {
          ...(decision.evidence ?? {}),
          adoptedCommitsByRepoId: nextCommits,
          summary: `${baseSummary} (Already adopted: ${adoptedSummary})`,
        },
      },
      events,
    );
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRunIntegrationTrain(
  state: OrchestratorState,
  command: Extract<Command, { type: "RunIntegrationTrain" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const repo = selectGitRepository(state, command.projectId, command.repoId);
  if (!repo) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "Integration train requires a connected Git repository",
    );
  }
  const repoSpec = getRepoVerificationSpec(state, repo.id);
  if (!repoSpec) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Repository ${repo.id} has no configured VerificationSpec commands`,
    );
  }
  const trainId = command.trainId ?? ctx.nextId();
  if (state.integrationTrains[trainId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `IntegrationTrain ${trainId} already exists`);
  }

  const uniqueThreadIds = Array.from(
    new Set(command.threadIds.map((t) => t.trim()).filter((t) => t.length > 0)),
  );
  if (uniqueThreadIds.length === 0) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "RunIntegrationTrain requires at least one threadId",
    );
  }

  const members: IntegrationTrainMember[] = [];
  let baseSha: string | null = state.repoBaseShaByRepoId[repo.id] ?? null;
  for (const tid of uniqueThreadIds) {
    const thread = state.threads[tid];
    if (!thread || thread.projectId !== command.projectId) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Thread ${tid} not found in project ${command.projectId}`,
      );
    }
    if (thread.repoId !== repo.id) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Thread ${tid} does not belong to repository ${repo.id}`,
      );
    }
    let latestAdoptableRun: VerificationRun | undefined;
    for (const run of Object.values(state.verificationRuns)) {
      if (
        run.threadId === tid &&
        run.repoId === repo.id &&
        run.status === "passed" &&
        run.adoptable &&
        (!thread.latestCheckpointRef || run.checkpointRef === thread.latestCheckpointRef)
      ) {
        if (!latestAdoptableRun || run.startedAt >= latestAdoptableRun.startedAt) {
          latestAdoptableRun = run;
        }
      }
    }
    const checkpointRef = latestAdoptableRun?.checkpointRef ?? thread.latestCheckpointRef ?? null;
    if (!checkpointRef) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Thread ${tid} has no checkpointRef eligible for integration train`,
      );
    }
    if (!baseSha && latestAdoptableRun?.baseSha) {
      baseSha = latestAdoptableRun.baseSha;
    }
    members.push({
      threadId: tid,
      checkpointRef,
      headTreeHash: latestAdoptableRun?.headTreeHash ?? null,
      verificationRunId: latestAdoptableRun?.id ?? null,
      nodeId: thread.planNodeId ?? null,
      baseSha: latestAdoptableRun?.baseSha ?? null,
    });
  }

  let validatedTargetNode: ExecutionPlanNode | null = null;
  if (command.planId !== undefined || command.targetNodeId !== undefined) {
    if (!command.planId || !command.targetNodeId) {
      throw new OrchestratorError(
        "INVALID_STATE",
        "RunIntegrationTrain requires both planId and targetNodeId when either is provided",
      );
    }
    const plan = state.executionPlans[command.planId];
    if (!plan || plan.projectId !== command.projectId) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `ExecutionPlan ${command.planId} not found in project ${command.projectId}`,
      );
    }
    if (plan.status !== "running") {
      throw new OrchestratorError(
        "INVALID_STATE",
        `IntegrationTrain cannot target plan ${plan.id} in status "${plan.status}"`,
      );
    }
    const targetNode = findPlanNode(state, command.planId, command.targetNodeId);
    if (!targetNode) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Target node ${command.targetNodeId} not found in plan ${command.planId}`,
      );
    }
    if (targetNode.stage !== "audit" || targetNode.repoId !== repo.id) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Target node ${targetNode.nodeId} must be an audit node in repository ${repo.id}`,
      );
    }
    if (
      (targetNode.status !== "pending" && targetNode.status !== "ready") ||
      targetNode.assignedThreadId !== null
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Target audit node ${targetNode.nodeId} is not launchable (status=${targetNode.status})`,
      );
    }
    const planNodesById = new Map(
      (state.executionPlanNodes[plan.id] ?? []).map((n) => [n.nodeId, n]),
    );
    const expectedDepThreadIds = new Set<string>();
    for (const depId of targetNode.dependsOn) {
      const depNode = planNodesById.get(depId);
      if (depNode?.status !== "verified" || !depNode.assignedThreadId) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Upstream dependency node "${depId}" of ${targetNode.nodeId} is not verified`,
        );
      }
      expectedDepThreadIds.add(depNode.assignedThreadId);
    }
    const providedSet = new Set(uniqueThreadIds);
    const membersMatchDeps =
      expectedDepThreadIds.size > 0 &&
      expectedDepThreadIds.size === providedSet.size &&
      Array.from(expectedDepThreadIds).every((id) => providedSet.has(id));
    if (!membersMatchDeps) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `IntegrationTrain threadIds must match verified dependencies of audit node ${targetNode.nodeId}`,
      );
    }
    validatedTargetNode = targetNode;
  }

  const requestedBaseTarget: "local" | "remote" = command.baseTarget ?? "local";
  const train: IntegrationTrain = {
    id: trainId,
    projectId: command.projectId,
    repoId: repo.id,
    planId: command.planId ?? null,
    targetNodeId: command.targetNodeId ?? null,
    members,
    baseTarget: requestedBaseTarget,
    baseRef:
      requestedBaseTarget === "remote"
        ? `refs/remotes/origin/${repo.defaultBaseBranch}`
        : `refs/heads/${repo.defaultBaseBranch}`,
    baseSha,
    combinedTreeHash: null,
    verifiedCommitSha: null,
    verificationRunId: null,
    specHash: repoSpec.specHash,
    adoptable: false,
    conflictingThreadId: null,
    conflictingFiles: [],
    prUrl: null,
    adoptedCommit: null,
    status: "queued",
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: repo.id,
    aggregateKind: "verification",
    aggregateId: trainId,
    eventType: "IntegrationTrainUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { train },
  });
  if (command.planId && validatedTargetNode) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: validatedTargetNode.repoId,
      aggregateKind: "plan",
      aggregateId: command.planId,
      eventType: "ExecutionPlanNodeUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        planId: command.planId,
        node: { ...validatedTargetNode, status: "verifying" },
      },
    });
  }
  outboxEffects.push({
    id: ctx.nextId(),
    projectId: command.projectId,
    effectType: "RUN_INTEGRATION_TRAIN",
    idempotencyClass: "at-most-once",
    payload: {
      trainId,
      repoId: repo.id,
      threadIds: uniqueThreadIds,
      ...(command.planId !== undefined ? { planId: command.planId } : {}),
      ...(command.targetNodeId !== undefined ? { targetNodeId: command.targetNodeId } : {}),
      ...(requestedBaseTarget === "remote" ? { baseTarget: "remote" } : {}),
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}
