import {
  CHAT_SCOPE,
  type Command,
  type DomainEvent,
  type EngineCircuitStatus,
  type EngineId,
  type FailoverSuggestion,
  type OutboxEffect,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildBlockingScope,
  emitResolveDecisionEvent,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
} from "../evidence.js";
import { applyEventsToState, applyEventToState, finalizeDecision } from "./apply-events.js";
import { emitFailoverHandoverTurn, maybeEmitPendingFailoverHandover } from "./failover.js";
import { emitRoutingUpdatesForEngineSwitch } from "./routing.js";
import {
  assertFolderWriterAvailable,
  canDispatchEngine,
  findActiveTurnForThread,
  getEngineCircuitStatus,
  hasWorkerCapacityForFailover,
  resolveFailoverTrustLevel,
  selectHealthyFallbackEngine,
  threadRepository,
} from "./state-helpers.js";
import {
  DEFAULT_CIRCUIT_COOLDOWN_MS,
  type DecisionContext,
  type DecisionResult,
  type OrchestratorState,
} from "./types.js";

export function decideRecordQuotaFailure(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordQuotaFailure" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const project = state.projects[command.projectId];
  if (!project && command.projectId !== CHAT_SCOPE) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }

  const prevCircuit = getEngineCircuitStatus(state.engineCircuits, command.engine);
  const cooldownMs = Math.max(1_000, command.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS);
  const updatedCircuit: EngineCircuitStatus = {
    engine: command.engine,
    state: "open",
    consecutiveQuotaErrors: prevCircuit.consecutiveQuotaErrors + 1,
    openedAt: ctx.now,
    cooldownUntil: ctx.now + cooldownMs,
    lastError: command.errorDetail,
    ...(command.limitKind !== undefined ? { limitKind: command.limitKind } : {}),
    ...(command.providerResetsAt !== undefined
      ? { providerResetsAt: command.providerResetsAt }
      : {}),
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "circuit",
    aggregateId: command.engine,
    eventType: "EngineCircuitUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { circuit: updatedCircuit },
  });

  // 未所属には自動フェイルオーバー設定がない。エンジンの障害状態だけを共有する。
  if (!project) return finalizeDecision(state, events, outboxEffects);
  const sourceTurn = command.turnId ? state.turns[command.turnId] : undefined;
  if (sourceTurn && (sourceTurn.status === "interrupted" || sourceTurn.status === "completed")) {
    return finalizeDecision(state, events, outboxEffects);
  }

  const nextCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>> = {
    ...state.engineCircuits,
    [command.engine]: updatedCircuit,
  };
  const suggestedEngine = selectHealthyFallbackEngine(nextCircuits, command.engine);
  const handoverTrustLevel = resolveFailoverTrustLevel(state, thread.id, command.turnId);

  // Opt-in automatic failover only when healthy target exists, thread matches failed engine, not archived, and not suppressed during adoption reservation
  if (
    project.autoFailoverEnabled &&
    suggestedEngine !== null &&
    thread.status !== "archived" &&
    thread.preferredEngine === command.engine &&
    !command.suppressAutoFailover
  ) {
    const autoSuggestion: FailoverSuggestion = {
      id: command.suggestionId,
      projectId: command.projectId,
      threadId: thread.id,
      failedEngine: command.engine,
      suggestedEngine,
      reason: command.errorDetail,
      status: "accepted",
      trustLevel: handoverTrustLevel,
      createdAt: ctx.now,
      resolvedAt: ctx.now,
    };
    events.push(
      {
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "failover",
        aggregateId: autoSuggestion.id,
        eventType: "FailoverSuggested",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { suggestion: autoSuggestion },
      },
      {
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: thread.id,
        eventType: "ThreadEngineSwitched",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
          engine: suggestedEngine,
          model: null,
          effort: null,
        },
      },
    );
    emitRoutingUpdatesForEngineSwitch(state, ctx, thread, suggestedEngine, null, null, events);

    const activeTurn = findActiveTurnForThread(state, thread.id);
    if (
      !activeTurn &&
      hasWorkerCapacityForFailover(state, command.projectId, thread.id, thread.status === "running")
    ) {
      emitFailoverHandoverTurn(
        state,
        ctx,
        {
          projectId: command.projectId,
          threadId: thread.id,
          failedEngine: command.engine,
          targetEngine: suggestedEngine,
          isAuto: true,
          trustLevel: handoverTrustLevel,
          ...(command.failoverTurnId ? { failoverTurnId: command.failoverTurnId } : {}),
          ...(command.failoverUserMessageId
            ? { failoverUserMessageId: command.failoverUserMessageId }
            : {}),
        },
        events,
        outboxEffects,
      );
    }
    return finalizeDecision(state, events, outboxEffects);
  }

  // Default (one-click user approval) OR all-open escalation (suggestedEngine === null)
  const reason =
    suggestedEngine === null
      ? `All engines are rate-limited (${command.errorDetail}). Manual intervention required.`
      : command.errorDetail;
  const suggestion: FailoverSuggestion = {
    id: command.suggestionId,
    projectId: command.projectId,
    threadId: thread.id,
    failedEngine: command.engine,
    suggestedEngine,
    reason,
    status: "pending",
    ...(handoverTrustLevel === "untrusted" ? { trustLevel: "untrusted" as const } : {}),
    createdAt: ctx.now,
    resolvedAt: null,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "failover",
    aggregateId: suggestion.id,
    eventType: "FailoverSuggested",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { suggestion },
  });
  emitUpsertDecisionEvent(
    ctx,
    {
      id: `decision:failover:${suggestion.id}`,
      projectId: command.projectId,
      threadId: thread.id,
      kind: "failover",
      status: "pending",
      trustLevel: handoverTrustLevel,
      sourceRefId: suggestion.id,
      riskLevel: "low",
      reason: "quota_exceeded",
      question: suggestedEngine
        ? `Switch "${thread.title}" from ${command.engine} to ${suggestedEngine}?`
        : `All engines rate-limited for "${thread.title}". Dismiss or retry later?`,
      options: suggestedEngine
        ? [
            {
              id: "accept",
              label: `Continue with ${suggestedEngine}`,
              riskLevel: "low",
              action: "accept",
            },
            { id: "dismiss", label: "Dismiss", riskLevel: "low", action: "dismiss" },
          ]
        : [{ id: "dismiss", label: "Dismiss", riskLevel: "low", action: "dismiss" }],
      recommendedOptionId: suggestedEngine ? "accept" : null,
      evidence: { summary: reason },
      blockingScope: buildBlockingScope(state, command.projectId, [thread.id]),
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: ctx.now,
      resolvedAt: null,
    },
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideResetCircuitBreaker(
  state: OrchestratorState,
  command: Extract<Command, { type: "ResetCircuitBreaker" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (command.projectId !== CHAT_SCOPE && !state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const prev = getEngineCircuitStatus(state.engineCircuits, command.engine);
  const nextState = command.state ?? "closed";
  if (
    nextState === "closed" &&
    ((command.expectedOpenedAt !== undefined && prev.openedAt !== command.expectedOpenedAt) ||
      (command.expectedConsecutiveQuotaErrors !== undefined &&
        prev.consecutiveQuotaErrors !== command.expectedConsecutiveQuotaErrors))
  ) {
    return finalizeDecision(state, events, outboxEffects);
  }
  if (
    nextState === "half_open" &&
    (command.expectedOpenedAt !== undefined ||
      command.expectedConsecutiveQuotaErrors !== undefined) &&
    (prev.state !== "open" ||
      (command.expectedOpenedAt !== undefined && prev.openedAt !== command.expectedOpenedAt) ||
      (command.expectedConsecutiveQuotaErrors !== undefined &&
        prev.consecutiveQuotaErrors !== command.expectedConsecutiveQuotaErrors) ||
      prev.cooldownUntil === null ||
      ctx.now < prev.cooldownUntil)
  ) {
    return finalizeDecision(state, events, outboxEffects);
  }
  const circuit: EngineCircuitStatus =
    nextState === "closed"
      ? {
          engine: command.engine,
          state: "closed",
          consecutiveQuotaErrors: 0,
          openedAt: null,
          cooldownUntil: null,
          lastError: null,
          limitKind: null,
          providerResetsAt: null,
        }
      : nextState === "half_open"
        ? {
            ...prev,
            state: "half_open",
            cooldownUntil: null,
          }
        : {
            ...prev,
            state: "open",
            openedAt: ctx.now,
            cooldownUntil: ctx.now + DEFAULT_CIRCUIT_COOLDOWN_MS,
          };
  const circuitUpdatedEvent: DomainEvent = {
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "circuit",
    aggregateId: command.engine,
    eventType: "EngineCircuitUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { circuit },
  };
  events.push(circuitUpdatedEvent);

  if (nextState === "closed" || nextState === "half_open") {
    let evalState = applyEventToState(state, circuitUpdatedEvent);
    const skippedThreads =
      command.skipThreadIds && command.skipThreadIds.length > 0
        ? new Set(command.skipThreadIds)
        : null;
    for (const pendingThreadId in evalState.pendingHandoverByThread) {
      const pending = evalState.pendingHandoverByThread[pendingThreadId];
      if (!pending || pending.targetEngine !== command.engine) {
        continue;
      }
      if (skippedThreads?.has(pendingThreadId)) {
        continue;
      }
      const pendingThread = evalState.threads[pendingThreadId];
      if (!pendingThread) {
        continue;
      }
      if (findActiveTurnForThread(evalState, pendingThreadId)) {
        continue;
      }
      const handoverEvents: DomainEvent[] = [];
      const emitted = maybeEmitPendingFailoverHandover(
        evalState,
        ctx,
        pendingThread.projectId,
        pendingThreadId,
        "",
        handoverEvents,
        outboxEffects,
      );
      if (emitted) {
        for (const ev of handoverEvents) {
          events.push(ev);
        }
        evalState = applyEventsToState(evalState, handoverEvents);
      }
    }
    return { events, outboxEffects, nextState: evalState };
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideFlushPendingFailoverHandover(
  state: OrchestratorState,
  command: Extract<Command, { type: "FlushPendingFailoverHandover" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    return finalizeDecision(state, events, outboxEffects);
  }
  if (findActiveTurnForThread(state, thread.id)) {
    return finalizeDecision(state, events, outboxEffects);
  }
  maybeEmitPendingFailoverHandover(
    state,
    ctx,
    command.projectId,
    thread.id,
    "",
    events,
    outboxEffects,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideAcceptFailover(
  state: OrchestratorState,
  command: Extract<Command, { type: "AcceptFailover" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const suggestion = state.failoverSuggestions[command.suggestionId];
  if (!suggestion || suggestion.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Failover suggestion ${command.suggestionId} not found in project ${command.projectId}`,
    );
  }
  if (suggestion.status !== "pending") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Failover suggestion ${suggestion.id} is already ${suggestion.status}`,
    );
  }
  const targetEngine = command.targetEngine ?? suggestion.suggestedEngine;
  if (!targetEngine) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Failover suggestion ${suggestion.id} has no healthy target engine available`,
    );
  }
  if (targetEngine === suggestion.failedEngine) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Failover target engine cannot be the failed engine "${suggestion.failedEngine}"`,
    );
  }
  if (!canDispatchEngine(state.engineCircuits, targetEngine, ctx.now)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Target engine "${targetEngine}" circuit breaker is open`,
    );
  }
  const thread = state.threads[suggestion.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${suggestion.threadId} not found in project ${command.projectId}`,
    );
  }
  threadRepository(state, thread);
  assertFolderWriterAvailable(state, thread);
  if (thread.status === "archived") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot accept failover for archived thread ${thread.id}`,
    );
  }
  if (thread.preferredEngine !== suggestion.failedEngine) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Failover suggestion ${suggestion.id} is stale: thread ${thread.id} already uses engine "${thread.preferredEngine}"`,
    );
  }

  const handoverTrustLevel = suggestion.trustLevel ?? resolveFailoverTrustLevel(state, thread.id);
  const resolved: FailoverSuggestion = {
    ...suggestion,
    suggestedEngine: targetEngine,
    status: "accepted",
    trustLevel: handoverTrustLevel,
    resolvedAt: ctx.now,
  };
  events.push(
    {
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "failover",
      aggregateId: resolved.id,
      eventType: "FailoverResolved",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { suggestion: resolved },
    },
    {
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "thread",
      aggregateId: thread.id,
      eventType: "ThreadEngineSwitched",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        threadId: thread.id,
        engine: targetEngine,
        model: null,
        effort: null,
      },
    },
  );
  const pendingFailoverDec = findPendingDecisionBySourceRef(state, "failover", resolved.id);
  if (pendingFailoverDec) {
    emitResolveDecisionEvent(ctx, pendingFailoverDec, "accept", null, false, events);
  }
  emitRoutingUpdatesForEngineSwitch(state, ctx, thread, targetEngine, null, null, events);

  const activeTurn = findActiveTurnForThread(state, thread.id);
  if (
    !activeTurn &&
    hasWorkerCapacityForFailover(state, command.projectId, thread.id, thread.status === "running")
  ) {
    emitFailoverHandoverTurn(
      state,
      ctx,
      {
        projectId: command.projectId,
        threadId: thread.id,
        failedEngine: suggestion.failedEngine,
        targetEngine,
        isAuto: false,
        trustLevel: handoverTrustLevel,
        ...(command.failoverTurnId ? { failoverTurnId: command.failoverTurnId } : {}),
        ...(command.failoverUserMessageId
          ? { failoverUserMessageId: command.failoverUserMessageId }
          : {}),
      },
      events,
      outboxEffects,
    );
  }

  return finalizeDecision(state, events, outboxEffects);
}

export function decideDismissFailover(
  state: OrchestratorState,
  command: Extract<Command, { type: "DismissFailover" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const suggestion = state.failoverSuggestions[command.suggestionId];
  if (!suggestion || suggestion.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Failover suggestion ${command.suggestionId} not found in project ${command.projectId}`,
    );
  }
  if (suggestion.status !== "pending") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Failover suggestion ${suggestion.id} is already ${suggestion.status}`,
    );
  }
  const resolved: FailoverSuggestion = {
    ...suggestion,
    status: "dismissed",
    resolvedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "failover",
    aggregateId: resolved.id,
    eventType: "FailoverResolved",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { suggestion: resolved },
  });
  const pendingFailoverDec = findPendingDecisionBySourceRef(state, "failover", resolved.id);
  if (pendingFailoverDec) {
    emitResolveDecisionEvent(ctx, pendingFailoverDec, "dismiss", null, false, events);
  }
  return finalizeDecision(state, events, outboxEffects);
}
