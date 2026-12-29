import type {
  Command,
  DomainEvent,
  IntegrationTrain,
  ModelFamily,
  OutboxEffect,
  ReviewIndependence,
  ReviewVerdict,
  TrustLevel,
  VerificationRun,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildAdoptDecisionForVerification,
  buildCrossRepoAdoptDecision,
  buildIntegrationTrainAdoptDecision,
  buildReviewOutcome,
  countReviewRejects,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  getRepoVerificationSpec,
  hasDownstreamAuditNode,
  hasInflightVerificationForThread,
  isAutoIntegrationTrain,
  isIntegrationTrainRun,
  isLocalBaseRef,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { isAutoIntegrationPlan, isMultiRepoExecutionPlan } from "../execution-plan.js";
import { isThreadAdopted, isUnsettledArenaParticipant } from "./adoption.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import {
  collectCarriedOverCrossRepoAdoptedCommits,
  findLatestPassedVerificationRunForThread,
  launchReadyPlanNodes,
  launchReviewRepair,
  maybeFinalizePlan,
  trainMatchesAuditParents,
} from "./plan-execution.js";
import {
  generatedAudit,
  handleGeneratedReview,
  hasManualFanIn,
  stopReview,
} from "./review-baton.js";
import {
  collectThreadFamilyHistory,
  emitRoutingOutcomeUpdate,
  findLatestRoutingOutcome,
} from "./routing.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";
import {
  invalidateAutoIntegrationForMember,
  maybeEnqueueDeferredWorkerFinished,
  queueBaseReverification,
} from "./verification.js";

