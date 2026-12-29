import {
  type Command,
  type CoordinatorInboxItem,
  type CoordinatorViolation,
  type DomainEvent,
  isAutonomousTurnLimitEnabled,
  isHidden,
  newConversation,
  type OutboxEffect,
  type Thread,
  type Turn,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import { buildEscalateQuestionDecision, emitUpsertDecisionEvent } from "../evidence.js";
import { isTurnActive } from "../turn-status.js";
import { maybeEmitArenaReadyEvent } from "./adoption.js";
import { finalizeDecision } from "./apply-events.js";
import { findActiveTurnForThread, findPrimaryCoordinatorThread } from "./state-helpers.js";
import { getStateIndex } from "./state-index.js";
import { countPendingInboxForThread, findCoalescableInboxIds } from "./subscriptions.js";
import { backgroundDelay } from "./turn-attention.js";
import type { Decide, DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

export function parseTriageVerdict(output: string) {
  if (output.length <= 1024)
    try {
      const trimmed = output.trim();
      const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i.exec(trimmed);
      const v: unknown = JSON.parse(fenced?.[1] ?? trimmed);
      if (
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        Object.keys(v).length === 3 &&
        "verdict" in v &&
        "headline" in v &&
        "reasonCode" in v &&
        (v.verdict === "ignore" || v.verdict === "briefing" || v.verdict === "needs_decision") &&
        typeof v.headline === "string" &&
        v.headline.trim() &&
        v.headline.length <= 160 &&
        !/[<>\p{Cc}\p{Cf}]/u.test(v.headline) &&
        typeof v.reasonCode === "string" &&
        /^[a-zA-Z0-9_-]{1,48}$/.test(v.reasonCode)
      )
        return { verdict: v.verdict, headline: v.headline.trim(), reasonCode: v.reasonCode };
    } catch {
      // 構文エラーは外部本文を出力せず、人間の確認に回す。
    }
  return {
    verdict: "needs_decision",
    headline: "External notification requires review",
    reasonCode: "invalid_output",
  };
}

export function finishTriage(
  decideCommand: Decide,
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  turnId: string,
  output: string,
  interrupted: boolean,
  tokens?: number,
  unavailable = false,
) {
  const threadId = `triage:${projectId}`,
    turn = state.turns[turnId];
  if (!turn || turn.threadId !== threadId || !isTurnActive(turn.status))
    throw new OrchestratorError("INVALID_STATE", "Triage not active");
  const events: DomainEvent[] = [];
  if (tokens !== undefined)
    events.push(
      ...decideCommand(
        state,
        { type: "RecordTurnUsage", projectId, threadId, turnId, reportedTokens: tokens },
        ctx,
      ).events,
    );
  const base = {
    projectId,
    repoId: null,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    aggregateKind: "turn" as const,
    aggregateId: turnId,
  };
  const items = Object.values(state.inboxItems).filter((i) => i.deliveredTurnId === turnId);
  if (interrupted) {
    events.push({
      ...base,
      eventId: ctx.nextId(),
      eventType: "TurnInterrupted",
      eventVersion: 2,
      payload: {
        threadId,
        turnId,
        endedAt: ctx.now,
        reason: "triage_interrupted",
        disposition: "briefing",
      },
    });
    const coord = items[0]?.threadId;
    if (coord)
      events.push(
        ...decideCommand(
          state,
          { type: "RequeueInboxBatch", projectId, threadId: coord, deliveredTurnId: turnId },
          ctx,
        ).events,
      );
  } else {
    const { verdict, headline } = unavailable
      ? { verdict: "briefing", headline: "External notification · triage unavailable" }
      : parseTriageVerdict(output);
    const advisory = verdict === "briefing";
    if (verdict !== "ignore") {
      const sources = items.map((item) => {
        const subscriptionId = item.subscriptionId ?? "";
        const { sourceKind, refId } = item.receivedSource ?? { sourceKind: "unknown", refId: "" };
        return {
          subscriptionId,
          sourceKind,
          refId,
          excerpt: (item.summary ?? "").slice(0, 480).replace(/[\p{Cc}\p{Cf}]/gu, " "),
        };
      });
      const groups = unavailable
        ? Array.from(new Set(sources.map((s) => s.subscriptionId)), (id) =>
            sources.filter((s) => s.subscriptionId === id),
          )
        : [sources];
      for (const group of groups) {
        const sourceRefId = unavailable ? `triage-unavailable:${group[0]?.subscriptionId}` : turnId;
        const prior = unavailable
          ? Object.values(state.decisions).find(
              (d) =>
                d.projectId === projectId &&
                d.status === "pending" &&
                d.sourceRefId === sourceRefId &&
                d.reason === "untrusted_briefing",
            )
          : undefined;
        // Inbox delivery consumes each event once. Different events can share a channel or PR.
        const retained = prior ? [...(prior.evidence?.sources ?? []), ...group] : group;
        let summary = unavailable ? `${headline} (${retained.length} references)` : headline;
        for (const [index, source] of retained.entries()) {
          const line = `\n${source.sourceKind} ${source.refId} ${source.excerpt}`;
          // Reserve room for the omission count. Handoff always uses the full source list.
          if (unavailable && summary.length + line.length > 4096 - 64) {
            summary += `\nExcerpts omitted: ${retained.length - index}`;
            break;
          }
          summary += line;
        }
        const d = buildEscalateQuestionDecision({
          state,
          ctx,
          projectId,
          decisionId: prior?.id ?? ctx.nextId(),
          sourceRefId,
          question: "Review external notifications",
          reason: advisory ? "untrusted_briefing" : "untrusted_triage",
          trustLevel: "untrusted",
          options: [
            { id: "act", label: "Hand off to Coordinator", riskLevel: "high" },
            { id: "dismiss", label: "Dismiss", riskLevel: "low", action: "dismiss" },
          ],
          recommendedOptionId: null,
          blockedThreadIds: [],
          blockedNodeIds: [],
        });
        emitUpsertDecisionEvent(
          ctx,
          {
            ...d,
            riskLevel: unavailable ? "medium" : advisory ? "low" : "high",
            evidence: {
              sources: retained,
              summary,
            },
          },
          events,
        );
      }
    }
    events.push(
      {
        ...base,
        eventId: ctx.nextId(),
        eventVersion: 1,
        eventType: "TurnDispositionDeclared",
        payload: {
          threadId,
          turnId,
          attention: { declaredDisposition: verdict === "ignore" ? "silent" : "briefing" },
        },
      },
      {
        ...base,
        eventId: ctx.nextId(),
        eventVersion: 2,
        eventType: "TurnCompleted",
        payload: {
          threadId,
          turnId,
          endCheckpointRef: null,
          endedAt: ctx.now,
          madeProgress: true,
          disposition: verdict === "ignore" ? "silent" : advisory ? "briefing" : "interrupt",
          dispositionReason: `triage_${verdict}`,
        },
      },
    );
  }
  return finalizeDecision(state, events, []);
}

export function decidePauseAutonomousLoop(
  state: OrchestratorState,
  command: Extract<Command, { type: "PauseAutonomousLoop" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const consecutive = state.autonomousTurnsSinceUserByProject[project.id] ?? 0;
  if (
    !isAutonomousTurnLimitEnabled(project.maxAutonomousTurns) ||
    consecutive < project.maxAutonomousTurns ||
    state.autonomousPausedByProject[project.id]
  ) {
    return finalizeDecision(state, events, outboxEffects);
  }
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
      threadId: command.threadId,
      consecutiveTurns: consecutive,
      maxAutonomousTurns: project.maxAutonomousTurns,
      reason: command.reason,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideResumeAutonomousLoop(
  state: OrchestratorState,
  command: Extract<Command, { type: "ResumeAutonomousLoop" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "project",
    aggregateId: command.projectId,
    eventType: "AutonomousLoopResumed",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: command.threadId ?? null,
      consecutiveTurns: 0,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideEnqueueInboxItem(
  state: OrchestratorState,
  command: Extract<Command, { type: "EnqueueInboxItem" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  const supersededItemIds = findCoalescableInboxIds(
    state,
    command.threadId,
    command.kind,
    command.refId,
  );
  const supersededSet = new Set(supersededItemIds);
  const pendingCount = countPendingInboxForThread(state, command.threadId, supersededSet) + 1;
  const item: CoordinatorInboxItem = {
    id: command.itemId,
    projectId: command.projectId,
    threadId: command.threadId,
    kind: command.kind,
    refId: command.refId,
    refRev: command.refRev,
    wakes: command.wakes,
    trustLevel: command.trustLevel ?? "trusted",
    status: "pending",
    deliveredTurnId: null,
    createdSeq: 0,
    ...(command.summary !== undefined ? { summary: command.summary } : {}),
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: command.threadId,
    eventType: "InboxItemEnqueued",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { item, supersededItemIds, pendingCount },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideStartTriage(
  state: OrchestratorState,
  command: Extract<Command, { type: "StartTriage" }>,
  ctx: DecisionContext,
  decideCommand: Decide,
): DecisionResult {
  const events: DomainEvent[] = [];
  const { projectId, turnId, threadId, itemIds } = command;
  const project = state.projects[projectId],
    coord = state.threads[threadId];
  const id = `triage:${projectId}`;
  if (
    !project ||
    coord?.role !== "coordinator" ||
    coord.projectId !== projectId ||
    !itemIds.length ||
    itemIds.length > 8 ||
    new Set(itemIds).size !== itemIds.length ||
    (state.threads[id] !== undefined &&
      (state.threads[id]?.projectId !== projectId ||
        state.threads[id]?.role !== "chat" ||
        !state.threads[id]?.readOnly ||
        !isHidden(state.threads[id]))) ||
    state.turns[turnId] ||
    findActiveTurnForThread(state, threadId) ||
    (isAutonomousTurnLimitEnabled(project.maxAutonomousTurns) &&
      (state.autonomousPausedByProject[projectId] ||
        (state.autonomousTurnsSinceUserByProject[projectId] ?? 0) >= project.maxAutonomousTurns))
  )
    throw new OrchestratorError("INVALID_STATE", "Triage unavailable");
  const backgroundSources = itemIds.map((key) => {
    const item = state.inboxItems[key],
      subscriptionId = item?.subscriptionId;
    const sub = subscriptionId ? state.subscriptions[subscriptionId] : undefined;
    if (
      !item ||
      !sub?.enabled ||
      sub.projectId !== projectId ||
      item.threadId !== threadId ||
      item.status !== "pending" ||
      item.trustLevel !== "untrusted" ||
      item.kind !== "subscription" ||
      backgroundDelay(state, projectId, item.causeKey ?? item.refId, ctx.now) > 0
    )
      throw new OrchestratorError("INVALID_STATE", "Ineligible triage source");
    return { subscriptionId: sub.id, causeKey: item.causeKey ?? item.refId };
  });
  const base = {
    projectId,
    repoId: null,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    eventVersion: 1,
  };
  if (!state.threads[id]) {
    const thread: Thread = {
      ...newConversation(
        { id, role: "chat", preferredEngine: "claude", projectId, title: "Triage" },
        ctx.now,
      ),
      readOnly: true,
      origin: "spawned",
      status: "archived",
      library: { status: "archived", changedAt: ctx.now, version: 1 },
    };
    events.push({
      ...base,
      eventId: ctx.nextId(),
      aggregateKind: "thread",
      aggregateId: id,
      eventType: "ThreadCreated",
      payload: { thread },
    });
  }
  const turn: Turn = {
    id: turnId,
    threadId: id,
    trustLevel: "untrusted",
    triggerKind: "subscription",
    status: "requested",
    backgroundSources,
    engineSessionId: null,
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    startedAt: ctx.now,
    endedAt: null,
  };
  const meta = { ...base, aggregateKind: "turn" as const, aggregateId: turnId };
  events.push(
    { ...meta, eventId: ctx.nextId(), eventType: "TurnRequested", payload: { turn } },
    {
      ...meta,
      eventId: ctx.nextId(),
      eventType: "TurnDispatched",
      payload: {
        turnId,
        threadId: id,
        engineSessionId: null,
        startCheckpointRef: null,
        preambleBlobSha256: null,
      },
    },
  );
  events.push(
    ...decideCommand(
      state,
      { type: "DeliverInboxBatch", projectId, threadId, itemIds, turnId },
      ctx,
    ).events,
  );
  return finalizeDecision(state, events, []);
}

export function decideFinishTriage(
  state: OrchestratorState,
  command: Extract<Command, { type: "FinishTriage" }>,
  ctx: DecisionContext,
  decideCommand: Decide,
): DecisionResult {
  return finishTriage(
    decideCommand,
    state,
    ctx,
    command.projectId,
    command.turnId,
    command.output,
    false,
    command.reportedTokens,
    command.unavailable,
  );
}

export function decideDeliverInboxBatch(
  state: OrchestratorState,
  command: Extract<Command, { type: "DeliverInboxBatch" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  const deliverableIds: string[] = [];
  for (const id of command.itemIds) {
    const item = state.inboxItems[id];
    if (item && item.threadId === command.threadId && item.status === "pending") {
      deliverableIds.push(id);
    }
  }
  const deliverableSet = new Set(deliverableIds);
  const pendingCount = countPendingInboxForThread(state, command.threadId, deliverableSet);
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: command.threadId,
    eventType: "InboxBatchDelivered",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: command.threadId,
      turnId: command.turnId,
      itemIds: deliverableIds,
      pendingCount,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRequeueInboxBatch(
  state: OrchestratorState,
  command: Extract<Command, { type: "RequeueInboxBatch" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  const filterSet = command.itemIds ? new Set(command.itemIds) : null;
  const requeueIds: string[] = [];
  const deliveredIds = getStateIndex(state).deliveredInboxByTurn.get(command.deliveredTurnId);
  if (deliveredIds) {
    for (const id of deliveredIds) {
      const item = state.inboxItems[id];
      if (
        item &&
        item.threadId === command.threadId &&
        item.status === "delivered" &&
        item.deliveredTurnId === command.deliveredTurnId &&
        (!filterSet || filterSet.has(item.id))
      ) {
        requeueIds.push(item.id);
      }
    }
  }
  const pendingCount = countPendingInboxForThread(state, command.threadId) + requeueIds.length;
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: command.threadId,
    eventType: "InboxBatchRequeued",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: command.threadId,
      deliveredTurnId: command.deliveredTurnId,
      itemIds: requeueIds,
      pendingCount,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordCoordinatorViolation(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordCoordinatorViolation" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  const violation: CoordinatorViolation = {
    id: command.violationId,
    projectId: command.projectId,
    threadId: command.threadId,
    turnId: command.turnId ?? null,
    kind: command.kind,
    detail: command.detail,
    ...(command.revertedFiles !== undefined ? { revertedFiles: command.revertedFiles } : {}),
    createdAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: command.threadId,
    eventType: "CoordinatorViolationRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { violation },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideScheduleReminder(
  state: OrchestratorState,
  command: Extract<Command, { type: "ScheduleReminder" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  if (thread.role === "chat" || isHidden(thread) || thread.status === "archived")
    throw new OrchestratorError("FORBIDDEN", "Invalid reminder target");
  if (
    thread.role === "worker" &&
    (thread.status === "running" ||
      thread.status === "awaiting_permission" ||
      thread.status === "queued" ||
      findActiveTurnForThread(state, thread.id) !== undefined)
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot schedule reminder on ${thread.status} thread ${thread.id}`,
    );
  }
  if (!Number.isFinite(command.remindAt) || command.remindAt <= 0) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid remindAt timestamp: ${String(command.remindAt)}`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: thread.id,
    eventType: "ReminderScheduled",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: thread.id,
      remindAt: command.remindAt,
      scheduledBy: command.scheduledBy ?? "user",
      note: command.note ?? null,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideCancelReminder(
  state: OrchestratorState,
  command: Extract<Command, { type: "CancelReminder" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  if (thread.status !== "reminded" && thread.remindAt === null) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Thread ${thread.id} does not have an active reminder`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: thread.id,
    eventType: "ReminderCancelled",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: thread.id,
    },
  });
  if (thread.status === "reminded") {
    maybeEmitArenaReadyEvent(state, ctx, command.projectId, thread.id, "idle", events);
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideTriggerDueReminder(
  state: OrchestratorState,
  command: Extract<Command, { type: "TriggerDueReminder" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  if (thread.remindAt === null) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Thread ${thread.id} does not have an active reminder (status=${thread.status})`,
    );
  }
  if (
    thread.status === "archived" ||
    thread.status === "running" ||
    thread.status === "awaiting_permission" ||
    thread.status === "queued" ||
    findActiveTurnForThread(state, thread.id) !== undefined
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Thread ${thread.id} cannot trigger reminder while ${thread.status}`,
    );
  }
  const triggeredAt = command.triggeredAt ?? ctx.now;
  if (command.expectedRemindAt !== undefined && thread.remindAt !== command.expectedRemindAt) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Reminder for thread ${thread.id} was rescheduled (expected=${command.expectedRemindAt}, actual=${thread.remindAt})`,
    );
  }
  if (thread.remindAt > triggeredAt) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Reminder for thread ${thread.id} is not yet due (remindAt=${thread.remindAt}, triggeredAt=${triggeredAt})`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: thread.id,
    eventType: "ReminderTriggered",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: thread.id,
      triggeredAt,
      note: thread.remindNote ?? null,
      scheduledBy: thread.scheduledBy ?? "user",
    },
  });
  if (thread.status === "reminded") {
    maybeEmitArenaReadyEvent(state, ctx, command.projectId, thread.id, "idle", events);
  }

  const coord = findPrimaryCoordinatorThread(state, command.projectId);
  if (coord) {
    const supersededItemIds = findCoalescableInboxIds(state, coord.id, "reminder", thread.id);
    const supersededSet = new Set(supersededItemIds);
    const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
    const noteSuffix = thread.remindNote ? `: ${thread.remindNote}` : "";
    const inboxItem: CoordinatorInboxItem = {
      id: command.inboxItemId ?? ctx.nextId(),
      projectId: command.projectId,
      threadId: coord.id,
      kind: "reminder",
      scheduledBy: thread.scheduledBy ?? "user",
      refId: thread.id,
      refRev: thread.revision + 1,
      wakes: true,
      trustLevel: "trusted",
      status: "pending",
      deliveredTurnId: null,
      createdSeq: 0,
      summary: `Reminder due for "${thread.title}"${noteSuffix}`,
    };
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "thread",
      aggregateId: coord.id,
      eventType: "InboxItemEnqueued",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { item: inboxItem, supersededItemIds, pendingCount },
    });
  }

  return finalizeDecision(state, events, outboxEffects);
}
