import {
  type Command,
  DEFAULT_MAX_AUTONOMOUS_TURNS,
  type DomainEvent,
  isAutonomousTurnLimitEnabled,
  type MessageItem,
  type OutboxEffect,
  resolveThreadEvidenceFields,
  type ThreadStatus,
  type VerificationRequestedScope,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildQueuedVerificationRun,
  buildRepairExhaustedDecision,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  getRepoVerificationSpec,
} from "../evidence.js";
import { isTurnActive } from "../turn-status.js";
import { maybeEmitArenaReadyEvent } from "./adoption.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import { maybeEmitPendingFailoverHandover } from "./failover.js";
import { launchReadyPlansForProject } from "./plan-execution.js";
import { runningGeneratedAudit, stopUnfinishedReview } from "./review-baton.js";
import {
  assertTurnTransition,
  cancelPendingElicitationsForTurn,
  closeRunningToolCallsForTurn,
  getNextOrdinal,
  isAutonomousTrigger,
  makeThreadStatusEvent,
  orderedCandidateIds,
  turnRepositoryId,
} from "./state-helpers.js";
import { getStateIndex } from "./state-index.js";
import {
  backgroundQuestion,
  escalateDeliveredBlocks,
  lastFeedbackChoice,
  recordBackgroundProgress,
} from "./turn-attention.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";
import {
  invalidateAutoIntegrationForMember,
  resolvePlanVerificationPayloadExtras,
} from "./verification.js";

