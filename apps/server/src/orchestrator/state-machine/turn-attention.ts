import {
  type CoordinatorInboxItem,
  classifyAttentionTier,
  computeFinalTurnDisposition,
  type DomainEvent,
  type Thread,
  type TrustLevel,
  type Turn,
} from "@anyprojects/contracts";
import {
  buildBlockingScope,
  buildEscalateQuestionDecision,
  emitUpsertDecisionEvent,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { isTurnActive } from "../turn-status.js";
import { applyEventsToState } from "./apply-events.js";
import { findActiveTurnForThread } from "./state-helpers.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

export function progressSnapshot(state: OrchestratorState, projectId: string) {
  return JSON.stringify([
    Object.values(state.tasks)
      .filter((t) => t.projectId === projectId)
      .map((t) => [t.id, t.status])
      .sort(),
    Object.values(state.threads)
      .filter((t) => t.projectId === projectId && t.latestCheckpointRef)
      .map((t) => [t.id, t.latestCheckpointRef])
      .sort(),
    Object.values(state.verificationRuns)
      .filter((t) => t.projectId === projectId)
      .map((t) => t.id)
      .sort(),
    Object.values(state.decisions)
      .filter((t) => t.projectId === projectId)
      .map((t) => t.id)
      .sort(),
  ]);
}

export function hasActiveBackgroundChild(state: OrchestratorState, projectId: string) {
  return Object.values(state.turns).some(
    (t) =>
      t.backgroundParentId &&
      state.threads[t.threadId]?.projectId === projectId &&
      isTurnActive(t.status),
  );
}

export function backgroundDelay(
  state: OrchestratorState,
  projectId: string,
  causeKey: string,
  now: number,
) {
  const day = 86400000;
  const recent = Object.values(state.turns)
    .filter(
      (t) =>
        (t.triggerKind === "subscription" || t.backgroundParentId !== undefined) &&
        state.threads[t.threadId]?.projectId === projectId,
    )
    .sort((a, b) => b.startedAt - a.startedAt);
  let delay = hasActiveBackgroundChild(state, projectId) ? 30000 : 0;
  let tokens = 0,
    wakes = 0;
  for (const t of recent) {
    if (isTurnActive(t.status)) delay = Math.max(delay, 30000);
    if (now - t.startedAt >= day) continue;
    tokens += t.reportedTokens ?? 0;
    const remaining = (duration: number) => t.startedAt + duration - now;
    if (tokens >= 50000) delay = Math.max(delay, remaining(day));
    if (t.backgroundParentId) continue;
    wakes++;
    if (wakes === 3) delay = Math.max(delay, remaining(3600000));
    if (wakes === 10) delay = Math.max(delay, remaining(day));
    for (const source of t.backgroundSources ?? [])
      if (source.causeKey === causeKey) {
        const cooldown = state.subscriptions[source.subscriptionId]?.config.cooldownMs ?? 0;
        delay = Math.max(delay, remaining(Math.max(600000, cooldown)));
      }
  }
  return delay;
}

export function lastFeedbackChoice(state: OrchestratorState, projectId: string) {
  return Object.values(state.decisions)
    .filter(
      (d) =>
        d.projectId === projectId &&
        d.kind === "question" &&
        d.sourceRefId === "background-feedback" &&
        d.status === "resolved",
    )
    .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0) || b.id.localeCompare(a.id))[0];
}

export function recordBackgroundProgress(
  state: OrchestratorState,
  ctx: DecisionContext,
  events: DomainEvent[],
  turn: Turn,
  projectId: string,
  status: "completed" | "failed" | "interrupted",
  checkpointChanged = false,
) {
  if (!turn.backgroundSources?.length) return false;
  const observed =
    status === "completed" &&
    turn.declaredDisposition != null &&
    !Object.values(state.turns).some(
      (t) =>
        t.backgroundParentId === turn.id &&
        (t.status === "failed" || state.threads[t.threadId]?.status === "blocked"),
    );
  const madeProgress =
    observed ||
    checkpointChanged ||
    events.some(
      (e) => e.eventType === "DecisionUpserted" && !state.decisions[e.payload.decision.id],
    ) ||
    turn.progressBaseline !== progressSnapshot(state, projectId);
  if (!madeProgress)
    for (const id of new Set(turn.backgroundSources?.map((s) => s.subscriptionId))) {
      const subscription = state.subscriptions[id];
      if (!subscription?.enabled || subscription.projectId !== projectId) continue;
      const previous = Object.values(state.turns)
        .filter(
          (t) =>
            t.madeProgress !== undefined &&
            state.threads[t.threadId]?.projectId === projectId &&
            t.backgroundSources?.some((s) => s.subscriptionId === id),
        )
        .sort((a, b) => b.startedAt - a.startedAt)[0];
      if (previous?.madeProgress !== false) continue;
      const lastError = "2回連続で進捗がなかったため停止しました";
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: null,
        aggregateKind: "subscription",
        aggregateId: id,
        eventType: "SubscriptionUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          subscription: { ...subscription, enabled: false, lastError, updatedAt: ctx.now },
        },
      });
      backgroundQuestion(
        state,
        ctx,
        events,
        projectId,
        `background-pause:${id}`,
        `${subscription.name} — ${lastError}`,
      );
    }
  return madeProgress;
}

