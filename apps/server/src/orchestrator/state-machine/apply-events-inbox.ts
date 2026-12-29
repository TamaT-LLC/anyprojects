import type { DomainEvent, ThreadStatus } from "@anyprojects/contracts";
import type { EventDraft } from "./event-draft.js";
import { isArrayIndexKey } from "./state-index.js";
import { recordSubscriptionDedupeKey } from "./subscriptions.js";
export function applyInboxItemEnqueued(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "InboxItemEnqueued" }>,
): void {
  const { item, supersededItemIds } = event.payload;
  const target = draft.mutInboxItems();
  for (const oldId of supersededItemIds) {
    const oldItem = target[oldId];
    if (oldItem) {
      if (draft.idx) {
        if (oldItem.status === "pending") {
          draft.idx.pendingInboxByThread.delete(oldItem.threadId, oldId);
        } else if (oldItem.status === "delivered" && oldItem.deliveredTurnId !== null) {
          draft.idx.deliveredInboxByTurn.delete(oldItem.deliveredTurnId, oldId);
        }
      }
      target[oldId] = { ...oldItem, status: "superseded" };
    }
  }
  const prevItem = target[item.id];
  if (draft.idx && prevItem) {
    if (prevItem.status === "pending") {
      draft.idx.pendingInboxByThread.delete(prevItem.threadId, prevItem.id);
    } else if (prevItem.status === "delivered" && prevItem.deliveredTurnId !== null) {
      draft.idx.deliveredInboxByTurn.delete(prevItem.deliveredTurnId, prevItem.id);
    }
  }
  target[item.id] =
    item.kind === "worker_finished" || item.kind === "worker_question"
      ? { ...item, receivedAt: item.receivedAt ?? event.createdAt }
      : item;
  if (draft.idx) {
    if (item.status === "pending") {
      draft.idx.pendingInboxByThread.add(item.threadId, item.id);
      if (prevItem !== undefined || isArrayIndexKey(item.id)) {
        draft.idx.pendingInboxByThread.canonicalizeKey(item.threadId, target);
      }
    } else if (item.status === "delivered" && item.deliveredTurnId !== null) {
      draft.idx.deliveredInboxByTurn.add(item.deliveredTurnId, item.id);
      draft.idx.deliveredInboxByTurn.canonicalizeKey(item.deliveredTurnId, target);
    }
  }
}

export function applyInboxBatchDelivered(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "InboxBatchDelivered" }>,
): void {
  const { turnId, itemIds } = event.payload;
  const target = draft.mutInboxItems();
  for (const id of itemIds) {
    const existing = target[id];
    if (existing) {
      if (draft.idx) {
        if (existing.status === "pending") {
          draft.idx.pendingInboxByThread.delete(existing.threadId, id);
        } else if (existing.status === "delivered" && existing.deliveredTurnId !== null) {
          draft.idx.deliveredInboxByTurn.delete(existing.deliveredTurnId, id);
        }
        draft.idx.deliveredInboxByTurn.add(turnId, id);
      }
      target[id] = {
        ...existing,
        status: "delivered",
        deliveredTurnId: turnId,
      };
    }
  }
  if (draft.idx) {
    draft.idx.deliveredInboxByTurn.canonicalizeKey(turnId, target);
  }
}

export function applyInboxBatchRequeued(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "InboxBatchRequeued" }>,
): void {
  const { itemIds } = event.payload;
  const target = draft.mutInboxItems();
  let singleTouchedThreadId: string | null = null;
  let touchedThreadIds: Set<string> | null = null;
  for (const id of itemIds) {
    const existing = target[id];
    if (existing) {
      if (draft.idx) {
        if (existing.status === "delivered" && existing.deliveredTurnId !== null) {
          draft.idx.deliveredInboxByTurn.delete(existing.deliveredTurnId, id);
        }
        draft.idx.pendingInboxByThread.add(existing.threadId, id);
        if (singleTouchedThreadId === null) {
          singleTouchedThreadId = existing.threadId;
        } else if (singleTouchedThreadId !== existing.threadId) {
          if (!touchedThreadIds) {
            touchedThreadIds = new Set<string>([singleTouchedThreadId]);
          }
          touchedThreadIds.add(existing.threadId);
        }
      }
      target[id] = {
        ...existing,
        status: "pending",
        deliveredTurnId: null,
      };
    }
  }
  if (draft.idx) {
    if (touchedThreadIds) {
      for (const tid of touchedThreadIds) {
        draft.idx.pendingInboxByThread.canonicalizeKey(tid, target);
      }
    } else if (singleTouchedThreadId !== null) {
      draft.idx.pendingInboxByThread.canonicalizeKey(singleTouchedThreadId, target);
    }
  }
}

