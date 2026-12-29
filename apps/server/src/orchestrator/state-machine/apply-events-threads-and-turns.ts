import { type DomainEvent, inferModelFamily } from "@anyprojects/contracts";
import { isTurnActive } from "../turn-status.js";
import type { EventDraft } from "./event-draft.js";
import { isAutonomousTrigger, mergeModelFamilies, pruneSpawnDedupKeys } from "./state-helpers.js";
export function applyThreadCreated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ThreadCreated" }>,
): void {
  const { thread } = event.payload;
  const prevThread = draft.threads[thread.id];
  const usedFamilies = mergeModelFamilies(
    thread.usedFamilies,
    inferModelFamily(thread.preferredEngine, thread.preferredModel),
    thread.routing?.family,
  );
  draft.mutThreads()[thread.id] = {
    ...thread,
    ...(thread.role === "worker" && thread.repoId === undefined
      ? { repoId: draft.findCurrentPrimaryRepoId(thread.projectId) }
      : {}),
    usedFamilies,
  };
  draft.mutNextOrdinal()[thread.id] = draft.nextOrdinalByThread[thread.id] ?? 0;
  if (draft.idx) {
    if (prevThread) {
      draft.removeThreadFromRoleIndexes(prevThread);
      if (prevThread.projectId !== thread.projectId) {
        draft.idx.threadIdsByProject.delete(prevThread.projectId, thread.id);
      }
    }
    draft.idx.threadIdsByProject.add(thread.projectId, thread.id);
    draft.addThreadToRoleIndexes(thread);
    if (prevThread?.role === "coordinator" || thread.role === "coordinator") {
      draft.syncPrimaryCoordinator(thread.projectId);
      if (prevThread && prevThread.projectId !== thread.projectId) {
        draft.syncPrimaryCoordinator(prevThread.projectId);
      }
    }
  }
}

export function applyThreadPermissionModeUpdated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ThreadPermissionModeUpdated" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (existing)
    draft.mutThreads()[existing.id] = {
      ...existing,
      permissionMode: event.payload.permissionMode,
      revision: existing.revision + 1,
      updatedAt: event.createdAt,
    };
}

export function applyThreadEngineSwitched(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ThreadEngineSwitched" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (!existing) {
    return;
  }
  const usedFamilies = mergeModelFamilies(
    existing.usedFamilies,
    inferModelFamily(existing.preferredEngine, existing.preferredModel),
    inferModelFamily(event.payload.engine, event.payload.model),
  );
  if (draft.idx) {
    const chipIds = draft.idx.getBtwChipsForWorker(existing.id);
    if (chipIds) {
      for (const chipId of chipIds) {
        const chip = draft.btwChips[chipId];
        if (chip && chip.engine !== event.payload.engine) {
          draft.mutBtwChips()[chipId] = { ...chip, engine: event.payload.engine };
        }
      }
    }
  } else {
    for (const chipId in draft.btwChips) {
      const chip = draft.btwChips[chipId];
      if (chip && chip.workerThreadId === existing.id && chip.engine !== event.payload.engine) {
        draft.mutBtwChips()[chipId] = { ...chip, engine: event.payload.engine };
      }
    }
  }
  const existingPendingHandover = draft.pendingHandoverByThread[existing.id];
  if (existingPendingHandover && existingPendingHandover.targetEngine !== event.payload.engine) {
    delete draft.mutPendingHandover()[existing.id];
  }
  draft.mutThreads()[existing.id] = {
    ...existing,
    preferredEngine: event.payload.engine,
    preferredModel: event.payload.model,
    preferredEffort: event.payload.effort,
    usedFamilies,
    revision: existing.revision + 1,
    updatedAt: event.createdAt,
  };
}

export function applyThreadStatusChanged(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ThreadStatusChanged" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (!existing) {
    return;
  }
  draft.syncBtwStatus(existing.id, event.payload.status);
  if (event.payload.status === "archived" && draft.pendingHandoverByThread[existing.id]) {
    delete draft.mutPendingHandover()[existing.id];
  }
  draft.mutThreads()[existing.id] = {
    ...existing,
    status: event.payload.status,
    revision: existing.revision + 1,
    updatedAt: event.createdAt,
  };
  draft.updateWorkerRunningIndex(existing, existing.status, event.payload.status);
  if (event.payload.status === "archived") {
    draft.pruneHistoryForThread(existing.id);
    const nextDedup = pruneSpawnDedupKeys(
      draft.spawnDedupKeys,
      (_key, entry) => entry.workerThreadId === existing.id,
    );
    if (nextDedup !== draft.spawnDedupKeys) {
      draft.spawnDedupKeys = nextDedup;
      draft.changed = true;
    }
  }
}

