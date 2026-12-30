import {
  type Command,
  type DomainEvent,
  isHidden,
  type OutboxEffect,
  parseGithubPrWatchRun,
} from "@anyprojects/contracts";
import { OrchestratorError } from "./errors.js";
import { applyEventsToState, finalizeDecision } from "./state-machine/apply-events.js";
import {
  decideArenaAdoption,
  decideDiscardArena,
  decideStartArena,
} from "./state-machine/decide-arenas.js";
import {
  decideCoordinatorRequest,
  decideProposeRoutingUpdateFromMcp,
  decideRecordRoutingRecommendationDecision,
} from "./state-machine/decide-coordinator.js";
import { decideEscalateDecision, decideResolveDecision } from "./state-machine/decide-decisions.js";
import {
  decideAcceptFailover,
  decideDismissFailover,
  decideFlushPendingFailoverHandover,
  decideRecordQuotaFailure,
  decideResetCircuitBreaker,
} from "./state-machine/decide-failover.js";
import {
  decideCancelReminder,
  decideDeliverInboxBatch,
  decideEnqueueInboxItem,
  decideFinishTriage,
  decidePauseAutonomousLoop,
  decideRecordCoordinatorViolation,
  decideRequeueInboxBatch,
  decideResumeAutonomousLoop,
  decideScheduleReminder,
  decideStartTriage,
  decideTriggerDueReminder,
  finishTriage,
} from "./state-machine/decide-inbox.js";
import {
  decideFinalizeIntegrationTrainAdoption,
  decideRecordCrossRepoLinkedPrs,
  decideRecordCrossRepoRepoAdopted,
  decideRecordIntegrationTrain,
  decideRequestIntegrationTrainApproval,
  decideRunIntegrationTrain,
} from "./state-machine/decide-integration.js";
import {
  decideCompleteMessage,
  decideEvictMediaArtifacts,
  decideRecordHtmlArtifact,
  decideRecordMediaArtifacts,
  decideRecordToolCallCompleted,
  decideRecordToolCallStarted,
  decideRecordToolCallUpdated,
  decideResolveReplyModels,
  decideStartMessage,
} from "./state-machine/decide-messages-and-tools.js";
import {
  decideBatchResolvePermissions,
  decideCancelElicitation,
  decideCancelPermission,
  decideCommitElicitationResolution,
  decideExpirePendingPermissions,
  decidePrivilegedCommand,
  decideRecordElicitationDelivered,
  decideRecordElicitationDeliveryFailed,
  decideRequestElicitation,
  decideRequestPermission,
  decideResolvePermission,
} from "./state-machine/decide-permissions.js";
import { decideProposePlanPatch, decideSubmitExecutionPlan } from "./state-machine/decide-plans.js";
import {
  decideArchiveWorkers,
  decideCreateProject,
  decideLibraryChange,
  decideMoveChat,
  decideRepositoryChange,
  decideStartChat,
  decideTrashArchivedWorkers,
  decideTrashPastArenas,
  decideUpdateProjectSettings,
} from "./state-machine/decide-projects.js";
import { decideRecordReviewVerdict } from "./state-machine/decide-reviews.js";
import {
  decideAppendContextEntry,
  decideContextCuration,
  decideProposeContextUpdate,
  decideReplaceContextSection,
  decideReviewContextProposal,
  decideUpdateGoalDocument,
} from "./state-machine/decide-shared-context.js";
import {
  decideCreateSubscription,
  decideDeleteSubscription,
  decideRecordSubscriptionPollState,
  decideRecordSubscriptionTrigger,
  decideUpdateSubscription,
} from "./state-machine/decide-subscriptions.js";
import {
  decideBtwRequested,
  decideCreateThread,
  decideDispatchTurn,
  decideForkThread,
  decideSendPrompt,
  decideStartTurnStreaming,
  decideSwitchEngine,
  decideUpdateThreadPermissionMode,
} from "./state-machine/decide-threads-and-prompts.js";
import {
  decideCancelOrInterruptTurn,
  decideCompleteTurn,
  decideFailTurn,
  decideRecordTurnUsage,
  decideTurnAttention,
} from "./state-machine/decide-turns.js";
import {
  decideInterruptInflightVerifications,
  decideObserveRepositoryBase,
  decideRecordVerificationStarted,
  decideRequestVerificationApproval,
  decideRunVerification,
  decideUpdateRepositoryVerificationSpec,
} from "./state-machine/decide-verification.js";
import { decideRecordVerificationResult } from "./state-machine/decide-verification-result.js";
import {
  decideRecordWorkerCheckpoint,
  decideRecordWorkerFinished,
  decideSpawnWorkerFromMcp,
  decideSteerWorker,
  decideUpdateTaskStatus,
  decideUpsertTask,
} from "./state-machine/decide-workers-and-tasks.js";
import {
  decideRecordWorkspaceVerificationResult,
  decideRequestWorkspaceVerificationApproval,
  decideRunWorkspaceVerification,
} from "./state-machine/decide-workspace-verification.js";
import {
  decideRecordPullRequestCreated,
  decideRecordWorktreeCreated,
  decideRecordWorktreeRemoved,
  decideUpdateConflicts,
} from "./state-machine/decide-worktrees.js";
import {
  launchReadyPlanNodes,
  maybeFinalizePlan,
  takeOverPendingRepair,
} from "./state-machine/plan-execution.js";
import { getStateIndex } from "./state-machine/state-index.js";
import { inboxSubscriptionId } from "./state-machine/subscriptions.js";
import { decideThreadDelivery, settleThreadDelivery } from "./state-machine/thread-delivery.js";
import { finalizeTurnAttention } from "./state-machine/turn-attention.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./state-machine/types.js";
import { workRequestEvents } from "./work-requests.js";

