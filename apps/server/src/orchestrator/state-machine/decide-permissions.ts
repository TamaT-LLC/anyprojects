import {
  CHAT_SCOPE,
  type Command,
  canBatchApprovePermission,
  type DomainEvent,
  type Elicitation,
  isElicitationAllowedForTurn,
  isValidPrivilegedArgv,
  isValidPrivilegedReason,
  type OutboxEffect,
  type Permission,
  type PrivilegedCommand,
  type PrivilegedCommandEvent,
  parsePermissionEscalationReason,
  responseContainsFreeformInput,
  type TrustLevel,
  validateElicitationResponse,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildElicitationDecision,
  buildPermissionDecisionFromAcp,
  emitInvalidateDecision,
  emitResolveDecisionEvent,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { isTurnActive } from "../turn-status.js";
import { finalizeDecision } from "./apply-events.js";
import {
  deriveRestoredThreadStatusAfterPermission,
  makeThreadStatusEvent,
} from "./state-helpers.js";
import { findTurnSubscriptionId } from "./subscriptions.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

function privilegedEvent(
  state: OrchestratorState,
  cmd: PrivilegedCommand,
  ctx: DecisionContext,
): PrivilegedCommandEvent {
  const { operationId, projectId } = cmd;
  const current = state.privilegedCommands[operationId];
  const base = {
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: "thread" as const,
    aggregateId: cmd.type === "RequestPrivilegedCommand" ? cmd.threadId : (current?.threadId ?? ""),
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
  };
  const invalid = (code = "invalid_input"): never => {
    throw new OrchestratorError("INVALID_STATE", code);
  };
  const entries = Object.values(state.privilegedCommands);
  if (cmd.type === "RequestPrivilegedCommand") {
    const { threadId, hostId, argv, cwd, reason, requestDigest, mutableInputs } = cmd;
    const thread = state.threads[threadId];
    if (
      !thread ||
      thread.projectId !== projectId ||
      projectId === CHAT_SCOPE ||
      thread.role === "coordinator" ||
      thread.readOnly ||
      thread.status === "archived" ||
      thread.routing?.slot === "review" ||
      thread.routing?.slot === "explore" ||
      resolveThreadTrustLevel(state, threadId) !== "trusted"
    )
      return invalid("forbidden");
    if (
      !isValidPrivilegedArgv(argv) ||
      !isValidPrivilegedReason(reason) ||
      !cwd.startsWith("/") ||
      !/^[a-f0-9]{64}$/.test(requestDigest) ||
      current
    )
      return invalid();
    if (entries.some((c) => c.threadId === threadId)) return invalid("thread_busy");
    if (entries.filter((c) => c.hostId === hostId && c.status === "awaiting_approval").length >= 8)
      return invalid("limit_reached");
    return {
      ...base,
      eventType: "PrivilegedCommandRequested",
      payload: {
        command: {
          operationId,
          projectId,
          hostId,
          threadId,
          argv,
          cwd,
          reason,
          requestDigest,
          mutableInputs,
          createdAt: ctx.now,
          updatedAt: ctx.now,
          approvalExpiresAt: ctx.now + 600000,
          status: "awaiting_approval",
          outcome: "not_started",
          commandMayHaveRun: false,
        },
      },
    };
  }
  if (!current || current.projectId !== projectId) return invalid();
  const item = { ...current, updatedAt: ctx.now };
  const pending = item.status === "awaiting_approval";
  switch (cmd.type) {
    case "ResolvePrivilegedCommand":
      if (!pending || cmd.requestDigest !== item.requestDigest) return invalid();
      if (ctx.now >= item.approvalExpiresAt) return invalid("expired");
      if (
        cmd.decision === "approved" &&
        entries.some((c) => c.hostId === item.hostId && c.status !== "awaiting_approval")
      )
        return invalid("limit_reached");
      return {
        ...base,
        eventType: "PrivilegedCommandResolved",
        payload: { command: { ...item, status: cmd.decision } },
      };
    case "StartPrivilegedCommand":
      if (item.status !== "approved") return invalid();
      return {
        ...base,
        eventType: "PrivilegedCommandStarted",
        payload: {
          command: { ...item, status: "started", outcome: "unknown", commandMayHaveRun: true },
        },
      };
    case "FinishPrivilegedCommand":
      if (item.status !== "started") return invalid();
      return {
        ...base,
        eventType: "PrivilegedCommandFinished",
        payload: {
          command: {
            ...item,
            status: "finished",
            exitCode: cmd.exitCode,
            ...(cmd.failure
              ? { failure: cmd.failure, outcome: "not_started", commandMayHaveRun: false }
              : { outcome: "completed" }),
          },
        },
      };
    case "CancelPrivilegedCommand":
      return {
        ...base,
        eventType: "PrivilegedCommandCancelled",
        payload: {
          command: {
            ...item,
            status: "cancelled",
            outcome: "not_started",
            commandMayHaveRun: false,
            failure: "cancelled",
          },
        },
      };
    case "ExpirePrivilegedCommand":
      if (cmd.stage === "approval" ? !pending : item.status !== "started") return invalid();
      return {
        ...base,
        eventType: "PrivilegedCommandExpired",
        payload: {
          stage: cmd.stage,
          reason: cmd.reason,
          command: {
            ...item,
            status: "expired",
            failure: "expired",
            outcome: "not_started",
            commandMayHaveRun: false,
          },
        },
      };
    case "InterruptPrivilegedCommand":
      if (pending || (cmd.outcome === "unknown" && item.status !== "started")) return invalid();
      return {
        ...base,
        eventType: "PrivilegedCommandInterrupted",
        payload: {
          command: {
            ...item,
            status: "interrupted",
            outcome: cmd.outcome,
            commandMayHaveRun: cmd.outcome === "unknown",
            failure: cmd.failure,
          },
        },
      };
  }
}

export function decidePrivilegedCommand(
  state: OrchestratorState,
  command: Extract<
    Command,
    {
      type:
        | "RequestPrivilegedCommand"
        | "ResolvePrivilegedCommand"
        | "StartPrivilegedCommand"
        | "FinishPrivilegedCommand"
        | "CancelPrivilegedCommand"
        | "ExpirePrivilegedCommand"
        | "InterruptPrivilegedCommand";
    }
  >,
  ctx: DecisionContext,
): DecisionResult {
  return finalizeDecision(state, [privilegedEvent(state, command, ctx)], []);
}

export function decideRequestPermission(
  state: OrchestratorState,
  command: Extract<Command, { type: "RequestPermission" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const turn = state.turns[command.turnId];
  if (!turn || turn.threadId !== command.threadId) {
    throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
  }
  if (!isTurnActive(turn.status)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot request permission on inactive turn ${turn.id} (${turn.status})`,
    );
  }
  // Never downgrade: an untrusted turn always raises untrusted permissions.
  const permissionTrustLevel: TrustLevel =
    command.trustLevel === "untrusted" || turn.trustLevel === "untrusted" ? "untrusted" : "trusted";
  const permissionSubscriptionId =
    command.subscriptionId ??
    (permissionTrustLevel === "untrusted" ? findTurnSubscriptionId(state, turn.id) : null);
  const escalationReason = parsePermissionEscalationReason(command.escalationReason);
  const permission: Permission = {
    id: command.permissionId,
    threadId: command.threadId,
    turnId: command.turnId,
    engineGeneration: command.engineGeneration,
    acpRequestId: command.acpRequestId,
    ...(command.privileged ? { privileged: true } : {}),
    toolName: command.toolName,
    toolKind: command.toolKind,
    inputSummary: command.inputSummary,
    status: "pending",
    createdAt: ctx.now,
    resolvedAt: null,
    ...(permissionTrustLevel === "untrusted" || command.trustLevel !== undefined
      ? { trustLevel: permissionTrustLevel }
      : {}),
    ...(command.origin !== undefined ? { origin: command.origin } : {}),
    ...(permissionSubscriptionId ? { subscriptionId: permissionSubscriptionId } : {}),
    ...(escalationReason ? { escalationReason } : {}),
  };
  events.push(
    {
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "PermissionRequested",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { permission },
    },
    makeThreadStatusEvent(ctx, command.projectId, command.threadId, "awaiting_permission"),
  );
  emitUpsertDecisionEvent(
    ctx,
    buildPermissionDecisionFromAcp(state, ctx, command.projectId, permission),
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideResolvePermission(
  state: OrchestratorState,
  command: Extract<Command, { type: "ResolvePermission" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const permission = state.permissions[command.permissionId];
  if (!permission || state.threads[permission.threadId]?.projectId !== command.projectId) {
    throw new OrchestratorError("NOT_FOUND", `Permission ${command.permissionId} not found`);
  }
  if (permission.status !== "pending") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Permission ${permission.id} is already ${permission.status}`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: permission.turnId,
    eventType: "PermissionResolved",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      permissionId: permission.id,
      threadId: permission.threadId,
      turnId: permission.turnId,
      decision: command.decision,
      resolvedAt: ctx.now,
    },
  });
  const pendingPermDec = findPendingDecisionBySourceRef(state, "permission", permission.id);
  if (pendingPermDec) {
    emitResolveDecisionEvent(
      ctx,
      pendingPermDec,
      command.decision === "approved" ? "approve" : "deny",
      null,
      false,
      events,
    );
  }
  const restoredStatus = deriveRestoredThreadStatusAfterPermission(
    state,
    permission.threadId,
    new Set([permission.id]),
  );
  if (restoredStatus !== null) {
    events.push(makeThreadStatusEvent(ctx, command.projectId, permission.threadId, restoredStatus));
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideCancelPermission(
  state: OrchestratorState,
  command: Extract<Command, { type: "CancelPermission" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const permission = state.permissions[command.permissionId];
  if (!permission || state.threads[permission.threadId]?.projectId !== command.projectId) {
    throw new OrchestratorError("NOT_FOUND", `Permission ${command.permissionId} not found`);
  }
  if (permission.status !== "pending") {
    return finalizeDecision(state, events, outboxEffects);
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: permission.turnId,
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
    emitInvalidateDecision(
      ctx,
      pendingPermDec,
      "expired",
      command.reason ?? "permission_cancelled",
      events,
    );
  }
  const restoredStatus = deriveRestoredThreadStatusAfterPermission(
    state,
    permission.threadId,
    new Set([permission.id]),
  );
  if (restoredStatus !== null) {
    events.push(makeThreadStatusEvent(ctx, command.projectId, permission.threadId, restoredStatus));
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRequestElicitation(
  state: OrchestratorState,
  command: Extract<Command, { type: "RequestElicitation" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError("NOT_FOUND", `Thread ${command.threadId} not found`);
  }
  const turn = state.turns[command.turnId];
  if (!turn || turn.threadId !== command.threadId) {
    throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
  }
  if (!isTurnActive(turn.status)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot request elicitation on inactive turn ${turn.id} (${turn.status})`,
    );
  }
  if (state.elicitations[command.elicitationId]) {
    throw new OrchestratorError(
      "ALREADY_EXISTS",
      `Elicitation ${command.elicitationId} already exists`,
    );
  }
  if (!isElicitationAllowedForTurn(thread, turn)) {
    throw new OrchestratorError(
      "FORBIDDEN",
      `Interactive form elicitation is unavailable for ${thread.role} (${thread.origin}, trigger=${turn.triggerKind})`,
    );
  }
  const effectiveTrustLevel: TrustLevel =
    command.trustLevel === "untrusted" ||
    resolveThreadTrustLevel(state, thread.id, turn.id) === "untrusted"
      ? "untrusted"
      : "trusted";
  if (
    effectiveTrustLevel === "untrusted" &&
    (command.hasFreeformField || command.hasSecretField || command.sourceKind === "dialog")
  ) {
    throw new OrchestratorError(
      "FORBIDDEN",
      "Untrusted threads cannot request freeform, secret, or dialog elicitations",
    );
  }
  const subscriptionId =
    command.subscriptionId ??
    (effectiveTrustLevel === "untrusted" ? findTurnSubscriptionId(state, turn.id) : null);
  const elicitation: Elicitation = {
    id: command.elicitationId,
    threadId: command.threadId,
    turnId: command.turnId,
    engineGeneration: command.engineGeneration,
    acpRequestId: command.acpRequestId,
    toolCallId: command.toolCallId ?? null,
    sourceKind: command.sourceKind,
    delivery: command.delivery,
    trustLevel: effectiveTrustLevel,
    ...(subscriptionId ? { subscriptionId } : {}),
    message: command.message,
    requestedSchema: command.requestedSchema,
    hasSecretField: command.hasSecretField,
    hasFreeformField: command.hasFreeformField,
    autoResolutionAt: command.autoResolutionAt ?? null,
    status: "pending",
    deliveryStatus: "pending",
    responseAction: null,
    responseContent: null,
    createdAt: ctx.now,
    resolvedAt: null,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: turn.id,
    eventType: "ElicitationRequested",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { elicitation },
  });
  emitUpsertDecisionEvent(
    ctx,
    buildElicitationDecision(state, ctx, command.projectId, elicitation),
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideCommitElicitationResolution(
  state: OrchestratorState,
  command: Extract<Command, { type: "CommitElicitationResolution" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const elicitation = state.elicitations[command.elicitationId];
  if (!elicitation || state.threads[elicitation.threadId]?.projectId !== command.projectId) {
    throw new OrchestratorError("NOT_FOUND", `Elicitation ${command.elicitationId} not found`);
  }
  if (elicitation.status !== "pending") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Elicitation ${elicitation.id} is already ${elicitation.status}`,
    );
  }
  const turn = state.turns[elicitation.turnId];
  if (!turn || !isTurnActive(turn.status)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot resolve elicitation ${elicitation.id} on inactive turn ${elicitation.turnId}`,
    );
  }
  const validated = validateElicitationResponse(
    elicitation.requestedSchema,
    command.action,
    command.redactedContent ?? undefined,
    { skipSecretFieldValues: true },
  );
  if (!validated.ok) {
    throw new OrchestratorError("INVALID_STATE", validated.reason);
  }
  if (
    elicitation.trustLevel === "untrusted" &&
    validated.action === "accept" &&
    (elicitation.hasFreeformField ||
      elicitation.hasSecretField ||
      elicitation.sourceKind === "dialog" ||
      responseContainsFreeformInput(elicitation.requestedSchema, validated.content ?? undefined))
  ) {
    throw new OrchestratorError(
      "FORBIDDEN",
      "Freeform, secret, or dialog elicitation answers are forbidden on untrusted threads",
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: elicitation.turnId,
    eventType: "ElicitationResolved",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      elicitationId: elicitation.id,
      threadId: elicitation.threadId,
      turnId: elicitation.turnId,
      action: validated.action,
      responseContent: validated.action === "accept" ? validated.content : null,
      resolvedAt: ctx.now,
    },
  });
  const pendingDec = findPendingDecisionBySourceRef(state, "question", elicitation.id);
  if (pendingDec && pendingDec.reason === "elicitation") {
    if (validated.action === "cancel") {
      emitInvalidateDecision(ctx, pendingDec, "expired", "elicitation_cancelled", events);
    } else {
      emitResolveDecisionEvent(
        ctx,
        pendingDec,
        validated.action === "decline" ? "decline" : "open_thread",
        null,
        false,
        events,
      );
    }
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordElicitationDelivered(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordElicitationDelivered" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const elicitation = state.elicitations[command.elicitationId];
  if (!elicitation || state.threads[elicitation.threadId]?.projectId !== command.projectId) {
    throw new OrchestratorError("NOT_FOUND", `Elicitation ${command.elicitationId} not found`);
  }
  if (elicitation.status === "pending") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot mark pending elicitation ${elicitation.id} as delivered`,
    );
  }
  if (elicitation.deliveryStatus !== "delivered") {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: elicitation.turnId,
      eventType: "ElicitationDelivered",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        elicitationId: elicitation.id,
        threadId: elicitation.threadId,
        turnId: elicitation.turnId,
      },
    });
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordElicitationDeliveryFailed(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordElicitationDeliveryFailed" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const elicitation = state.elicitations[command.elicitationId];
  if (!elicitation || state.threads[elicitation.threadId]?.projectId !== command.projectId) {
    throw new OrchestratorError("NOT_FOUND", `Elicitation ${command.elicitationId} not found`);
  }
  if (elicitation.status === "pending") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot mark pending elicitation ${elicitation.id} as delivery failed`,
    );
  }
  const nextDeliveryStatus = command.deliveryStatus ?? "failed";
  if (elicitation.deliveryStatus !== nextDeliveryStatus) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: elicitation.turnId,
      eventType: "ElicitationDeliveryFailed",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        elicitationId: elicitation.id,
        threadId: elicitation.threadId,
        turnId: elicitation.turnId,
        deliveryStatus: nextDeliveryStatus,
      },
    });
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideCancelElicitation(
  state: OrchestratorState,
  command: Extract<Command, { type: "CancelElicitation" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const elicitation = state.elicitations[command.elicitationId];
  if (!elicitation || state.threads[elicitation.threadId]?.projectId !== command.projectId) {
    throw new OrchestratorError("NOT_FOUND", `Elicitation ${command.elicitationId} not found`);
  }
  if (elicitation.status !== "pending") {
    return finalizeDecision(state, events, outboxEffects);
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: elicitation.turnId,
    eventType: "ElicitationCancelled",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      elicitationId: elicitation.id,
      threadId: elicitation.threadId,
      turnId: elicitation.turnId,
      resolvedAt: ctx.now,
    },
  });
  const pendingDec = findPendingDecisionBySourceRef(state, "question", elicitation.id);
  if (pendingDec && pendingDec.reason === "elicitation") {
    emitInvalidateDecision(
      ctx,
      pendingDec,
      "expired",
      command.reason ?? "elicitation_cancelled",
      events,
    );
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideExpirePendingPermissions(
  state: OrchestratorState,
  command: Extract<Command, { type: "ExpirePendingPermissions" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const expiredIds = new Set<string>();
  const affectedThreadIds = new Set<string>();
  for (const permissionId of command.permissionIds) {
    const permission = state.permissions[permissionId];
    if (permission?.status !== "pending") {
      continue;
    }
    expiredIds.add(permission.id);
    affectedThreadIds.add(permission.threadId);
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: permission.turnId,
      eventType: "PermissionExpired",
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
  }
  const expiredElicitationIds = new Set<string>();
  for (const elicitationId of command.elicitationIds ?? []) {
    const elicitation = state.elicitations[elicitationId];
    if (elicitation?.status !== "pending") {
      continue;
    }
    expiredElicitationIds.add(elicitation.id);
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: elicitation.turnId,
      eventType: "ElicitationExpired",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        elicitationId: elicitation.id,
        threadId: elicitation.threadId,
        turnId: elicitation.turnId,
        resolvedAt: ctx.now,
      },
    });
  }
  for (const elicitationId of command.unconfirmedElicitationIds ?? []) {
    const elicitation = state.elicitations[elicitationId];
    if (
      elicitation &&
      (elicitation.status === "accepted" ||
        elicitation.status === "declined" ||
        (elicitation.status === "cancelled" && elicitation.responseAction === "cancel")) &&
      elicitation.deliveryStatus === "pending"
    ) {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: elicitation.turnId,
        eventType: "ElicitationDeliveryFailed",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          elicitationId: elicitation.id,
          threadId: elicitation.threadId,
          turnId: elicitation.turnId,
          deliveryStatus: "unconfirmed",
        },
      });
    }
  }
  const expireReason = command.reason ?? "daemon_restart";
  const invalidatedDecisionIds = new Set<string>();
  for (const decisionId of command.decisionIds ?? []) {
    const dec = state.decisions[decisionId];
    if (
      dec &&
      dec.status === "pending" &&
      (dec.kind === "permission" || (dec.kind === "question" && dec.reason === "elicitation"))
    ) {
      invalidatedDecisionIds.add(dec.id);
      emitInvalidateDecision(ctx, dec, "expired", expireReason, events);
    }
  }
  for (const permId of expiredIds) {
    const dec = findPendingDecisionBySourceRef(state, "permission", permId);
    if (dec && !invalidatedDecisionIds.has(dec.id)) {
      invalidatedDecisionIds.add(dec.id);
      emitInvalidateDecision(ctx, dec, "expired", expireReason, events);
    }
  }
  for (const elicitId of expiredElicitationIds) {
    const dec = findPendingDecisionBySourceRef(state, "question", elicitId);
    if (dec && dec.reason === "elicitation" && !invalidatedDecisionIds.has(dec.id)) {
      invalidatedDecisionIds.add(dec.id);
      emitInvalidateDecision(ctx, dec, "expired", expireReason, events);
    }
  }
  for (const threadId of affectedThreadIds) {
    const restoredStatus = deriveRestoredThreadStatusAfterPermission(state, threadId, expiredIds);
    if (restoredStatus !== null) {
      events.push(makeThreadStatusEvent(ctx, command.projectId, threadId, restoredStatus));
    }
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideBatchResolvePermissions(
  state: OrchestratorState,
  command: Extract<Command, { type: "BatchResolvePermissions" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const uniqueIds = Array.from(new Set(command.permissionIds));
  const resolvable: Permission[] = [];
  for (const permissionId of uniqueIds) {
    const permission = state.permissions[permissionId];
    if (!permission) {
      throw new OrchestratorError("NOT_FOUND", `Permission ${permissionId} not found`);
    }
    const thread = state.threads[permission.threadId];
    if (!thread || thread.projectId !== command.projectId) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Permission ${permissionId} not found in project ${command.projectId}`,
      );
    }
    // Concurrent resolution from another client is tolerated (skipped).
    if (
      permission.status === "pending" &&
      (command.decision !== "approved" || canBatchApprovePermission(permission))
    ) {
      resolvable.push(permission);
    }
  }
  if (resolvable.length === 0) {
    throw new OrchestratorError("INVALID_STATE", "No pending permissions to resolve");
  }
  const batchIds = new Set(resolvable.map((p) => p.id));
  const resumedThreads = new Set<string>();
  for (const permission of resolvable) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: permission.turnId,
      eventType: "PermissionResolved",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        permissionId: permission.id,
        threadId: permission.threadId,
        turnId: permission.turnId,
        decision: command.decision,
        resolvedAt: ctx.now,
      },
    });
    const pendingPermDec = findPendingDecisionBySourceRef(state, "permission", permission.id);
    if (pendingPermDec) {
      emitResolveDecisionEvent(
        ctx,
        pendingPermDec,
        command.decision === "approved" ? "approve" : "deny",
        null,
        false,
        events,
      );
    }
  }
  for (const permission of resolvable) {
    if (resumedThreads.has(permission.threadId)) {
      continue;
    }
    const restoredStatus = deriveRestoredThreadStatusAfterPermission(
      state,
      permission.threadId,
      batchIds,
    );
    if (restoredStatus !== null) {
      resumedThreads.add(permission.threadId);
      events.push(
        makeThreadStatusEvent(ctx, command.projectId, permission.threadId, restoredStatus),
      );
    }
  }
  return finalizeDecision(state, events, outboxEffects);
}
