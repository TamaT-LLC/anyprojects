import type {
  DomainEvent,
  EngineId,
  MessageItem,
  OutboxEffect,
  TrustLevel,
  Turn,
} from "@anyprojects/contracts";
import { maybeReopenReadyArenaForThread } from "./adoption.js";
import {
  canDispatchEngine,
  executionRouteOf,
  getNextOrdinal,
  getNextTurnOrdinal,
  hasOtherActiveTurnForThread,
  hasWorkerCapacityForFailover,
  makeThreadStatusEvent,
} from "./state-helpers.js";
import type { DecisionContext, OrchestratorState } from "./types.js";

export function emitFailoverHandoverTurn(
  state: OrchestratorState,
  ctx: DecisionContext,
  options: {
    readonly projectId: string;
    readonly threadId: string;
    readonly failedEngine: EngineId;
    readonly targetEngine: EngineId;
    readonly isAuto: boolean;
    readonly trustLevel?: TrustLevel;
    readonly failoverTurnId?: string;
    readonly failoverUserMessageId?: string;
  },
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): void {
  const turnId = options.failoverTurnId ?? ctx.nextId();
  const userMessageId = options.failoverUserMessageId ?? ctx.nextId();
  const handoverText = options.isAuto
    ? `Auto-failover from ${options.failedEngine} (quota exceeded) to ${options.targetEngine}. Continue from the current worktree and latest checkpoint.`
    : `Failover accepted: switching from ${options.failedEngine} to ${options.targetEngine}. Continue from the current worktree and latest checkpoint.`;
  const ordinal = getNextOrdinal(state, options.threadId);
  const thread = state.threads[options.threadId];
  // 同じ決定の中で切り替える場合、モデルと effort は切り替え先の既定に戻る。
  const handoverRoute =
    thread?.preferredEngine === options.targetEngine
      ? executionRouteOf(thread)
      : { executionEngine: options.targetEngine, executionModel: null, executionEffort: null };
  const turn: Turn = {
    id: turnId,
    threadId: options.threadId,
    engineSessionId: null,
    triggerKind: "handover",
    trustLevel: options.trustLevel ?? "trusted",
    status: "requested",
    ordinal: getNextTurnOrdinal(state, options.threadId),
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    ...handoverRoute,
    startedAt: ctx.now,
    endedAt: null,
  };
  const userMessage: MessageItem = {
    kind: "message",
    id: userMessageId,
    threadId: options.threadId,
    turnId: turn.id,
    role: "user",
    status: "complete",
    text: handoverText,
    ordinal,
    createdAt: ctx.now,
  };
  events.push(
    {
      eventId: ctx.nextId(),
      projectId: options.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "TurnRequested",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { turn, userMessage },
    },
    {
      eventId: ctx.nextId(),
      projectId: options.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "MessageStarted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { item: userMessage, ordinal },
    },
    makeThreadStatusEvent(ctx, options.projectId, options.threadId, "running"),
  );
  maybeReopenReadyArenaForThread(state, ctx, options.projectId, options.threadId, events);
  outboxEffects.push({
    id: ctx.nextId(),
    projectId: options.projectId,
    effectType: "START_TURN",
    idempotencyClass: "at-most-once",
    payload: {
      threadId: options.threadId,
      turnId: turn.id,
      userMessageId: userMessage.id,
      text: handoverText,
    },
  });
}

export function maybeEmitPendingFailoverHandover(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  threadId: string,
  endingTurnId: string,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): boolean {
  const pending = state.pendingHandoverByThread[threadId];
  if (!pending) {
    return false;
  }
  const thread = state.threads[threadId];
  if (
    !thread ||
    thread.status === "archived" ||
    thread.preferredEngine !== pending.targetEngine ||
    (thread.repoId && !state.repositories[thread.repoId])
  ) {
    return false;
  }
  const suggestion = state.failoverSuggestions[pending.suggestionId];
  if (suggestion?.status !== "accepted") {
    return false;
  }
  if (hasOtherActiveTurnForThread(state, threadId, endingTurnId)) {
    return false;
  }
  if (!hasWorkerCapacityForFailover(state, projectId, threadId, endingTurnId !== "")) {
    return false;
  }
  if (!canDispatchEngine(state.engineCircuits, pending.targetEngine, ctx.now)) {
    return false;
  }
  emitFailoverHandoverTurn(
    state,
    ctx,
    {
      projectId,
      threadId,
      failedEngine: pending.failedEngine,
      targetEngine: pending.targetEngine,
      isAuto: pending.isAuto,
      trustLevel: pending.trustLevel,
    },
    events,
    outboxEffects,
  );
  return true;
}
