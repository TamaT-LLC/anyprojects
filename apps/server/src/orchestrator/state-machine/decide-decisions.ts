import {
  CHAT_SCOPE,
  type Command,
  type CoordinatorInboxItem,
  type DomainEvent,
  type ExecutionPlanNode,
  type IntegrationTrain,
  type MessageItem,
  type OutboxEffect,
  type PermissionEnvelope,
  parseRoutingUpdatePatch,
  ROUTING_UPDATE_PROPOSAL_DECISION_REASON,
  resolveSlotPin,
  resolveThreadEvidenceFields,
  routingUpdateToOverridesPatch,
  type SharedContextEntry,
  slotRouteOverridesFromProfiles,
  type TrustLevel,
  type Turn,
  type VerificationRequestedScope,
  type VerificationRun,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildAdoptDecisionForVerification,
  buildDecisionAnswerPromptText,
  buildEscalateQuestionDecision,
  buildIntegrationTrainRepairDecision,
  buildQueuedVerificationRun,
  buildRepairExhaustedDecision,
  emitInvalidateDecision,
  emitResolveDecisionEvent,
  emitUpsertDecisionEvent,
  extractRoutingRecommendationOverride,
  findLatestTurnForThread,
  findPendingDecisionBySourceRef,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  getRepoVerificationSpec,
  hasDownstreamAuditNode,
  hasInflightVerificationForThread,
  isAutoIntegrationTrain,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { isAutoIntegrationPlan, isMultiRepoExecutionPlan } from "../execution-plan.js";
import {
  emitThreadsAndTasksMerged,
  isThreadAdopted,
  isUnsettledArenaParticipant,
  maybeEmitArenaReadyEvent,
  maybeReopenReadyArenaForThread,
} from "./adoption.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import {
  buildValidatedPlanPatchResult,
  findLatestPassedVerificationRunForThread,
  launchReadyPlanNodes,
  maybeFinalizePlan,
} from "./plan-execution.js";
import { auditChangeRequest, isAuditFixTarget, resumePlanNode } from "./plan-recovery.js";
import { resetReviewBudget, reviewNodeUpdate } from "./review-baton.js";
import {
  emitAdoptedRoutingOutcomes,
  isApplyRoutingOption,
  isStaleRoutingRecommendation,
} from "./routing.js";
import {
  assertFolderWriterAvailable,
  deriveRestoredThreadStatusAfterPermission,
  executionRouteOf,
  findActiveTurnForThread,
  findAssignedTask,
  findPrimaryCoordinatorThread,
  getNextOrdinal,
  getNextTurnOrdinal,
  getSharedContext,
  isChatId,
  makeThreadStatusEvent,
} from "./state-helpers.js";
import {
  countPendingInboxForThread,
  findCoalescableInboxIds,
  subscriptionSnapshot,
} from "./subscriptions.js";
import { autoTrainNode, settleAutoTrain } from "./swarm-train.js";
import { latestWorkerNotifications } from "./turn-attention.js";
import type { Decide, DecisionContext, DecisionResult, OrchestratorState } from "./types.js";
import {
  invalidateAffectedIntegrationTrainsForThread,
  invalidatePendingVerificationApprovals,
  maybeEnqueueDeferredWorkerFinished,
  mergeExtraAllowedCommands,
  queueBaseReverification,
  resolveInheritedProofExtras,
  resolvePlanVerificationPayloadExtras,
} from "./verification.js";