export { OrchestratorError, type OrchestratorErrorCode } from "./errors.js";
export { isWorkerThreadAdopted } from "./state-machine/adoption.js";
export { applyEventToState } from "./state-machine/apply-events.js";
export { parseTriageVerdict } from "./state-machine/decide-inbox.js";
export { assertChatFinished } from "./state-machine/decide-projects.js";
export {
  ALLOWED_TURN_TRANSITIONS,
  buildNormalizedSpawnIntentKey,
  buildSpawnDedupKey,
  canDispatchEngine,
  canTransitionTurn,
  countRunningWorkers,
  createEmptySharedContextState,
  effectiveCircuitState,
  findPrimaryCoordinatorThread,
  folderWriterBusy,
  getEngineCircuitStatus,
  hasActiveWriterOnFolder,
  hasThreadStartedExecution,
  isThreadHistoryPruned,
  type SpawnDedupIntent,
  selectArenaRepository,
  selectGitRepository,
  selectHealthyFallbackEngine,
  selectRepository,
  threadRepository,
} from "./state-machine/state-helpers.js";
export {
  createEmptyOrchestratorState,
  getOrchestratorStateIndex,
  type OrchestratorStateIndex,
} from "./state-machine/state-index.js";
export {
  buildSubscriptionInboxRefId,
  findTurnSubscriptionId,
  getSubscriptionDedupeInboxItemId,
  recordSubscriptionDedupeKey,
  subscriptionConfigsEqual,
  validateSubscriptionConfig,
} from "./state-machine/subscriptions.js";
export { backgroundDelay, hasActiveBackgroundChild } from "./state-machine/turn-attention.js";
export {
  DEFAULT_CIRCUIT_COOLDOWN_MS,
  type DecisionContext,
  type DecisionResult,
  ENGINE_PRIORITY_ORDER,
  MAX_SPAWN_DEDUP_KEYS,
  MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS,
  type OrchestratorState,
  type PendingFailoverHandover,
  type SpawnDedupEntry,
  type SubscriptionDedupeState,
} from "./state-machine/types.js";
export { isTurnActive } from "./turn-status.js";