export function decideRecordReviewVerdict(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordReviewVerdict" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const reviewerThread = state.threads[command.reviewerThreadId];
  const targetThread = state.threads[command.targetThreadId];
  if (!reviewerThread || reviewerThread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Reviewer thread ${command.reviewerThreadId} not found in project ${command.projectId}`,
    );
  }
  if (!targetThread || targetThread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Target thread ${command.targetThreadId} not found in project ${command.projectId}`,
    );
  }
  const auditNode = findPlanNode(state, reviewerThread.planId, reviewerThread.planNodeId);
  const targetNode = findPlanNode(state, targetThread.planId, targetThread.planNodeId);
  if (auditNode?.synthesizedForNodeId != null && command.verdict === "comment") {
    throw new OrchestratorError(
      "INVALID_STATE",
      "Generated plan audit reviewers must submit 'approve' or 'request_changes' (not 'comment').",
    );
  }
  const standalone = !reviewerThread.planId && !auditNode;
  const targetAudit = generatedAudit(state, targetNode);
  // 明示した複数親監査は既存の IntegrationTrain の判定経路を通す。
  const generated =
    standalone || (auditNode && auditNode.dependsOn.length > 1) ? undefined : targetAudit;
  if (
    (auditNode?.synthesizedForNodeId != null && !generated) ||
    (generated && (auditNode !== generated || !["running", "verified"].includes(generated.status)))
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "Only the current generated audit can review this target.",
    );
  }
  const retracting =
    generated?.status === "verified" &&
    command.verdict === "request_changes" &&
    isAutoIntegrationPlan(state.executionPlanNodes[generated.planId] ?? []);
  let fanInMatchingTrain: IntegrationTrain | undefined;
  if (auditNode && reviewerThread.planId && auditNode.stage === "audit") {
    if (auditNode.assignedThreadId !== reviewerThread.id) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Audit review for plan node ${auditNode.nodeId} must come from assigned thread ${auditNode.assignedThreadId} (got ${reviewerThread.id}).`,
      );
    }
    if (auditNode.status === "blocked") {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot review blocked audit ${auditNode.nodeId} before it restarts.`,
      );
    }
    if (
      auditNode.status === "verified" &&
      state.executionPlans[auditNode.planId]?.status === "completed" &&
      !Object.values(state.decisions).some(
        (d) =>
          d.kind === "adopt" &&
          d.status === "pending" &&
          (d.sourceRefId === auditNode.planId ||
            (retracting &&
              isAutoIntegrationTrain(state, state.integrationTrains[d.sourceRefId]) &&
              state.integrationTrains[d.sourceRefId]?.planId === auditNode.planId &&
              state.integrationTrains[d.sourceRefId]?.members.some(
                (m) => m.threadId === targetThread.id,
              )) ||
            (d.evidence?.reviewVerdictId &&
              state.reviewVerdicts[d.evidence.reviewVerdictId]?.reviewerThreadId ===
                reviewerThread.id)),
      )
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot revise audit ${auditNode.nodeId} without a pending adoption decision.`,
      );
    }
    const planNodes = state.executionPlanNodes[reviewerThread.planId] ?? [];
    if (auditNode.dependsOn.length > 1) {
      fanInMatchingTrain = Object.values(state.integrationTrains).find(
        (t) =>
          t.projectId === command.projectId &&
          t.planId === reviewerThread.planId &&
          t.targetNodeId === auditNode.nodeId &&
          t.status === "passed" &&
          t.adoptable &&
          t.combinedTreeHash === command.targetTreeHash &&
          trainMatchesAuditParents(state, auditNode, t),
      );
      if (!fanInMatchingTrain) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Fan-in audit review targetTreeHash (${command.targetTreeHash}) does not match any passed IntegrationTrain combinedTreeHash for plan node ${auditNode.nodeId}.`,
        );
      }
      const validFanInTarget =
        fanInMatchingTrain.members.some((m) => m.threadId === targetThread.id) ||
        auditNode.dependsOn.some(
          (depId) =>
            planNodes.find((n) => n.nodeId === depId)?.assignedThreadId === targetThread.id,
        );
      if (!validFanInTarget) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Fan-in audit review targetThreadId (${targetThread.id}) is not a parent member of plan node ${auditNode.nodeId}.`,
        );
      }
    } else if (auditNode.dependsOn.length === 1) {
      const parentNode = planNodes.find((n) => n.nodeId === auditNode.dependsOn[0]);
      if (parentNode) {
        if (!parentNode.assignedThreadId || parentNode.assignedThreadId !== targetThread.id) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Audit review targetThreadId (${targetThread.id}) does not match parent node ${parentNode.nodeId} assigned thread ${parentNode.assignedThreadId ?? "(none)"}.`,
          );
        }
        const parentRun = findLatestPassedVerificationRunForThread(
          state,
          targetThread,
          parentNode.verifiedRunId,
          parentNode.stage !== "contract",
        );
        if (
          retracting &&
          (!parentRun ||
            parentNode.status !== "verified" ||
            isThreadAdopted(state, command.projectId, targetThread, parentRun) ||
            Object.values(state.integrationTrains).some(
              (train) =>
                train.planId === auditNode.planId &&
                train.status === "adopted" &&
                train.members.some((m) => m.threadId === targetThread.id),
            ))
        )
          throw new OrchestratorError(
            "INVALID_STATE",
            "Cannot revise an adopted or superseded shard.",
          );
        const reviewed = generated?.verifiedRunId
          ? state.verificationRuns[generated.verifiedRunId]
          : undefined;
        if (reviewed && reviewed.mergedTreeHash !== command.targetTreeHash) {
          throw new OrchestratorError(
            "INVALID_STATE",
            "An earlier reviewer cannot revise the verdict on a different merged tree.",
          );
        }
        if (!parentRun || parentRun.mergedTreeHash !== command.targetTreeHash) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Audit review targetTreeHash (${command.targetTreeHash}) does not match verified mergedTreeHash (${parentRun?.mergedTreeHash ?? "none"}) for plan node ${auditNode.nodeId}.`,
          );
        }
      }
    }
  }

  const targetFamilies = new Set<ModelFamily>(collectThreadFamilyHistory(targetThread));
  const independence: ReviewIndependence =
    targetFamilies.has(command.reviewerFamily) ||
    (generated &&
      (command.independence === "degraded" ||
        collectThreadFamilyHistory(reviewerThread).some((f) => targetFamilies.has(f))))
      ? "degraded"
      : "independent";
  const createdAt = command.createdAt ?? ctx.now;
  const verdict: ReviewVerdict = {
    id: command.verdictId,
    projectId: command.projectId,
    repoId: command.repoId !== undefined ? command.repoId : (targetThread.repoId ?? null),
    reviewerThreadId: command.reviewerThreadId,
    targetThreadId: command.targetThreadId,
    targetTreeHash: command.targetTreeHash,
    verdict: command.verdict,
    independence,
    reviewerFamily: command.reviewerFamily,
    summary: command.summary,
    findings: command.findings,
    createdAt,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: verdict.repoId,
    aggregateKind: "verification",
    aggregateId: verdict.id,
    eventType: "ReviewVerdictRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt,
    payload: { verdict },
  });
  const lastReview = Object.values(state.routingOutcomes)
    .filter((o) => o.threadId === targetThread.id && o.source === "review")
    .sort((a, b) => (b.reviewCycle?.number ?? 0) - (a.reviewCycle?.number ?? 0))[0];
  const reviewOutcome = buildReviewOutcome(state, targetThread, verdict, lastReview);
  if (reviewOutcome) emitRoutingOutcomeUpdate(ctx, reviewOutcome, createdAt, events);
  // 検証後に届いた差し戻しも、対象 Worker の最新の実績へ反映する。
  if (verdict.verdict === "request_changes") {
    const outcome = findLatestRoutingOutcome(state, command.projectId, targetThread.id, true);
    if (outcome) {
      const reviewRejectCount = countReviewRejects(
        { ...state.reviewVerdicts, [verdict.id]: verdict },
        targetThread.id,
      );
      if (reviewRejectCount !== outcome.reviewRejectCount)
        emitRoutingOutcomeUpdate(ctx, { ...outcome, reviewRejectCount }, createdAt, events);
    }
  }

  // 単発 reviewOf は実績だけを記録し、Plan の判定や採用判断を代行しない。
  if (standalone && targetAudit) return finalizeDecision(state, events, outboxEffects);
  if (auditNode && reviewerThread.planId && auditNode.stage === "audit") {
    const currentPlan = state.executionPlans[reviewerThread.planId];
    if (generated) {
      if (retracting)
        invalidateAutoIntegrationForMember(
          state,
          ctx,
          targetThread.id,
          "review_requested_changes",
          events,
        );
      const outcome = handleGeneratedReview(
        retracting ? applyEventsToState(state, events) : state,
        ctx,
        generated,
        verdict,
        events,
      );
      if (outcome === "stopped") return finalizeDecision(state, events, outboxEffects);
      if (outcome !== "approved") {
        const nextState = launchReviewRepair(
          applyEventsToState(state, events),
          ctx,
          outcome,
          events,
          outboxEffects,
        );
        return { events, outboxEffects, nextState };
      }
    }
    if (command.verdict === "approve") {
      if (auditNode.status !== "verified") {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: auditNode.repoId,
          aggregateKind: "plan",
          aggregateId: reviewerThread.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt,
          payload: {
            planId: reviewerThread.planId,
            node: {
              ...auditNode,
              status: "verified",
              ...(generated ? { verifiedRunId: targetNode?.verifiedRunId ?? null } : {}),
            },
          },
        });
      }
    } else if (command.verdict === "request_changes") {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: auditNode.repoId,
        aggregateKind: "plan",
        aggregateId: reviewerThread.planId,
        eventType: "ExecutionPlanNodeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt,
        payload: {
          planId: reviewerThread.planId,
          node: { ...auditNode, status: "blocked" },
          ...(currentPlan?.status === "completed" ? { planStatus: "running" as const } : {}),
        },
      });
    }

    // 監査中の Base 進行は承認後に取り込む。古い候補では採用判断も完了通知も出さない。
    if (generated && targetNode?.verifiedRunId && command.verdict === "approve") {
      const run = state.verificationRuns[targetNode.verifiedRunId];
      if (run && hasInflightVerificationForThread(state, targetThread.id))
        return finalizeDecision(state, events, outboxEffects);
      const observedBaseSha = run && state.repoBaseShaByRepoId[run.repoId];
      if (
        run?.baseSha &&
        observedBaseSha &&
        observedBaseSha !== run.baseSha &&
        isLocalBaseRef(run.baseRef, run.baseTarget)
      ) {
        if (!queueBaseReverification(state, ctx, targetThread, run, events, outboxEffects)) {
          stopReview(
            state,
            ctx,
            targetNode,
            generated,
            run,
            "review_base_reverification_unavailable",
            events,
            verdict,
          );
        }
        return finalizeDecision(state, events, outboxEffects);
      }
    }
    let workingState = applyEventsToState(state, events);
    const planNodes = workingState.executionPlanNodes[reviewerThread.planId] ?? [];
    const multiRepo = isMultiRepoExecutionPlan(planNodes);
    if (auditNode.dependsOn.length > 1) {
      const matchingTrain = fanInMatchingTrain;
      if (matchingTrain && !multiRepo) {
        const prevAdopt = findPendingDecisionBySourceRef(workingState, "adopt", matchingTrain.id);
        if (prevAdopt) {
          const invEv: DomainEvent[] = [];
          emitInvalidateDecision(ctx, prevAdopt, "superseded", "audit_verdict_recorded", invEv);
          events.push(...invEv);
          workingState = applyEventsToState(workingState, invEv);
        }
        let trustLevel: TrustLevel = "trusted";
        for (const member of matchingTrain.members) {
          if (resolveThreadTrustLevel(workingState, member.threadId) === "untrusted") {
            trustLevel = "untrusted";
            break;
          }
        }
        const adoptEv: DomainEvent[] = [];
        emitUpsertDecisionEvent(
          ctx,
          buildIntegrationTrainAdoptDecision({
            state: workingState,
            ctx,
            train: matchingTrain,
            trustLevel,
            reviewVerdict: verdict,
          }),
          adoptEv,
        );
        events.push(...adoptEv);
        workingState = applyEventsToState(workingState, adoptEv);
      }
      if (multiRepo && command.verdict !== "approve") {
        const updatedPlan = workingState.executionPlans[reviewerThread.planId];
        if (updatedPlan) {
          const prevCrossAdopt = findPendingDecisionBySourceRef(
            workingState,
            "adopt",
            updatedPlan.id,
          );
          if (prevCrossAdopt) {
            const invEv: DomainEvent[] = [];
            emitInvalidateDecision(
              ctx,
              prevCrossAdopt,
              "superseded",
              "audit_verdict_recorded",
              invEv,
            );
            events.push(...invEv);
            workingState = applyEventsToState(workingState, invEv);
          }
          let trustLevel: TrustLevel = "trusted";
          for (const n of planNodes) {
            if (
              n.assignedThreadId &&
              resolveThreadTrustLevel(workingState, n.assignedThreadId) === "untrusted"
            ) {
              trustLevel = "untrusted";
              break;
            }
          }
          const carriedCommits = collectCarriedOverCrossRepoAdoptedCommits(
            workingState,
            updatedPlan.id,
            planNodes,
          );
          const crossEv: DomainEvent[] = [];
          emitUpsertDecisionEvent(
            ctx,
            buildCrossRepoAdoptDecision({
              state: workingState,
              ctx,
              plan: updatedPlan,
              nodes: planNodes,
              trustLevel,
              reviewVerdict: verdict,
              steerThreadId: targetThread.id,
              ...(Object.keys(carriedCommits).length > 0
                ? { adoptedCommitsByRepoId: carriedCommits }
                : {}),
            }),
            crossEv,
          );
          events.push(...crossEv);
          workingState = applyEventsToState(workingState, crossEv);
        }
      }
      if (command.verdict === "approve") {
        workingState = maybeFinalizePlan(
          workingState,
          ctx,
          command.projectId,
          reviewerThread.planId,
          events,
          outboxEffects,
          verdict,
        );
      }
      return { events, outboxEffects, nextState: workingState };
    }
    if (multiRepo && command.verdict !== "approve") {
      const updatedPlan = workingState.executionPlans[reviewerThread.planId];
      if (updatedPlan) {
        const prevCrossAdopt = findPendingDecisionBySourceRef(
          workingState,
          "adopt",
          updatedPlan.id,
        );
        if (prevCrossAdopt) {
          const invEv: DomainEvent[] = [];
          emitInvalidateDecision(
            ctx,
            prevCrossAdopt,
            "superseded",
            "audit_verdict_recorded",
            invEv,
          );
          events.push(...invEv);
          workingState = applyEventsToState(workingState, invEv);
        }
        let trustLevel: TrustLevel = "trusted";
        for (const n of planNodes) {
          if (
            n.assignedThreadId &&
            resolveThreadTrustLevel(workingState, n.assignedThreadId) === "untrusted"
          ) {
            trustLevel = "untrusted";
            break;
          }
        }
        const carriedCommits = collectCarriedOverCrossRepoAdoptedCommits(
          workingState,
          updatedPlan.id,
          planNodes,
        );
        const crossEv: DomainEvent[] = [];
        emitUpsertDecisionEvent(
          ctx,
          buildCrossRepoAdoptDecision({
            state: workingState,
            ctx,
            plan: updatedPlan,
            nodes: planNodes,
            trustLevel,
            reviewVerdict: verdict,
            steerThreadId: targetThread.id,
            ...(Object.keys(carriedCommits).length > 0
              ? { adoptedCommitsByRepoId: carriedCommits }
              : {}),
          }),
          crossEv,
        );
        events.push(...crossEv);
        workingState = applyEventsToState(workingState, crossEv);
      }
      return { events, outboxEffects, nextState: workingState };
    }
  }

  const planIsMultiRepo =
    targetThread.planId !== null &&
    targetThread.planId !== undefined &&
    isMultiRepoExecutionPlan(state.executionPlanNodes[targetThread.planId] ?? []);
  const autoIntegration =
    targetThread.planId &&
    isAutoIntegrationPlan(state.executionPlanNodes[targetThread.planId] ?? []);
  if (
    !autoIntegration &&
    !planIsMultiRepo &&
    !(generated && targetNode && hasManualFanIn(state, targetNode)) &&
    hasDownstreamAuditNode(state, targetThread.planId, targetThread.planNodeId) &&
    !isUnsettledArenaParticipant(state, targetThread)
  ) {
    let latestRun: VerificationRun | undefined;
    for (const runId in state.verificationRuns) {
      const r = state.verificationRuns[runId];
      if (!r || r.threadId !== targetThread.id || isIntegrationTrainRun(r)) {
        continue;
      }
      if (
        targetThread.latestCheckpointRef &&
        r.checkpointRef !== targetThread.latestCheckpointRef
      ) {
        continue;
      }
      if (!latestRun || r.startedAt >= latestRun.startedAt) {
        latestRun = r;
      }
    }
    const currentRepoSpec = latestRun
      ? getRepoVerificationSpec(state, latestRun.repoId)
      : undefined;
    const matchingRun =
      latestRun &&
      latestRun.status === "passed" &&
      latestRun.adoptable &&
      latestRun.mergedTreeHash === command.targetTreeHash &&
      currentRepoSpec?.specHash === latestRun.specHash &&
      !isThreadAdopted(state, command.projectId, targetThread, latestRun)
        ? latestRun
        : undefined;
    if (matchingRun) {
      if (generated)
        maybeEnqueueDeferredWorkerFinished(
          state,
          ctx,
          command.projectId,
          targetThread,
          matchingRun,
          events,
          true,
        );
      for (const prevAdopt of findPendingDecisionsByThreadAndKind(
        state,
        targetThread.id,
        "adopt",
      )) {
        emitInvalidateDecision(ctx, prevAdopt, "superseded", "audit_verdict_recorded", events);
      }
      emitUpsertDecisionEvent(
        ctx,
        buildAdoptDecisionForVerification(
          state,
          ctx,
          targetThread,
          matchingRun,
          resolveThreadTrustLevel(state, targetThread.id, matchingRun.turnId),
          verdict,
        ),
        events,
      );
    }
  }
  if (reviewerThread.planId && auditNode?.stage === "audit") {
    let workingState = applyEventsToState(state, events);
    if (generated && targetNode && hasManualFanIn(state, targetNode)) {
      workingState = launchReadyPlanNodes(
        workingState,
        ctx,
        command.projectId,
        reviewerThread.planId,
        events,
        outboxEffects,
      );
    }
    workingState = maybeFinalizePlan(
      workingState,
      ctx,
      command.projectId,
      reviewerThread.planId,
      events,
      outboxEffects,
      verdict,
    );
    return { events, outboxEffects, nextState: workingState };
  }
  return finalizeDecision(state, events, outboxEffects);
}