export function decideResolveDecision(
  state: OrchestratorState,
  command: Extract<Command, { type: "ResolveDecision" }>,
  ctx: DecisionContext,
  decide: Decide,
  decideCommand: Decide,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const decision = state.decisions[command.decisionId];
  const matchesProject =
    decision !== undefined &&
    (command.projectId === CHAT_SCOPE
      ? decision.projectId === null
      : decision.projectId === command.projectId);
  if (!decision || !matchesProject) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Decision ${command.decisionId} not found in project ${command.projectId}`,
    );
  }
  if (decision.status !== "pending") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Decision ${decision.id} is already ${decision.status}`,
    );
  }
  const chosenOption = decision.options.find((opt) => opt.id === command.optionId);
  if (!chosenOption) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid optionId "${command.optionId}" for decision ${decision.id}`,
    );
  }

  if (decision.kind === "question" && decision.reason === "elicitation") {
    throw new OrchestratorError(
      "INVALID_STATE",
      "ELICITATION_FORM_REQUIRED: Resolve form elicitations via ResolveElicitation so the active ACP session receives the structured response.",
    );
  }

  // 採用結果を Decision と同じイベントで確定する。後続のベース観測は他の作業でも起こる。
  const action = chosenOption.action ?? command.optionId;
  const adoption =
    decision.kind === "adopt" &&
    command.gitActionCompleted &&
    (action === "merge" || action === "merge_local")
      ? command.verifiedAdoption
      : undefined;
  emitResolveDecisionEvent(
    ctx,
    adoption
      ? { ...decision, evidence: { ...decision.evidence, verifiedAdoption: adoption } }
      : decision,
    command.optionId,
    command.responseNote ?? null,
    command.recordToDecisionsDoc === true,
    events,
  );

  switch (decision.kind) {
    case "permission": {
      const isDeny = chosenOption.action === "deny" || command.optionId === "deny";
      const perm = state.permissions[decision.sourceRefId];
      if (perm && perm.status === "pending") {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: perm.turnId,
          eventType: "PermissionResolved",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            permissionId: perm.id,
            threadId: perm.threadId,
            turnId: perm.turnId,
            decision: isDeny ? "denied" : "approved",
            resolvedAt: ctx.now,
          },
        });
        const restoredStatus = deriveRestoredThreadStatusAfterPermission(
          state,
          perm.threadId,
          new Set([perm.id]),
        );
        if (restoredStatus !== null) {
          events.push(makeThreadStatusEvent(ctx, command.projectId, perm.threadId, restoredStatus));
        }
        break;
      }
      const run = state.verificationRuns[decision.sourceRefId];
      if (run && run.status === "awaiting_approval") {
        const targetThread = state.threads[run.threadId];
        const planNode = findPlanNode(state, targetThread?.planId, targetThread?.planNodeId);
        if (isDeny) {
          const rejectedRun: VerificationRun = {
            ...run,
            status: "rejected",
            adoptable: false,
            endedAt: ctx.now,
          };
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: run.repoId,
            aggregateKind: "verification",
            aggregateId: run.id,
            eventType: "VerificationRecorded",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { run: rejectedRun },
          });
          if (targetThread) {
            const haltDec = buildRepairExhaustedDecision(
              state,
              ctx,
              targetThread,
              rejectedRun,
              "verification_rejected",
              resolveThreadTrustLevel(state, targetThread.id, run.turnId),
            );
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: run.repoId,
              aggregateKind: "verification",
              aggregateId: targetThread.id,
              eventType: "RepairLoopHalted",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                threadId: targetThread.id,
                verificationRunId: run.id,
                reason: "verification_rejected",
                attemptsUsed: resolveThreadEvidenceFields(targetThread).repairAttemptsSinceUser,
                decisionId: haltDec.id,
              },
            });
            emitUpsertDecisionEvent(ctx, haltDec, events);
            if (planNode && targetThread.planId) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: planNode.repoId,
                aggregateKind: "plan",
                aggregateId: targetThread.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: targetThread.planId,
                  node: { ...planNode, status: "blocked" },
                  planStatus: "blocked",
                },
              });
            }
            maybeEmitArenaReadyEvent(
              state,
              ctx,
              command.projectId,
              targetThread.id,
              targetThread.status,
              events,
              undefined,
              run.id,
            );
            maybeEnqueueDeferredWorkerFinished(
              state,
              ctx,
              command.projectId,
              targetThread,
              rejectedRun,
              events,
            );
          }
        } else {
          const currentSpec = getRepoVerificationSpec(state, run.repoId);
          if (!currentSpec || currentSpec.specHash !== run.specHash) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Verification spec changed since approval was requested for run ${run.id}; re-run verification instead.`,
            );
          }
          if (!run.mergedTreeHash || !run.sandboxMode) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Verification run ${run.id} is missing mergedTreeHash or sandboxMode required for approval binding.`,
            );
          }
          const requeuedRun: VerificationRun = {
            ...run,
            status: "queued",
          };
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: run.repoId,
            aggregateKind: "verification",
            aggregateId: run.id,
            eventType: "VerificationQueued",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { run: requeuedRun },
          });
          const planVerificationExtras = targetThread
            ? resolvePlanVerificationPayloadExtras(state, targetThread, planNode)
            : {};
          const inheritedProof = resolveInheritedProofExtras(planVerificationExtras, run);
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "RUN_VERIFICATION",
            idempotencyClass: "at-most-once",
            payload: {
              runId: run.id,
              repoId: run.repoId,
              threadId: run.threadId,
              turnId: run.turnId,
              checkpointRef: run.checkpointRef,
              specHash: run.specHash,
              requestedScope: run.requestedScope,
              ...(run.baseTarget ? { baseTarget: run.baseTarget } : {}),
              ...(run.baseRef ? { baseRef: run.baseRef } : {}),
              captureManualCheckpoint: false,
              approvedMergedTreeHash: run.mergedTreeHash,
              approvedBaseSha: run.baseSha,
              approvedSpecHash: run.specHash,
              approvedSandboxMode: run.sandboxMode,
              approvedRequestedScope: run.requestedScope,
              approvedReasons: decision.reason ?? null,
              ...planVerificationExtras,
              ...inheritedProof,
            },
          });
        }
        break;
      }
      const trainTarget = state.integrationTrains[decision.sourceRefId];
      if (trainTarget && (trainTarget.status === "queued" || trainTarget.status === "running")) {
        const linkedRun =
          (decision.evidence?.verificationRunId
            ? state.verificationRuns[decision.evidence.verificationRunId]
            : undefined) ??
          (trainTarget.verificationRunId
            ? state.verificationRuns[trainTarget.verificationRunId]
            : undefined);
        if (isDeny) {
          if (linkedRun) {
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: trainTarget.repoId,
              aggregateKind: "verification",
              aggregateId: linkedRun.id,
              eventType: "VerificationRecorded",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                run: {
                  ...linkedRun,
                  status: "rejected",
                  adoptable: false,
                  endedAt: ctx.now,
                },
              },
            });
          }
          const failedTrain: IntegrationTrain = {
            ...trainTarget,
            status: "failed",
            adoptable: false,
            updatedAt: ctx.now,
          };
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: trainTarget.repoId,
            aggregateKind: "verification",
            aggregateId: trainTarget.id,
            eventType: "IntegrationTrainUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { train: failedTrain },
          });
          settleAutoTrain(state, ctx, failedTrain, events, "verification_rejected");
          if (trainTarget.planId && trainTarget.targetNodeId) {
            const targetNode = findPlanNode(state, trainTarget.planId, trainTarget.targetNodeId);
            if (
              targetNode &&
              targetNode.status !== "verified" &&
              targetNode.status !== "cancelled"
            ) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: targetNode.repoId,
                aggregateKind: "plan",
                aggregateId: trainTarget.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: trainTarget.planId,
                  node: { ...targetNode, status: "blocked" },
                  planStatus: "blocked",
                },
              });
            }
          }
          let trustLevel: TrustLevel = "trusted";
          for (const member of trainTarget.members) {
            if (resolveThreadTrustLevel(state, member.threadId) === "untrusted") {
              trustLevel = "untrusted";
              break;
            }
          }
          emitUpsertDecisionEvent(
            ctx,
            buildIntegrationTrainRepairDecision({
              state,
              ctx,
              train: failedTrain,
              reason: "verification_rejected",
              trustLevel,
            }),
            events,
          );
        } else {
          const currentSpec = getRepoVerificationSpec(state, trainTarget.repoId);
          if (!currentSpec || currentSpec.specHash !== trainTarget.specHash) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Verification spec changed since approval was requested for integration train ${trainTarget.id}; re-run train instead.`,
            );
          }
          if (!trainTarget.combinedTreeHash || !linkedRun?.sandboxMode) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `IntegrationTrain ${trainTarget.id} is missing combinedTreeHash or sandboxMode required for approval binding.`,
            );
          }
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: trainTarget.repoId,
            aggregateKind: "verification",
            aggregateId: linkedRun.id,
            eventType: "VerificationQueued",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              run: {
                ...linkedRun,
                status: "queued",
              },
            },
          });
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: trainTarget.repoId,
            aggregateKind: "verification",
            aggregateId: trainTarget.id,
            eventType: "IntegrationTrainUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              train: {
                ...trainTarget,
                status: "queued",
                updatedAt: ctx.now,
              },
            },
          });
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "RUN_INTEGRATION_TRAIN",
            idempotencyClass: "at-most-once",
            payload: {
              trainId: trainTarget.id,
              repoId: trainTarget.repoId,
              threadIds: trainTarget.members.map((m) => m.threadId),
              ...(trainTarget.planId !== null ? { planId: trainTarget.planId } : {}),
              ...(trainTarget.targetNodeId !== null
                ? { targetNodeId: trainTarget.targetNodeId }
                : {}),
              ...(trainTarget.baseTarget !== undefined
                ? { baseTarget: trainTarget.baseTarget }
                : {}),
              approvedCombinedTreeHash: trainTarget.combinedTreeHash,
              approvedBaseSha: trainTarget.baseSha,
              approvedSpecHash: trainTarget.specHash,
              approvedSandboxMode: linkedRun.sandboxMode,
              approvedReasons: decision.reason ?? null,
            },
          });
        }
        break;
      }
      const wsRun = state.workspaceVerificationRuns[decision.sourceRefId];
      if (wsRun && wsRun.status === "awaiting_approval") {
        if (isDeny) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "verification",
            aggregateId: wsRun.id,
            eventType: "WorkspaceVerificationRecorded",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              run: {
                ...wsRun,
                status: "rejected",
                endedAt: ctx.now,
              },
            },
          });
        } else {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "verification",
            aggregateId: wsRun.id,
            eventType: "WorkspaceVerificationRecorded",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              run: {
                ...wsRun,
                status: "queued",
              },
            },
          });
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "RUN_WORKSPACE_VERIFICATION",
            idempotencyClass: "at-most-once",
            payload: {
              runId: wsRun.id,
              threadId: wsRun.threadId,
              turnId: wsRun.turnId,
              commands: wsRun.commands,
              approvedSandboxMode: wsRun.sandboxMode,
              approvedManifestSha256: wsRun.manifestSha256,
              approvedReason: decision.reason ?? null,
            },
          });
        }
      }
      break;
    }

    case "repair_exhausted": {
      if (action === "dismiss") {
        break;
      }
      const linkedTrain = state.integrationTrains[decision.sourceRefId];
      if (linkedTrain && (action === "rerun" || action === "rerun_remote")) {
        const currentSpec = getRepoVerificationSpec(state, linkedTrain.repoId);
        if (!currentSpec || currentSpec.commands.length === 0) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Repository ${linkedTrain.repoId} has no configured verification commands to re-run integration train ${linkedTrain.id}.`,
          );
        }
        if (isAutoIntegrationTrain(state, linkedTrain)) {
          const node = autoTrainNode(state, linkedTrain);
          if (
            node?.status !== "blocked" ||
            state.executionPlans[linkedTrain.planId]?.status !== "blocked"
          )
            throw new OrchestratorError(
              "INVALID_STATE",
              "Automatic integration is no longer blocked.",
            );
          events.push(
            reviewNodeUpdate(ctx, command.projectId, { ...node, status: "verified" }, "running"),
          );
          if (action === "rerun") {
            const base = state.repoBaseShaByRepoId[linkedTrain.repoId];
            for (const member of linkedTrain.members) {
              const shard = findPlanNode(state, linkedTrain.planId, member.nodeId);
              const run = shard?.verifiedRunId
                ? state.verificationRuns[shard.verifiedRunId]
                : undefined;
              const worker = state.threads[member.threadId];
              if (
                !run ||
                !worker ||
                !run.adoptable ||
                run.specHash !== currentSpec.specHash ||
                run.checkpointRef !== member.checkpointRef ||
                run.headTreeHash !== member.headTreeHash
              ) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  "Reverify changed shards before retrying integration.",
                );
              }
              if (
                base &&
                run.baseSha !== base &&
                !hasInflightVerificationForThread(state, member.threadId)
              ) {
                queueBaseReverification(state, ctx, worker, run, events, outboxEffects);
              }
            }
            const nextState = maybeFinalizePlan(
              applyEventsToState(state, events),
              ctx,
              command.projectId,
              linkedTrain.planId,
              events,
              outboxEffects,
            );
            return { events, outboxEffects, nextState };
          }
        }
        const repo = state.repositories[linkedTrain.repoId];
        const rerunBaseTarget: "local" | "remote" =
          action === "rerun_remote"
            ? "remote"
            : (linkedTrain.baseTarget ??
              (linkedTrain.baseRef?.startsWith("refs/remotes/") ? "remote" : "local"));
        const rerunBaseRef =
          rerunBaseTarget === "remote"
            ? linkedTrain.baseRef?.startsWith("refs/remotes/")
              ? linkedTrain.baseRef
              : repo
                ? `refs/remotes/origin/${repo.defaultBaseBranch}`
                : linkedTrain.baseRef
            : repo
              ? `refs/heads/${repo.defaultBaseBranch}`
              : linkedTrain.baseRef;
        const trainId = ctx.nextId();
        const rerunTrain: IntegrationTrain = {
          ...linkedTrain,
          id: trainId,
          baseTarget: rerunBaseTarget,
          baseRef: rerunBaseRef,
          combinedTreeHash: null,
          verifiedCommitSha: null,
          verificationRunId: null,
          specHash: currentSpec.specHash,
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
          repoId: linkedTrain.repoId,
          aggregateKind: "verification",
          aggregateId: trainId,
          eventType: "IntegrationTrainUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { train: rerunTrain },
        });
        outboxEffects.push({
          id: ctx.nextId(),
          projectId: command.projectId,
          effectType: "RUN_INTEGRATION_TRAIN",
          idempotencyClass: "at-most-once",
          payload: {
            trainId,
            repoId: linkedTrain.repoId,
            threadIds: linkedTrain.members.map((m) => m.threadId),
            ...(linkedTrain.planId ? { planId: linkedTrain.planId } : {}),
            ...(linkedTrain.targetNodeId ? { targetNodeId: linkedTrain.targetNodeId } : {}),
            ...(rerunBaseTarget === "remote" ? { baseTarget: "remote" } : {}),
          },
        });
        if (linkedTrain.planId && linkedTrain.targetNodeId) {
          const plan = state.executionPlans[linkedTrain.planId];
          const targetNode = findPlanNode(state, linkedTrain.planId, linkedTrain.targetNodeId);
          if (
            !plan ||
            plan.status === "cancelled" ||
            plan.status === "completed" ||
            !targetNode ||
            targetNode.status === "cancelled" ||
            targetNode.status === "verified"
          ) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Cannot re-run integration train ${trainId}: plan ${linkedTrain.planId} (status=${plan?.status ?? "missing"}) or node ${linkedTrain.targetNodeId} (status=${targetNode?.status ?? "missing"}) is terminal or cancelled.`,
            );
          }
          const planReopened = resumePlanNode(state, ctx, targetNode, "verifying", events);
          if (planReopened) {
            let workingState = applyEventsToState(state, events);
            workingState = launchReadyPlanNodes(
              workingState,
              ctx,
              command.projectId,
              linkedTrain.planId,
              events,
              outboxEffects,
            );
            return { events, outboxEffects, nextState: workingState };
          }
        }
        break;
      }
      const targetThread = decision.threadId ? state.threads[decision.threadId] : undefined;
      if (!targetThread || targetThread.status === "archived") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Target thread ${decision.threadId ?? "(none)"} is unavailable for repair_exhausted action "${action}".`,
        );
      }
      const planNode = findPlanNode(state, targetThread.planId, targetThread.planNodeId);
      if (
        planNode?.stage === "audit" &&
        (planNode.assignedThreadId !== targetThread.id || auditChangeRequest(state, planNode))
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "Cannot resume a superseded or rejected audit.",
        );
      }
      if (action === "rerun") {
        if (targetThread.planId) {
          const targetPlan = state.executionPlans[targetThread.planId];
          if (
            !targetPlan ||
            targetPlan.status === "cancelled" ||
            targetPlan.status === "completed" ||
            planNode?.status === "cancelled" ||
            planNode?.status === "verified"
          ) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Cannot re-run verification for thread ${targetThread.id}: plan ${targetThread.planId} (status=${targetPlan?.status ?? "missing"}) or node ${planNode?.nodeId ?? "(none)"} (status=${planNode?.status ?? "missing"}) is terminal or cancelled.`,
            );
          }
        }
        const repoSpec = getRepoVerificationSpec(state, targetThread.repoId);
        if (!repoSpec) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Repository ${targetThread.repoId ?? "(none)"} has no configured verification commands.`,
          );
        }
        if (findActiveTurnForThread(state, targetThread.id)) {
          throw new OrchestratorError(
            "THREAD_BUSY",
            `Cannot re-run verification while thread ${targetThread.id} has an active turn.`,
          );
        }
        if (hasInflightVerificationForThread(state, targetThread.id)) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Thread ${targetThread.id} already has an in-flight verification run.`,
          );
        }
        const ext = command as {
          readonly checkpointRef?: string;
          readonly headTreeHash?: string;
        };
        const checkpointRef = ext.checkpointRef ?? targetThread.latestCheckpointRef;
        if (!checkpointRef) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Thread ${targetThread.id} has no checkpoint; capture a manual checkpoint before re-running verification.`,
          );
        }
        if (
          ext.checkpointRef &&
          ext.headTreeHash &&
          ext.checkpointRef !== targetThread.latestCheckpointRef
        ) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: repoSpec.repoId,
            aggregateKind: "thread",
            aggregateId: targetThread.id,
            eventType: "ManualCheckpointCaptured",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              threadId: targetThread.id,
              repoId: repoSpec.repoId,
              checkpointRef: ext.checkpointRef,
              headTreeHash: ext.headTreeHash,
              capturedAt: ctx.now,
            },
          });
        }
        const runId = ctx.nextId();
        const requestedScope: VerificationRequestedScope =
          planNode?.stage === "contract" ? "contract_partial" : "full_adoptable";
        const planVerificationExtras = resolvePlanVerificationPayloadExtras(
          state,
          targetThread,
          planNode,
        );
        const sourceRun = decision.evidence?.verificationRunId
          ? state.verificationRuns[decision.evidence.verificationRunId]
          : undefined;
        const inheritedProof = resolveInheritedProofExtras(planVerificationExtras, sourceRun);
        const run = buildQueuedVerificationRun({
          id: runId,
          projectId: command.projectId,
          repoId: repoSpec.repoId,
          threadId: targetThread.id,
          turnId: null,
          checkpointRef,
          specHash: repoSpec.specHash,
          requestedScope,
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
          repoId: repoSpec.repoId,
          aggregateKind: "verification",
          aggregateId: runId,
          eventType: "VerificationQueued",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { run },
        });
        outboxEffects.push({
          id: ctx.nextId(),
          projectId: command.projectId,
          effectType: "RUN_VERIFICATION",
          idempotencyClass: "at-most-once",
          payload: {
            runId,
            repoId: repoSpec.repoId,
            threadId: targetThread.id,
            turnId: null,
            checkpointRef,
            specHash: repoSpec.specHash,
            requestedScope,
            baseTarget: "local",
            captureManualCheckpoint: !ext.checkpointRef,
            ...planVerificationExtras,
            ...inheritedProof,
          },
        });
        maybeReopenReadyArenaForThread(state, ctx, command.projectId, targetThread.id, events);
        if (planNode && targetThread.planId) {
          const planReopened = resumePlanNode(state, ctx, planNode, "verifying", events);
          if (planReopened) {
            let workingState = applyEventsToState(state, events);
            workingState = launchReadyPlanNodes(
              workingState,
              ctx,
              command.projectId,
              targetThread.planId,
              events,
              outboxEffects,
            );
            return { events, outboxEffects, nextState: workingState };
          }
        }
      } else if (action === "steer" || action === "sync_and_repair") {
        const trimmedNote = command.responseNote?.trim() ?? "";
        if (action === "steer" && trimmedNote.length === 0) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Steering worker ${targetThread.id} requires a non-empty responseNote.`,
          );
        }
        if (action === "sync_and_repair" && command.gitActionCompleted !== true) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `sync_and_repair for decision ${decision.id} requires base merge preparation to succeed first.`,
          );
        }
        assertFolderWriterAvailable(state, targetThread);
        if (findActiveTurnForThread(state, targetThread.id)) {
          throw new OrchestratorError(
            "THREAD_BUSY",
            `Cannot steer thread ${targetThread.id} while an active turn is running.`,
          );
        }
        invalidatePendingVerificationApprovals(
          state,
          ctx,
          targetThread.id,
          "decision_steer_started",
          events,
        );
        invalidateAffectedIntegrationTrainsForThread(
          state,
          ctx,
          targetThread.id,
          "decision_steer_started",
          events,
        );
        const promptText =
          trimmedNote.length > 0
            ? trimmedNote
            : "Merge base branch changes, resolve any conflict markers cleanly, and call finish when ready.";
        const turnId = ctx.nextId();
        const msgId = ctx.nextId();
        const ordinal = getNextOrdinal(state, targetThread.id);
        const turn: Turn = {
          id: turnId,
          threadId: targetThread.id,
          engineSessionId: null,
          triggerKind: "user",
          trustLevel: resolveThreadTrustLevel(state, targetThread.id),
          status: "requested",
          ordinal: getNextTurnOrdinal(state, targetThread.id),
          preambleBlobSha256: null,
          startCheckpointRef: null,
          endCheckpointRef: null,
          errorKind: null,
          errorDetail: null,
          ...executionRouteOf(targetThread),
          startedAt: ctx.now,
          endedAt: null,
        };
        const userMessage: MessageItem = {
          kind: "message",
          id: msgId,
          threadId: targetThread.id,
          turnId,
          role: "user",
          status: "complete",
          text: promptText,
          ordinal,
          createdAt: ctx.now,
        };
        events.push(
          {
            eventId: ctx.nextId(),
            projectId: command.projectId,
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
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "turn",
            aggregateId: turnId,
            eventType: "MessageStarted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { item: userMessage, ordinal },
          },
          makeThreadStatusEvent(ctx, command.projectId, targetThread.id, "running"),
        );
        maybeReopenReadyArenaForThread(state, ctx, command.projectId, targetThread.id, events);
        outboxEffects.push({
          id: ctx.nextId(),
          projectId: command.projectId,
          effectType: "START_TURN",
          idempotencyClass: "at-most-once",
          payload: {
            threadId: targetThread.id,
            turnId,
            userMessageId: msgId,
            text: promptText,
          },
        });
        if (planNode && targetThread.planId) {
          if (action === "steer") resetReviewBudget(state, ctx, planNode, decision, events);
          const planReopened = resumePlanNode(
            applyEventsToState(state, events),
            ctx,
            planNode,
            "running",
            events,
          );
          if (planReopened) {
            let workingState = applyEventsToState(state, events);
            workingState = launchReadyPlanNodes(
              workingState,
              ctx,
              command.projectId,
              targetThread.planId,
              events,
              outboxEffects,
            );
            return { events, outboxEffects, nextState: workingState };
          }
        }
      } else if (action === "escalate") {
        const coord = findPrimaryCoordinatorThread(state, command.projectId);
        if (!coord) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `No Coordinator thread available in project ${command.projectId} to escalate decision ${decision.id}.`,
          );
        }
        const supersededItemIds = findCoalescableInboxIds(
          state,
          coord.id,
          "worker_failed",
          targetThread.id,
        );
        const supersededSet = new Set(supersededItemIds);
        const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
        const noteSuffix = command.responseNote?.trim()
          ? ` — Human note: ${command.responseNote.trim()}`
          : "";
        const inboxItem: CoordinatorInboxItem = {
          id: ctx.nextId(),
          projectId: command.projectId,
          threadId: coord.id,
          kind: "worker_failed",
          refId: targetThread.id,
          refRev: targetThread.revision,
          wakes: true,
          trustLevel: resolveThreadTrustLevel(state, targetThread.id),
          status: "pending",
          deliveredTurnId: null,
          createdSeq: 0,
          summary: `[escalated] ${targetThread.title}: ${decision.question}${noteSuffix}`,
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "thread",
          aggregateId: coord.id,
          eventType: "InboxItemEnqueued",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { item: inboxItem, supersededItemIds, pendingCount },
        });
      } else {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Unsupported repair_exhausted action "${action}" on decision ${decision.id}.`,
        );
      }
      break;
    }

    case "question": {
      if (decision.reason === "untrusted_briefing" || decision.reason === "untrusted_triage") {
        if (command.optionId === "act") {
          const coord = findPrimaryCoordinatorThread(state, command.projectId);
          if (!coord) throw new OrchestratorError("NOT_FOUND", "Coordinator missing");
          const refs = decision.evidence?.sources?.map(({ subscriptionId, sourceKind, refId }) => ({
            subscriptionId: isChatId(subscriptionId) ? subscriptionId : null,
            sourceKind,
            refId,
          }));
          const item: CoordinatorInboxItem = {
            id: ctx.nextId(),
            projectId: command.projectId,
            threadId: coord.id,
            kind: "user_message",
            refId: decision.id,
            refRev: 1,
            wakes: true,
            trustLevel: "trusted",
            status: "pending",
            deliveredTurnId: null,
            createdSeq: 0,
            summary: JSON.stringify({
              decisionId: decision.id,
              refs,
              responseNote: command.responseNote,
            }),
          };
          events.push({
            eventId: ctx.nextId(),
            aggregateKind: "thread",
            aggregateId: coord.id,
            eventType: "InboxItemEnqueued",
            eventVersion: 1,
            commandId: ctx.commandId,
            projectId: command.projectId,
            repoId: null,
            createdAt: ctx.now,
            payload: {
              item,
              supersededItemIds: [],
              pendingCount: countPendingInboxForThread(state, coord.id) + 1,
            },
          });
        }
        break;
      }
      if (decision.reason === "goal_proposal" || decision.reason === "subscription_proposal") {
        if (command.optionId === "approve") {
          const change = decision.evidence?.proposedChange;
          if (
            !change ||
            change.projectId !== command.projectId ||
            !(
              [
                "CreateSubscription",
                "UpdateSubscription",
                "DeleteSubscription",
                "UpdateGoalDocument",
              ] as string[]
            ).includes(change.type)
          )
            throw new OrchestratorError("INVALID_STATE", "Invalid proposal");
          if (change.type === "UpdateSubscription" || change.type === "DeleteSubscription") {
            const current = state.subscriptions[change.subscriptionId];
            if (
              !current ||
              subscriptionSnapshot(current) !== decision.evidence?.expectedSubscription
            )
              throw new OrchestratorError(
                "VERSION_CONFLICT",
                "Subscription changed. Request a new proposal.",
              );
          }
          const approved = decideCommand(state, change, ctx);
          events.push(...approved.events);
          outboxEffects.push(...approved.outboxEffects);
        }
        break;
      }
      if (command.recordToDecisionsDoc === true && decision.projectId !== null) {
        const shared = getSharedContext(state, decision.projectId);
        const overallVersion = shared.overallVersion + 1;
        const docVersion = (shared.docs.decisions?.version ?? 0) + 1;
        const entryBody = command.responseNote?.trim()
          ? `${chosenOption.label}\n\n${command.responseNote.trim()}`
          : chosenOption.label;
        const entry: SharedContextEntry = {
          id: ctx.nextId(),
          projectId: decision.projectId,
          docName: "decisions",
          authorRole: "user",
          sourceThreadId: decision.threadId,
          title: decision.question,
          body: entryBody,
          versionAdded: overallVersion,
          createdAt: ctx.now,
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "context",
          aggregateId: entry.id,
          eventType: "SharedContextEntryAppended",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { entry, docVersion, overallVersion },
        });
      }
      const isDismiss = chosenOption.action === "dismiss" || command.optionId === "dismiss";
      const isMarkDone = chosenOption.action === "mark_done" || command.optionId === "mark_done";
      if (isMarkDone) {
        const targetId = decision.threadId;
        const target = targetId ? state.threads[targetId] : undefined;
        if (target && target.role === "worker" && target.status !== "archived") {
          const summary =
            command.responseNote?.trim() || target.finishSummary || "Marked completed by user";
          const activeTurn = findActiveTurnForThread(state, target.id);
          const latestTurn = findLatestTurnForThread(state, target.id);
          const postDec = applyEventsToState(state, events);
          const subRes = decide(
            postDec,
            {
              type: "RecordWorkerFinished",
              projectId: command.projectId,
              workerThreadId: target.id,
              turnId: activeTurn ? activeTurn.id : null,
              status: "done",
              summary,
              nextSteps: null,
            },
            ctx,
          );
          events.push(...subRes.events);
          outboxEffects.push(...subRes.outboxEffects);
          let nextState = subRes.nextState;

          // When VerificationSpec defers task update & Coordinator notification and no turn is active,
          // queue verification immediately so completion proceeds through the verification gate.
          const repoSpec = getRepoVerificationSpec(nextState, target.repoId);
          const updatedTarget = nextState.threads[target.id];
          if (
            repoSpec !== undefined &&
            updatedTarget &&
            !updatedTarget.readOnly &&
            !activeTurn &&
            !hasInflightVerificationForThread(nextState, target.id)
          ) {
            const checkpointRef =
              updatedTarget.latestCheckpointRef ?? latestTurn?.endCheckpointRef ?? null;
            const planNode =
              updatedTarget.planId && updatedTarget.planNodeId
                ? findPlanNode(nextState, updatedTarget.planId, updatedTarget.planNodeId)
                : undefined;
            const requestedScope: VerificationRequestedScope =
              planNode?.stage === "contract" ? "contract_partial" : "full_adoptable";
            const planVerificationExtras = resolvePlanVerificationPayloadExtras(
              nextState,
              updatedTarget,
              planNode,
            );
            const runId = ctx.nextId();
            const run = buildQueuedVerificationRun({
              id: runId,
              projectId: command.projectId,
              repoId: repoSpec.repoId,
              threadId: updatedTarget.id,
              turnId: latestTurn?.id ?? null,
              checkpointRef: checkpointRef ?? `refs/anyprojects/manual/${updatedTarget.id}`,
              specHash: repoSpec.specHash,
              requestedScope,
              baseTarget: "local",
              ...(planVerificationExtras.proofMode !== undefined
                ? { proofMode: planVerificationExtras.proofMode }
                : {}),
              ...(planVerificationExtras.reproCommandIds !== undefined
                ? { reproCommandIds: planVerificationExtras.reproCommandIds }
                : {}),
              startedAt: ctx.now,
            });
            const verifyEvents: DomainEvent[] = [
              {
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: repoSpec.repoId,
                aggregateKind: "verification",
                aggregateId: runId,
                eventType: "VerificationQueued",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: { run },
              },
            ];
            events.push(...verifyEvents);
            outboxEffects.push({
              id: ctx.nextId(),
              projectId: command.projectId,
              effectType: "RUN_VERIFICATION",
              idempotencyClass: "at-most-once",
              payload: {
                runId,
                repoId: repoSpec.repoId,
                threadId: updatedTarget.id,
                turnId: latestTurn?.id ?? null,
                checkpointRef: run.checkpointRef,
                specHash: repoSpec.specHash,
                requestedScope,
                baseTarget: "local",
                ...(checkpointRef === null ? { captureManualCheckpoint: true } : {}),
                ...planVerificationExtras,
              },
            });
            nextState = applyEventsToState(nextState, verifyEvents);
          }

          return { events, outboxEffects, nextState };
        }
        return finalizeDecision(state, events, outboxEffects);
      }
      if (
        decision.reason === "needs_input" &&
        (chosenOption.action === "reply" || command.optionId === "reply") &&
        !command.responseNote?.trim()
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "Response note is required when replying to a worker question",
        );
      }
      const isApplyRouting =
        decision.reason === "routing_recommendation" && isApplyRoutingOption(chosenOption);
      if (isApplyRouting && decision.projectId !== null) {
        const targetOverride = extractRoutingRecommendationOverride(decision, chosenOption);
        if (!targetOverride) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Unable to extract routing override target from routing_recommendation decision ${decision.id}.`,
          );
        }
        const hostProject = state.projects[decision.projectId];
        // 通常は固定した時点で推薦を無効にする。それより前から残る推薦もここで止める。
        if (hostProject && resolveSlotPin(targetOverride.slot, hostProject)?.source === "user") {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Slot ${targetOverride.slot} is pinned by the user; dismiss this recommendation or change the pin in Project Settings.`,
          );
        }
        // 世代が変わった時点で推薦を無効にする。それより前から残る推薦もここで止める。
        if (
          hostProject &&
          isStaleRoutingRecommendation(
            decision,
            targetOverride,
            hostProject.id,
            Object.values(state.routingOutcomes),
          )
        ) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `The model behind this ${targetOverride.slot} recommendation has changed; dismiss it and wait for a new recommendation.`,
          );
        }
        if (hostProject) {
          const postDec = applyEventsToState(state, events);
          const subRes = decide(
            postDec,
            {
              type: "UpdateProjectSettings",
              projectId: hostProject.id,
              slotRouteOverrides:
                slotRouteOverridesFromProfiles(
                  { [targetOverride.slot]: targetOverride.profileId },
                  "recommendation",
                  ctx.now,
                ) ?? {},
            },
            ctx,
          );
          events.push(...subRes.events);
          outboxEffects.push(...subRes.outboxEffects);
          return { events, outboxEffects, nextState: subRes.nextState };
        }
      }
      if (decision.reason === ROUTING_UPDATE_PROPOSAL_DECISION_REASON) {
        if (isDismiss) return finalizeDecision(state, events, outboxEffects);
        const parsed = parseRoutingUpdatePatch(decision.evidence?.routingPatch);
        if (!parsed.ok || decision.projectId === null) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Decision ${decision.id} has no valid routing patch${parsed.ok ? "" : `: ${parsed.error}`}`,
          );
        }
        const hostProject = state.projects[decision.projectId];
        if (!hostProject) {
          throw new OrchestratorError("NOT_FOUND", `Project ${decision.projectId} not found`);
        }
        const applied = decide(
          applyEventsToState(state, events),
          {
            type: "UpdateProjectSettings",
            projectId: decision.projectId,
            slotRouteOverrides: routingUpdateToOverridesPatch(parsed.value, hostProject),
          },
          ctx,
        );
        return {
          events: [...events, ...applied.events],
          outboxEffects: [...outboxEffects, ...applied.outboxEffects],
          nextState: applied.nextState,
        };
      }
      if (!isDismiss) {
        const resolutionText = buildDecisionAnswerPromptText({
          decision,
          chosenOptionId: command.optionId,
          responseNote: command.responseNote ?? null,
          recordedToDecisionsDoc: command.recordToDecisionsDoc === true,
        });
        let workingState = applyEventsToState(state, events);
        const restoredPlanIds = new Set<string>();
        const restoredNodeKeys = new Set<string>();
        for (const tid of decision.blockingScope.blockedThreadIds) {
          const target = workingState.threads[tid];
          if (
            !target ||
            target.projectId !== command.projectId ||
            target.status === "archived" ||
            findActiveTurnForThread(workingState, tid)
          ) {
            continue;
          }
          assertFolderWriterAvailable(workingState, target);
          const turnId = ctx.nextId();
          const msgId = ctx.nextId();
          const ordinal = getNextOrdinal(workingState, tid);
          const turn: Turn = {
            id: turnId,
            threadId: tid,
            engineSessionId: null,
            triggerKind: "user",
            trustLevel: resolveThreadTrustLevel(workingState, tid),
            status: "requested",
            ordinal: getNextTurnOrdinal(workingState, tid),
            preambleBlobSha256: null,
            startCheckpointRef: null,
            endCheckpointRef: null,
            errorKind: null,
            errorDetail: null,
            ...executionRouteOf(target),
            startedAt: ctx.now,
            endedAt: null,
          };
          const userMessage: MessageItem = {
            kind: "message",
            id: msgId,
            threadId: tid,
            turnId,
            role: "user",
            status: "complete",
            text: resolutionText,
            ordinal,
            createdAt: ctx.now,
          };
          const turnEvents: DomainEvent[] = [
            {
              eventId: ctx.nextId(),
              projectId: command.projectId,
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
              projectId: command.projectId,
              repoId: null,
              aggregateKind: "turn",
              aggregateId: turnId,
              eventType: "MessageStarted",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: { item: userMessage, ordinal },
            },
            makeThreadStatusEvent(ctx, command.projectId, tid, "running"),
          ];
          const targetNode = findPlanNode(workingState, target.planId, target.planNodeId);
          if (
            targetNode &&
            target.planId &&
            targetNode.assignedThreadId === tid &&
            (targetNode.status === "blocked" ||
              workingState.executionPlans[target.planId]?.status === "blocked")
          ) {
            restoredPlanIds.add(target.planId);
            restoredNodeKeys.add(`${target.planId}:${targetNode.nodeId}`);
            resumePlanNode(workingState, ctx, targetNode, "running", turnEvents);
          }
          maybeReopenReadyArenaForThread(workingState, ctx, command.projectId, tid, turnEvents);
          events.push(...turnEvents);
          workingState = applyEventsToState(workingState, turnEvents);
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "START_TURN",
            idempotencyClass: "at-most-once",
            payload: {
              threadId: tid,
              turnId,
              userMessageId: msgId,
              text: resolutionText,
            },
          });
        }
        if (decision.blockingScope.blockedNodeIds.length > 0) {
          const blockedNodeIdSet = new Set(decision.blockingScope.blockedNodeIds);
          const scopedPlanIds = new Set<string>();
          const scopedNodeKeys = new Set<string>();
          for (const tid of decision.blockingScope.blockedThreadIds) {
            const blockedThread = workingState.threads[tid];
            if (blockedThread?.planId) {
              scopedPlanIds.add(blockedThread.planId);
              if (blockedThread.planNodeId && blockedNodeIdSet.has(blockedThread.planNodeId)) {
                scopedNodeKeys.add(`${blockedThread.planId}:${blockedThread.planNodeId}`);
              }
            }
          }
          if (decision.threadId) {
            const ownerThread = workingState.threads[decision.threadId];
            if (ownerThread?.planId) {
              scopedPlanIds.add(ownerThread.planId);
            }
          }
          if (workingState.executionPlans[decision.sourceRefId]) {
            scopedPlanIds.add(decision.sourceRefId);
          }
          for (const [planId, planNodes] of Object.entries(workingState.executionPlanNodes)) {
            const plan = workingState.executionPlans[planId];
            if (!plan || plan.projectId !== command.projectId) {
              continue;
            }
            if (scopedPlanIds.size > 0 && !scopedPlanIds.has(planId)) {
              continue;
            }
            for (const pNode of planNodes) {
              const key = `${planId}:${pNode.nodeId}`;
              const matchesTarget =
                scopedNodeKeys.size > 0
                  ? scopedNodeKeys.has(key)
                  : blockedNodeIdSet.has(pNode.nodeId);
              if (matchesTarget && pNode.status === "blocked" && !restoredNodeKeys.has(key)) {
                restoredPlanIds.add(planId);
                restoredNodeKeys.add(key);
                const restoreEvents: DomainEvent[] = [];
                resumePlanNode(workingState, ctx, pNode, "running", restoreEvents);
                events.push(...restoreEvents);
                workingState = applyEventsToState(workingState, restoreEvents);
              }
            }
          }
        }
        for (const restoredPlanId of restoredPlanIds) {
          workingState = launchReadyPlanNodes(
            workingState,
            ctx,
            command.projectId,
            restoredPlanId,
            events,
            outboxEffects,
          );
        }
        return { events, outboxEffects, nextState: workingState };
      }
      break;
    }

    case "failover": {
      const suggestion = state.failoverSuggestions[decision.sourceRefId];
      if (suggestion && suggestion.status === "pending") {
        const postDec = applyEventsToState(state, events);
        const subRes = decide(
          postDec,
          chosenOption.action === "dismiss" || command.optionId === "dismiss"
            ? {
                type: "DismissFailover",
                projectId: command.projectId,
                suggestionId: suggestion.id,
              }
            : {
                type: "AcceptFailover",
                projectId: command.projectId,
                suggestionId: suggestion.id,
              },
          ctx,
        );
        events.push(...subRes.events);
        outboxEffects.push(...subRes.outboxEffects);
        return { events, outboxEffects, nextState: subRes.nextState };
      }
      break;
    }

    case "context_proposal": {
      const shared = getSharedContext(state, command.projectId);
      const proposal = shared.proposals.find((p) => p.id === decision.sourceRefId);
      if (proposal && proposal.status === "pending") {
        const postDec = applyEventsToState(state, events);
        const subRes = decide(
          postDec,
          {
            type: "ReviewContextProposal",
            projectId: command.projectId,
            proposalId: proposal.id,
            decision:
              chosenOption.action === "accept" || command.optionId === "accept"
                ? "accept"
                : "reject",
            reviewerRole: "user",
          },
          ctx,
        );
        events.push(...subRes.events);
        outboxEffects.push(...subRes.outboxEffects);
        return { events, outboxEffects, nextState: subRes.nextState };
      }
      break;
    }

    case "adopt": {
      const targetThread = decision.threadId ? state.threads[decision.threadId] : undefined;
      const arena =
        state.arenas[decision.sourceRefId] ??
        (targetThread?.arenaGroupId && isUnsettledArenaParticipant(state, targetThread)
          ? state.arenas[targetThread.arenaGroupId]
          : undefined);
      if (arena) {
        if (action === "discard") {
          if (arena.status !== "ready") {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Arena ${arena.id} is not ready to discard (status="${arena.status}").`,
            );
          }
          const postDec = applyEventsToState(state, events);
          const subRes = decide(
            postDec,
            { type: "DiscardArena", projectId: command.projectId, arenaGroupId: arena.id },
            ctx,
          );
          events.push(...subRes.events);
          outboxEffects.push(...subRes.outboxEffects);
          return { events, outboxEffects, nextState: subRes.nextState };
        }
        if (command.optionId.startsWith("adopt:") || action === "adopt") {
          if (command.gitActionCompleted !== true) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Arena adopt decision ${decision.id} must execute through the verified Arena adoption handler (Git action not completed).`,
            );
          }
          if (arena.status !== "ready") {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Arena ${arena.id} is not ready to adopt (status="${arena.status}").`,
            );
          }
          const winnerThreadId = command.optionId.startsWith("adopt:")
            ? command.optionId.slice("adopt:".length)
            : (decision.threadId ?? "");
          const postDec = applyEventsToState(state, events);
          const subRes = decide(
            postDec,
            {
              type: "AdoptArenaWinner",
              projectId: command.projectId,
              arenaGroupId: arena.id,
              winnerThreadId,
            },
            ctx,
          );
          events.push(...subRes.events);
          outboxEffects.push(...subRes.outboxEffects);
          return { events, outboxEffects, nextState: subRes.nextState };
        }
        throw new OrchestratorError(
          "INVALID_STATE",
          `Unsupported arena adopt action "${action}" on decision ${decision.id}.`,
        );
      }

      const trainAdoptTarget = state.integrationTrains[decision.sourceRefId];
      if (trainAdoptTarget) {
        if (action === "discard") {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: trainAdoptTarget.repoId,
            aggregateKind: "verification",
            aggregateId: trainAdoptTarget.id,
            eventType: "IntegrationTrainUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              train: {
                ...trainAdoptTarget,
                status: "cancelled",
                updatedAt: ctx.now,
              },
            },
          });
          break;
        }
        if (
          action === "merge" ||
          action === "merge_local" ||
          action === "pr" ||
          action === "create_pr"
        ) {
          if (command.gitActionCompleted !== true) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `IntegrationTrain adopt decision ${decision.id} cannot resolve as "${action}" before verified Git adoption completes.`,
            );
          }
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: trainAdoptTarget.repoId,
            aggregateKind: "verification",
            aggregateId: trainAdoptTarget.id,
            eventType: "IntegrationTrainUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              train: {
                ...trainAdoptTarget,
                status: "adopted",
                updatedAt: ctx.now,
              },
            },
          });
          break;
        }
      }

      const crossRepoPlanTarget = state.executionPlans[decision.sourceRefId];
      if (crossRepoPlanTarget && decision.reason === "cross_repo_plan_verified") {
        if (action === "discard") {
          break;
        }
        if (
          action === "merge" ||
          action === "merge_local" ||
          action === "pr" ||
          action === "create_pr" ||
          action === "create_linked_prs"
        ) {
          if (command.gitActionCompleted !== true) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Cross-repo adopt decision ${decision.id} cannot resolve as "${action}" before verified Git adoption completes.`,
            );
          }
          const planNodes = state.executionPlanNodes[crossRepoPlanTarget.id] ?? [];
          const adoptedThreadIds = planNodes
            .filter((n) => n.status !== "cancelled" && n.stage !== "audit" && n.assignedThreadId)
            .map((n) => n.assignedThreadId as string);
          if (action === "merge" || action === "merge_local") {
            emitThreadsAndTasksMerged(state, ctx, command.projectId, adoptedThreadIds, events);
          }
          emitAdoptedRoutingOutcomes(state, ctx, command.projectId, adoptedThreadIds, events);
          break;
        }
      }

      if (!decision.threadId || !targetThread) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Adopt decision ${decision.id} is missing target thread.`,
        );
      }
      if (action === "merge" || action === "merge_local") {
        if (command.gitActionCompleted !== true) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Adopt decision ${decision.id} cannot resolve as "${action}" before the verified Git merge completes.`,
          );
        }
        if (targetThread.status !== "archived" && targetThread.status !== "completed") {
          events.push(makeThreadStatusEvent(ctx, command.projectId, targetThread.id, "completed"));
        }
        const task = findAssignedTask(state, command.projectId, decision.threadId);
        if (task && task.status !== "merged" && task.status !== "cancelled") {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "task",
            aggregateId: task.id,
            eventType: "TaskUpserted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              task: { ...task, status: "merged", updatedAt: ctx.now },
            },
          });
        }
        emitAdoptedRoutingOutcomes(state, ctx, command.projectId, [targetThread.id], events);
      } else if (action === "pr" || action === "create_pr") {
        if (command.gitActionCompleted !== true) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Adopt decision ${decision.id} cannot resolve as "${action}" before the verified PR push completes.`,
          );
        }
      } else if (action === "steer") {
        const promptText = command.responseNote?.trim() ?? "";
        if (promptText.length === 0) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Steering worker ${targetThread.id} requires a non-empty responseNote.`,
          );
        }
        if (targetThread.status === "archived") {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Cannot steer archived thread ${targetThread.id}.`,
          );
        }
        assertFolderWriterAvailable(state, targetThread);
        if (findActiveTurnForThread(state, targetThread.id)) {
          throw new OrchestratorError(
            "THREAD_BUSY",
            `Cannot steer thread ${targetThread.id} while an active turn is running.`,
          );
        }
        invalidatePendingVerificationApprovals(
          state,
          ctx,
          targetThread.id,
          "decision_steer_started",
          events,
        );
        invalidateAffectedIntegrationTrainsForThread(
          state,
          ctx,
          targetThread.id,
          "decision_steer_started",
          events,
        );
        const turnId = ctx.nextId();
        const msgId = ctx.nextId();
        const ordinal = getNextOrdinal(state, targetThread.id);
        const turn: Turn = {
          id: turnId,
          threadId: targetThread.id,
          engineSessionId: null,
          triggerKind: "user",
          trustLevel: resolveThreadTrustLevel(state, targetThread.id),
          status: "requested",
          ordinal: getNextTurnOrdinal(state, targetThread.id),
          preambleBlobSha256: null,
          startCheckpointRef: null,
          endCheckpointRef: null,
          errorKind: null,
          errorDetail: null,
          ...executionRouteOf(targetThread),
          startedAt: ctx.now,
          endedAt: null,
        };
        const userMessage: MessageItem = {
          kind: "message",
          id: msgId,
          threadId: targetThread.id,
          turnId,
          role: "user",
          status: "complete",
          text: promptText,
          ordinal,
          createdAt: ctx.now,
        };
        events.push(
          {
            eventId: ctx.nextId(),
            projectId: command.projectId,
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
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "turn",
            aggregateId: turnId,
            eventType: "MessageStarted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { item: userMessage, ordinal },
          },
          makeThreadStatusEvent(ctx, command.projectId, targetThread.id, "running"),
        );
        const steerPlanNode = findPlanNode(state, targetThread.planId, targetThread.planNodeId);
        if (
          steerPlanNode?.assignedThreadId === targetThread.id &&
          isAuditFixTarget(state, steerPlanNode)
        ) {
          resumePlanNode(state, ctx, steerPlanNode, "running", events);
        } else if (
          steerPlanNode &&
          targetThread.planId &&
          state.executionPlans[targetThread.planId]?.status === "completed"
        ) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: steerPlanNode.repoId,
            aggregateKind: "plan",
            aggregateId: targetThread.planId,
            eventType: "ExecutionPlanNodeUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              planId: targetThread.planId,
              node: steerPlanNode,
              planStatus: "running",
            },
          });
        }
        maybeReopenReadyArenaForThread(state, ctx, command.projectId, targetThread.id, events);
        outboxEffects.push({
          id: ctx.nextId(),
          projectId: command.projectId,
          effectType: "START_TURN",
          idempotencyClass: "at-most-once",
          payload: {
            threadId: targetThread.id,
            turnId,
            userMessageId: msgId,
            text: promptText,
          },
        });
      } else if (action === "discard") {
        const task = findAssignedTask(state, command.projectId, decision.threadId);
        if (task && task.status !== "merged" && task.status !== "cancelled") {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "task",
            aggregateId: task.id,
            eventType: "TaskUpserted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              task: { ...task, status: "cancelled", updatedAt: ctx.now },
            },
          });
        }
      } else {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Unsupported adopt action "${action}" on decision ${decision.id}.`,
        );
      }
      break;
    }

    case "plan_approval": {
      const plan = state.executionPlans[decision.sourceRefId];
      if (!plan || plan.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `ExecutionPlan ${decision.sourceRefId} not found in project ${command.projectId}`,
        );
      }
      const planNodes = state.executionPlanNodes[plan.id] ?? [];
      const pendingPatch = decision.evidence?.planPatch ?? null;
      const isApprove = chosenOption.action === "approve" || command.optionId === "approve";
      if (isApprove) {
        let effectivePlan = plan;
        let effectiveNodes: readonly ExecutionPlanNode[] = planNodes;
        if (pendingPatch) {
          if (plan.revision !== pendingPatch.baseRevision) {
            throw new OrchestratorError(
              "VERSION_CONFLICT",
              `Plan revision changed since patch proposal on ${plan.id}: expected ${pendingPatch.baseRevision}, current is ${plan.revision}`,
            );
          }
          const patchApplied = buildValidatedPlanPatchResult({
            state,
            projectId: command.projectId,
            plan,
            existingNodes: planNodes,
            addNodes: pendingPatch.addNodes.map((n) => ({
              nodeId: n.nodeId,
              stage: n.stage,
              title: n.title,
              prompt: n.prompt,
              ...(n.repoId !== undefined && n.repoId !== null ? { repoId: n.repoId } : {}),
              ...(n.dependsOn !== undefined ? { dependsOn: n.dependsOn } : {}),
              ...(n.scopeHints !== undefined ? { scopeHints: n.scopeHints } : {}),
              ...(n.lockUpstreamTests !== undefined
                ? { lockUpstreamTests: n.lockUpstreamTests }
                : {}),
              ...(n.requestedSlot !== undefined ? { requestedSlot: n.requestedSlot } : {}),
              ...(n.review !== undefined ? { review: n.review } : {}),
              ...(n.proofMode !== undefined ? { proofMode: n.proofMode } : {}),
              ...(n.reproCommandIds !== undefined ? { reproCommandIds: n.reproCommandIds } : {}),
            })),
            cancelNodeIds: pendingPatch.cancelNodeIds,
          });
          effectivePlan = {
            ...plan,
            revision: plan.revision + 1,
            permissionEnvelope: {
              ...plan.permissionEnvelope,
              allowedRepoIds: patchApplied.updatedAllowedRepoIds,
              allowedVerificationSpecHashes: patchApplied.updatedSpecHashes,
            },
            updatedAt: ctx.now,
          };
          effectiveNodes = patchApplied.mergedNodes;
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
              plan: effectivePlan,
              nodes: [...patchApplied.mergedNodes],
              reason: pendingPatch.reason,
            },
          });
        }
        const mergedEnvelope: PermissionEnvelope = {
          ...effectivePlan.permissionEnvelope,
          extraAllowedCommands: mergeExtraAllowedCommands(
            effectivePlan.permissionEnvelope.extraAllowedCommands,
            command.extraAllowedCommands,
          ),
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "plan",
          aggregateId: effectivePlan.id,
          eventType: "ExecutionPlanApproved",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: effectivePlan.id,
            revision: effectivePlan.revision,
            permissionEnvelope: mergedEnvelope,
            approvedAt: ctx.now,
          },
        });
        if (pendingPatch) {
          const cancelIdSet = new Set(
            pendingPatch.cancelNodeIds.map((id) => id.trim()).filter((id) => id.length > 0),
          );
          if (cancelIdSet.size > 0) {
            for (const node of planNodes) {
              if (!cancelIdSet.has(node.nodeId) || !node.assignedThreadId) {
                continue;
              }
              for (const kind of ["question", "repair_exhausted", "permission", "adopt"] as const) {
                for (const staleDec of findPendingDecisionsByThreadAndKind(
                  state,
                  node.assignedThreadId,
                  kind,
                )) {
                  if (staleDec.id !== decision.id) {
                    emitInvalidateDecision(
                      ctx,
                      staleDec,
                      "superseded",
                      "plan_node_cancelled",
                      events,
                    );
                  }
                }
              }
            }
            for (const train of Object.values(state.integrationTrains)) {
              if (
                train.projectId !== command.projectId ||
                train.planId !== effectivePlan.id ||
                !train.targetNodeId ||
                !cancelIdSet.has(train.targetNodeId)
              ) {
                continue;
              }
              for (const kind of ["repair_exhausted", "permission", "adopt"] as const) {
                const staleTrainDec = findPendingDecisionBySourceRef(state, kind, train.id);
                if (staleTrainDec && staleTrainDec.id !== decision.id) {
                  emitInvalidateDecision(
                    ctx,
                    staleTrainDec,
                    "superseded",
                    "plan_node_cancelled",
                    events,
                  );
                }
              }
            }
          }
          if (pendingPatch.addNodes.length > 0 || !isMultiRepoExecutionPlan(effectiveNodes)) {
            const prevCrossAdopt = findPendingDecisionBySourceRef(state, "adopt", effectivePlan.id);
            if (prevCrossAdopt && prevCrossAdopt.reason === "cross_repo_plan_verified") {
              emitInvalidateDecision(ctx, prevCrossAdopt, "superseded", "plan_patched", events);
            }
          }
        }
        const approvedState = applyEventsToState(state, events);
        let workingState = launchReadyPlanNodes(
          approvedState,
          ctx,
          command.projectId,
          effectivePlan.id,
          events,
          outboxEffects,
        );
        if (pendingPatch) {
          const workingNodes = workingState.executionPlanNodes[effectivePlan.id] ?? [];
          if (!isAutoIntegrationPlan(workingNodes) && !isMultiRepoExecutionPlan(workingNodes)) {
            const adoptEvents: DomainEvent[] = [];
            for (const node of workingNodes) {
              if (
                node.status !== "verified" ||
                node.stage !== "implement" ||
                !node.assignedThreadId ||
                hasDownstreamAuditNode(workingState, effectivePlan.id, node.nodeId)
              ) {
                continue;
              }
              const thread = workingState.threads[node.assignedThreadId];
              if (!thread || isUnsettledArenaParticipant(workingState, thread)) {
                continue;
              }
              const verifiedRun = findLatestPassedVerificationRunForThread(
                workingState,
                thread,
                node.verifiedRunId,
                true,
              );
              if (
                !verifiedRun ||
                isThreadAdopted(workingState, command.projectId, thread, verifiedRun) ||
                findPendingDecisionsByThreadAndKind(workingState, thread.id, "adopt").length > 0
              ) {
                continue;
              }
              emitUpsertDecisionEvent(
                ctx,
                buildAdoptDecisionForVerification(
                  workingState,
                  ctx,
                  thread,
                  verifiedRun,
                  resolveThreadTrustLevel(workingState, thread.id, verifiedRun.turnId),
                ),
                adoptEvents,
              );
            }
            if (adoptEvents.length > 0) {
              events.push(...adoptEvents);
              workingState = applyEventsToState(workingState, adoptEvents);
            }
          }
          workingState = maybeFinalizePlan(
            workingState,
            ctx,
            command.projectId,
            effectivePlan.id,
            events,
            outboxEffects,
          );
        }
        return { events, outboxEffects, nextState: workingState };
      }

      // Reject -> for active-plan deferred patches, discard only the patch proposal;
      // for awaiting_approval plans, cancel the unapproved plan & nodes.
      const isDeferredPatchReject =
        pendingPatch !== null ||
        (decision.reason === "plan_patch" && plan.status !== "awaiting_approval");
      if (!isDeferredPatchReject) {
        let setPlanCancelled = false;
        for (const node of planNodes) {
          if (node.status !== "cancelled") {
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: node.repoId,
              aggregateKind: "plan",
              aggregateId: plan.id,
              eventType: "ExecutionPlanNodeUpdated",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                planId: plan.id,
                node: { ...node, status: "cancelled" },
                ...(!setPlanCancelled ? { planStatus: "cancelled" as const } : {}),
              },
            });
            setPlanCancelled = true;
          }
        }
        if (!setPlanCancelled && planNodes[0]) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: planNodes[0].repoId,
            aggregateKind: "plan",
            aggregateId: plan.id,
            eventType: "ExecutionPlanNodeUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              planId: plan.id,
              node: planNodes[0],
              planStatus: "cancelled",
            },
          });
        }
      }
      break;
    }
  }

  return finalizeDecision(state, events, outboxEffects);
}