export function backgroundQuestion(
  state: OrchestratorState,
  ctx: DecisionContext,
  events: DomainEvent[],
  projectId: string,
  sourceRefId: string,
  question: string,
) {
  if (
    Object.values(state.decisions).some(
      (d) => d.projectId === projectId && d.sourceRefId === sourceRefId && d.status === "pending",
    )
  )
    return;
  emitUpsertDecisionEvent(
    ctx,
    buildEscalateQuestionDecision({
      state,
      ctx,
      projectId,
      decisionId: ctx.nextId(),
      sourceRefId,
      question,
      reason: question,
      trustLevel: "trusted",
      options:
        sourceRefId === "background-feedback"
          ? [
              {
                id: "prefer_briefing",
                label: "Switch silent checks to briefing",
                riskLevel: "low",
              },
              { id: "keep_silent", label: "Keep silent mode", riskLevel: "low", action: "dismiss" },
            ]
          : [{ id: "dismiss", label: "OK", riskLevel: "low", action: "dismiss" }],
      recommendedOptionId: null,
      blockedThreadIds: [],
      blockedNodeIds: [],
    }),
    events,
  );
}

export function finalizeTurnAttention(
  initial: OrchestratorState,
  result: DecisionResult,
): DecisionResult {
  const { events, outboxEffects, nextState: state } = result;
  if (
    !events.some(
      (e) =>
        e.eventType === "TurnCompleted" ||
        e.eventType === "TurnFailed" ||
        e.eventType === "TurnInterrupted",
    )
  )
    return result;
  const finalized = events.map((event): DomainEvent => {
    if (
      event.eventType !== "TurnCompleted" &&
      event.eventType !== "TurnFailed" &&
      event.eventType !== "TurnInterrupted"
    )
      return event;
    const turn = state.turns[event.payload.turnId];
    if (!turn || turn.threadId === `triage:${event.projectId}`) return event;
    const pid = event.projectId;
    const pending = Object.values(state.decisions).filter(
      (d) => d.projectId === pid && d.status === "pending",
    );
    const hasPendingInterrupt =
      pending.some(
        (d) =>
          classifyAttentionTier({
            kind: "decision_requested",
            decisionKind: d.kind,
            decisionReason: d.reason ?? "",
          }) !== "briefing",
      ) ||
      Object.values(state.privilegedCommands).some(
        (c) => c.projectId === pid && c.status === "awaiting_approval",
      ) ||
      [...Object.values(state.permissions), ...Object.values(state.elicitations)].some(
        (p) => p.status === "pending" && state.threads[p.threadId]?.projectId === pid,
      ) ||
      Object.values(state.threads).some(
        (t) => t.projectId === pid && t.role === "worker" && t.status === "blocked",
      );
    const hasAdvisoryProposal =
      pending.length > 0 ||
      !!state.sharedContextByProject[pid]?.proposals.some((p) => p.status === "pending");
    const minimum = computeFinalTurnDisposition(turn.declaredDisposition ?? null, {
      ...turn,
      terminalStatus:
        event.eventType === "TurnCompleted"
          ? "completed"
          : event.eventType === "TurnFailed"
            ? "failed"
            : "interrupted",
      interruptedByUserMessage:
        event.eventType === "TurnInterrupted" &&
        event.payload.reason === "interrupted_by_user_message",
      hasPendingInterrupt,
      hasAdvisoryProposal,
    });
    const promoted =
      minimum === "silent" && lastFeedbackChoice(state, pid)?.chosenOptionId === "prefer_briefing";
    const attention = {
      disposition: promoted ? "briefing" : minimum,
      dispositionHeadline: turn.dispositionHeadline ?? null,
      dispositionReason: promoted
        ? "prefer_briefing"
        : minimum === null
          ? null
          : hasPendingInterrupt
            ? "pending_interrupt"
            : hasAdvisoryProposal
              ? "proposal"
              : turn.trustLevel === "untrusted"
                ? "untrusted"
                : event.eventType !== "TurnCompleted"
                  ? "incomplete"
                  : (turn.dispositionReason ?? turn.declaredDisposition ?? "undeclared"),
    };
    return {
      ...event,
      eventVersion: 2,
      payload: { ...event.payload, ...attention },
    } as DomainEvent;
  });
  return { events: finalized, outboxEffects, nextState: applyEventsToState(initial, finalized) };
}