/** 完了を投影してから同じトランザクションで整理し、他の処理中の通知は保護する。 */
function pruneDeliveredPrWatches(
  result: DecisionResult,
  turnId: string,
  ctx: DecisionContext,
): DecisionResult {
  let state = result.nextState;
  const turn = state.turns[turnId];
  if (turn?.status !== "completed") return result;
  const thread = state.threads[turn.threadId];
  if (thread?.role !== "coordinator") return result;
  const removals: DomainEvent[] = [];
  for (const id of getStateIndex(state).deliveredInboxByTurn.get(turnId) ?? []) {
    const item = state.inboxItems[id];
    if (item?.kind !== "subscription" || item.threadId !== thread.id) continue;
    const subscriptionId = inboxSubscriptionId(item);
    const sub = state.subscriptions[subscriptionId];
    if (!sub || sub.enabled) continue;
    const run = parseGithubPrWatchRun(sub.cursorStateJson);
    if (!run || !item.refId.endsWith(`:one_shot:${run.runId}`)) continue;
    try {
      const removal = decide(
        state,
        {
          type: "DeleteSubscription",
          projectId: thread.projectId,
          subscriptionId,
          onlyStoppedPrWatch: true,
        },
        ctx,
      );
      removals.push(...removal.events);
      state = removal.nextState;
    } catch {
      // 不整合のある監視を残し、ターンの完了と他の監視の整理は確定する。
    }
  }
  return removals.length
    ? { ...result, events: [...result.events, ...removals], nextState: state }
    : result;
}

/**
 * Strictly pure Orchestrator decision function: no I/O, no timers, no SQLite, no Git.
 */
export function decide(
  state: OrchestratorState,
  command: Command,
  ctx: DecisionContext,
): DecisionResult {
  const result = settleThreadDelivery(
    state,
    finalizeTurnAttention(state, decideCommand(state, command, ctx)),
    ctx,
  );
  if (command.type === "SendPrompt" && !result.events.some((e) => e.eventType === "TurnRequested"))
    return result;
  if (!result.events.length) return result;
  switch (command.type) {
    case "CompleteTurn":
      return pruneDeliveredPrWatches(result, command.turnId, ctx);
    case "CompleteMessage":
    case "SendPrompt":
    case "SpawnWorkerFromMcp":
    case "StartArena":
    case "SteerWorker":
    case "SubmitExecutionPlan":
    case "DeliverInboxBatch":
    case "CreateSubscription":
    case "UpdateSubscription": {
      const extra = workRequestEvents(result.nextState, command, ctx);
      return extra.length
        ? {
            ...result,
            events: [...result.events, ...extra],
            nextState: applyEventsToState(result.nextState, extra),
          }
        : result;
    }
    default:
      return result;
  }
}