export function applyTurnRequested(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "TurnRequested" }>,
): void {
  const { turn } = event.payload;
  const thread = draft.threads[turn.threadId];
  if (thread?.role === "coordinator" || turn.threadId === `triage:${event.projectId}`) {
    if (turn.triggerKind === "user") {
      draft.mutAutonomousTurns()[event.projectId] = 0;
    } else if (isAutonomousTrigger(turn.triggerKind)) {
      const prev = draft.autonomousTurnsSinceUserByProject[event.projectId] ?? 0;
      draft.mutAutonomousTurns()[event.projectId] = prev + 1;
    }
  }
  if (thread && turn.triggerKind === "user" && (thread.repairAttemptsSinceUser ?? 0) !== 0) {
    draft.mutThreads()[thread.id] = {
      ...thread,
      repairAttemptsSinceUser: 0,
      updatedAt: event.createdAt,
    };
  }
  if (draft.pendingHandoverByThread[turn.threadId]) {
    delete draft.mutPendingHandover()[turn.threadId];
  }
  draft.mutTurns()[turn.id] = turn;
  if (draft.idx) {
    draft.idx.markThreadHasTurn(turn.threadId);
    if (typeof turn.ordinal === "number") {
      draft.idx.maxTurnOrdinal(turn.threadId, turn.ordinal);
    }
    if (isTurnActive(turn.status)) {
      draft.idx.activeTurnIdsByThread.add(turn.threadId, turn.id);
    }
  }
}

export function applyTurnDispatched(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "TurnDispatched" }>,
): void {
  const existing = draft.turns[event.payload.turnId];
  if (!existing) {
    return;
  }
  draft.mutTurns()[existing.id] = {
    ...existing,
    status: "dispatched",
    engineSessionId: event.payload.engineSessionId,
    startCheckpointRef: event.payload.startCheckpointRef,
    preambleBlobSha256: event.payload.preambleBlobSha256,
    ...(event.payload.executionEngine
      ? {
          executionEngine: event.payload.executionEngine,
          executionModel: event.payload.executionModel ?? null,
          executionEffort: event.payload.executionEffort ?? null,
        }
      : {}),
  };
}

export function applyTurnStreaming(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "TurnStreaming" }>,
): void {
  const existing = draft.turns[event.payload.turnId];
  if (!existing) {
    return;
  }
  draft.mutTurns()[existing.id] = {
    ...existing,
    status: "streaming",
  };
}

export function applyTurnAttention(
  draft: EventDraft,
  event: Extract<
    DomainEvent,
    {
      eventType: "TurnUsageRecorded" | "TurnDispositionDeclared" | "BackgroundTurnFeedbackRecorded";
    }
  >,
): void {
  const turn = draft.turns[event.payload.turnId];
  if (turn) draft.mutTurns()[turn.id] = { ...turn, ...event.payload.attention };
}

export function applyTurnCompleted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "TurnCompleted" }>,
): void {
  const existing = draft.turns[event.payload.turnId];
  if (!existing) {
    return;
  }
  const existingThread = draft.threads[existing.threadId];
  if (
    existingThread &&
    (event.payload.endCheckpointRef || existingThread.pendingVerificationTurnId === existing.id)
  ) {
    draft.mutThreads()[existingThread.id] = {
      ...existingThread,
      ...(event.payload.endCheckpointRef
        ? { latestCheckpointRef: event.payload.endCheckpointRef }
        : {}),
      ...(existingThread.pendingVerificationTurnId === existing.id
        ? { pendingVerificationTurnId: null }
        : {}),
      updatedAt: event.createdAt,
    };
  }
  draft.mutTurns()[existing.id] = {
    ...existing,
    ...(event.payload.disposition !== undefined
      ? {
          disposition: event.payload.disposition,
          dispositionReason: event.payload.dispositionReason ?? null,
          dispositionHeadline: event.payload.dispositionHeadline ?? null,
        }
      : {}),
    ...(event.payload.madeProgress !== undefined
      ? { madeProgress: event.payload.madeProgress }
      : {}),
    ...(event.payload.reportedTokens !== undefined
      ? { reportedTokens: event.payload.reportedTokens }
      : {}),
    status: "completed",
    endCheckpointRef: event.payload.endCheckpointRef,
    endedAt: event.payload.endedAt,
  };
  if (draft.idx) {
    draft.idx.activeTurnIdsByThread.delete(existing.threadId, existing.id);
  }
  {
    const prefix = `${event.projectId}::${existing.id}::`;
    const nextDedup = pruneSpawnDedupKeys(draft.spawnDedupKeys, (key) => key.startsWith(prefix));
    if (nextDedup !== draft.spawnDedupKeys) {
      draft.spawnDedupKeys = nextDedup;
      draft.changed = true;
    }
  }
}

