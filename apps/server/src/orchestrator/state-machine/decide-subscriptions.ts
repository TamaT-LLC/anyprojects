import {
  type Command,
  type CoordinatorInboxItem,
  type DomainEvent,
  getGithubPrOneShotWatch,
  type OutboxEffect,
  resolveSubscriptionConfigTrustLevel,
  type SubscriptionRecord,
  startGithubPrWatchCursor,
  type TrustLevel,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import { finalizeDecision } from "./apply-events.js";
import {
  assertOneShotWatchWindow,
  buildSubscriptionInboxRefId,
  buildSubscriptionInboxSummary,
  countPendingInboxForThread,
  findCoalescableInboxIds,
  getSubscriptionDedupeInboxItemId,
  hasUnfinishedSubscriptionInbox,
  normalizeSubscriptionName,
  oneShotWatchTarget,
  receivedSubscriptionSource,
  recordObservedMerge,
  requireSubscription,
  subscriptionConfigsEqual,
  validateSubscriptionConfig,
} from "./subscriptions.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

export function decideCreateSubscription(
  state: OrchestratorState,
  command: Extract<Command, { type: "CreateSubscription" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  if (state.subscriptions[command.subscriptionId]) {
    throw new OrchestratorError(
      "ALREADY_EXISTS",
      `Subscription ${command.subscriptionId} already exists`,
    );
  }
  validateSubscriptionConfig(command.config);
  assertOneShotWatchWindow(command.config, ctx.now);
  const subscription: SubscriptionRecord = {
    id: command.subscriptionId,
    projectId: command.projectId,
    name: normalizeSubscriptionName(command.name),
    source: command.config.source,
    config: command.config,
    cursorStateJson:
      getGithubPrOneShotWatch(command.config) !== null
        ? startGithubPrWatchCursor(ctx.nextId())
        : null,
    enabled: command.enabled,
    trustLevel: resolveSubscriptionConfigTrustLevel(command.config),
    lastTriggeredAt: null,
    lastError: null,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "subscription",
    aggregateId: subscription.id,
    eventType: "SubscriptionCreated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { subscription },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideUpdateSubscription(
  state: OrchestratorState,
  command: Extract<Command, { type: "UpdateSubscription" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const existing = requireSubscription(state, command.projectId, command.subscriptionId);
  if (command.config !== undefined) {
    if (command.config.source !== existing.source) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Subscription source cannot change (${existing.source} -> ${command.config.source})`,
      );
    }
    validateSubscriptionConfig(command.config);
  }
  const nextConfig = command.config ?? existing.config;
  const nextTarget = oneShotWatchTarget(nextConfig);
  const existingTarget = oneShotWatchTarget(existing.config);
  const isOneShot = nextTarget !== null;
  if (isOneShot !== (existingTarget !== null)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "A one-shot PR watch cannot be converted to or from a recurring subscription",
    );
  }
  if (nextTarget !== existingTarget) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "A one-shot PR watch cannot be moved to another pull request",
    );
  }
  const enabled = command.enabled ?? existing.enabled;
  // Restarting a watch must not compare against the previous run's baseline. Sending a config
  // replaces the watch, even if every value happens to be the same.
  const rearmed = isOneShot && enabled && (!existing.enabled || command.config !== undefined);
  if (rearmed) {
    assertOneShotWatchWindow(nextConfig, ctx.now);
  }
  const subscription: SubscriptionRecord = {
    ...existing,
    ...(rearmed
      ? { cursorStateJson: startGithubPrWatchCursor(ctx.nextId()), lastTriggeredAt: null }
      : {}),
    name: command.name !== undefined ? normalizeSubscriptionName(command.name) : existing.name,
    config: nextConfig,
    enabled,
    trustLevel: resolveSubscriptionConfigTrustLevel(nextConfig),
    lastError:
      command.config !== undefined || command.enabled !== undefined ? null : existing.lastError,
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "subscription",
    aggregateId: subscription.id,
    eventType: "SubscriptionUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { subscription },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideDeleteSubscription(
  state: OrchestratorState,
  command: Extract<Command, { type: "DeleteSubscription" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  // 一覧を取得した後の再監視、発火、別クライアントによる整理にも対応する。
  if (command.onlyStoppedPrWatch) {
    const sub = state.subscriptions[command.subscriptionId];
    if (
      !sub ||
      sub.projectId !== command.projectId ||
      sub.enabled ||
      getGithubPrOneShotWatch(sub.config) === null ||
      hasUnfinishedSubscriptionInbox(state, sub.id)
    )
      return finalizeDecision(state, events, outboxEffects);
  }
  const existing = requireSubscription(state, command.projectId, command.subscriptionId);
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "subscription",
    aggregateId: existing.id,
    eventType: "SubscriptionDeleted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { subscriptionId: existing.id },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordSubscriptionTrigger(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordSubscriptionTrigger" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { trigger } = command;
  const existing = requireSubscription(state, command.projectId, trigger.subscriptionId);
  if (!existing.enabled) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Subscription ${existing.id} is disabled and cannot trigger`,
    );
  }
  if (trigger.source !== existing.source) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Trigger source ${trigger.source} does not match subscription source ${existing.source}`,
    );
  }
  if (
    command.expectedConfig !== undefined &&
    !subscriptionConfigsEqual(existing.config, command.expectedConfig)
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Subscription ${existing.id} config changed before trigger could be recorded`,
    );
  }
  if (
    command.expectedCursorStateJson !== undefined &&
    command.expectedCursorStateJson !== existing.cursorStateJson
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Subscription ${existing.id} restarted before trigger could be recorded`,
    );
  }
  if (trigger.dedupeKey.trim().length === 0) {
    throw new OrchestratorError("INVALID_STATE", "Subscription trigger requires a dedupeKey");
  }
  const coordinator = state.threads[command.coordinatorThreadId];
  if (
    !coordinator ||
    coordinator.projectId !== command.projectId ||
    coordinator.role !== "coordinator"
  ) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Coordinator thread ${command.coordinatorThreadId} not found in project ${command.projectId}`,
    );
  }
  // Trust is resolved from the stored config, never from the watcher payload: recurring
  // github_pr / github_ci / slack are ALWAYS untrusted; a trigger may only downgrade.
  if (command.prMerged) recordObservedMerge(state, existing, ctx, events);
  const sourceTrust = resolveSubscriptionConfigTrustLevel(existing.config);
  const trustLevel: TrustLevel =
    sourceTrust === "untrusted" || trigger.trustLevel === "untrusted" ? "untrusted" : "trusted";
  const normalizedTrigger = { ...trigger, trustLevel };
  const triggeredAt = command.triggeredAt ?? ctx.now;
  const isDuplicate =
    getSubscriptionDedupeInboxItemId(state, existing.id, trigger.dedupeKey) !== undefined;
  const subscription: SubscriptionRecord = {
    ...existing,
    // A one-shot watch ends with its trigger, so it can neither fire nor poll again.
    enabled: getGithubPrOneShotWatch(existing.config) === null,
    cursorStateJson: command.cursorStateJson,
    lastError: null,
    lastTriggeredAt: isDuplicate ? existing.lastTriggeredAt : triggeredAt,
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "subscription",
    aggregateId: subscription.id,
    eventType: "SubscriptionTriggered",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      subscription,
      trigger: normalizedTrigger,
      inboxItemId: isDuplicate ? null : command.inboxItemId,
    },
  });
  if (!isDuplicate) {
    const failure =
      trigger.source === "github_ci" || trigger.causeKey?.startsWith("failure:") === true;
    const windowMs = failure ? 120000 : 90000;
    const refId = buildSubscriptionInboxRefId(
      existing.id,
      getGithubPrOneShotWatch(existing.config) || trigger.dedupeKey.endsWith(":opened")
        ? trigger.dedupeKey
        : (trigger.causeKey ?? trigger.dedupeKey),
    );
    const supersededItemIds = findCoalescableInboxIds(
      state,
      coordinator.id,
      "subscription",
      refId,
    ).filter((id) => {
      const previous = state.inboxItems[id];
      return (
        previous?.receivedAt !== undefined &&
        previous.failure === failure &&
        ctx.now - previous.receivedAt < windowMs
      );
    });
    const pendingCount =
      countPendingInboxForThread(state, coordinator.id, new Set(supersededItemIds)) + 1;
    const item: CoordinatorInboxItem = {
      id: command.inboxItemId,
      projectId: command.projectId,
      threadId: coordinator.id,
      kind: "subscription",
      subscriptionId: existing.id,
      receivedSource: receivedSubscriptionSource(
        existing.config,
        trigger.causeKey,
        trigger.dedupeKey,
      ),
      causeKey: trigger.causeKey ?? `${existing.source}:${existing.id}`,
      receivedAt: ctx.now,
      failure,
      ...(supersededItemIds.length ? { coalescedFromIds: supersededItemIds } : {}),
      refId,
      refRev: 0,
      wakes: true,
      trustLevel,
      status: "pending",
      deliveredTurnId: null,
      createdSeq: 0,
      summary: buildSubscriptionInboxSummary(
        existing,
        trigger.summary,
        trigger.body,
        trigger.url,
        trustLevel,
      ),
    };
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "thread",
      aggregateId: coordinator.id,
      eventType: "InboxItemEnqueued",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { item, supersededItemIds, pendingCount },
    });
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordSubscriptionPollState(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordSubscriptionPollState" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const existing = requireSubscription(state, command.projectId, command.subscriptionId);
  if (
    (command.expectedConfig !== undefined &&
      !subscriptionConfigsEqual(existing.config, command.expectedConfig)) ||
    (command.expectedCursorStateJson !== undefined &&
      command.expectedCursorStateJson !== existing.cursorStateJson)
  ) {
    return finalizeDecision(state, events, outboxEffects);
  }
  if (command.prMerged) recordObservedMerge(state, existing, ctx, events);
  const nextCursor =
    command.cursorStateJson !== undefined ? command.cursorStateJson : existing.cursorStateJson;
  if (nextCursor === existing.cursorStateJson && command.lastError === existing.lastError) {
    // Nothing changed: avoid appending a no-op event on every poll.
    return finalizeDecision(state, events, outboxEffects);
  }
  const subscription: SubscriptionRecord = {
    ...existing,
    cursorStateJson: nextCursor,
    lastError: command.lastError,
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "subscription",
    aggregateId: subscription.id,
    eventType: "SubscriptionUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { subscription },
  });
  return finalizeDecision(state, events, outboxEffects);
}