export function decideCancelOrInterruptTurn(
  state: OrchestratorState,
  command: Extract<Command, { type: "CancelTurn" | "InterruptTurn" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const turn = state.turns[command.turnId];
  if (
    !turn ||
    turn.threadId !== command.threadId ||
    state.threads[command.threadId]?.projectId !== command.projectId
  ) {
    throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
  }
  assertTurnTransition(turn, "interrupted");
  closeRunningToolCallsForTurn(state, ctx, command.projectId, turn.id, "cancelled", events);

  const inflightById = new Map<string, string>();
  for (const entry of command.inflightMessages ?? []) {
    inflightById.set(entry.messageId, entry.text);
  }

  // Promote any streaming messages on this turn to MessageInterrupted
  const stateIndex = getStateIndex(state);
  const streamingMsgIds = stateIndex.streamingMessagesByTurn.get(turn.id);
  if (streamingMsgIds) {
    for (const msgId of orderedCandidateIds(state.messages, streamingMsgIds)) {
      const msg = state.messages[msgId];
      if (msg && msg.turnId === turn.id && msg.status === "streaming") {
        const promotedText = inflightById.get(msg.id) ?? msg.text;
        inflightById.delete(msg.id);
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "MessageInterrupted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            messageId: msg.id,
            threadId: msg.threadId,
            turnId: msg.turnId,
            text: promotedText,
          },
        });
      }
    }
  }

  // If journal had an inflight message not yet registered in state.messages, materialize & interrupt it
  let extraOrdinalOffset = 0;
  for (const [messageId, text] of inflightById.entries()) {
    const ordinal = getNextOrdinal(state, turn.threadId, extraOrdinalOffset);
    extraOrdinalOffset += 1;
    const item: MessageItem = {
      kind: "message",
      id: messageId,
      threadId: turn.threadId,
      turnId: turn.id,
      role: "assistant",
      status: "streaming",
      text: "",
      ordinal,
      createdAt: ctx.now,
    };
    events.push(
      {
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turn.id,
        eventType: "MessageStarted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { item, ordinal },
      },
      {
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turn.id,
        eventType: "MessageInterrupted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          messageId,
          threadId: turn.threadId,
          turnId: turn.id,
          text,
        },
      },
    );
  }

  // On explicit CancelTurn or live runtime InterruptTurn (non-recovery), cancel pending permissions
  // and elicitations belonging to this turn immediately.
  // (On daemon restart InterruptTurn with reason === "daemon_restarted", Step 5 expires them explicitly.)
  const isRecoveryRestartInterrupt =
    command.type === "InterruptTurn" && command.reason === "daemon_restarted";
  if (!isRecoveryRestartInterrupt) {
    const pendingPermIds = stateIndex.pendingPermissionsByTurn.get(turn.id);
    if (pendingPermIds) {
      for (const permId of orderedCandidateIds(state.permissions, pendingPermIds)) {
        const permission = state.permissions[permId];
        if (permission && permission.turnId === turn.id && permission.status === "pending") {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "turn",
            aggregateId: turn.id,
            eventType: "PermissionCancelled",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              permissionId: permission.id,
              threadId: permission.threadId,
              turnId: permission.turnId,
              resolvedAt: ctx.now,
            },
          });
          const pendingPermDec = findPendingDecisionBySourceRef(state, "permission", permission.id);
          if (pendingPermDec) {
            emitInvalidateDecision(ctx, pendingPermDec, "expired", "permission_cancelled", events);
          }
        }
      }
    }
    cancelPendingElicitationsForTurn(
      state,
      ctx,
      command.projectId,
      turn.id,
      command.type === "CancelTurn" ? "turn_cancelled" : "turn_interrupted",
      events,
    );
  }

  const isExplicitCancel = command.type === "CancelTurn";
  const preservePendingHandover =
    command.type === "InterruptTurn" && command.preservePendingHandover === true;
  const reason = isExplicitCancel ? (command.reason ?? "cancelled_by_user") : command.reason;

  const audit =
    reason === "superseded_by_reverification"
      ? undefined
      : runningGeneratedAudit(state, turn.threadId);
  const currentThreadStatus = state.threads[turn.threadId]?.status;
  const nextThreadStatus: ThreadStatus = currentThreadStatus === "archived" ? "archived" : "idle";
  const progress =
    turn.backgroundSources && reason !== "interrupted_by_user_message"
      ? {
          madeProgress: recordBackgroundProgress(
            state,
            ctx,
            events,
            turn,
            command.projectId,
            "interrupted",
          ),
        }
      : {};
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: turn.id,
    eventType: "TurnInterrupted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      ...progress,
      turnId: turn.id,
      threadId: turn.threadId,
      reason,
      endedAt: ctx.now,
      ...(isExplicitCancel || audit ? { clearPendingHandover: true } : {}),
    },
  });
  if (audit) stopUnfinishedReview(state, ctx, audit, "turn_interrupted", events);
  if (nextThreadStatus !== "archived") {
    const preTrailingCount = events.length;
    const postInterruptState = applyEventsToState(state, events);
    const handedOver =
      isExplicitCancel || preservePendingHandover || audit
        ? false
        : maybeEmitPendingFailoverHandover(
            postInterruptState,
            ctx,
            command.projectId,
            turn.threadId,
            turn.id,
            events,
            outboxEffects,
          );
    if (!handedOver) {
      events.push(makeThreadStatusEvent(ctx, command.projectId, turn.threadId, "idle"));
      const interruptedThread = state.threads[turn.threadId];
      if (
        !audit &&
        interruptedThread?.planId &&
        interruptedThread.planNodeId &&
        reason !== "superseded_by_reverification"
      ) {
        const pNode = findPlanNode(state, interruptedThread.planId, interruptedThread.planNodeId);
        if (
          pNode?.assignedThreadId === turn.threadId &&
          (pNode.status === "running" || pNode.status === "verifying")
        ) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: pNode.repoId,
            aggregateKind: "plan",
            aggregateId: interruptedThread.planId,
            eventType: "ExecutionPlanNodeUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              planId: interruptedThread.planId,
              node: { ...pNode, status: "blocked" },
              planStatus: "blocked",
            },
          });
          if (
            findPendingDecisionsByThreadAndKind(state, interruptedThread.id, "repair_exhausted")
              .length === 0
          ) {
            emitUpsertDecisionEvent(
              ctx,
              buildRepairExhaustedDecision(
                state,
                ctx,
                interruptedThread,
                null,
                "turn_interrupted",
                turn.trustLevel,
              ),
              events,
            );
          }
        }
      }
      maybeEmitArenaReadyEvent(
        state,
        ctx,
        command.projectId,
        turn.threadId,
        nextThreadStatus,
        events,
        turn.id,
      );
    }
    const afterCancelState = applyEventsToState(postInterruptState, events.slice(preTrailingCount));
    return {
      events,
      outboxEffects,
      nextState: launchReadyPlansForProject(
        afterCancelState,
        ctx,
        command.projectId,
        events,
        outboxEffects,
      ),
    };
  }
  maybeEmitArenaReadyEvent(
    state,
    ctx,
    command.projectId,
    turn.threadId,
    nextThreadStatus,
    events,
    turn.id,
  );
  const nextCancelState = launchReadyPlansForProject(
    applyEventsToState(state, events),
    ctx,
    command.projectId,
    events,
    outboxEffects,
  );
  return { events, outboxEffects, nextState: nextCancelState };
}

