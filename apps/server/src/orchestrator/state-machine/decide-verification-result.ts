import {
  type Command,
  type DomainEvent,
  isAvailabilityErrorKind,
  type MessageItem,
  type OutboxEffect,
  resolveThreadEvidenceFields,
  type Turn,
  type VerificationRun,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildAdoptDecisionForVerification,
  buildQueuedVerificationRun,
  buildRepairExhaustedDecision,
  buildRoutingOutcomeForRun,
  effectiveMaxRepairAttempts,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  evaluateRepairHaltReason,
  findLatestTurnForThread,
  findPendingDecisionBySourceRef,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  getRepoVerificationSpec,
  hasDownstreamAuditNode,
  hasInflightVerificationForThread,
  isLocalBaseRef,
  isVerificationRunInflight,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { isMultiRepoExecutionPlan } from "../execution-plan.js";
import {
  isThreadAdopted,
  isUnsettledArenaParticipant,
  maybeEmitArenaReadyEvent,
} from "./adoption.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import { emitMediaArtifactsRecorded } from "./media-events.js";
import {
  interruptSupersededPlanAuditTurn,
  launchReadyPlanNodes,
  markPlanNodeReady,
  maybeCompletePlanAndEmitCrossRepoAdopt,
  queueIntegrationTrainForPlanAuditNode,
  spawnPlanNodeWorker,
} from "./plan-execution.js";
import {
  auditChangeRequest,
  hasOtherPlanBlocker,
  hasVerifiedAuditFix,
  retainAuditSteer,
} from "./plan-recovery.js";
import {
  carriedApproval,
  generatedAudit,
  hasManualFanIn,
  reviewSafetyFailure,
  stopReview,
} from "./review-baton.js";
import {
  findRoutingRecommendationTarget,
  isStaleRoutingRecommendation,
  pendingRoutingRecommendations,
} from "./routing.js";
import {
  canDispatchEngine,
  countRunningWorkers,
  executionRouteOf,
  findActiveTurnForThread,
  findAssignedTask,
  getNextOrdinal,
  getNextTurnOrdinal,
  makeThreadStatusEvent,
} from "./state-helpers.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";
import {
  maybeEnqueueDeferredWorkerFinished,
  requeueOrSettleSpecChangedVerification,
  resolveInheritedProofExtras,
  resolvePlanVerificationPayloadExtras,
} from "./verification.js";

export function decideRecordVerificationResult(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordVerificationResult" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const existing = state.verificationRuns[command.runId];
  if (!existing || existing.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `VerificationRun ${command.runId} not found in project ${command.projectId}`,
    );
  }
  if (!isVerificationRunInflight(existing.status)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `VerificationRun ${existing.id} is already terminal (${existing.status})`,
    );
  }
  if (existing.threadId !== command.threadId) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `VerificationRun ${existing.id} belongs to thread ${existing.threadId}, not ${command.threadId}`,
    );
  }
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }

  const testDelta = command.testDelta ?? existing.testDelta;
  const mergedTreeHash =
    command.mergedTreeHash !== undefined ? command.mergedTreeHash : existing.mergedTreeHash;
  const adoptable =
    command.status === "passed" &&
    existing.requestedScope === "full_adoptable" &&
    mergedTreeHash !== null &&
    !testDelta.upstreamLockedTestsTouched;
  const endedAt = command.endedAt ?? ctx.now;
  const recordedRun: VerificationRun = {
    ...existing,
    baseRef: command.baseRef !== undefined ? command.baseRef : existing.baseRef,
    baseSha: command.baseSha !== undefined ? command.baseSha : existing.baseSha,
    headTreeHash: command.headTreeHash !== undefined ? command.headTreeHash : existing.headTreeHash,
    mergedTreeHash,
    verifiedCommitSha:
      command.verifiedCommitSha !== undefined
        ? command.verifiedCommitSha
        : existing.verifiedCommitSha,
    adoptable,
    executedCommandIds: command.executedCommandIds ?? existing.executedCommandIds,
    status: command.status,
    failureKind: command.failureKind !== undefined ? command.failureKind : existing.failureKind,
    exitCode: command.exitCode !== undefined ? command.exitCode : existing.exitCode,
    failedCommandId:
      command.failedCommandId !== undefined ? command.failedCommandId : existing.failedCommandId,
    errorKind: command.errorKind !== undefined ? command.errorKind : existing.errorKind,
    logBlobSha256:
      command.logBlobSha256 !== undefined ? command.logBlobSha256 : existing.logBlobSha256,
    logDigest: command.logDigest !== undefined ? command.logDigest : existing.logDigest,
    testDelta,
    conflictingFiles: command.conflictingFiles ?? existing.conflictingFiles,
    sandboxMode: command.sandboxMode !== undefined ? command.sandboxMode : existing.sandboxMode,
    envFingerprint:
      command.envFingerprint !== undefined ? command.envFingerprint : existing.envFingerprint,
    ...(command.redGreenProof !== undefined
      ? { redGreenProof: command.redGreenProof }
      : existing.redGreenProof !== undefined
        ? { redGreenProof: existing.redGreenProof }
        : {}),
    ...(command.harvestWarnings !== undefined
      ? { harvestWarnings: [...command.harvestWarnings] }
      : existing.harvestWarnings !== undefined
        ? { harvestWarnings: existing.harvestWarnings }
        : {}),
    endedAt,
  };

  // Always append verification result to immutable history.
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: existing.repoId,
    aggregateKind: "verification",
    aggregateId: recordedRun.id,
    eventType: "VerificationRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: endedAt,
    payload: { run: recordedRun },
  });

  if (command.mediaArtifacts && command.mediaArtifacts.length > 0) {
    emitMediaArtifactsRecorded(
      ctx,
      command.projectId,
      existing.repoId,
      thread.id,
      command.mediaArtifacts,
      endedAt,
      events,
    );
  }

  const threadEvidence = resolveThreadEvidenceFields(thread);
  const routingOutcome = buildRoutingOutcomeForRun(
    state,
    thread,
    recordedRun,
    threadEvidence.repairAttemptsSinceUser,
    endedAt,
  );
  if (routingOutcome) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: existing.repoId,
      aggregateKind: "verification",
      aggregateId: routingOutcome.id,
      eventType: "RoutingOutcomeRecorded",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: endedAt,
      payload: { outcome: routingOutcome },
    });
    // 旧世代の成績を根拠にした推薦は、承認される前に取り下げる。
    const outcomes = Object.values({
      ...state.routingOutcomes,
      [routingOutcome.id]: routingOutcome,
    });
    for (const pending of pendingRoutingRecommendations(state, command.projectId)) {
      const target = findRoutingRecommendationTarget(pending);
      if (
        target?.slot === routingOutcome.slot &&
        isStaleRoutingRecommendation(pending, target, command.projectId, outcomes)
      ) {
        emitInvalidateDecision(
          ctx,
          pending,
          "superseded",
          "superseded_by_new_model_generation",
          events,
        );
      }
    }
  }

  // §3.1 Superseded verification result guard: history-only when stale or raced.
  const hasActiveTurn = findActiveTurnForThread(state, thread.id) !== undefined;
  const runIds = Object.keys(state.verificationRuns);
  const existingOrder = runIds.indexOf(existing.id);
  const hasNewerRun = runIds.some((id, idx) => {
    const other = state.verificationRuns[id];
    if (!other || other.threadId !== thread.id || other.id === existing.id) {
      return false;
    }
    if (other.startedAt !== existing.startedAt) {
      return other.startedAt > existing.startedAt;
    }
    return existingOrder >= 0 && idx > existingOrder;
  });
  const currentRepoSpec = getRepoVerificationSpec(state, existing.repoId);
  const specChangedDuringRun = !currentRepoSpec || currentRepoSpec.specHash !== existing.specHash;
  if (recordedRun.checkpointRef !== thread.latestCheckpointRef || hasActiveTurn || hasNewerRun) {
    maybeEmitArenaReadyEvent(
      state,
      ctx,
      command.projectId,
      thread.id,
      thread.status,
      events,
      undefined,
      recordedRun.id,
    );
    return finalizeDecision(state, events, outboxEffects);
  }
  if (specChangedDuringRun) {
    const postResultState = applyEventsToState(state, events);
    const updatedThread = postResultState.threads[thread.id] ?? thread;
    const followUpEvents: DomainEvent[] = [];
    requeueOrSettleSpecChangedVerification(
      postResultState,
      ctx,
      command.projectId,
      updatedThread,
      recordedRun,
      currentRepoSpec,
      followUpEvents,
      outboxEffects,
      new Set<string>(),
      recordedRun.id,
    );
    if (followUpEvents.length > 0) {
      events.push(...followUpEvents);
    }
    return finalizeDecision(state, events, outboxEffects);
  }

  const effectiveTrust = resolveThreadTrustLevel(state, thread.id, recordedRun.turnId);
  const planNode = findPlanNode(state, thread.planId, thread.planNodeId);

  const generated = generatedAudit(state, planNode);
  if (planNode && generated && planNode.assignedThreadId === thread.id) {
    if (
      generated.status === "blocked" &&
      findPendingDecisionBySourceRef(
        state,
        "repair_exhausted",
        `${generated.planId}:${generated.nodeId}`,
      )
    ) {
      return finalizeDecision(state, events, outboxEffects);
    }
    const failure =
      reviewSafetyFailure(state, recordedRun) ??
      (recordedRun.adoptable &&
      (!recordedRun.headTreeHash ||
        generated.rejectedHeadTreeHashes?.includes(recordedRun.headTreeHash))
        ? "review_no_progress"
        : null);
    if (failure) {
      stopReview(state, ctx, planNode, generated, recordedRun, failure, events);
      return finalizeDecision(state, events, outboxEffects);
    }
  }

  if (recordedRun.status === "passed") {
    // Supersede any stale thread-level repair_exhausted decisions once verification passes,
    // while keeping integration-train repair_exhausted decisions intact until the train re-queues or settles.
    for (const prevHalt of findPendingDecisionsByThreadAndKind(
      state,
      thread.id,
      "repair_exhausted",
    )) {
      if (state.integrationTrains[prevHalt.sourceRefId]) {
        continue;
      }
      emitInvalidateDecision(ctx, prevHalt, "superseded", "verification_passed", events);
    }
    const alreadyAdopted = isThreadAdopted(state, command.projectId, thread, recordedRun);
    let queuedAutoReverify = false;
    const observedBaseSha =
      command.currentLocalBaseSha ?? state.repoBaseShaByRepoId[recordedRun.repoId];
    if (recordedRun.adoptable) {
      const assignedTask = findAssignedTask(state, command.projectId, thread.id);
      if (
        assignedTask &&
        (assignedTask.status === "in_progress" || assignedTask.status === "queued")
      ) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "task",
          aggregateId: assignedTask.id,
          eventType: "TaskUpserted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            task: { ...assignedTask, status: "review", updatedAt: ctx.now },
          },
        });
      }
      for (const prevAdopt of findPendingDecisionsByThreadAndKind(state, thread.id, "adopt")) {
        if (retainAuditSteer(state, ctx, prevAdopt, events)) continue;
        emitInvalidateDecision(
          ctx,
          prevAdopt,
          "superseded",
          "superseded_by_new_verification",
          events,
        );
      }

      const baseAdvancedWhileRunning =
        isLocalBaseRef(recordedRun.baseRef, recordedRun.baseTarget) &&
        observedBaseSha !== undefined &&
        observedBaseSha !== null &&
        recordedRun.baseSha !== null &&
        observedBaseSha !== recordedRun.baseSha;

      if (baseAdvancedWhileRunning) {
        const repoSpec = getRepoVerificationSpec(state, recordedRun.repoId);
        if (
          !alreadyAdopted &&
          repoSpec &&
          effectiveTrust === "trusted" &&
          !recordedRun.testDelta.verificationSurfaceTouched &&
          recordedRun.sandboxMode === "os_sandbox" &&
          !hasInflightVerificationForThread(state, thread.id, recordedRun.id)
        ) {
          queuedAutoReverify = true;
          const newRunId = ctx.nextId();
          const planVerificationExtras = resolvePlanVerificationPayloadExtras(
            state,
            thread,
            planNode,
          );
          const inheritedProof = resolveInheritedProofExtras(planVerificationExtras, recordedRun);
          const queuedRun = buildQueuedVerificationRun({
            id: newRunId,
            projectId: command.projectId,
            repoId: recordedRun.repoId,
            threadId: thread.id,
            turnId: null,
            checkpointRef: recordedRun.checkpointRef,
            specHash: repoSpec.specHash,
            requestedScope: "full_adoptable",
            baseRef: recordedRun.baseRef,
            baseTarget: "local",
            ...(inheritedProof.proofMode !== undefined
              ? { proofMode: inheritedProof.proofMode }
              : {}),
            ...(inheritedProof.reproCommandIds !== undefined
              ? { reproCommandIds: inheritedProof.reproCommandIds }
              : {}),
            startedAt: ctx.now,
          });
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: recordedRun.repoId,
            aggregateKind: "verification",
            aggregateId: newRunId,
            eventType: "VerificationQueued",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { run: queuedRun },
          });
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "RUN_VERIFICATION",
            idempotencyClass: "at-most-once",
            payload: {
              runId: newRunId,
              repoId: recordedRun.repoId,
              threadId: thread.id,
              turnId: null,
              checkpointRef: recordedRun.checkpointRef,
              specHash: repoSpec.specHash,
              requestedScope: "full_adoptable",
              baseTarget: "local",
              baseRef: recordedRun.baseRef,
              captureManualCheckpoint: false,
              ...planVerificationExtras,
              ...inheritedProof,
            },
          });
        }
      } else if (
        !alreadyAdopted &&
        !hasDownstreamAuditNode(state, thread.planId, thread.planNodeId) &&
        !isUnsettledArenaParticipant(state, thread) &&
        !(thread.planId && isMultiRepoExecutionPlan(state.executionPlanNodes[thread.planId] ?? []))
      ) {
        emitUpsertDecisionEvent(
          ctx,
          buildAdoptDecisionForVerification(state, ctx, thread, recordedRun, effectiveTrust),
          events,
        );
      }
      maybeEmitArenaReadyEvent(
        state,
        ctx,
        command.projectId,
        thread.id,
        thread.status,
        events,
        undefined,
        recordedRun.id,
      );
      if (!queuedAutoReverify && !alreadyAdopted) {
        maybeEnqueueDeferredWorkerFinished(
          state,
          ctx,
          command.projectId,
          thread,
          recordedRun,
          events,
        );
      }
    } else {
      maybeEmitArenaReadyEvent(
        state,
        ctx,
        command.projectId,
        thread.id,
        thread.status,
        events,
        undefined,
        recordedRun.id,
      );
      maybeEnqueueDeferredWorkerFinished(
        state,
        ctx,
        command.projectId,
        thread,
        recordedRun,
        events,
      );
    }

    if (planNode && thread.planId) {
      const plan = state.executionPlans[thread.planId];
      const planNodes = state.executionPlanNodes[thread.planId] ?? [];
      if (planNode.stage === "contract") {
        const hasLockingDownstream = planNodes.some(
          (n) => n.dependsOn.includes(planNode.nodeId) && n.lockUpstreamTests,
        );
        const requiresTests = plan?.template === "contract_separated" || hasLockingDownstream;
        const touchedTests = recordedRun.testDelta.touchedTestPaths ?? [];
        if (requiresTests && touchedTests.length === 0) {
          for (const prevHalt of findPendingDecisionsByThreadAndKind(
            state,
            thread.id,
            "repair_exhausted",
          )) {
            emitInvalidateDecision(ctx, prevHalt, "superseded", "superseded_by_new_halt", events);
          }
          const missingTestsDecision = buildRepairExhaustedDecision(
            state,
            ctx,
            thread,
            recordedRun,
            "contract_missing_tests",
            effectiveTrust,
          );
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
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
              reason: "contract_missing_tests",
              attemptsUsed: threadEvidence.repairAttemptsSinceUser,
              decisionId: missingTestsDecision.id,
            },
          });
          emitUpsertDecisionEvent(ctx, missingTestsDecision, events);
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: planNode.repoId,
            aggregateKind: "plan",
            aggregateId: thread.planId,
            eventType: "ExecutionPlanNodeUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              planId: thread.planId,
              node: { ...planNode, status: "blocked" },
              planStatus: "blocked",
            },
          });
          return finalizeDecision(state, events, outboxEffects);
        }

        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: planNode.repoId,
          aggregateKind: "plan",
          aggregateId: thread.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: thread.planId,
            node: {
              ...planNode,
              status: "verified",
              verifiedRunId: recordedRun.id,
              lockedTestPaths: [...touchedTests],
            },
          },
        });
        let workingState = applyEventsToState(state, events);
        workingState = launchReadyPlanNodes(
          workingState,
          ctx,
          command.projectId,
          thread.planId,
          events,
          outboxEffects,
        );
        workingState = maybeCompletePlanAndEmitCrossRepoAdopt(
          workingState,
          ctx,
          command.projectId,
          thread.planId,
          events,
        );
        return { events, outboxEffects, nextState: workingState };
      }

      if (recordedRun.adoptable) {
        const prevVerifiedRunId = planNode.verifiedRunId;
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: planNode.repoId,
          aggregateKind: "plan",
          aggregateId: thread.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: thread.planId,
            node: {
              ...planNode,
              status: "verified",
              verifiedRunId: recordedRun.id,
            },
          },
        });
        let workingState = applyEventsToState(state, events);
        if (!queuedAutoReverify) {
          const currentPlan = workingState.executionPlans[thread.planId];
          const currentNodes = workingState.executionPlanNodes[thread.planId] ?? [];
          if (currentPlan && prevVerifiedRunId !== null && prevVerifiedRunId !== recordedRun.id) {
            for (const auditNode of currentNodes) {
              if (
                auditNode.stage !== "audit" ||
                !auditNode.dependsOn.includes(planNode.nodeId) ||
                (auditNode.status !== "running" &&
                  auditNode.status !== "ready" &&
                  auditNode.status !== "verifying" &&
                  auditNode.status !== "verified" &&
                  auditNode.status !== "blocked")
              ) {
                continue;
              }
              const approval = carriedApproval(
                workingState,
                auditNode,
                state.verificationRuns[prevVerifiedRunId],
                recordedRun,
              );
              if (approval) {
                if (
                  !alreadyAdopted &&
                  (observedBaseSha == null || observedBaseSha === recordedRun.baseSha) &&
                  !isMultiRepoExecutionPlan(currentNodes) &&
                  !hasManualFanIn(workingState, planNode)
                ) {
                  const refreshed: DomainEvent[] = [];
                  emitUpsertDecisionEvent(
                    ctx,
                    buildAdoptDecisionForVerification(
                      workingState,
                      ctx,
                      thread,
                      recordedRun,
                      effectiveTrust,
                      approval,
                    ),
                    refreshed,
                  );
                  events.push(...refreshed);
                  workingState = applyEventsToState(workingState, refreshed);
                }
                continue;
              }
              const rejection = auditChangeRequest(workingState, auditNode);
              if (rejection && !hasVerifiedAuditFix(workingState, auditNode, rejection)) continue;
              const supersededEvents: DomainEvent[] = [];
              interruptSupersededPlanAuditTurn(
                workingState,
                ctx,
                command.projectId,
                auditNode.assignedThreadId,
                supersededEvents,
              );
              for (const dec of Object.values(workingState.decisions)) {
                if (
                  dec.status === "pending" &&
                  dec.kind === "adopt" &&
                  dec.projectId === command.projectId &&
                  (dec.sourceRefId === prevVerifiedRunId ||
                    dec.sourceRefId === thread.planId ||
                    dec.threadId === thread.id)
                ) {
                  emitInvalidateDecision(
                    ctx,
                    dec,
                    "superseded",
                    "superseded_by_reverification",
                    supersededEvents,
                  );
                }
              }
              if (supersededEvents.length > 0) {
                events.push(...supersededEvents);
                workingState = applyEventsToState(workingState, supersededEvents);
              }
              if (auditNode.dependsOn.length === 1) {
                const projectForCap = workingState.projects[command.projectId];
                if (
                  projectForCap &&
                  countRunningWorkers(workingState, command.projectId) >=
                    projectForCap.maxConcurrentWorkers
                ) {
                  workingState = markPlanNodeReady(
                    workingState,
                    ctx,
                    currentPlan,
                    { ...auditNode, assignedThreadId: null, verifiedRunId: null },
                    events,
                  );
                } else {
                  workingState = spawnPlanNodeWorker(
                    workingState,
                    ctx,
                    command.projectId,
                    currentPlan,
                    auditNode,
                    events,
                    outboxEffects,
                    {
                      fromCommitOverride:
                        recordedRun.verifiedCommitSha ?? recordedRun.checkpointRef,
                    },
                  );
                }
              } else {
                for (const oldTrain of Object.values(workingState.integrationTrains)) {
                  if (
                    oldTrain.planId === currentPlan.id &&
                    oldTrain.targetNodeId === auditNode.nodeId
                  ) {
                    for (const decKind of ["adopt", "repair_exhausted"] as const) {
                      const oldDec = findPendingDecisionBySourceRef(
                        workingState,
                        decKind,
                        oldTrain.id,
                      );
                      if (oldDec) {
                        const invEvents: DomainEvent[] = [];
                        emitInvalidateDecision(
                          ctx,
                          oldDec,
                          "superseded",
                          "superseded_by_reverification",
                          invEvents,
                        );
                        events.push(...invEvents);
                        workingState = applyEventsToState(workingState, invEvents);
                      }
                    }
                  }
                }
                const latestNodes = workingState.executionPlanNodes[currentPlan.id] ?? [];
                const nodeById = new Map(latestNodes.map((n) => [n.nodeId, n]));
                const allParentsReady = auditNode.dependsOn.every((depId) => {
                  const parent = nodeById.get(depId);
                  const single = generatedAudit(workingState, parent);
                  if (
                    single &&
                    (single.status !== "verified" ||
                      (depId === planNode.nodeId &&
                        !carriedApproval(
                          workingState,
                          single,
                          state.verificationRuns[prevVerifiedRunId],
                          recordedRun,
                        )))
                  )
                    return false;
                  return (
                    parent?.status === "verified" &&
                    (!parent.assignedThreadId ||
                      !hasInflightVerificationForThread(workingState, parent.assignedThreadId))
                  );
                });
                if (allParentsReady) {
                  const refreshedPlan = workingState.executionPlans[currentPlan.id] ?? currentPlan;
                  const latestAuditNode = nodeById.get(auditNode.nodeId) ?? auditNode;
                  workingState = queueIntegrationTrainForPlanAuditNode(
                    workingState,
                    ctx,
                    command.projectId,
                    refreshedPlan,
                    latestAuditNode,
                    events,
                    outboxEffects,
                  );
                } else {
                  const refreshedPlan = workingState.executionPlans[currentPlan.id] ?? currentPlan;
                  const hasOtherBlocked = hasOtherPlanBlocker(workingState, auditNode);
                  const resetEv: DomainEvent = {
                    eventId: ctx.nextId(),
                    projectId: command.projectId,
                    repoId: auditNode.repoId,
                    aggregateKind: "plan",
                    aggregateId: currentPlan.id,
                    eventType: "ExecutionPlanNodeUpdated",
                    eventVersion: 1,
                    commandId: ctx.commandId,
                    createdAt: ctx.now,
                    payload: {
                      planId: currentPlan.id,
                      node: {
                        ...auditNode,
                        status: "pending",
                        assignedThreadId: null,
                        verifiedRunId: null,
                      },
                      ...((refreshedPlan.status === "completed" ||
                        refreshedPlan.status === "blocked") &&
                      !hasOtherBlocked
                        ? { planStatus: "running" as const }
                        : {}),
                    },
                  };
                  events.push(resetEv);
                  workingState = applyEventsToState(workingState, [resetEv]);
                }
              }
            }
          }
          workingState = launchReadyPlanNodes(
            workingState,
            ctx,
            command.projectId,
            thread.planId,
            events,
            outboxEffects,
          );
          workingState = maybeCompletePlanAndEmitCrossRepoAdopt(
            workingState,
            ctx,
            command.projectId,
            thread.planId,
            events,
          );
        }
        return { events, outboxEffects, nextState: workingState };
      }
    }
    return finalizeDecision(state, events, outboxEffects);
  }

  if (recordedRun.status === "failed") {
    const latestTurn = findLatestTurnForThread(state, thread.id);
    const runTurn = recordedRun.turnId ? state.turns[recordedRun.turnId] : undefined;
    const hasAvailabilityError =
      (runTurn?.errorKind !== null &&
        runTurn?.errorKind !== undefined &&
        isAvailabilityErrorKind(runTurn.errorKind)) ||
      (latestTurn?.errorKind !== null &&
        latestTurn?.errorKind !== undefined &&
        isAvailabilityErrorKind(latestTurn.errorKind));

    const haltReason = evaluateRepairHaltReason({
      state,
      project,
      thread,
      run: recordedRun,
      trustLevel: effectiveTrust,
      engineCanDispatch: canDispatchEngine(state.engineCircuits, thread.preferredEngine, ctx.now),
      hasAvailabilityError,
    });

    if (haltReason === null) {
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
          projectId: command.projectId,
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
          projectId: command.projectId,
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
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: repairTurnId,
          eventType: "MessageStarted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { item: repairMessage, ordinal },
        },
        makeThreadStatusEvent(ctx, command.projectId, thread.id, "running"),
      );
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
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
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: planNode.repoId,
          aggregateKind: "plan",
          aggregateId: thread.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: thread.planId,
            node: { ...planNode, status: "running" },
          },
        });
      }
      return finalizeDecision(state, events, outboxEffects);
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
      projectId: command.projectId,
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
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: planNode.repoId,
        aggregateKind: "plan",
        aggregateId: thread.planId,
        eventType: "ExecutionPlanNodeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          planId: thread.planId,
          node: { ...planNode, status: "blocked" },
          planStatus: "blocked",
        },
      });
    }
    maybeEmitArenaReadyEvent(
      state,
      ctx,
      command.projectId,
      thread.id,
      thread.status,
      events,
      undefined,
      recordedRun.id,
    );
    maybeEnqueueDeferredWorkerFinished(state, ctx, command.projectId, thread, recordedRun, events);
    return finalizeDecision(state, events, outboxEffects);
  }

  // unmergeable | rejected | error -> always halt without auto-repair
  const terminalReason =
    recordedRun.errorKind === "merge_conflict_unresolved"
      ? "merge_conflict_unresolved"
      : recordedRun.status === "unmergeable"
        ? "merge_conflict"
        : recordedRun.status === "rejected"
          ? "verification_rejected"
          : "infrastructure_error";
  for (const prevHalt of findPendingDecisionsByThreadAndKind(
    state,
    thread.id,
    "repair_exhausted",
  )) {
    emitInvalidateDecision(ctx, prevHalt, "superseded", "superseded_by_new_halt", events);
  }
  const terminalDecision = buildRepairExhaustedDecision(
    state,
    ctx,
    thread,
    recordedRun,
    terminalReason,
    effectiveTrust,
  );
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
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
      reason: terminalReason,
      attemptsUsed: threadEvidence.repairAttemptsSinceUser,
      decisionId: terminalDecision.id,
    },
  });
  emitUpsertDecisionEvent(ctx, terminalDecision, events);
  if (planNode && thread.planId) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: planNode.repoId,
      aggregateKind: "plan",
      aggregateId: thread.planId,
      eventType: "ExecutionPlanNodeUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        planId: thread.planId,
        node: { ...planNode, status: "blocked" },
        planStatus: "blocked",
      },
    });
  }
  maybeEmitArenaReadyEvent(
    state,
    ctx,
    command.projectId,
    thread.id,
    thread.status,
    events,
    undefined,
    recordedRun.id,
  );
  maybeEnqueueDeferredWorkerFinished(state, ctx, command.projectId, thread, recordedRun, events);
  return finalizeDecision(state, events, outboxEffects);
}