export function decideEscalateDecision(
  state: OrchestratorState,
  command: Extract<Command, { type: "EscalateDecision" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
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
  const question = command.question.trim();
  if (question.length === 0) {
    throw new OrchestratorError("INVALID_STATE", "EscalateDecision question must be non-empty");
  }
  if (command.options.length === 0) {
    throw new OrchestratorError("INVALID_STATE", "EscalateDecision requires at least one option");
  }
  const optionIds = new Set<string>();
  for (const opt of command.options) {
    if (!opt.id.trim() || !opt.label.trim()) {
      throw new OrchestratorError(
        "INVALID_STATE",
        "Each EscalateDecision option requires non-empty id and label",
      );
    }
    if (optionIds.has(opt.id)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Duplicate option id "${opt.id}" in EscalateDecision`,
      );
    }
    optionIds.add(opt.id);
  }
  if (
    command.recommendedOptionId !== undefined &&
    command.recommendedOptionId !== null &&
    !optionIds.has(command.recommendedOptionId)
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid recommendedOptionId "${command.recommendedOptionId}"`,
    );
  }

  const blockedThreadIds: string[] = [];
  const blockedThreadSet = new Set<string>();
  const derivedNodeIds: string[] = [];
  const derivedNodeSet = new Set<string>();
  let effectiveTrust: TrustLevel = command.trustLevel ?? "trusted";
  if (command.coordinatorThreadId) {
    const coordTurn = findActiveTurnForThread(state, command.coordinatorThreadId);
    if (coordTurn?.trustLevel === "untrusted") {
      effectiveTrust = "untrusted";
    }
  }

  for (const rawTid of command.blockedThreadIds) {
    const tid = rawTid.trim();
    if (tid.length === 0 || blockedThreadSet.has(tid)) {
      continue;
    }
    const t = state.threads[tid];
    if (!t || t.projectId !== command.projectId || t.role !== "worker") {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Worker thread ${tid} not found in project ${command.projectId}`,
      );
    }
    blockedThreadSet.add(tid);
    blockedThreadIds.push(tid);
    if (t.planNodeId && !derivedNodeSet.has(t.planNodeId)) {
      derivedNodeSet.add(t.planNodeId);
      derivedNodeIds.push(t.planNodeId);
    }
    if (resolveThreadTrustLevel(state, tid) === "untrusted") {
      effectiveTrust = "untrusted";
    }
  }

  if (blockedThreadIds.length === 0) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "EscalateDecision requires at least one blockedThreadId",
    );
  }

  const blockedNodeIds =
    command.blockedNodeIds !== undefined
      ? Array.from(new Set(command.blockedNodeIds))
      : derivedNodeIds;

  // Supersede per-worker pending needs_input Decision(kind: "question") records
  for (const dec of Object.values(state.decisions)) {
    if (
      dec.projectId === command.projectId &&
      dec.status === "pending" &&
      dec.kind === "question" &&
      dec.reason === "needs_input" &&
      ((dec.threadId !== null && blockedThreadSet.has(dec.threadId)) ||
        dec.blockingScope.blockedThreadIds.some((tid) => blockedThreadSet.has(tid)))
    ) {
      emitInvalidateDecision(ctx, dec, "superseded", "superseded", events);
    }
  }

  const compressedDecision = buildEscalateQuestionDecision({
    state,
    ctx,
    decisionId: command.decisionId,
    projectId: command.projectId,
    sourceRefId: command.sourceRefId ?? command.coordinatorThreadId ?? command.decisionId,
    question,
    options: command.options,
    recommendedOptionId: command.recommendedOptionId ?? null,
    blockedThreadIds,
    blockedNodeIds,
    ...(command.impactSummary !== undefined ? { impactSummary: command.impactSummary } : {}),
    reason: command.reason ?? "escalated_question",
    trustLevel: effectiveTrust,
  });
  const latest = latestWorkerNotifications(state, command.projectId);
  const blockedInboxItemIds = blockedThreadIds.flatMap((id) => {
    const item = latest.get(id);
    return item && state.threads[id]?.status === "blocked" ? [item.id] : [];
  });
  emitUpsertDecisionEvent(
    ctx,
    blockedInboxItemIds.length
      ? {
          ...compressedDecision,
          evidence: { ...compressedDecision.evidence, blockedInboxItemIds },
        }
      : compressedDecision,
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}