function decideCommand(
  state: OrchestratorState,
  command: Command,
  ctx: DecisionContext,
): DecisionResult {
  if (
    command.type === "ManageLibraryItem" &&
    "threadId" in command.target &&
    command.target.threadId.startsWith("triage:")
  )
    throw new OrchestratorError("FORBIDDEN", "Internal thread");
  if (
    (command.type === "InterruptTurn" || command.type === "CancelTurn") &&
    command.threadId === `triage:${command.projectId}`
  ) {
    return finishTriage(decideCommand, state, ctx, command.projectId, command.turnId, "", true);
  } else if (command.type === "ManageLibraryItem") return decideLibraryChange(state, command, ctx);
  // 完全削除が予約した Outbox の完了記録は、非表示になった後も受け付ける。
  if (command.type === "RecordWorktreeRemoved")
    return decideRecordWorktreeRemoved(state, command, ctx);
  if (command.type === "TrashArchivedWorkers" || command.type === "TrashPastArenas") {
    const project =
      typeof command.projectId === "string" && Object.hasOwn(state.projects, command.projectId)
        ? state.projects[command.projectId]
        : undefined;
    if (!project || isHidden(project))
      throw new OrchestratorError("NOT_FOUND", "Project not found.");
  }
  if (
    isHidden(state.projects[command.projectId]) ||
    ("arenaGroupId" in command &&
      command.arenaGroupId &&
      isHidden(state.arenas[command.arenaGroupId])) ||
    ("threadId" in command &&
      command.threadId &&
      isHidden(state.threads[command.threadId]) &&
      !(
        command.type === "RecordTurnUsage" && command.threadId === `triage:${command.projectId}`
      )) ||
    ("sourceThreadId" in command &&
      command.sourceThreadId &&
      isHidden(state.threads[command.sourceThreadId]))
  )
    throw new OrchestratorError("INVALID_STATE", "Restore this item before continuing.");

  switch (command.type) {
    case "CloseWorkRequest":
    case "ReopenWorkRequest":
    case "UpdateWorkRequests":
      return finalizeDecision(state, workRequestEvents(state, command, ctx), []);
    case "HoldQueuedThreadPrompt":
    case "ClearQueuedThreadPrompt":
    case "RecordThreadStartup":
      return decideThreadDelivery(state, command, ctx);
    case "StartChat":
      return decideStartChat(state, command, ctx);
    case "MoveChat":
      return decideMoveChat(state, command, ctx);
    case "CreateProject":
      return decideCreateProject(state, command, ctx, decide);
    case "AttachRepository":
    case "DetachRepository":
    case "SetFolderSharedWrite":
    case "SetPrimaryRepository":
      return decideRepositoryChange(state, command, ctx);
    case "CreateThread":
      return decideCreateThread(state, command, ctx);
    case "UpdateThreadPermissionMode":
      return decideUpdateThreadPermissionMode(state, command, ctx);
    case "SwitchEngine":
      return decideSwitchEngine(state, command, ctx);
    case "SendPrompt": {
      const result = decideSendPrompt(state, command, ctx);
      if (
        !result.events.some(
          (e) => e.eventType === "TurnRequested" && e.payload.turn.triggerKind === "user",
        )
      )
        return result;
      const takeover = takeOverPendingRepair(result.nextState, ctx, command.threadId);
      return takeover
        ? {
            ...result,
            events: [...result.events, takeover],
            nextState: applyEventsToState(result.nextState, [takeover]),
          }
        : result;
    }
    case "DispatchTurn":
      return decideDispatchTurn(state, command, ctx);
    case "StartTurnStreaming":
      return decideStartTurnStreaming(state, command, ctx);
    case "StartMessage":
      return decideStartMessage(state, command, ctx);
    case "ResolveReplyModels":
      return decideResolveReplyModels(state, command, ctx);
    case "CompleteMessage":
      return decideCompleteMessage(state, command, ctx);
    case "RecordHtmlArtifact":
      return decideRecordHtmlArtifact(state, command, ctx);
    case "RecordToolCallStarted":
      return decideRecordToolCallStarted(state, command, ctx);
    case "RecordToolCallUpdated":
      return decideRecordToolCallUpdated(state, command, ctx);
    case "RecordToolCallCompleted":
      return decideRecordToolCallCompleted(state, command, ctx);
    case "TrashPastArenas":
      return decideTrashPastArenas(state, command, ctx);
    case "TrashArchivedWorkers":
      return decideTrashArchivedWorkers(state, command, ctx);
    case "ArchiveWorkers":
      return decideArchiveWorkers(state, command, ctx);
    case "RequestPrivilegedCommand":
    case "ResolvePrivilegedCommand":
    case "StartPrivilegedCommand":
    case "FinishPrivilegedCommand":
    case "CancelPrivilegedCommand":
    case "ExpirePrivilegedCommand":
    case "InterruptPrivilegedCommand":
      return decidePrivilegedCommand(state, command, ctx);
    case "RequestPermission":
      return decideRequestPermission(state, command, ctx);
    case "ResolvePermission":
      return decideResolvePermission(state, command, ctx);
    case "CancelPermission":
      return decideCancelPermission(state, command, ctx);
    case "RequestElicitation":
      return decideRequestElicitation(state, command, ctx);
    case "CommitElicitationResolution":
      return decideCommitElicitationResolution(state, command, ctx);
    case "RecordElicitationDelivered":
      return decideRecordElicitationDelivered(state, command, ctx);
    case "RecordElicitationDeliveryFailed":
      return decideRecordElicitationDeliveryFailed(state, command, ctx);
    case "CancelElicitation":
      return decideCancelElicitation(state, command, ctx);
    case "CancelTurn":
    case "InterruptTurn":
      return decideCancelOrInterruptTurn(state, command, ctx);
    case "RecordTurnUsage":
      return decideRecordTurnUsage(state, command, ctx);
    case "DeclareTurnDisposition":
    case "RecordBackgroundTurnFeedback":
      return decideTurnAttention(state, command, ctx);
    case "CompleteTurn":
      return decideCompleteTurn(state, command, ctx);
    case "FailTurn":
      return decideFailTurn(state, command, ctx);
    case "ExpirePendingPermissions":
      return decideExpirePendingPermissions(state, command, ctx);
    case "RecordWorktreeCreated":
      return decideRecordWorktreeCreated(state, command, ctx);
    case "UpdateConflicts":
      return decideUpdateConflicts(state, command, ctx);
    case "RecordPullRequestCreated":
      return decideRecordPullRequestCreated(state, command, ctx);
    case "ProposeContextCuration":
    case "ReviewContextCuration":
    case "RevertContextCuration":
      return decideContextCuration(state, command, ctx);
    case "UpdateGoalDocument":
      return decideUpdateGoalDocument(state, command, ctx);
    case "AppendContextEntry":
      return decideAppendContextEntry(state, command, ctx);
    case "ReplaceContextSection":
      return decideReplaceContextSection(state, command, ctx);
    case "ProposeContextUpdate":
      return decideProposeContextUpdate(state, command, ctx);
    case "ReviewContextProposal":
      return decideReviewContextProposal(state, command, ctx);
    case "UpsertTask":
      return decideUpsertTask(state, command, ctx);
    case "UpdateTaskStatus":
      return decideUpdateTaskStatus(state, command, ctx);
    case "PauseAutonomousLoop":
      return decidePauseAutonomousLoop(state, command, ctx);
    case "ResumeAutonomousLoop":
      return decideResumeAutonomousLoop(state, command, ctx);
    case "SpawnWorkerFromMcp":
      return decideSpawnWorkerFromMcp(state, command, ctx);
    case "RecordWorkerFinished":
      return decideRecordWorkerFinished(state, command, ctx);
    case "RecordWorkerCheckpoint":
      return decideRecordWorkerCheckpoint(state, command, ctx);
    case "EnqueueInboxItem":
      return decideEnqueueInboxItem(state, command, ctx);
    case "StartTriage":
      return decideStartTriage(state, command, ctx, decideCommand);
    case "FinishTriage":
      return decideFinishTriage(state, command, ctx, decideCommand);
    case "DeliverInboxBatch":
      return decideDeliverInboxBatch(state, command, ctx);
    case "RequeueInboxBatch":
      return decideRequeueInboxBatch(state, command, ctx);
    case "RecordCoordinatorViolation":
      return decideRecordCoordinatorViolation(state, command, ctx);
    case "BtwRequested":
      return decideBtwRequested(state, command, ctx);
    case "ForkThread":
      return decideForkThread(state, command, ctx);
    case "StartArena":
      return decideStartArena(state, command, ctx);
    case "AdoptArenaWinner":
    case "FinalizeArenaAdoption":
      return decideArenaAdoption(state, command, ctx);
    case "DiscardArena":
      return decideDiscardArena(state, command, ctx);
    case "ScheduleReminder":
      return decideScheduleReminder(state, command, ctx);
    case "CancelReminder":
      return decideCancelReminder(state, command, ctx);
    case "TriggerDueReminder":
      return decideTriggerDueReminder(state, command, ctx);
    case "RecordQuotaFailure":
      return decideRecordQuotaFailure(state, command, ctx);
    case "ResetCircuitBreaker":
      return decideResetCircuitBreaker(state, command, ctx);
    case "FlushPendingFailoverHandover":
      return decideFlushPendingFailoverHandover(state, command, ctx);
    case "AcceptFailover":
      return decideAcceptFailover(state, command, ctx);
    case "DismissFailover":
      return decideDismissFailover(state, command, ctx);
    case "UpdateProjectSettings":
      return decideUpdateProjectSettings(state, command, ctx);
    case "BatchResolvePermissions":
      return decideBatchResolvePermissions(state, command, ctx);
    case "CreateSubscription":
      return decideCreateSubscription(state, command, ctx);
    case "UpdateSubscription":
      return decideUpdateSubscription(state, command, ctx);
    case "DeleteSubscription":
      return decideDeleteSubscription(state, command, ctx);
    case "RecordSubscriptionTrigger":
      return decideRecordSubscriptionTrigger(state, command, ctx);
    case "RecordSubscriptionPollState":
      return decideRecordSubscriptionPollState(state, command, ctx);
    case "UpdateRepositoryVerificationSpec":
      return decideUpdateRepositoryVerificationSpec(state, command, ctx);
    case "RunVerification":
      return decideRunVerification(state, command, ctx);
    case "ResolveDecision":
      return decideResolveDecision(state, command, ctx, decide, decideCommand);
    case "ObserveRepositoryBase":
      return decideObserveRepositoryBase(state, command, ctx);
    case "RecordVerificationStarted":
      return decideRecordVerificationStarted(state, command, ctx);
    case "RequestVerificationApproval":
      return decideRequestVerificationApproval(state, command, ctx);
    case "RecordVerificationResult":
      return decideRecordVerificationResult(state, command, ctx);
    case "InterruptInflightVerifications":
      return decideInterruptInflightVerifications(state, command, ctx);
    case "RecordReviewVerdict":
      return decideRecordReviewVerdict(state, command, ctx);
    case "SteerWorker": {
      // 人間の直接操作だけが、予約済みの機械修復を引き継げる。
      const takeover =
        !command.coordinatorThreadId &&
        !command.coordinatorTurnId &&
        takeOverPendingRepair(state, ctx, command.workerThreadId);
      if (!takeover) return decideSteerWorker(state, command, ctx);
      const result = decideSteerWorker(applyEventsToState(state, [takeover]), command, ctx);
      return { ...result, events: [takeover, ...result.events] };
    }
    case "RequestIntegrationTrainApproval":
      return decideRequestIntegrationTrainApproval(state, command, ctx);
    case "RecordIntegrationTrain":
      return decideRecordIntegrationTrain(state, command, ctx);
    case "FinalizeIntegrationTrainAdoption":
      return decideFinalizeIntegrationTrainAdoption(state, command, ctx);
    case "RecordCrossRepoLinkedPrs":
      return decideRecordCrossRepoLinkedPrs(state, command, ctx);
    case "RecordCrossRepoRepoAdopted":
      return decideRecordCrossRepoRepoAdopted(state, command, ctx);
    case "RecordWorkspaceVerificationResult":
      return decideRecordWorkspaceVerificationResult(state, command, ctx);
    case "SetExecutionPlanHold": {
      const { projectId, planId, hold } = command;
      const plan = state.executionPlans[planId];
      if (!plan || plan.projectId !== projectId)
        throw new OrchestratorError("NOT_FOUND", "Plan not found.");
      if (hold && (plan.status === "completed" || plan.status === "cancelled"))
        throw new OrchestratorError("INVALID_STATE", "Cannot hold a finished plan.");
      if ((plan.hold ?? false) === hold) return finalizeDecision(state, [], []);
      // 実行制御だけを更新し、承認待ちの構成パッチの基準 revision は変えない。
      const events: DomainEvent[] = [
        {
          eventId: ctx.nextId(),
          projectId,
          repoId: null,
          aggregateKind: "plan",
          aggregateId: planId,
          eventType: "ExecutionPlanPatched",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            plan: { ...plan, hold, updatedAt: ctx.now },
            nodes: state.executionPlanNodes[planId] ?? [],
            reason: hold ? "hold" : "resume",
          },
        },
      ];
      const effects: OutboxEffect[] = [];
      if (!hold && plan.status === "running") {
        const resumed = launchReadyPlanNodes(
          applyEventsToState(state, events),
          ctx,
          projectId,
          planId,
          events,
          effects,
        );
        maybeFinalizePlan(resumed, ctx, projectId, planId, events, effects);
      }
      return finalizeDecision(state, events, effects);
    }
    case "SubmitExecutionPlan":
      return decideSubmitExecutionPlan(state, command, ctx);
    case "ProposePlanPatch":
      return decideProposePlanPatch(state, command, ctx);
    case "EscalateDecision":
      return decideEscalateDecision(state, command, ctx);
    case "RunIntegrationTrain":
      return decideRunIntegrationTrain(state, command, ctx);
    case "RunWorkspaceVerification":
      return decideRunWorkspaceVerification(state, command, ctx);
    case "RequestWorkspaceVerificationApproval":
      return decideRequestWorkspaceVerificationApproval(state, command, ctx);
    case "CoordinatorRequest":
      return decideCoordinatorRequest(state, command, ctx, decideCommand);
    case "ProposeRoutingUpdateFromMcp":
      return decideProposeRoutingUpdateFromMcp(state, command, ctx);
    case "RecordRoutingRecommendationDecision":
      return decideRecordRoutingRecommendationDecision(state, command, ctx);
    case "RecordMediaArtifacts":
      return decideRecordMediaArtifacts(state, command, ctx);
    case "EvictMediaArtifacts":
      return decideEvictMediaArtifacts(state, command, ctx);
  }
}
