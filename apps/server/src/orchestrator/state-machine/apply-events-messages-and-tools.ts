import type { DomainEvent } from "@anyprojects/contracts";
import type { EventDraft } from "./event-draft.js";
import { isThreadHistoryPruned } from "./state-helpers.js";
export function applyMessageStarted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "MessageStarted" }>,
): void {
  const { item, ordinal } = event.payload;
  const currentNext = draft.nextOrdinalByThread[item.threadId] ?? 0;
  draft.mutNextOrdinal()[item.threadId] = Math.max(currentNext, ordinal + 1);
  if (
    item.status === "streaming" ||
    !isThreadHistoryPruned(draft.threads[item.threadId], draft.projects)
  ) {
    draft.mutMessages()[item.id] = {
      ...item,
      ordinal,
      createdAt: item.createdAt ?? event.createdAt,
    };
    if (draft.idx && item.status === "streaming") {
      draft.idx.streamingMessagesByTurn.add(item.turnId, item.id);
    }
  }
}

export function applyMessageModelResolved(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "MessageModelResolved" }>,
): void {
  const { messageId, model } = event.payload;
  const existing = draft.messages[messageId];
  if (existing && existing.model !== model) draft.mutMessages()[messageId] = { ...existing, model };
}

export function applyMessageCompleted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "MessageCompleted" }>,
): void {
  const existing = draft.messages[event.payload.messageId];
  if (!existing) {
    return;
  }
  if (draft.idx && existing.status === "streaming") {
    draft.idx.streamingMessagesByTurn.delete(existing.turnId, existing.id);
  }
  if (isThreadHistoryPruned(draft.threads[existing.threadId], draft.projects)) {
    delete draft.mutMessages()[existing.id];
  } else {
    draft.mutMessages()[existing.id] = {
      ...existing,
      status: "complete",
      ...(event.payload.model ? { model: event.payload.model } : {}),
      text: event.payload.text,
    };
  }
}

export function applyMessageInterrupted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "MessageInterrupted" }>,
): void {
  const existing = draft.messages[event.payload.messageId];
  if (!existing) {
    return;
  }
  if (draft.idx && existing.status === "streaming") {
    draft.idx.streamingMessagesByTurn.delete(existing.turnId, existing.id);
  }
  if (isThreadHistoryPruned(draft.threads[existing.threadId], draft.projects)) {
    delete draft.mutMessages()[existing.id];
  } else {
    draft.mutMessages()[existing.id] = {
      ...existing,
      status: "interrupted",
      text: event.payload.text,
    };
  }
}

export function applyHtmlArtifactPresented(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "HtmlArtifactPresented" }>,
): void {
  const { threadId, ordinal } = event.payload.item;
  draft.mutNextOrdinal()[threadId] = Math.max(
    draft.nextOrdinalByThread[threadId] ?? 0,
    ordinal + 1,
  );
}

export function applyToolCallStarted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ToolCallStarted" }>,
): void {
  const { item, ordinal } = event.payload;
  const currentNext = draft.nextOrdinalByThread[item.threadId] ?? 0;
  draft.mutNextOrdinal()[item.threadId] = Math.max(currentNext, ordinal + 1);
  const prev = draft.toolCalls[item.id];
  if (draft.idx && prev) {
    draft.idx.runningToolCallsByTurn.delete(prev.turnId, prev.id);
  }
  if (
    item.status === "running" ||
    !isThreadHistoryPruned(draft.threads[item.threadId], draft.projects)
  ) {
    if (draft.idx && item.status === "running") {
      draft.idx.runningToolCallsByTurn.add(item.turnId, item.id);
    }
    draft.mutToolCalls()[item.id] = {
      ...item,
      failureAttribution: item.failureAttribution ?? null,
      outputSummary: item.outputSummary ?? null,
      ordinal,
      createdAt: item.createdAt ?? event.createdAt,
    };
  } else if (prev) {
    delete draft.mutToolCalls()[item.id];
  }
}

export function applyToolCallUpdated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ToolCallUpdated" }>,
): void {
  const existing = draft.toolCalls[event.payload.toolCallId];
  if (!existing) {
    return;
  }
  draft.mutToolCalls()[existing.id] = {
    ...existing,
    ...(event.payload.toolName !== undefined ? { toolName: event.payload.toolName } : {}),
    ...(event.payload.toolKind !== undefined ? { toolKind: event.payload.toolKind } : {}),
    ...(event.payload.inputSummary !== undefined
      ? { inputSummary: event.payload.inputSummary }
      : {}),
  };
}

export function applyToolCallCompleted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ToolCallCompleted" }>,
): void {
  const existing = draft.toolCalls[event.payload.toolCallId];
  if (!existing) {
    return;
  }
  draft.idx?.runningToolCallsByTurn.delete(existing.turnId, existing.id);
  if (isThreadHistoryPruned(draft.threads[existing.threadId], draft.projects)) {
    delete draft.mutToolCalls()[existing.id];
  } else {
    draft.mutToolCalls()[existing.id] = {
      ...existing,
      status: event.payload.status,
      failureAttribution: event.payload.failureAttribution ?? null,
      outputSummary: event.payload.outputSummary ?? null,
      outputBlobSha256: event.payload.outputBlobSha256,
      ...(event.payload.toolName !== undefined ? { toolName: event.payload.toolName } : {}),
      ...(event.payload.toolKind !== undefined ? { toolKind: event.payload.toolKind } : {}),
      ...(event.payload.inputSummary !== undefined
        ? { inputSummary: event.payload.inputSummary }
        : {}),
    };
  }
}

export function applyMediaArtifactsRecorded(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "MediaArtifactsRecorded" }>,
): void {
  for (const artifact of event.payload.artifacts) {
    draft.mutMediaArtifacts()[artifact.id] = artifact;
  }
}

export function applyMediaArtifactsEvicted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "MediaArtifactsEvicted" }>,
): void {
  for (const artifactId of event.payload.artifactIds) {
    const existing = draft.mediaArtifacts[artifactId];
    if (existing && existing.availability !== "evicted") {
      draft.mutMediaArtifacts()[artifactId] = { ...existing, availability: "evicted" };
    }
  }
}