export function applyAutonomousLoopPaused(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "AutonomousLoopPaused" }>,
): void {
  draft.mutAutonomousTurns()[event.projectId] = event.payload.consecutiveTurns;
  draft.mutAutonomousPaused()[event.projectId] = true;
}

export function applyAutonomousLoopResumed(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "AutonomousLoopResumed" }>,
): void {
  draft.mutAutonomousTurns()[event.projectId] = event.payload.consecutiveTurns;
  draft.mutAutonomousPaused()[event.projectId] = false;
}

export function applyCoordinatorViolationRecorded(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "CoordinatorViolationRecorded" }>,
): void {
  const { violation } = event.payload;
  const prev = draft.violations[event.projectId] ?? [];
  draft.mutViolations()[event.projectId] = [...prev, violation];
}

export function applySubscriptionChange(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "SubscriptionCreated" | "SubscriptionUpdated" }>,
): void {
  const { subscription } = event.payload;
  draft.mutSubscriptions()[subscription.id] = subscription;
}

export function applySubscriptionDeleted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "SubscriptionDeleted" }>,
): void {
  const { subscriptionId } = event.payload;
  if (!draft.subscriptions[subscriptionId]) {
    return;
  }
  delete draft.mutSubscriptions()[subscriptionId];
  if (draft.subscriptionDedupeKeys[subscriptionId]) {
    delete draft.mutSubscriptionDedupeKeys()[subscriptionId];
  }
}

export function applySubscriptionTriggered(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "SubscriptionTriggered" }>,
): void {
  const { subscription, trigger, inboxItemId } = event.payload;
  draft.mutSubscriptions()[subscription.id] = subscription;
  if (inboxItemId !== null) {
    const prevBucket = draft.subscriptionDedupeKeys[subscription.id];
    const nextBucket = recordSubscriptionDedupeKey(prevBucket, trigger.dedupeKey, inboxItemId);
    if (nextBucket !== prevBucket) {
      draft.mutSubscriptionDedupeKeys()[subscription.id] = nextBucket;
    }
  }
}

export function applyReminderScheduled(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ReminderScheduled" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (!existing) {
    return;
  }
  draft.mutThreads()[existing.id] = {
    ...existing,
    status: existing.role === "coordinator" ? existing.status : "reminded",
    remindAt: event.payload.remindAt,
    scheduledBy: event.payload.scheduledBy ?? "user",
    remindNote: event.payload.note,
    revision: existing.revision + 1,
    updatedAt: event.createdAt,
  };
  if (existing.role === "coordinator") return;
  draft.syncBtwStatus(existing.id, "reminded");
  draft.updateWorkerRunningIndex(existing, existing.status, "reminded");
}

export function applyReminderCancelled(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ReminderCancelled" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (!existing) {
    return;
  }
  const nextStatus: ThreadStatus = existing.status === "reminded" ? "idle" : existing.status;
  draft.mutThreads()[existing.id] = {
    ...existing,
    status: nextStatus,
    remindAt: null,
    scheduledBy: "user",
    remindNote: null,
    revision: existing.revision + 1,
    updatedAt: event.createdAt,
  };
  draft.syncBtwStatus(existing.id, nextStatus);
  draft.updateWorkerRunningIndex(existing, existing.status, nextStatus);
}

export function applyReminderTriggered(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ReminderTriggered" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (!existing) {
    return;
  }
  const nextStatus: ThreadStatus = existing.status === "reminded" ? "idle" : existing.status;
  draft.mutThreads()[existing.id] = {
    ...existing,
    status: nextStatus,
    remindAt: null,
    scheduledBy: "user",
    remindNote: null,
    revision: existing.revision + 1,
    updatedAt: event.createdAt,
  };
  draft.syncBtwStatus(existing.id, nextStatus);
  draft.updateWorkerRunningIndex(existing, existing.status, nextStatus);
}