export function decideRecordTurnUsage(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordTurnUsage" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { turnId, threadId, projectId, reportedTokens } = command;
  const turn = state.turns[turnId];
  if (
    !turn ||
    turn.threadId !== threadId ||
    state.threads[threadId]?.projectId !== projectId ||
    !Number.isSafeInteger(reportedTokens) ||
    reportedTokens < 0
  )
    throw new OrchestratorError("INVALID_STATE", "Invalid turn usage");
  if (turn.reportedTokens === undefined)
    events.push({
      eventType: "TurnUsageRecorded",
      eventId: ctx.nextId(),
      eventVersion: 1,
      aggregateKind: "turn",
      aggregateId: turnId,
      projectId,
      repoId: null,
      createdAt: ctx.now,
      commandId: ctx.commandId,
      payload: { turnId, threadId, attention: { reportedTokens } },
    });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideTurnAttention(
  state: OrchestratorState,
  command: Extract<Command, { type: "DeclareTurnDisposition" | "RecordBackgroundTurnFeedback" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { projectId, threadId, turnId } = command;
  const thread = state.threads[threadId],
    turn = state.turns[turnId];
  if (
    !thread ||
    thread.projectId !== projectId ||
    turn?.threadId !== threadId ||
    thread.role !== "coordinator" ||
    turn.triggerKind === "user"
  )
    throw new OrchestratorError("INVALID_STATE", "Requires a background Coordinator turn");
  const declaring = command.type === "DeclareTurnDisposition";
  if (declaring ? !isTurnActive(turn.status) : turn.disposition !== "silent")
    throw new OrchestratorError("INVALID_STATE", "Invalid background turn status");
  if (!declaring && turn.feedbackRecorded) return finalizeDecision(state, events, outboxEffects);
  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: turnId,
    eventType: declaring ? "TurnDispositionDeclared" : "BackgroundTurnFeedbackRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId,
      turnId,
      attention: declaring
        ? {
            declaredDisposition: command.outcome,
            dispositionHeadline: command.headline ?? null,
            dispositionReason: command.reasonCode ?? null,
          }
        : {
            feedbackRecorded: true,
            feedbackAfterDecisionId: lastFeedbackChoice(state, projectId)?.id ?? null,
          },
    },
  });
  if (!declaring) {
    const after = lastFeedbackChoice(state, projectId)?.id;
    const recent = Object.values(state.turns)
      .filter((t) => t.triggerKind !== "user" && state.threads[t.threadId]?.projectId === projectId)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 50);
    if (
      recent.some((t) => t.id === turnId) &&
      recent.filter((t) => t.feedbackRecorded && (t.feedbackAfterDecisionId ?? undefined) === after)
        .length === 1
    )
      backgroundQuestion(
        state,
        ctx,
        events,
        projectId,
        "background-feedback",
        "最近の確認で通知の希望が2件ありました。このプロジェクトの静かな確認を briefing に切り替えますか？",
      );
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideCompleteTurn(
  state: OrchestratorState,
  command: Extract<Command, { type: "CompleteTurn" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const turn = state.turns[command.turnId];
  if (!turn || turn.threadId !== command.threadId) {
    throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
  }
  assertTurnTransition(turn, "completed");
  closeRunningToolCallsForTurn(state, ctx, command.projectId, turn.id, "cancelled", events);
  cancelPendingElicitationsForTurn(
    state,
    ctx,
    command.projectId,
    turn.id,
    "turn_completed",
    events,
  );
  const thread = state.threads[turn.threadId];
  if (thread?.role === "coordinator" || (thread?.role === "worker" && thread.status === "blocked"))
    escalateDeliveredBlocks(state, ctx, events, thread, turn.id);
  const madeProgress = recordBackgroundProgress(
    state,
    ctx,
    events,
    turn,
    command.projectId,
    "completed",
    command.checkpointChanged ??
      (!!command.endCheckpointRef && command.endCheckpointRef !== turn.startCheckpointRef),
  );
  const resolvedRepoId = turnRepositoryId(state, command);
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: resolvedRepoId,
    aggregateKind: "turn",
    aggregateId: turn.id,
    eventType: "TurnCompleted",
    eventVersion: 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      ...(turn.backgroundSources ? { madeProgress } : {}),
      ...(command.reportedTokens !== undefined ? { reportedTokens: command.reportedTokens } : {}),
      turnId: turn.id,
      threadId: turn.threadId,
      endCheckpointRef: command.endCheckpointRef ?? null,
      endedAt: ctx.now,
    },
  });
  if (command.endCheckpointRef && command.endCheckpointRef !== thread?.latestCheckpointRef)
    invalidateAutoIntegrationForMember(state, ctx, turn.threadId, "checkpoint_changed", events);
  const handedOver = maybeEmitPendingFailoverHandover(
    state,
    ctx,
    command.projectId,
    turn.threadId,
    turn.id,
    events,
    outboxEffects,
  );
  const repoSpec = getRepoVerificationSpec(state, thread?.repoId ?? resolvedRepoId);
  const shouldVerify =
    !handedOver &&
    thread?.role === "worker" &&
    !thread.readOnly &&
    repoSpec !== undefined &&
    (thread.pendingVerificationTurnId === turn.id ||
      (thread.status !== "needs_input" &&
        thread.status !== "blocked" &&
        turn.triggerKind !== "finish_nudge"));

  if (!handedOver) {
    // Preserve explicit Worker terminal status set via `finish(...)` (`completed`/`blocked`/`needs_input`)
    let resolvedThreadStatus: ThreadStatus = thread?.status ?? "idle";
    if (
      !thread ||
      (thread.status !== "archived" &&
        thread.status !== "completed" &&
        thread.status !== "blocked" &&
        thread.status !== "needs_input")
    ) {
      resolvedThreadStatus = "idle";
      events.push(makeThreadStatusEvent(ctx, command.projectId, turn.threadId, "idle"));
    }
    if (shouldVerify && thread && repoSpec) {
      const planNode = findPlanNode(state, thread.planId, thread.planNodeId);
      if (!command.endCheckpointRef) {
        const unresolvedConflicts = command.unresolvedMergeConflicts ?? [];
        const hasUnresolvedConflicts = unresolvedConflicts.length > 0;
        const haltReason = hasUnresolvedConflicts
          ? "merge_conflict_unresolved"
          : "checkpoint_unavailable";
        const haltDec = buildRepairExhaustedDecision(
          state,
          ctx,
          thread,
          null,
          haltReason,
          turn.trustLevel,
        );
        const enrichedHaltDec = hasUnresolvedConflicts
          ? {
              ...haltDec,
              evidence: {
                summary: `Unresolved merge conflict markers in: ${unresolvedConflicts.join(", ")}`,
              },
            }
          : haltDec;
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: repoSpec.repoId,
          aggregateKind: "verification",
          aggregateId: thread.id,
          eventType: "RepairLoopHalted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            threadId: thread.id,
            verificationRunId: null,
            reason: haltReason,
            attemptsUsed: resolveThreadEvidenceFields(thread).repairAttemptsSinceUser,
            decisionId: enrichedHaltDec.id,
          },
        });
        emitUpsertDecisionEvent(ctx, enrichedHaltDec, events);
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
      } else {
        const requestedScope: VerificationRequestedScope =
          planNode?.stage === "contract" ? "contract_partial" : "full_adoptable";
        const planVerificationExtras = resolvePlanVerificationPayloadExtras(
          state,
          thread,
          planNode,
        );
        const runId = ctx.nextId();
        const run = buildQueuedVerificationRun({
          id: runId,
          projectId: command.projectId,
          repoId: repoSpec.repoId,
          threadId: thread.id,
          turnId: turn.id,
          checkpointRef: command.endCheckpointRef,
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
            threadId: thread.id,
            turnId: turn.id,
            checkpointRef: command.endCheckpointRef,
            specHash: repoSpec.specHash,
            requestedScope,
            baseTarget: "local",
            ...planVerificationExtras,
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
              node: { ...planNode, status: "verifying" },
            },
          });
        }
      }
    } else {
      maybeEmitArenaReadyEvent(
        state,
        ctx,
        command.projectId,
        turn.threadId,
        resolvedThreadStatus,
        events,
        turn.id,
      );
    }
  }
  if (thread?.role === "coordinator" && isAutonomousTrigger(turn.triggerKind)) {
    const project = state.projects[command.projectId];
    const limit = project?.maxAutonomousTurns ?? DEFAULT_MAX_AUTONOMOUS_TURNS;
    const consecutive = state.autonomousTurnsSinceUserByProject[command.projectId] ?? 0;
    if (
      isAutonomousTurnLimitEnabled(limit) &&
      consecutive >= limit &&
      !state.autonomousPausedByProject[command.projectId]
    ) {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "project",
        aggregateId: command.projectId,
        eventType: "AutonomousLoopPaused",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: turn.threadId,
          consecutiveTurns: consecutive,
          maxAutonomousTurns: limit,
          reason: `Reached max autonomous turns limit (${consecutive}/${limit})`,
        },
      });
    }
  }
  const afterCompleteState = launchReadyPlansForProject(
    applyEventsToState(state, events),
    ctx,
    command.projectId,
    events,
    outboxEffects,
  );
  return { events, outboxEffects, nextState: afterCompleteState };
}