export function applyTurnFailed(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "TurnFailed" }>,
): void {
  const existing = draft.turns[event.payload.turnId];
  if (!existing) {
    return;
  }
  const existingThread = draft.threads[existing.threadId];
  if (
    existingThread &&
    (event.payload.endCheckpointRef || existingThread.pendingVerificationTurnId === existing.id)
  ) {
    draft.mutThreads()[existingThread.id] = {
      ...existingThread,
      ...(event.payload.endCheckpointRef
        ? { latestCheckpointRef: event.payload.endCheckpointRef }
        : {}),
      ...(existingThread.pendingVerificationTurnId === existing.id
        ? { pendingVerificationTurnId: null }
        : {}),
      updatedAt: event.createdAt,
    };
  }
  draft.mutTurns()[existing.id] = {
    ...existing,
    ...(event.payload.disposition !== undefined
      ? {
          disposition: event.payload.disposition,
          dispositionReason: event.payload.dispositionReason ?? null,
          dispositionHeadline: event.payload.dispositionHeadline ?? null,
        }
      : {}),
    ...(event.payload.madeProgress !== undefined
      ? { madeProgress: event.payload.madeProgress }
      : {}),
    ...(event.payload.reportedTokens !== undefined
      ? { reportedTokens: event.payload.reportedTokens }
      : {}),
    status: "failed",
    errorKind: event.payload.errorKind,
    errorDetail: event.payload.errorDetail,
    endCheckpointRef: event.payload.endCheckpointRef,
    endedAt: event.payload.endedAt,
  };
  if (draft.idx) {
    draft.idx.activeTurnIdsByThread.delete(existing.threadId, existing.id);
  }
  {
    const prefix = `${event.projectId}::${existing.id}::`;
    const nextDedup = pruneSpawnDedupKeys(draft.spawnDedupKeys, (key) => key.startsWith(prefix));
    if (nextDedup !== draft.spawnDedupKeys) {
      draft.spawnDedupKeys = nextDedup;
      draft.changed = true;
    }
  }
}

export function applyTurnInterrupted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "TurnInterrupted" }>,
): void {
  const existing = draft.turns[event.payload.turnId];
  if (!existing) {
    return;
  }
  const existingThread = draft.threads[existing.threadId];
  if (existingThread && existingThread.pendingVerificationTurnId === existing.id) {
    draft.mutThreads()[existingThread.id] = {
      ...existingThread,
      pendingVerificationTurnId: null,
      updatedAt: event.createdAt,
    };
  }
  if (
    (event.payload.clearPendingHandover === true || event.payload.reason === "cancelled_by_user") &&
    draft.pendingHandoverByThread[existing.threadId]
  ) {
    delete draft.mutPendingHandover()[existing.threadId];
  }
  draft.mutTurns()[existing.id] = {
    ...existing,
    ...(event.payload.disposition !== undefined
      ? {
          disposition: event.payload.disposition,
          dispositionReason: event.payload.dispositionReason ?? null,
          dispositionHeadline: event.payload.dispositionHeadline ?? null,
        }
      : {}),
    ...(event.payload.madeProgress !== undefined
      ? { madeProgress: event.payload.madeProgress }
      : {}),
    ...(event.payload.reportedTokens !== undefined
      ? { reportedTokens: event.payload.reportedTokens }
      : {}),
    status: "interrupted",
    errorDetail: event.payload.reason,
    endedAt: event.payload.endedAt,
  };
  if (draft.idx) {
    draft.idx.activeTurnIdsByThread.delete(existing.threadId, existing.id);
  }
  {
    const prefix = `${event.projectId}::${existing.id}::`;
    const nextDedup = pruneSpawnDedupKeys(draft.spawnDedupKeys, (key) => key.startsWith(prefix));
    if (nextDedup !== draft.spawnDedupKeys) {
      draft.spawnDedupKeys = nextDedup;
      draft.changed = true;
    }
  }
}