export function emitWorkerQuestion(
  state: OrchestratorState,
  ctx: DecisionContext,
  events: DomainEvent[],
  worker: Thread,
  trustLevel: TrustLevel,
  summary: string,
  questionText: string,
) {
  emitUpsertDecisionEvent(
    ctx,
    {
      id: ctx.nextId(),
      projectId: worker.projectId,
      threadId: worker.id,
      kind: "question",
      status: "pending",
      trustLevel,
      sourceRefId: worker.id,
      riskLevel: "low",
      reason: "needs_input",
      question: questionText,
      options: [
        {
          id: "reply",
          label: "Respond to worker",
          riskLevel: "low",
          action: "reply",
        },
        {
          id: "mark_done",
          label: "Mark as completed",
          riskLevel: "low",
          action: "mark_done",
        },
        {
          id: "dismiss",
          label: "Dismiss",
          riskLevel: "low",
          action: "dismiss",
        },
      ],
      recommendedOptionId: "reply",
      evidence: { summary },
      blockingScope: buildBlockingScope(
        state,
        worker.projectId,
        [worker.id],
        worker.planNodeId ? [worker.planNodeId] : [],
      ),
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: ctx.now,
      resolvedAt: null,
    },
    events,
  );
}

export function latestWorkerNotifications(state: OrchestratorState, projectId: string) {
  // 権限設定などでも Thread の revision は変わるため、完了通知同士で新旧を判定する。
  const latest = new Map<string, CoordinatorInboxItem>();
  for (const item of Object.values(state.inboxItems)) {
    if (
      state.threads[item.threadId]?.projectId !== projectId ||
      (item.kind !== "worker_question" && item.kind !== "worker_finished")
    )
      continue;
    if ((latest.get(item.refId)?.refRev ?? -1) < item.refRev) latest.set(item.refId, item);
  }
  return latest;
}

export function escalateDeliveredBlocks(
  state: OrchestratorState,
  ctx: DecisionContext,
  events: DomainEvent[],
  thread: Thread,
  completedTurnId: string,
) {
  const dismissed = new Set<string>();
  const covered = new Set<string>();
  for (const decision of Object.values(state.decisions)) {
    if (decision.projectId !== thread.projectId) continue;
    if (decision.kind === "context_proposal" || decision.reason === "routing_recommendation")
      continue;
    if (
      decision.status === "resolved" &&
      decision.kind === "question" &&
      (decision.chosenOptionId === "dismiss" ||
        decision.options.some((o) => o.id === decision.chosenOptionId && o.action === "dismiss"))
    ) {
      for (const id of decision.evidence?.blockedInboxItemIds ?? []) dismissed.add(id);
    }
    if (decision.status !== "pending") continue;
    if (decision.threadId) covered.add(decision.threadId);
    for (const id of decision.blockingScope.blockedThreadIds) covered.add(id);
  }
  const latest = latestWorkerNotifications(state, thread.projectId);
  for (const item of latest.values()) {
    if (
      item.status !== "delivered" ||
      !item.deliveredTurnId ||
      covered.has(item.refId) ||
      dismissed.has(item.id)
    )
      continue;
    if (thread.role === "coordinator") {
      if (item.threadId !== thread.id || item.deliveredTurnId !== completedTurnId) continue;
    } else {
      // Coordinator が先に終了した場合は、停止した Worker 自身の完了時だけ再評価する。
      const delivery = state.turns[item.deliveredTurnId];
      if (
        item.refId !== thread.id ||
        delivery?.threadId !== item.threadId ||
        delivery.status !== "completed"
      )
        continue;
    }
    const worker = state.threads[item.refId];
    if (
      worker?.role !== "worker" ||
      worker.projectId !== thread.projectId ||
      worker.status !== "blocked" ||
      (thread.role === "coordinator" && findActiveTurnForThread(state, worker.id))
    )
      continue;
    const summary = worker.finishSummary ?? worker.title;
    emitWorkerQuestion(
      state,
      ctx,
      events,
      worker,
      resolveThreadTrustLevel(state, worker.id, null),
      summary,
      (worker.finishNextSteps?.trim() || summary).slice(0, 240),
    );
  }
}
