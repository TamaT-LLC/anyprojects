import {
  type Decision,
  type DomainEvent,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type ExecutionPlanNodeInput,
  type IntegrationTrain,
  type IntegrationTrainMember,
  isAvailabilityErrorKind,
  type MessageItem,
  type ModelFamily,
  type OutboxEffect,
  type ReviewVerdict,
  resolveThreadEvidenceFields,
  resolveWorkerRoute,
  type TaskItem,
  type Thread,
  type TrustLevel,
  type Turn,
  type VerificationRun,
  type WorkerIntentRole,
  type WorkerWorkClass,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildBlockingScope,
  buildCrossRepoAdoptDecision,
  buildRepairExhaustedDecision,
  effectiveMaxRepairAttempts,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  evaluateRepairHaltReason,
  findLatestTurnForThread,
  findPendingDecisionBySourceRef,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  getRepoVerificationSpec,
  hasInflightVerificationForThread,
  isIntegrationTrainRun,
  resolveThreadTrustLevel,
} from "../evidence.js";
import {
  areAllActivePlanNodesVerified,
  isAutoIntegrationPlan,
  isMultiRepoExecutionPlan,
  validateExecutionPlanSpec,
} from "../execution-plan.js";
import { upsertWorkRequest } from "../work-requests.js";
import { maybeEmitArenaReadyEvent } from "./adoption.js";
import { applyEventsToState } from "./apply-events.js";
import { decideSteerWorker } from "./decide-workers-and-tasks.js";
import { hasOtherPlanBlocker } from "./plan-recovery.js";
import { generatedAudit, repairFailure, reviewNodeUpdate, stopReview } from "./review-baton.js";
import { collectThreadFamilyHistory } from "./routing.js";
import {
  canDispatchEngine,
  closeRunningToolCallsForTurn,
  countRunningWorkers,
  executionRouteOf,
  findActiveTurnForThread,
  findPrimaryRepo,
  getNextOrdinal,
  getNextTurnOrdinal,
  makeThreadStatusEvent,
  orderedCandidateIds,
} from "./state-helpers.js";
import { getStateIndex } from "./state-index.js";
import type { DecisionContext, OrchestratorState } from "./types.js";
import {
  hasNewerVerificationRunForThread,
  maybeEnqueueDeferredWorkerFinished,
} from "./verification.js";

