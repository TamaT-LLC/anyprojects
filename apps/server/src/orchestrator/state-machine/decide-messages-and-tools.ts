import {
  CHAT_SCOPE,
  type Command,
  type DomainEvent,
  type MessageItem,
  type OutboxEffect,
  type ToolCallItem,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import { finalizeDecision } from "./apply-events.js";
import { emitMediaArtifactsRecorded } from "./media-events.js";
import { getNextOrdinal, makeToolCallCompletedEvent } from "./state-helpers.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

export function decideStartMessage(
  state: OrchestratorState,
  command: Extract<Command, { type: "StartMessage" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const turn = state.turns[command.turnId];
  if (!turn || turn.threadId !== command.threadId) {
    throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
  }
  if (turn.status !== "dispatched" && turn.status !== "streaming") {
    throw new OrchestratorError(
      "INVALID_TURN_TRANSITION",
      `Cannot start message on turn ${turn.id} in status ${turn.status}`,
    );
  }
  if (state.messages[command.messageId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Message ${command.messageId} already exists`);
  }
  if (turn.status === "dispatched") {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "TurnStreaming",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { turnId: turn.id, threadId: turn.threadId },
    });
  }
  const ordinal = getNextOrdinal(state, command.threadId);
  const item: MessageItem = {
    kind: "message",
    id: command.messageId,
    threadId: command.threadId,
    turnId: command.turnId,
    role: command.role,
    status: "streaming",
    text: "",
    ordinal,
    createdAt: ctx.now,
  };
  events.push({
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
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideResolveReplyModels(
  state: OrchestratorState,
  command: Extract<Command, { type: "ResolveReplyModels" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { projectId, threadId, turnId, model } = command;
  if (state.threads[threadId]?.projectId === projectId) {
    for (const messageId of command.messageIds) {
      const msg = state.messages[messageId];
      if (
        !msg ||
        msg.threadId !== threadId ||
        msg.turnId !== turnId ||
        msg.role !== "assistant" ||
        msg.status !== "complete" ||
        msg.model === model
      )
        continue;
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turnId,
        eventType: "MessageModelResolved",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { threadId, turnId, messageId, model },
      });
    }
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideCompleteMessage(
  state: OrchestratorState,
  command: Extract<Command, { type: "CompleteMessage" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const msg = state.messages[command.messageId];
  if (!msg || msg.turnId !== command.turnId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Message ${command.messageId} not found on turn ${command.turnId}`,
    );
  }
  if (msg.status !== "streaming") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Message ${msg.id} cannot complete from status ${msg.status}`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: command.turnId,
    eventType: "MessageCompleted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      messageId: msg.id,
      threadId: msg.threadId,
      turnId: msg.turnId,
      text: command.text,
      length: command.text.length,
      ...(msg.role === "assistant" && command.model ? { model: command.model } : {}),
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordHtmlArtifact(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordHtmlArtifact" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { threadId, turnId, projectId, artifactId, title, sha256, byteLength } = command;
  const turn = state.turns[turnId];
  if (!turn || turn.threadId !== threadId || state.threads[threadId]?.projectId !== projectId) {
    throw new OrchestratorError("NOT_FOUND", "HTML の保存先が見つかりません");
  }
  if (turn.status !== "streaming" && turn.status !== "dispatched") {
    throw new OrchestratorError(
      "INVALID_TURN_TRANSITION",
      "実行中のターンにのみ HTML を保存できます",
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: turnId,
    eventType: "HtmlArtifactPresented",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      item: {
        kind: command.surfaceId ? "interactive" : "html",
        ...(command.surfaceId
          ? {
              surfaceId: command.surfaceId,
              revision: (ctx.surface?.latestRevision ?? 0) + 1,
              ...(ctx.surface?.submittedRevision
                ? { submittedRevision: ctx.surface.submittedRevision }
                : {}),
            }
          : {}),
        id: artifactId,
        projectId,
        threadId,
        turnId,
        ordinal: getNextOrdinal(state, threadId),
        title,
        sha256,
        byteLength,
        untrusted: command.untrusted || turn.trustLevel !== "trusted",
        createdAt: ctx.now,
      },
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordToolCallStarted(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordToolCallStarted" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const turn = state.turns[command.turnId];
  if (!turn || turn.threadId !== command.threadId) {
    throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
  }
  if (turn.status !== "dispatched" && turn.status !== "streaming") {
    throw new OrchestratorError(
      "INVALID_TURN_TRANSITION",
      `Cannot record tool call on turn ${turn.id} in status ${turn.status}`,
    );
  }
  if (turn.status === "dispatched") {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "TurnStreaming",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { turnId: turn.id, threadId: turn.threadId },
    });
  }
  const ordinal = getNextOrdinal(state, command.threadId);
  const item: ToolCallItem = {
    kind: "toolCall",
    id: command.toolCallId,
    threadId: command.threadId,
    turnId: command.turnId,
    acpToolCallId: command.acpToolCallId,
    toolName: command.toolName,
    toolKind: command.toolKind,
    status: "running",
    inputSummary: command.inputSummary,
    outputSummary: null,
    outputBlobSha256: null,
    ordinal,
    createdAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: turn.id,
    eventType: "ToolCallStarted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { item, ordinal },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordToolCallUpdated(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordToolCallUpdated" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const tc = state.toolCalls[command.toolCallId];
  if (!tc || tc.turnId !== command.turnId) {
    throw new OrchestratorError("NOT_FOUND", `ToolCall ${command.toolCallId} not found`);
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: command.turnId,
    eventType: "ToolCallUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      toolCallId: tc.id,
      threadId: tc.threadId,
      turnId: tc.turnId,
      ...(command.toolName !== undefined ? { toolName: command.toolName } : {}),
      ...(command.toolKind !== undefined ? { toolKind: command.toolKind } : {}),
      ...(command.inputSummary !== undefined ? { inputSummary: command.inputSummary } : {}),
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordToolCallCompleted(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordToolCallCompleted" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const tc = state.toolCalls[command.toolCallId];
  if (!tc || tc.turnId !== command.turnId) {
    throw new OrchestratorError("NOT_FOUND", `ToolCall ${command.toolCallId} not found`);
  }
  events.push(makeToolCallCompletedEvent(ctx, command.projectId, tc, command));
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordMediaArtifacts(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordMediaArtifacts" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const eventProjectId = command.projectId === CHAT_SCOPE ? CHAT_SCOPE : command.projectId;
  if (eventProjectId !== CHAT_SCOPE && !state.projects[eventProjectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${eventProjectId} not found`);
  }
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== eventProjectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in ${eventProjectId}`,
    );
  }
  if (command.artifacts.length > 0) {
    emitMediaArtifactsRecorded(
      ctx,
      command.projectId,
      thread.repoId ?? null,
      thread.id,
      command.artifacts,
      ctx.now,
      events,
    );
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideEvictMediaArtifacts(
  state: OrchestratorState,
  command: Extract<Command, { type: "EvictMediaArtifacts" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const eventProjectId = command.projectId === CHAT_SCOPE ? CHAT_SCOPE : command.projectId;
  if (eventProjectId !== CHAT_SCOPE && !state.projects[eventProjectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${eventProjectId} not found`);
  }
  const payloadProjectId = eventProjectId === CHAT_SCOPE ? null : eventProjectId;
  const seen = new Set<string>();
  const evictableIds: string[] = [];
  for (const rawId of command.artifactIds) {
    const artifactId = rawId.trim();
    if (!artifactId || seen.has(artifactId)) {
      continue;
    }
    seen.add(artifactId);
    const existing = state.mediaArtifacts[artifactId];
    if (
      existing &&
      existing.projectId === payloadProjectId &&
      existing.availability !== "evicted"
    ) {
      evictableIds.push(artifactId);
    }
  }
  if (evictableIds.length > 0) {
    events.push({
      eventId: ctx.nextId(),
      projectId: eventProjectId,
      repoId: null,
      aggregateKind: "media",
      aggregateId: evictableIds[0] as string,
      eventType: "MediaArtifactsEvicted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: command.evictedAt,
      payload: {
        projectId: payloadProjectId,
        artifactIds: evictableIds,
        evictedAt: command.evictedAt,
        reason: command.reason,
      },
    });
  }
  return finalizeDecision(state, events, outboxEffects);
}
