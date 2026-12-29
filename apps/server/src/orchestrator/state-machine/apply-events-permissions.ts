import type { DomainEvent } from "@anyprojects/contracts";
import type { EventDraft } from "./event-draft.js";
export function applyPrivilegedCommand(
  draft: EventDraft,
  event: Extract<
    DomainEvent,
    {
      eventType:
        | "PrivilegedCommandRequested"
        | "PrivilegedCommandResolved"
        | "PrivilegedCommandStarted"
        | "PrivilegedCommandFinished"
        | "PrivilegedCommandCancelled"
        | "PrivilegedCommandExpired"
        | "PrivilegedCommandInterrupted";
    }
  >,
): void {
  const item = event.payload.command;
  const active = { ...draft.privilegedCommands };
  if (
    item.status === "awaiting_approval" ||
    item.status === "approved" ||
    item.status === "started"
  )
    active[item.operationId] = item;
  else delete active[item.operationId];
  draft.changed = true;
  draft.privilegedCommands = active;
}

export function applyPermissionRequested(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "PermissionRequested" }>,
): void {
  const { permission } = event.payload;
  draft.mutPermissions()[permission.id] = permission;
  if (draft.idx && permission.status === "pending") {
    draft.idx.pendingPermissionsByThread.add(permission.threadId, permission.id);
    draft.idx.pendingPermissionsByTurn.add(permission.turnId, permission.id);
  }
}

export function applyPermissionResolved(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "PermissionResolved" }>,
): void {
  const existing = draft.permissions[event.payload.permissionId];
  if (!existing) {
    return;
  }
  draft.mutPermissions()[existing.id] = {
    ...existing,
    status: event.payload.decision,
    resolvedAt: event.payload.resolvedAt,
  };
  if (draft.idx && existing.status === "pending") {
    draft.idx.pendingPermissionsByThread.delete(existing.threadId, existing.id);
    draft.idx.pendingPermissionsByTurn.delete(existing.turnId, existing.id);
  }
}

export function applyPermissionCancelled(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "PermissionCancelled" }>,
): void {
  const existing = draft.permissions[event.payload.permissionId];
  if (!existing) {
    return;
  }
  draft.mutPermissions()[existing.id] = {
    ...existing,
    status: "cancelled",
    resolvedAt: event.payload.resolvedAt,
  };
  if (draft.idx && existing.status === "pending") {
    draft.idx.pendingPermissionsByThread.delete(existing.threadId, existing.id);
    draft.idx.pendingPermissionsByTurn.delete(existing.turnId, existing.id);
  }
}

export function applyPermissionExpired(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "PermissionExpired" }>,
): void {
  const existing = draft.permissions[event.payload.permissionId];
  if (!existing) {
    return;
  }
  draft.mutPermissions()[existing.id] = {
    ...existing,
    status: "expired",
    resolvedAt: event.payload.resolvedAt,
  };
  if (draft.idx && existing.status === "pending") {
    draft.idx.pendingPermissionsByThread.delete(existing.threadId, existing.id);
    draft.idx.pendingPermissionsByTurn.delete(existing.turnId, existing.id);
  }
}

export function applyElicitationRequested(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ElicitationRequested" }>,
): void {
  const { elicitation } = event.payload;
  draft.mutElicitations()[elicitation.id] = elicitation;
  if (draft.idx && elicitation.status === "pending") {
    draft.idx.pendingElicitationsByThread.add(elicitation.threadId, elicitation.id);
    draft.idx.pendingElicitationsByTurn.add(elicitation.turnId, elicitation.id);
  }
}

export function applyElicitationResolved(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ElicitationResolved" }>,
): void {
  const existing = draft.elicitations[event.payload.elicitationId];
  if (!existing) {
    return;
  }
  const nextStatus =
    event.payload.action === "accept"
      ? "accepted"
      : event.payload.action === "decline"
        ? "declined"
        : "cancelled";
  draft.mutElicitations()[existing.id] = {
    ...existing,
    status: nextStatus,
    deliveryStatus: "pending",
    responseAction: event.payload.action,
    responseContent: event.payload.responseContent,
    resolvedAt: event.payload.resolvedAt,
  };
  if (draft.idx && existing.status === "pending") {
    draft.idx.pendingElicitationsByThread.delete(existing.threadId, existing.id);
    draft.idx.pendingElicitationsByTurn.delete(existing.turnId, existing.id);
  }
}

export function applyElicitationDelivered(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ElicitationDelivered" }>,
): void {
  const existing = draft.elicitations[event.payload.elicitationId];
  if (!existing || existing.deliveryStatus === "delivered") {
    return;
  }
  draft.mutElicitations()[existing.id] = {
    ...existing,
    deliveryStatus: "delivered",
  };
}

export function applyElicitationDeliveryFailed(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ElicitationDeliveryFailed" }>,
): void {
  const existing = draft.elicitations[event.payload.elicitationId];
  const nextDeliveryStatus = event.payload.deliveryStatus ?? "failed";
  if (!existing || existing.deliveryStatus === nextDeliveryStatus) {
    return;
  }
  draft.mutElicitations()[existing.id] = {
    ...existing,
    deliveryStatus: nextDeliveryStatus,
  };
}

export function applyElicitationCancelled(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ElicitationCancelled" }>,
): void {
  const existing = draft.elicitations[event.payload.elicitationId];
  if (!existing) {
    return;
  }
  draft.mutElicitations()[existing.id] = {
    ...existing,
    status: "cancelled",
    resolvedAt: event.payload.resolvedAt,
  };
  if (draft.idx && existing.status === "pending") {
    draft.idx.pendingElicitationsByThread.delete(existing.threadId, existing.id);
    draft.idx.pendingElicitationsByTurn.delete(existing.turnId, existing.id);
  }
}

export function applyElicitationExpired(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ElicitationExpired" }>,
): void {
  const existing = draft.elicitations[event.payload.elicitationId];
  if (!existing) {
    return;
  }
  draft.mutElicitations()[existing.id] = {
    ...existing,
    status: "expired",
    resolvedAt: event.payload.resolvedAt,
  };
  if (draft.idx && existing.status === "pending") {
    draft.idx.pendingElicitationsByThread.delete(existing.threadId, existing.id);
    draft.idx.pendingElicitationsByTurn.delete(existing.turnId, existing.id);
  }
}