export function buildValidatedPlanPatchResult(params: {
  readonly state: OrchestratorState;
  readonly projectId: string;
  readonly plan: ExecutionPlan;
  readonly existingNodes: readonly ExecutionPlanNode[];
  readonly addNodes: readonly ExecutionPlanNodeInput[];
  readonly cancelNodeIds: readonly string[];
}): {
  readonly mergedNodes: readonly ExecutionPlanNode[];
  readonly cancelNodeIds: readonly string[];
  readonly updatedAllowedRepoIds: readonly string[];
  readonly updatedSpecHashes: Readonly<Record<string, string>>;
} {
  const cancelIds = new Set(
    params.cancelNodeIds.map((id) => id.trim()).filter((id) => id.length > 0),
  );
  const existingById = new Map(params.existingNodes.map((n) => [n.nodeId, n]));
  for (const node of params.existingNodes) {
    if (!node.synthesizedForNodeId) continue;
    if (cancelIds.has(node.synthesizedForNodeId)) cancelIds.add(node.nodeId);
    else if (cancelIds.has(node.nodeId))
      throw new OrchestratorError(
        "INVALID_STATE",
        "Cancel the parent implement node together with its generated audit.",
      );
  }
  for (const cancelId of cancelIds) {
    const target = existingById.get(cancelId);
    if (!target) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Node "${cancelId}" not found in plan ${params.plan.id}`,
      );
    }
    if (target.status !== "pending" && target.status !== "ready" && target.status !== "blocked") {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot cancel node "${cancelId}" in status "${target.status}"`,
      );
    }
  }

  const survivingExisting = params.existingNodes.filter(
    (n) => !cancelIds.has(n.nodeId) && n.status !== "cancelled",
  );
  const cancelledExisting = params.existingNodes
    .filter((n) => cancelIds.has(n.nodeId) || n.status === "cancelled")
    .map((n) => (cancelIds.has(n.nodeId) ? { ...n, status: "cancelled" as const } : n));

  const collidingAdd = params.addNodes.find((n) => existingById.has(n.nodeId.trim()));
  if (collidingAdd) {
    throw new OrchestratorError(
      "ALREADY_EXISTS",
      `Node "${collidingAdd.nodeId}" already exists in plan ${params.plan.id}`,
    );
  }

  const audits = new Map(
    survivingExisting.filter((n) => n.synthesizedForNodeId).map((n) => [n.synthesizedForNodeId, n]),
  );
  const combinedInputs: ExecutionPlanNodeInput[] = [
    ...survivingExisting
      .filter((n) => !n.synthesizedForNodeId)
      .map((n) => ({
        ...(audits.has(n.nodeId)
          ? { review: { maxRounds: audits.get(n.nodeId)?.maxReviewRounds ?? 2 } }
          : {}),
        nodeId: n.nodeId,
        stage: n.stage,
        title: n.title,
        prompt: n.prompt,
        repoId: n.repoId,
        dependsOn: n.dependsOn,
        scopeHints: n.scopeHints,
        lockUpstreamTests: n.lockUpstreamTests,
        requestedSlot: n.requestedSlot,
        ...(n.proofMode !== undefined ? { proofMode: n.proofMode } : {}),
        ...(n.reproCommandIds !== undefined ? { reproCommandIds: n.reproCommandIds } : {}),
      })),
    ...params.addNodes,
  ];

  const primaryRepo = findPrimaryRepo(params.state, params.projectId);
  const validation = validateExecutionPlanSpec({
    projectId: params.projectId,
    planId: params.plan.id,
    template: params.plan.template,
    planVersion: params.plan.planVersion ?? 1,
    nodes: combinedInputs,
    repositories: params.state.repositories,
    verificationSpecs: params.state.verificationSpecs,
    primaryRepoId: primaryRepo?.id ?? null,
  });
  if (!validation.ok) {
    throw new OrchestratorError("INVALID_STATE", `${validation.code}: ${validation.message}`, {
      reason: validation.code,
    });
  }

  const mergedNodes: ExecutionPlanNode[] = [
    ...validation.nodes.map((validated) => {
      const prev = existingById.get(validated.nodeId);
      if (
        prev &&
        (prev.status === "cancelled" ||
          cancelIds.has(prev.nodeId) ||
          prev.synthesizedForNodeId !== validated.synthesizedForNodeId)
      ) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Node "${validated.nodeId}" already exists in this plan.`,
        );
      }
      return prev ?? validated;
    }),
    ...cancelledExisting,
  ];

  const updatedAllowedRepoIds = Array.from(
    new Set([...params.plan.permissionEnvelope.allowedRepoIds, ...validation.allowedRepoIds]),
  );
  const updatedSpecHashes: Record<string, string> = {
    ...params.plan.permissionEnvelope.allowedVerificationSpecHashes,
    ...validation.allowedVerificationSpecHashes,
  };
  return { mergedNodes, cancelNodeIds: [...cancelIds], updatedAllowedRepoIds, updatedSpecHashes };
}

function buildCrossRepoBarrierPreambleText(
  state: OrchestratorState,
  parentNode: ExecutionPlanNode,
): string {
  const parentRun = parentNode.verifiedRunId
    ? state.verificationRuns[parentNode.verifiedRunId]
    : undefined;
  const parentThread = parentNode.assignedThreadId
    ? state.threads[parentNode.assignedThreadId]
    : undefined;
  const checkpointRef = parentRun?.checkpointRef ?? parentThread?.latestCheckpointRef ?? null;
  const summary =
    parentThread?.finishSummary?.trim() ?? parentThread?.latestCheckpointSummary?.trim() ?? null;
  const lines: string[] = [
    "[Cross-Repo Contract Barrier]",
    `- Upstream Contract Node: ${parentNode.nodeId} (${parentNode.title})`,
    `- Upstream Repository: ${parentNode.repoId}`,
  ];
  if (parentNode.verifiedRunId) {
    lines.push(`- Upstream Verified Run: ${parentNode.verifiedRunId}`);
  }
  if (checkpointRef) {
    lines.push(`- Upstream Contract Checkpoint: ${checkpointRef}`);
  }
  if (summary) {
    lines.push(`- Upstream Contract Summary: ${summary}`);
  }
  if (parentNode.lockedTestPaths.length > 0) {
    lines.push(`- Upstream Contract Test Paths: ${parentNode.lockedTestPaths.join(", ")}`);
  }
  return lines.join("\n");
}

function collectUpstreamAuthorFamiliesForNode(
  state: OrchestratorState,
  planId: string,
  node: ExecutionPlanNode,
  train?: IntegrationTrain,
): ModelFamily[] {
  const nodes = state.executionPlanNodes[planId] ?? [];
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));
  const families = new Set<ModelFamily>();
  const threadIds = new Set<string>();
  for (const depId of node.dependsOn) {
    const dep = nodeById.get(depId);
    if (dep?.assignedThreadId) {
      threadIds.add(dep.assignedThreadId);
    }
  }
  if (train) {
    for (const member of train.members) {
      threadIds.add(member.threadId);
    }
  }
  for (const tid of threadIds) {
    const t = state.threads[tid];
    if (t) {
      for (const f of collectThreadFamilyHistory(t)) {
        families.add(f);
      }
    }
  }
  return Array.from(families);
}

export function interruptSupersededPlanAuditTurn(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  auditThreadId: string | null,
  events: DomainEvent[],
): void {
  if (!auditThreadId) {
    return;
  }
  const activeTurn = findActiveTurnForThread(state, auditThreadId);
  if (!activeTurn) {
    return;
  }
  closeRunningToolCallsForTurn(state, ctx, projectId, activeTurn.id, "cancelled", events);
  const pendingPermIds = getStateIndex(state).pendingPermissionsByTurn.get(activeTurn.id);
  if (pendingPermIds) {
    for (const permId of orderedCandidateIds(state.permissions, pendingPermIds)) {
      const perm = state.permissions[permId];
      if (perm && perm.turnId === activeTurn.id && perm.status === "pending") {
        events.push({
          eventId: ctx.nextId(),
          projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: activeTurn.id,
          eventType: "PermissionCancelled",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            permissionId: perm.id,
            threadId: perm.threadId,
            turnId: perm.turnId,
            resolvedAt: ctx.now,
          },
        });
        const pendingPermDec = findPendingDecisionBySourceRef(state, "permission", perm.id);
        if (pendingPermDec) {
          emitInvalidateDecision(ctx, pendingPermDec, "expired", "permission_cancelled", events);
        }
      }
    }
  }
  events.push(
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: activeTurn.id,
      eventType: "TurnInterrupted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        turnId: activeTurn.id,
        threadId: auditThreadId,
        reason: "superseded_by_reverification",
        endedAt: ctx.now,
        clearPendingHandover: true,
      },
    },
    makeThreadStatusEvent(ctx, projectId, auditThreadId, "idle"),
  );
}

export function spawnPlanNodeWorker(
  workingState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  plan: ExecutionPlan,
  node: ExecutionPlanNode,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
  options: {
    readonly fromCommitOverride?: string | null;
    readonly train?: IntegrationTrain;
  } = {},
): OrchestratorState {
  // 再検証と fan-in 完了から直接呼ばれる経路でも、再開に必要な状態を残す。
  if (plan.hold)
    return markPlanNodeReady(
      workingState,
      ctx,
      plan,
      { ...node, assignedThreadId: null, verifiedRunId: null },
      events,
    );
  const project = workingState.projects[projectId];
  const repo = workingState.repositories[node.repoId];
  if (!project || !repo) {
    return workingState;
  }
  const nodes = workingState.executionPlanNodes[plan.id] ?? [];
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));

  let role: WorkerIntentRole;
  let workClass: WorkerWorkClass = "standard";
  let workClassReason: string | null = null;
  let reviewOfThreadId: string | null = null;
  let authorFamilies: ModelFamily[] = [];

  if (node.stage === "audit") {
    role = "review";
    authorFamilies = collectUpstreamAuthorFamiliesForNode(
      workingState,
      plan.id,
      node,
      options.train,
    );
    const firstParent =
      node.dependsOn.length > 0 ? nodeById.get(node.dependsOn[0] as string) : undefined;
    reviewOfThreadId = firstParent?.assignedThreadId ?? options.train?.members[0]?.threadId ?? null;
  } else if (node.requestedSlot === "explore" || node.requestedSlot === "chore") {
    role = node.requestedSlot;
  } else {
    role = "implement";
    if (node.requestedSlot === "visual" || node.requestedSlot === "perf") {
      workClass = node.requestedSlot;
      workClassReason = "plan_requested_slot";
    } else if (node.requestedSlot === "implement_hard") {
      workClass = "high_repair_cost";
      workClassReason = "plan_requested_slot";
    }
  }

  const routeResult = resolveWorkerRoute({
    role,
    workClass,
    workClassReason,
    ...(node.scopeHints.length > 0 ? { targetPaths: node.scopeHints } : {}),
    reviewOfThreadId,
    authorFamilies,
    preset: project.routingPreset ?? "balanced",
    defaultWorkerEngine: project.defaultWorkerEngine,
    requireIndependentReview:
      node.synthesizedForNodeId != null || (project.requireIndependentReview ?? true),
    ...(project.slotProfileOverrides ? { slotProfileOverrides: project.slotProfileOverrides } : {}),
    ...(project.slotRouteOverrides ? { slotRouteOverrides: project.slotRouteOverrides } : {}),
    ...ctx.routingAvailability,
    engineCircuits: workingState.engineCircuits,
    nowMs: ctx.now,
  });

  if (!routeResult.ok) {
    const blockedNode: ExecutionPlanNode = {
      ...node,
      status: "blocked",
      ...(node.stage === "audit" ? { assignedThreadId: null } : {}),
    };
    const haltDecision: Decision = {
      id: ctx.nextId(),
      projectId,
      threadId: null,
      kind: "repair_exhausted",
      status: "pending",
      trustLevel: "trusted",
      sourceRefId: `${plan.id}:${node.nodeId}`,
      riskLevel: "high",
      reason: routeResult.code,
      question: `Unable to route plan node "${node.title}" (${routeResult.code}).`,
      options: [
        {
          id: "dismiss",
          label: "Dismiss",
          consequenceSummary: "Leave plan node blocked",
          riskLevel: "low",
          action: "dismiss",
        },
      ],
      recommendedOptionId: null,
      evidence: { summary: routeResult.message },
      blockingScope: buildBlockingScope(workingState, projectId, [], [node.nodeId]),
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: ctx.now,
      resolvedAt: null,
    };
    const nodeEvents: DomainEvent[] = [
      {
        eventId: ctx.nextId(),
        projectId,
        repoId: node.repoId,
        aggregateKind: "plan",
        aggregateId: plan.id,
        eventType: "ExecutionPlanNodeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { planId: plan.id, node: blockedNode, planStatus: "blocked" },
      },
    ];
    emitUpsertDecisionEvent(ctx, haltDecision, nodeEvents);
    events.push(...nodeEvents);
    return applyEventsToState(workingState, nodeEvents);
  }

  const { routing, readOnly } = routeResult;
  const detached = node.stage === "audit";

  let fromCommit: string | undefined;
  if (options.fromCommitOverride !== undefined && options.fromCommitOverride !== null) {
    fromCommit = options.fromCommitOverride;
  } else if (node.stage === "audit") {
    const parentNode =
      node.dependsOn.length > 0 ? nodeById.get(node.dependsOn[0] as string) : undefined;
    const parentRun = parentNode?.verifiedRunId
      ? workingState.verificationRuns[parentNode.verifiedRunId]
      : undefined;
    const parentThread = parentNode?.assignedThreadId
      ? workingState.threads[parentNode.assignedThreadId]
      : undefined;
    fromCommit =
      parentRun?.verifiedCommitSha ??
      parentRun?.checkpointRef ??
      parentThread?.latestCheckpointRef ??
      undefined;
  } else if (node.stage === "implement" && node.dependsOn.length > 0) {
    const parentNode = nodeById.get(node.dependsOn[0] as string);
    if (parentNode && parentNode.repoId === node.repoId) {
      const parentRun = parentNode.verifiedRunId
        ? workingState.verificationRuns[parentNode.verifiedRunId]
        : undefined;
      const parentThread = parentNode.assignedThreadId
        ? workingState.threads[parentNode.assignedThreadId]
        : undefined;
      if (parentNode.stage === "contract") {
        fromCommit = parentRun?.checkpointRef ?? parentThread?.latestCheckpointRef ?? undefined;
      } else {
        fromCommit =
          parentRun?.verifiedCommitSha ??
          parentRun?.checkpointRef ??
          parentThread?.latestCheckpointRef ??
          undefined;
      }
    }
  }

  let lockedTestPaths = [...node.lockedTestPaths];
  if (node.lockUpstreamTests && lockedTestPaths.length === 0) {
    const pathSet = new Set<string>();
    for (const depId of node.dependsOn) {
      const parentNode = nodeById.get(depId);
      if (
        parentNode &&
        parentNode.repoId === node.repoId &&
        parentNode.lockedTestPaths.length > 0
      ) {
        for (const p of parentNode.lockedTestPaths) {
          pathSet.add(p);
        }
      }
    }
    lockedTestPaths = Array.from(pathSet);
  }

  const promptParts: string[] = [];
  if (node.stage === "audit") {
    if (options.train) {
      promptParts.push(
        [
          "[Integration Train Audit]",
          `- Integration Train ID: ${options.train.id}`,
          `- Target Thread ID: ${options.train.members[0]?.threadId ?? ""}`,
          `- Target Tree Hash: ${options.train.combinedTreeHash ?? ""}`,
          `- Verified Commit SHA: ${options.train.verifiedCommitSha ?? ""}`,
          `- Member Threads: ${options.train.members.map((m) => m.threadId).join(", ")}`,
          "- Call submit_review({ targetThreadId, targetTreeHash, verdict, summary, findingsJson? }) before calling finish.",
        ].join("\n"),
      );
    } else {
      const parentNode =
        node.dependsOn.length > 0 ? nodeById.get(node.dependsOn[0] as string) : undefined;
      const parentRun = parentNode?.verifiedRunId
        ? workingState.verificationRuns[parentNode.verifiedRunId]
        : undefined;
      promptParts.push(
        [
          "[Audit Target]",
          `- Target Thread ID: ${parentNode?.assignedThreadId ?? ""}`,
          `- Target Tree Hash: ${parentRun?.mergedTreeHash ?? parentRun?.headTreeHash ?? ""}`,
          `- Verified Commit SHA: ${parentRun?.verifiedCommitSha ?? ""}`,
          `- Verification Run ID: ${parentRun?.id ?? ""}`,
          "- Call submit_review({ targetThreadId, targetTreeHash, verdict, summary, findingsJson? }) before calling finish.",
        ].join("\n"),
      );
    }
  } else if (node.stage === "implement") {
    for (const depId of node.dependsOn) {
      const parentNode = nodeById.get(depId);
      if (parentNode && parentNode.repoId !== node.repoId && parentNode.stage === "contract") {
        promptParts.push(buildCrossRepoBarrierPreambleText(workingState, parentNode));
      }
    }
    if (lockedTestPaths.length > 0) {
      promptParts.push(
        `[Locked Upstream Tests — DO NOT MODIFY OR DELETE]: ${lockedTestPaths.join(", ")}`,
      );
    }
  }
  promptParts.push(node.prompt);
  const promptText = promptParts.join("\n\n");

  const workerThreadId = ctx.nextId();
  const taskId = ctx.nextId();
  const turnId = ctx.nextId();
  const msgId = ctx.nextId();

  const workerThread: Thread = {
    id: workerThreadId,
    repoId: repo.id,
    projectId,
    role: "worker",
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: plan.coordinatorThreadId,
    forkFromSeq: null,
    title: node.title,
    preferredEngine: routing.engine,
    preferredModel: routing.model,
    preferredEffort: routing.effort,
    status: "running",
    requiresWorktree: true,
    ...(readOnly ? { readOnly: true } : {}),
    ...(detached ? { requiresDetachedWorktree: true } : {}),
    routing,
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    repairAttemptsSinceUser: 0,
    pendingVerificationTurnId: null,
    planId: plan.id,
    planNodeId: node.nodeId,
    revision: 0,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  const task: TaskItem = {
    id: taskId,
    projectId,
    title: node.title,
    assignedThreadId: workerThreadId,
    arenaGroupId: null,
    status: "in_progress",
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  const turn: Turn = {
    id: turnId,
    threadId: workerThreadId,
    engineSessionId: null,
    triggerKind: "user",
    trustLevel: "trusted",
    status: "requested",
    ordinal: 0,
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    ...executionRouteOf(workerThread),
    startedAt: ctx.now,
    endedAt: null,
  };

  const userMessage: MessageItem = {
    kind: "message",
    id: msgId,
    threadId: workerThreadId,
    turnId,
    role: "user",
    status: "complete",
    text: promptText,
    ordinal: 0,
    createdAt: ctx.now,
  };

  const updatedNode: ExecutionPlanNode = {
    ...node,
    assignedThreadId: workerThreadId,
    lockedTestPaths,
    status: "running",
    ...(node.stage === "audit" ? { verifiedRunId: null } : {}),
  };

  const spawnedEvents: DomainEvent[] = [
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: repo.id,
      aggregateKind: "thread",
      aggregateId: workerThreadId,
      eventType: "ThreadCreated",
      eventVersion: 2,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { thread: workerThread },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "task",
      aggregateId: taskId,
      eventType: "TaskUpserted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { task },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "thread",
      aggregateId: workerThreadId,
      eventType: "WorkerRouted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { threadId: workerThreadId, routing },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: repo.id,
      aggregateKind: "plan",
      aggregateId: plan.id,
      eventType: "ExecutionPlanNodeUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        planId: plan.id,
        node: updatedNode,
        ...(plan.status === "completed" ||
        (plan.status === "blocked" && !hasOtherPlanBlocker(workingState, node))
          ? { planStatus: "running" as const }
          : {}),
      },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turnId,
      eventType: "TurnRequested",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { turn, userMessage },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turnId,
      eventType: "MessageStarted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { item: userMessage, ordinal: 0 },
    },
  ];

  outboxEffects.push(
    {
      id: ctx.nextId(),
      projectId,
      effectType: "CREATE_WORKTREE",
      idempotencyClass: "idempotent",
      payload: {
        threadId: workerThreadId,
        repoId: repo.id,
        baseBranch: repo.defaultBaseBranch,
        ...(detached ? { detached: true } : {}),
        ...(fromCommit ? { fromCommit } : {}),
        ...(project.worktreeSetupScript !== null
          ? { setupScript: project.worktreeSetupScript }
          : {}),
      },
    },
    {
      id: ctx.nextId(),
      projectId,
      effectType: "START_TURN",
      idempotencyClass: "at-most-once",
      payload: {
        threadId: workerThreadId,
        turnId,
        userMessageId: msgId,
        text: promptText,
      },
    },
  );

  for (const request of Object.values(workingState.workRequests)) {
    if (
      request.projectId === projectId &&
      request.planIds.includes(plan.id) &&
      !request.threadIds.includes(workerThreadId)
    )
      spawnedEvents.push(
        upsertWorkRequest(ctx, { ...request, threadIds: [...request.threadIds, workerThreadId] }),
      );
  }
  events.push(...spawnedEvents);
  return applyEventsToState(workingState, spawnedEvents);
}

export function queuePlanIntegrationTrain(
  workingState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  plan: ExecutionPlan,
  auditNode: ExecutionPlanNode | null,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): OrchestratorState {
  const nodes = workingState.executionPlanNodes[plan.id] ?? [];
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));
  if (plan.hold) {
    if (!auditNode) return workingState;
    const reopen =
      (plan.status === "completed" || plan.status === "blocked") &&
      !hasOtherPlanBlocker(workingState, auditNode);
    const reset = reviewNodeUpdate(
      ctx,
      projectId,
      {
        ...auditNode,
        status: "pending",
        assignedThreadId: null,
        verifiedRunId: null,
      },
      reopen ? "running" : undefined,
    );
    events.push(reset);
    return applyEventsToState(workingState, [reset]);
  }
  // 自動統合では監査ノードを追加せず、同じ深さでは定義順を保つ。
  const depth = (n: ExecutionPlanNode): number => {
    const parent = n.dependsOn[0] && nodeById.get(n.dependsOn[0]);
    return parent ? depth(parent) + 1 : 0;
  };
  const deps =
    auditNode?.dependsOn ??
    nodes
      .filter((n) => n.stage === "implement" && n.status !== "cancelled")
      .sort((a, b) => depth(a) - depth(b))
      .map((n) => n.nodeId);
  const repoId = auditNode?.repoId ?? nodes.find((n) => n.status !== "cancelled")?.repoId;
  if (!repoId) return workingState;
  const targetNodeId = auditNode?.nodeId ?? null;
  const repo = workingState.repositories[repoId];
  const spec = getRepoVerificationSpec(workingState, repoId);
  const observed = workingState.repoBaseShaByRepoId[repoId];
  const members: IntegrationTrainMember[] = [];
  for (const depId of deps) {
    const dep = nodeById.get(depId);
    if (dep?.status !== "verified" || !dep.assignedThreadId) {
      return workingState;
    }
    const depThread = workingState.threads[dep.assignedThreadId];
    const depRun = dep.verifiedRunId ? workingState.verificationRuns[dep.verifiedRunId] : undefined;
    if (
      !auditNode &&
      (!depRun?.adoptable ||
        !depRun.headTreeHash ||
        !depRun.checkpointRef ||
        depRun.status !== "passed" ||
        depRun.requestedScope !== "full_adoptable" ||
        depRun.threadId !== dep.assignedThreadId ||
        depRun.specHash !== spec?.specHash ||
        !depRun.baseSha ||
        depRun.baseSha !== (observed ?? members[0]?.baseSha ?? depRun.baseSha))
    )
      return workingState;
    const checkpointRef = depRun?.checkpointRef ?? depThread?.latestCheckpointRef ?? null;
    if (!checkpointRef) {
      return workingState;
    }
    members.push({
      threadId: dep.assignedThreadId,
      checkpointRef,
      headTreeHash: depRun?.headTreeHash ?? null,
      verificationRunId: dep.verifiedRunId,
      nodeId: dep.nodeId,
      baseSha: depRun?.baseSha ?? null,
    });
  }

  const baseSha = members[0]?.baseSha ?? observed ?? null;
  const existing = Object.values(workingState.integrationTrains).filter(
    (t) => t.projectId === projectId && t.planId === plan.id && t.targetNodeId === targetNodeId,
  );
  // 再読込でノードの順序が変わっても同じ検証・チェックポイントの組は再投入しない。
  const matching = existing.filter(
    (t) =>
      t.members.length === members.length &&
      members.every((m) =>
        t.members.some(
          (other) =>
            other.threadId === m.threadId &&
            other.verificationRunId === m.verificationRunId &&
            other.checkpointRef === m.checkpointRef,
        ),
      ) &&
      (auditNode ||
        t.status === "adopted" ||
        (t.baseSha === baseSha && t.specHash === spec?.specHash)),
  );
  if (
    matching.some(
      (t) =>
        (t.status === "passed" && (auditNode || t.adoptable)) ||
        (!auditNode && t.status === "adopted"),
    )
  )
    return workingState;

  const trainEvents: DomainEvent[] = [];
  if (!auditNode) {
    // 旧版で completed のまま残った Plan も、現在のメンバー全員の承認が揃えば再開する。
    if (plan.status === "completed") {
      const first = nodeById.get(deps[0] ?? "");
      if (first) trainEvents.push(reviewNodeUpdate(ctx, projectId, first, "running"));
    }
    for (const old of existing) {
      const pending = findPendingDecisionBySourceRef(workingState, "adopt", old.id);
      if (pending)
        emitInvalidateDecision(
          ctx,
          pending,
          "superseded",
          "superseded_by_reverification",
          trainEvents,
        );
    }
  }
  if (matching.some((t) => t.status === "queued" || t.status === "running")) {
    events.push(...trainEvents);
    return applyEventsToState(workingState, trainEvents);
  }

  const trainId = ctx.nextId();
  const train: IntegrationTrain = {
    id: trainId,
    projectId,
    repoId,
    planId: plan.id,
    targetNodeId,
    members,
    baseRef: repo ? `refs/heads/${repo.defaultBaseBranch}` : null,
    baseSha,
    combinedTreeHash: null,
    verifiedCommitSha: null,
    verificationRunId: null,
    specHash: spec?.specHash ?? "",
    adoptable: false,
    conflictingThreadId: null,
    conflictingFiles: [],
    prUrl: null,
    adoptedCommit: null,
    status: "queued",
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  trainEvents.push({
    eventId: ctx.nextId(),
    projectId,
    repoId,
    aggregateKind: "verification",
    aggregateId: trainId,
    eventType: "IntegrationTrainUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { train },
  });
  if (auditNode)
    trainEvents.push({
      eventId: ctx.nextId(),
      projectId,
      repoId,
      aggregateKind: "plan",
      aggregateId: plan.id,
      eventType: "ExecutionPlanNodeUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        planId: plan.id,
        node: {
          ...auditNode,
          status: "verifying",
          assignedThreadId: null,
          verifiedRunId: null,
        },
        ...(plan.status === "completed" ||
        (plan.status === "blocked" && !hasOtherPlanBlocker(workingState, auditNode))
          ? { planStatus: "running" as const }
          : {}),
      },
    });

  outboxEffects.push({
    id: ctx.nextId(),
    projectId,
    effectType: "RUN_INTEGRATION_TRAIN",
    idempotencyClass: "at-most-once",
    payload: {
      trainId,
      repoId,
      threadIds: members.map((m) => m.threadId),
      planId: plan.id,
      targetNodeId,
    },
  });

  events.push(...trainEvents);
  return applyEventsToState(workingState, trainEvents);
}

export function trainMatchesAuditParents(
  state: OrchestratorState,
  audit: ExecutionPlanNode,
  train: IntegrationTrain,
): boolean {
  return audit.dependsOn.every((id) => {
    const parent = findPlanNode(state, audit.planId, id);
    if (!parent?.assignedThreadId) return false;
    const run = parent.verifiedRunId ? state.verificationRuns[parent.verifiedRunId] : undefined;
    const checkpoint =
      run?.checkpointRef ?? state.threads[parent.assignedThreadId]?.latestCheckpointRef;
    return train.members.some(
      (m) =>
        m.threadId === parent.assignedThreadId &&
        m.checkpointRef === checkpoint &&
        m.verificationRunId === parent.verifiedRunId,
    );
  });
}

export function markPlanNodeReady(
  state: OrchestratorState,
  ctx: DecisionContext,
  plan: ExecutionPlan,
  node: ExecutionPlanNode,
  events: DomainEvent[],
): OrchestratorState {
  const reopen =
    (plan.status === "completed" || plan.status === "blocked") && !hasOtherPlanBlocker(state, node);
  if (node.status === "ready" && !reopen) return state;
  const ready: DomainEvent = {
    eventId: ctx.nextId(),
    projectId: plan.projectId,
    repoId: node.repoId,
    aggregateKind: "plan",
    aggregateId: plan.id,
    eventType: "ExecutionPlanNodeUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      planId: plan.id,
      node: { ...node, status: "ready" },
      ...(reopen ? { planStatus: "running" as const } : {}),
    },
  };
  events.push(ready);
  return applyEventsToState(state, [ready]);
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
  if (
    !thread ||
    !run ||
    !audit ||
    audit.status !== "pending" ||
    plan?.status !== "running" ||
    plan.hold
  )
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
      reviewNodeUpdate(ctx, plan.projectId, { ...parent, status: "running" }),
      reviewNodeUpdate(ctx, plan.projectId, { ...audit, assignedThreadId: null }),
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

export function takeOverPendingRepair(
  state: OrchestratorState,
  ctx: DecisionContext,
  threadId: string,
) {
  const thread = state.threads[threadId];
  if (!thread?.planId) return;
  const node = findPlanNode(state, thread.planId, thread.planNodeId);
  if (node?.assignedThreadId !== threadId || node.status !== "ready" || !node.pendingRepairRunId)
    return;
  return reviewNodeUpdate(ctx, thread.projectId, {
    ...node,
    status: "running",
    pendingRepairRunId: null,
  });
}

export function handleVerificationFailure(
  state: OrchestratorState,
  ctx: DecisionContext,
  thread: Thread,
  recordedRun: VerificationRun,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
  resuming = false,
): void {
  const project = state.projects[thread.projectId];
  if (!project) throw new OrchestratorError("NOT_FOUND", "Project not found");
  const threadEvidence = resolveThreadEvidenceFields(thread);
  const planNode = findPlanNode(state, thread.planId, thread.planNodeId);
  const plan = thread.planId ? state.executionPlans[thread.planId] : undefined;
  const effectiveTrust = resolveThreadTrustLevel(state, thread.id, recordedRun.turnId);
  const latestTurn = findLatestTurnForThread(state, thread.id);
  const runTurn = recordedRun.turnId ? state.turns[recordedRun.turnId] : undefined;
  const hasAvailabilityError =
    (runTurn?.errorKind !== null &&
      runTurn?.errorKind !== undefined &&
      isAvailabilityErrorKind(runTurn.errorKind)) ||
    (latestTurn?.errorKind !== null &&
      latestTurn?.errorKind !== undefined &&
      isAvailabilityErrorKind(latestTurn.errorKind));

  // 旧イベントの再生や再検証で予約より先に作業が進んだ場合、その結果を優先する。
  if (resuming && planNode) {
    const active = findActiveTurnForThread(state, thread.id);
    const verifying = hasInflightVerificationForThread(state, thread.id);
    const intervened =
      latestTurn &&
      (latestTurn.triggerKind === "user" || latestTurn.triggerKind === "coordinator_steer") &&
      latestTurn.id !== recordedRun.turnId &&
      latestTurn.startedAt >= recordedRun.startedAt;
    if (active || verifying || intervened || hasNewerVerificationRunForThread(state, recordedRun)) {
      events.push(
        reviewNodeUpdate(ctx, project.id, {
          ...planNode,
          status: verifying && !active ? "verifying" : "running",
          pendingRepairRunId: null,
        }),
      );
      return;
    }
  }

  const stale =
    resuming &&
    (!thread.latestCheckpointRef ||
      thread.latestCheckpointRef !== recordedRun.checkpointRef ||
      ["archived", "failed", "awaiting_permission"].includes(thread.status) ||
      getRepoVerificationSpec(state, recordedRun.repoId)?.specHash !== recordedRun.specHash);
  const haltReason = stale
    ? "verification_target_changed"
    : evaluateRepairHaltReason({
        state,
        project,
        thread,
        run: recordedRun,
        trustLevel: effectiveTrust,
        engineCanDispatch: canDispatchEngine(state.engineCircuits, thread.preferredEngine, ctx.now),
        hasAvailabilityError,
      });

  if (haltReason === null) {
    // 送信まで失敗した検証だけを予約し、修復回数を消費しない。
    if (
      planNode &&
      (plan?.hold ||
        (plan?.status === "running" &&
          countRunningWorkers(state, project.id, thread.id) >= project.maxConcurrentWorkers))
    ) {
      if (!resuming)
        events.push(
          reviewNodeUpdate(ctx, project.id, {
            ...planNode,
            status: "ready",
            pendingRepairRunId: recordedRun.id,
          }),
        );
      return;
    }
    const limit = effectiveMaxRepairAttempts(state, project, thread);
    const attempt = threadEvidence.repairAttemptsSinceUser + 1;
    const repairTurnId = ctx.nextId();
    const repairMsgId = ctx.nextId();
    const ordinal = getNextOrdinal(state, thread.id);
    const repairPrompt =
      `[Verification Repair Attempt ${attempt}/${limit}] ` +
      `Verification run ${recordedRun.id} failed ` +
      `(command=${recordedRun.failedCommandId ?? "unknown"}, exitCode=${recordedRun.exitCode ?? "unknown"}). ` +
      `Fix the failing verification check and call finish({ status: "done", summary }) when ready.`;

    const repairTurn: Turn = {
      id: repairTurnId,
      threadId: thread.id,
      engineSessionId: null,
      triggerKind: "verification_repair",
      trustLevel: "trusted",
      status: "requested",
      ordinal: getNextTurnOrdinal(state, thread.id),
      preambleBlobSha256: null,
      startCheckpointRef: null,
      endCheckpointRef: null,
      errorKind: null,
      errorDetail: null,
      ...executionRouteOf(thread),
      startedAt: ctx.now,
      endedAt: null,
    };
    const repairMessage: MessageItem = {
      kind: "message",
      id: repairMsgId,
      threadId: thread.id,
      turnId: repairTurnId,
      role: "user",
      status: "complete",
      text: repairPrompt,
      ordinal,
      createdAt: ctx.now,
    };

    events.push(
      {
        eventId: ctx.nextId(),
        projectId: thread.projectId,
        repoId: recordedRun.repoId,
        aggregateKind: "verification",
        aggregateId: recordedRun.id,
        eventType: "RepairTurnScheduled",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
          turnId: repairTurnId,
          verificationRunId: recordedRun.id,
          attempt,
          maxAttempts: limit,
          logDigest: recordedRun.logDigest,
        },
      },
      {
        eventId: ctx.nextId(),
        projectId: thread.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: repairTurnId,
        eventType: "TurnRequested",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { turn: repairTurn, userMessage: repairMessage },
      },
      {
        eventId: ctx.nextId(),
        projectId: thread.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: repairTurnId,
        eventType: "MessageStarted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { item: repairMessage, ordinal },
      },
      makeThreadStatusEvent(ctx, thread.projectId, thread.id, "running"),
    );
    outboxEffects.push({
      id: ctx.nextId(),
      projectId: thread.projectId,
      effectType: "START_TURN",
      idempotencyClass: "at-most-once",
      payload: {
        threadId: thread.id,
        turnId: repairTurnId,
        userMessageId: repairMsgId,
        text: repairPrompt,
      },
    });
    if (planNode && thread.planId) {
      events.push(
        reviewNodeUpdate(ctx, thread.projectId, {
          ...planNode,
          status: "running",
          pendingRepairRunId: null,
        }),
      );
    }
    return;
  }

  // Halt repair loop and emit human repair_exhausted decision
  for (const prevHalt of findPendingDecisionsByThreadAndKind(
    state,
    thread.id,
    "repair_exhausted",
  )) {
    emitInvalidateDecision(ctx, prevHalt, "superseded", "superseded_by_new_halt", events);
  }
  const haltDecision = buildRepairExhaustedDecision(
    state,
    ctx,
    thread,
    recordedRun,
    haltReason,
    effectiveTrust,
  );
  events.push({
    eventId: ctx.nextId(),
    projectId: thread.projectId,
    repoId: recordedRun.repoId,
    aggregateKind: "verification",
    aggregateId: thread.id,
    eventType: "RepairLoopHalted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: thread.id,
      verificationRunId: recordedRun.id,
      reason: haltReason,
      attemptsUsed: threadEvidence.repairAttemptsSinceUser,
      decisionId: haltDecision.id,
    },
  });
  emitUpsertDecisionEvent(ctx, haltDecision, events);
  if (planNode && thread.planId) {
    events.push(
      reviewNodeUpdate(
        ctx,
        thread.projectId,
        { ...planNode, status: "blocked", pendingRepairRunId: null },
        "blocked",
      ),
    );
  }
  maybeEmitArenaReadyEvent(
    state,
    ctx,
    thread.projectId,
    thread.id,
    thread.status,
    events,
    undefined,
    recordedRun.id,
  );
  maybeEnqueueDeferredWorkerFinished(state, ctx, thread.projectId, thread, recordedRun, events);
}

export function launchReadyPlanNodes(
  initialState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  planId: string,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): OrchestratorState {
  let workingState = initialState;
  const plan = workingState.executionPlans[planId];
  if (
    !plan ||
    plan.hold ||
    plan.projectId !== projectId ||
    plan.status === "cancelled" ||
    plan.status === "completed" ||
    plan.status === "awaiting_approval" ||
    plan.status === "blocked"
  ) {
    return workingState;
  }

  const nodes = workingState.executionPlanNodes[planId] ?? [];
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));
  const project = workingState.projects[projectId];
  for (const node of nodes) {
    if (workingState.executionPlans[planId]?.status !== "running") break;
    if (node.status === "ready" && node.pendingRepairRunId) {
      const thread = node.assignedThreadId && workingState.threads[node.assignedThreadId];
      const run = workingState.verificationRuns[node.pendingRepairRunId];
      // 参照が欠けた予約は送信せず、他の Worker の完了処理は続行する。
      if (
        !project ||
        !thread ||
        !run ||
        thread.projectId !== projectId ||
        thread.planId !== planId ||
        thread.planNodeId !== node.nodeId ||
        run.threadId !== thread.id ||
        run.projectId !== projectId ||
        run.status !== "failed"
      )
        continue;
      const follow: DomainEvent[] = [];
      handleVerificationFailure(workingState, ctx, thread, run, follow, outboxEffects, true);
      events.push(...follow);
      workingState = applyEventsToState(workingState, follow);
      continue;
    }
    if (node.stage === "implement" && node.status === "ready" && node.assignedThreadId) {
      workingState = launchReviewRepair(workingState, ctx, node, events, outboxEffects);
      continue;
    }
    const isPendingFanInAuditCatchup =
      node.stage === "audit" &&
      node.dependsOn.length > 1 &&
      (node.status === "verifying" || node.status === "ready") &&
      node.assignedThreadId === null;
    if (node.status !== "pending" && node.status !== "ready" && !isPendingFanInAuditCatchup) {
      continue;
    }
    const depsReady = node.dependsOn.every((depId) => {
      const parent = nodeById.get(depId);
      if (parent?.status !== "verified") {
        return false;
      }
      if (
        parent.assignedThreadId &&
        hasInflightVerificationForThread(workingState, parent.assignedThreadId)
      ) {
        return false;
      }
      return true;
    });
    if (!depsReady) {
      continue;
    }
    if (node.stage === "audit" && node.dependsOn.length > 1) {
      if (
        node.dependsOn.some((id) => {
          const audit = generatedAudit(workingState, nodeById.get(id));
          return audit && audit.status !== "verified";
        })
      )
        continue;
      if (isPendingFanInAuditCatchup) {
        const trainsForNode = Object.values(workingState.integrationTrains).filter(
          (t) =>
            t.projectId === projectId && t.planId === plan.id && t.targetNodeId === node.nodeId,
        );
        const hasActiveTrain = trainsForNode.some(
          (t) => t.status === "queued" || t.status === "running",
        );
        if (hasActiveTrain) {
          continue;
        }
        const passedTrain = trainsForNode
          .filter((t) => t.status === "passed" && t.adoptable)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .find((train) => trainMatchesAuditParents(workingState, node, train));
        if (passedTrain) {
          if (
            project &&
            countRunningWorkers(workingState, projectId) >= project.maxConcurrentWorkers
          ) {
            workingState = markPlanNodeReady(workingState, ctx, plan, node, events);
            continue;
          }
          workingState = spawnPlanNodeWorker(
            workingState,
            ctx,
            projectId,
            plan,
            node,
            events,
            outboxEffects,
            {
              fromCommitOverride: passedTrain.verifiedCommitSha,
              train: passedTrain,
            },
          );
        }
        continue;
      }
      workingState = queuePlanIntegrationTrain(
        workingState,
        ctx,
        projectId,
        plan,
        node,
        events,
        outboxEffects,
      );
    } else {
      if (project && countRunningWorkers(workingState, projectId) >= project.maxConcurrentWorkers) {
        workingState = markPlanNodeReady(workingState, ctx, plan, node, events);
        continue;
      }
      workingState = spawnPlanNodeWorker(
        workingState,
        ctx,
        projectId,
        plan,
        node,
        events,
        outboxEffects,
      );
    }
  }
  return workingState;
}

export function launchReadyPlansForProject(
  initialState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string | null | undefined,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): OrchestratorState {
  if (!projectId) {
    return initialState;
  }
  let workingState = initialState;
  const project = workingState.projects[projectId];
  if (!project || countRunningWorkers(workingState, projectId) >= project.maxConcurrentWorkers) {
    return workingState;
  }
  const activePlans = Object.values(workingState.executionPlans)
    .filter((p) => p.projectId === projectId && p.status === "running")
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const plan of activePlans) {
    if (countRunningWorkers(workingState, projectId) >= project.maxConcurrentWorkers) {
      break;
    }
    workingState = launchReadyPlanNodes(
      workingState,
      ctx,
      projectId,
      plan.id,
      events,
      outboxEffects,
    );
  }
  return workingState;
}

export function collectCarriedOverCrossRepoAdoptedCommits(
  state: OrchestratorState,
  planId: string,
  nodes: readonly ExecutionPlanNode[],
): Readonly<Record<string, string>> {
  const activeImplementRepos = new Set(
    nodes.filter((n) => n.status !== "cancelled" && n.stage === "implement").map((n) => n.repoId),
  );
  const priorDecisions = Object.values(state.decisions)
    .filter(
      (d) =>
        d.kind === "adopt" &&
        d.sourceRefId === planId &&
        d.reason === "cross_repo_plan_verified" &&
        d.evidence?.adoptedCommitsByRepoId &&
        Object.keys(d.evidence.adoptedCommitsByRepoId).length > 0,
    )
    .sort((a, b) => b.createdAt - a.createdAt);
  const latestMap = priorDecisions[0]?.evidence?.adoptedCommitsByRepoId;
  if (!latestMap) {
    return {};
  }

  const carried: Record<string, string> = {};
  for (const [repoId, commitSha] of Object.entries(latestMap)) {
    if (!activeImplementRepos.has(repoId) || !commitSha) {
      continue;
    }
    const repoTrains = Object.values(state.integrationTrains)
      .filter((t) => t.planId === planId && t.repoId === repoId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const hasPendingPassedTrain = repoTrains.some((t) => t.status === "passed" && t.adoptable);
    if (hasPendingPassedTrain) {
      continue;
    }
    const hasMatchingAdoptedTrain = repoTrains.some(
      (t) => t.status === "adopted" && t.adoptedCommit === commitSha,
    );
    if (hasMatchingAdoptedTrain) {
      carried[repoId] = commitSha;
      continue;
    }
    const repoImplNodes = nodes.filter(
      (n) => n.status !== "cancelled" && n.stage === "implement" && n.repoId === repoId,
    );
    if (
      repoImplNodes.length === 1 &&
      repoImplNodes[0]?.assignedThreadId &&
      state.threads[repoImplNodes[0].assignedThreadId]?.status === "completed"
    ) {
      carried[repoId] = commitSha;
    }
  }
  return carried;
}

export function findLatestPassedVerificationRunForThread(
  state: OrchestratorState,
  thread: Thread,
  preferredRunId?: string | null,
  requireAdoptable = true,
): VerificationRun | undefined {
  let candidate: VerificationRun | undefined = preferredRunId
    ? state.verificationRuns[preferredRunId]
    : undefined;
  if (!candidate || candidate.threadId !== thread.id || isIntegrationTrainRun(candidate)) {
    candidate = undefined;
    for (const runId in state.verificationRuns) {
      const r = state.verificationRuns[runId];
      if (!r || r.threadId !== thread.id || isIntegrationTrainRun(r)) {
        continue;
      }
      if (thread.latestCheckpointRef && r.checkpointRef !== thread.latestCheckpointRef) {
        continue;
      }
      if (!candidate || r.startedAt >= candidate.startedAt) {
        candidate = r;
      }
    }
  }
  if (candidate?.status !== "passed") {
    return undefined;
  }
  if (requireAdoptable && !candidate.adoptable) {
    return undefined;
  }
  if (thread.latestCheckpointRef && candidate.checkpointRef !== thread.latestCheckpointRef) {
    return undefined;
  }
  const currentRepoSpec = getRepoVerificationSpec(state, candidate.repoId);
  if (currentRepoSpec && currentRepoSpec.specHash !== candidate.specHash) {
    return undefined;
  }
  return candidate;
}

export function maybeFinalizePlan(
  initialState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  planId: string,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
  latestReviewVerdict?: ReviewVerdict,
): OrchestratorState {
  let workingState = initialState;
  const plan = workingState.executionPlans[planId];
  const nodes = workingState.executionPlanNodes[planId] ?? [];
  const automatic = isAutoIntegrationPlan(nodes);
  if (automatic && (plan?.status === "running" || plan?.status === "completed")) {
    const invalidations: DomainEvent[] = [];
    for (const node of nodes) {
      if (node.stage !== "implement" || !node.assignedThreadId || node.status === "cancelled")
        continue;
      for (const old of findPendingDecisionsByThreadAndKind(
        workingState,
        node.assignedThreadId,
        "adopt",
      )) {
        if (!workingState.integrationTrains[old.sourceRefId])
          emitInvalidateDecision(ctx, old, "superseded", "automatic_integration", invalidations);
      }
    }
    events.push(...invalidations);
    workingState = applyEventsToState(workingState, invalidations);
  }
  if (
    !plan ||
    plan.projectId !== projectId ||
    plan.status === "cancelled" ||
    !areAllActivePlanNodesVerified(nodes)
  ) {
    return workingState;
  }

  // Do not finalize while any plan thread still has an inflight verification (e.g. base reverify)
  for (const node of nodes) {
    if (
      node.status !== "cancelled" &&
      node.assignedThreadId &&
      hasInflightVerificationForThread(workingState, node.assignedThreadId)
    ) {
      return workingState;
    }
  }

  if (automatic) {
    return plan.status === "running" || plan.status === "completed"
      ? queuePlanIntegrationTrain(workingState, ctx, projectId, plan, null, events, outboxEffects)
      : workingState;
  }

  const followUpEvents: DomainEvent[] = [];
  if (plan.status !== "completed") {
    const firstActive = nodes.find((n) => n.status !== "cancelled");
    if (firstActive) {
      followUpEvents.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: firstActive.repoId,
        aggregateKind: "plan",
        aggregateId: plan.id,
        eventType: "ExecutionPlanNodeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          planId: plan.id,
          node: firstActive,
          planStatus: "completed",
        },
      });
    }
  }

  if (plan.planVersion === 2 && isMultiRepoExecutionPlan(nodes)) {
    const existingAdopt = findPendingDecisionBySourceRef(workingState, "adopt", plan.id);
    if (existingAdopt) {
      emitInvalidateDecision(
        ctx,
        existingAdopt,
        "superseded",
        "cross_repo_plan_reverified",
        followUpEvents,
      );
    }
    let trustLevel: TrustLevel = "trusted";
    for (const node of nodes) {
      if (
        node.assignedThreadId &&
        resolveThreadTrustLevel(workingState, node.assignedThreadId) === "untrusted"
      ) {
        trustLevel = "untrusted";
        break;
      }
    }
    const carriedCommits = collectCarriedOverCrossRepoAdoptedCommits(workingState, plan.id, nodes);
    emitUpsertDecisionEvent(
      ctx,
      buildCrossRepoAdoptDecision({
        state: workingState,
        ctx,
        plan,
        nodes,
        trustLevel,
        ...(latestReviewVerdict ? { reviewVerdict: latestReviewVerdict } : {}),
        ...(Object.keys(carriedCommits).length > 0
          ? { adoptedCommitsByRepoId: carriedCommits }
          : {}),
      }),
      followUpEvents,
    );
  }

  if (followUpEvents.length > 0) {
    events.push(...followUpEvents);
    workingState = applyEventsToState(workingState, followUpEvents);
  }
  return workingState;
}
