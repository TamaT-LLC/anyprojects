import { type DomainEvent, inferModelFamily } from "@anyprojects/contracts";
import type { EventDraft } from "./event-draft.js";
import { mergeModelFamilies, resolveFailoverTrustLevelFromTurns } from "./state-helpers.js";
export function applyWorkerRouted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "WorkerRouted" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (!existing) {
    return;
  }
  const usedFamilies = mergeModelFamilies(
    existing.usedFamilies,
    inferModelFamily(existing.preferredEngine, existing.preferredModel),
    event.payload.routing.family,
  );
  draft.mutThreads()[existing.id] = {
    ...existing,
    routing: event.payload.routing,
    usedFamilies,
    updatedAt: event.createdAt,
  };
  if (draft.idx) {
    if (existing.routing?.slot === "review" && existing.routing.reviewOfThreadId) {
      draft.idx.reviewThreadsByTarget.delete(existing.routing.reviewOfThreadId, existing.id);
    }
    if (event.payload.routing.slot === "review" && event.payload.routing.reviewOfThreadId) {
      draft.idx.reviewThreadsByTarget.add(event.payload.routing.reviewOfThreadId, existing.id);
    }
  }
}

export function applyBtwSpawned(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "BtwSpawned" }>,
): void {
  const { chip, ordinal } = event.payload;
  const currentNext = draft.nextOrdinalByThread[chip.threadId] ?? 0;
  draft.mutBtwChips()[chip.id] = chip;
  draft.mutNextOrdinal()[chip.threadId] = Math.max(currentNext, ordinal + 1);
  if (draft.idx) {
    draft.idx.btwChipsByWorker.add(chip.workerThreadId, chip.id);
  }
}

export function applyArenaChange(
  draft: EventDraft,
  event: Extract<
    DomainEvent,
    { eventType: "ArenaStarted" | "ArenaUpdated" | "ArenaWinnerAdopted" | "ArenaDiscarded" }
  >,
): void {
  const { arena } = event.payload;
  const prevArena = draft.arenas[arena.id];
  const repoId =
    arena.repoId ??
    prevArena?.repoId ??
    draft.findCurrentPrimaryRepoId(arena.projectId) ??
    undefined;
  const nextArena = arena.repoId === undefined && repoId ? { ...arena, repoId } : arena;
  draft.mutArenas()[arena.id] = nextArena;
  if (draft.idx) {
    if (
      prevArena?.dedupKey &&
      (prevArena.projectId !== nextArena.projectId || prevArena.dedupKey !== nextArena.dedupKey)
    ) {
      if (draft.idx.deleteArenaDedupKey(prevArena.projectId, prevArena.dedupKey, prevArena.id)) {
        for (const existingId in draft.arenas) {
          const candidate = draft.arenas[existingId];
          if (
            candidate &&
            candidate.projectId === prevArena.projectId &&
            candidate.dedupKey === prevArena.dedupKey
          ) {
            draft.idx.setArenaDedupKey(candidate.projectId, candidate.dedupKey, candidate.id);
            break;
          }
        }
      }
    }
    if (nextArena.dedupKey) {
      draft.idx.setArenaDedupKey(nextArena.projectId, nextArena.dedupKey, nextArena.id);
    }
  }
}

export function applyEngineCircuitUpdated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "EngineCircuitUpdated" }>,
): void {
  const { circuit } = event.payload;
  draft.mutEngineCircuits()[circuit.engine] = circuit;
}

export function applyFailover(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "FailoverSuggested" | "FailoverResolved" }>,
): void {
  const { suggestion } = event.payload;
  if (suggestion.status === "accepted" && suggestion.suggestedEngine !== null) {
    const activeIds = draft.idx?.getActiveTurnsForThread(suggestion.threadId);
    draft.mutPendingHandover()[suggestion.threadId] = {
      suggestionId: suggestion.id,
      failedEngine: suggestion.failedEngine,
      targetEngine: suggestion.suggestedEngine,
      reason: suggestion.reason,
      isAuto: event.eventType === "FailoverSuggested",
      trustLevel:
        suggestion.trustLevel ??
        resolveFailoverTrustLevelFromTurns(draft.turns, suggestion.threadId, activeIds),
    };
  } else if (
    suggestion.status === "dismissed" &&
    draft.pendingHandoverByThread[suggestion.threadId]?.suggestionId === suggestion.id
  ) {
    delete draft.mutPendingHandover()[suggestion.threadId];
  }
  draft.mutFailoverSuggestions()[suggestion.id] = suggestion;
  if (draft.idx) {
    if (suggestion.status === "pending") {
      draft.idx.pendingFailoversByThread.add(suggestion.threadId, suggestion.id);
    } else {
      draft.idx.pendingFailoversByThread.delete(suggestion.threadId, suggestion.id);
    }
  }
}

export function applyRoutingOutcomeRecorded(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "RoutingOutcomeRecorded" }>,
): void {
  const { outcome } = event.payload;
  draft.mutRoutingOutcomes()[outcome.id] = outcome;
}