export function decideFailTurn(
  state: OrchestratorState,
  command: Extract<Command, { type: "FailTurn" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const turn = state.turns[command.turnId];
  if (!turn || turn.threadId !== command.threadId) {
    throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
  }
  assertTurnTransition(turn, "failed");
  closeRunningToolCallsForTurn(state, ctx, command.projectId, turn.id, "failed", events);
  const failInflightById = new Map<string, string>();
  for (const entry of command.inflightMessages ?? []) {
    failInflightById.set(entry.messageId, entry.text);
  }
  const failStateIndex = getStateIndex(state);
  const failStreamingMsgIds = failStateIndex.streamingMessagesByTurn.get(turn.id);
  if (failStreamingMsgIds) {
    for (const msgId of orderedCandidateIds(state.messages, failStreamingMsgIds)) {
      const msg = state.messages[msgId];
      if (msg && msg.turnId === turn.id && msg.status === "streaming") {
        const promotedText = failInflightById.get(msg.id) ?? msg.text;
        failInflightById.delete(msg.id);
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "MessageInterrupted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            messageId: msg.id,
            threadId: msg.threadId,
            turnId: msg.turnId,
            text: promotedText,
          },
        });
      }
    }
  }
  const pendingFailPermIds = failStateIndex.pendingPermissionsByTurn.get(turn.id);
  if (pendingFailPermIds) {
    for (const permId of orderedCandidateIds(state.permissions, pendingFailPermIds)) {
      const permission = state.permissions[permId];
      if (permission && permission.turnId === turn.id && permission.status === "pending") {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "PermissionCancelled",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            permissionId: permission.id,
            threadId: permission.threadId,
            turnId: permission.turnId,
            resolvedAt: ctx.now,
          },
        });
        const pendingPermDec = findPendingDecisionBySourceRef(state, "permission", permission.id);
        if (pendingPermDec) {
          emitInvalidateDecision(ctx, pendingPermDec, "expired", "permission_cancelled", events);
        }
      }
    }
  }
  cancelPendingElicitationsForTurn(state, ctx, command.projectId, turn.id, "turn_failed", events);
  const currentThreadStatus = state.threads[turn.threadId]?.status;
  const nextThreadStatus: ThreadStatus = currentThreadStatus === "archived" ? "archived" : "failed";
  const progress = turn.backgroundSources
    ? {
        madeProgress: recordBackgroundProgress(
          state,
          ctx,
          events,
          turn,
          command.projectId,
          "failed",
          command.checkpointChanged === true,
        ),
      }
    : {};
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: turnRepositoryId(state, command),
    aggregateKind: "turn",
    aggregateId: turn.id,
    eventType: "TurnFailed",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      ...progress,
      turnId: turn.id,
      threadId: turn.threadId,
      errorKind: command.errorKind,
      errorDetail: command.errorDetail,
      endCheckpointRef: command.endCheckpointRef ?? null,
      endedAt: ctx.now,
    },
  });
  if (
    command.endCheckpointRef &&
    command.endCheckpointRef !== state.threads[turn.threadId]?.latestCheckpointRef
  )
    invalidateAutoIntegrationForMember(state, ctx, turn.threadId, "checkpoint_changed", events);
  const audit = runningGeneratedAudit(state, turn.threadId);
  if (audit) stopUnfinishedReview(state, ctx, audit, "turn_failed", events);
  if (nextThreadStatus !== "archived") {
    const handedOver =
      !audit &&
      maybeEmitPendingFailoverHandover(
        state,
        ctx,
        command.projectId,
        turn.threadId,
        turn.id,
        events,
        outboxEffects,
      );
    if (!handedOver) {
      events.push(makeThreadStatusEvent(ctx, command.projectId, turn.threadId, "failed"));
      const failedThread = state.threads[turn.threadId];
      if (!audit && failedThread?.planId && failedThread.planNodeId) {
        const pNode = findPlanNode(state, failedThread.planId, failedThread.planNodeId);
        if (
          pNode?.assignedThreadId === turn.threadId &&
          (pNode.status === "running" || pNode.status === "verifying")
        ) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: pNode.repoId,
            aggregateKind: "plan",
            aggregateId: failedThread.planId,
            eventType: "ExecutionPlanNodeUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              planId: failedThread.planId,
              node: { ...pNode, status: "blocked" },
              planStatus: "blocked",
            },
          });
          emitUpsertDecisionEvent(
            ctx,
            buildRepairExhaustedDecision(
              state,
              ctx,
              failedThread,
              null,
              "turn_failed",
              turn.trustLevel,
            ),
            events,
          );
        }
      }
      maybeEmitArenaReadyEvent(
        state,
        ctx,
        command.projectId,
        turn.threadId,
        nextThreadStatus,
        events,
        turn.id,
      );
    }
  } else {
    maybeEmitArenaReadyEvent(
      state,
      ctx,
      command.projectId,
      turn.threadId,
      nextThreadStatus,
      events,
      turn.id,
    );
  }
  const afterFailState = launchReadyPlansForProject(
    applyEventsToState(state, events),
    ctx,
    command.projectId,
    events,
    outboxEffects,
  );
  return { events, outboxEffects, nextState: afterFailState };
}
