import {
  type CoordinatorInboxItem,
  type DomainEvent,
  GITHUB_PR_WATCH_MAX_TTL_MS,
  getGithubPrOneShotWatch,
  type InboxItemKind,
  isValidCronExpression,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type TrustLevel,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import { getStateIndex } from "./state-index.js";
import {
  type DecisionContext,
  MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS,
  type OrchestratorState,
  type SubscriptionDedupeState,
} from "./types.js";

/** Looks up an accepted trigger `inboxItemId` in the subscription's bounded dedupe window. */
export function getSubscriptionDedupeInboxItemId(
  state: Pick<OrchestratorState, "subscriptionDedupeKeys">,
  subscriptionId: string,
  dedupeKey: string,
): string | undefined {
  const bucket = state.subscriptionDedupeKeys[subscriptionId];
  if (!bucket) {
    return undefined;
  }
  if (Object.hasOwn(bucket.current, dedupeKey)) {
    return bucket.current[dedupeKey];
  }
  if (Object.hasOwn(bucket.previous, dedupeKey)) {
    return bucket.previous[dedupeKey];
  }
  return undefined;
}

export function recordSubscriptionDedupeKey(
  existing: SubscriptionDedupeState | undefined,
  dedupeKey: string,
  inboxItemId: string,
): SubscriptionDedupeState {
  if (!existing) {
    return {
      current: { [dedupeKey]: inboxItemId },
      currentCount: 1,
      previous: {},
    };
  }
  if (Object.hasOwn(existing.current, dedupeKey) || Object.hasOwn(existing.previous, dedupeKey)) {
    return existing;
  }
  if (existing.currentCount >= MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS) {
    return {
      current: { [dedupeKey]: inboxItemId },
      currentCount: 1,
      previous: existing.current,
    };
  }
  return {
    current: { ...existing.current, [dedupeKey]: inboxItemId },
    currentCount: existing.currentCount + 1,
    previous: existing.previous,
  };
}

export function countPendingInboxForThread(
  state: OrchestratorState,
  threadId: string,
  excludeIds?: ReadonlySet<string>,
): number {
  const pendingIds = getStateIndex(state).pendingInboxByThread.get(threadId);
  if (!pendingIds || pendingIds.size === 0) {
    return 0;
  }
  if (!excludeIds || excludeIds.size === 0) {
    return pendingIds.size;
  }
  let count = 0;
  for (const id of pendingIds) {
    if (!excludeIds.has(id)) {
      count += 1;
    }
  }
  return count;
}

export function findCoalescableInboxIds(
  state: OrchestratorState,
  threadId: string,
  kind: InboxItemKind,
  refId: string,
): string[] {
  const pendingIds = getStateIndex(state).pendingInboxByThread.get(threadId);
  if (!pendingIds || pendingIds.size === 0) {
    return [];
  }
  const ids: string[] = [];
  for (const id of pendingIds) {
    const item = state.inboxItems[id];
    if (item && item.kind === kind && item.refId === refId) {
      ids.push(id);
    }
  }
  return ids;
}

export const SUBSCRIPTION_NAME_MAX_CHARS = 200;

const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Inbox `refId` for a subscription trigger: grouped by cause when available. */
export function buildSubscriptionInboxRefId(subscriptionId: string, dedupeKey: string): string {
  return `${subscriptionId}:${dedupeKey}`;
}

export function inboxSubscriptionId(item: CoordinatorInboxItem): string {
  return item.subscriptionId ?? item.refId.split(":", 1)[0] ?? "";
}

export function hasUnfinishedSubscriptionInbox(state: OrchestratorState, subscriptionId: string) {
  const index = getStateIndex(state);
  const matches = (ids: ReadonlySet<string>) => {
    for (const id of ids) {
      const item = state.inboxItems[id];
      if (item?.kind === "subscription" && inboxSubscriptionId(item) === subscriptionId)
        return true;
    }
    return false;
  };
  for (const ids of index.pendingInboxByThread.values()) {
    if (matches(ids)) return true;
  }
  for (const [threadId, turnIds] of index.activeTurnIdsByThread) {
    if (state.threads[threadId]?.role !== "coordinator") continue;
    for (const turnId of turnIds) {
      const ids = index.deliveredInboxByTurn.get(turnId);
      if (ids && matches(ids)) return true;
    }
  }
  return false;
}

/** Resolves the Subscription that woke `turnId` (via inbox items delivered to that turn). */
export function findTurnSubscriptionId(state: OrchestratorState, turnId: string): string | null {
  const deliveredIds = getStateIndex(state).deliveredInboxByTurn.get(turnId);
  if (!deliveredIds || deliveredIds.size === 0) {
    return null;
  }
  for (const id of deliveredIds) {
    const item = state.inboxItems[id];
    if (item && item.kind === "subscription" && item.deliveredTurnId === turnId) {
      const subscriptionId = inboxSubscriptionId(item);
      if (state.subscriptions[subscriptionId]) {
        return subscriptionId;
      }
    }
  }
  return null;
}

/** Pure validation of a subscription config (throws `OrchestratorError("INVALID_STATE")`). */
export function validateSubscriptionConfig(config: SubscriptionConfig): void {
  const fail = (message: string): never => {
    throw new OrchestratorError("INVALID_STATE", `Invalid subscription config: ${message}`);
  };
  const checkInterval = (seconds: number | undefined): void => {
    if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 10 || seconds > 86_400)) {
      fail("pollIntervalSeconds must be an integer between 10 and 86400");
    }
  };
  if (
    config.cooldownMs !== undefined &&
    (!Number.isSafeInteger(config.cooldownMs) ||
      config.cooldownMs < 0 ||
      config.cooldownMs > 86400000)
  )
    fail("invalid cooldownMs");
  if (
    config.promptTemplate !== undefined &&
    (typeof config.promptTemplate !== "string" ||
      !config.promptTemplate.trim() ||
      config.promptTemplate.length > 4000)
  )
    fail("invalid prompt template");
  switch (config.source) {
    case "github_pr": {
      if (!GITHUB_REPO_PATTERN.test(config.repo)) {
        fail(`repo must be "owner/name" (got "${config.repo}")`);
      }
      if (config.oneShot !== undefined) {
        if (getGithubPrOneShotWatch(config) === null) {
          fail(
            "oneShot requires a valid repo, prNumber, expiresAt and at least one watched signal, and cannot be combined with events or baseBranch",
          );
        }
        checkInterval(config.pollIntervalSeconds);
        return;
      }
      if (!Array.isArray(config.events) || config.events.length === 0) {
        fail("github_pr requires at least one event");
      }
      checkInterval(config.pollIntervalSeconds);
      return;
    }
    case "github_ci": {
      if (!GITHUB_REPO_PATTERN.test(config.repo)) {
        fail(`repo must be "owner/name" (got "${config.repo}")`);
      }
      checkInterval(config.pollIntervalSeconds);
      return;
    }
    case "slack": {
      if (typeof config.channelId !== "string" || config.channelId.trim().length === 0) {
        fail("slack requires channelId");
      }
      return;
    }
    case "cron": {
      if (config.onlyWhenChanged !== undefined && typeof config.onlyWhenChanged !== "boolean")
        fail("onlyWhenChanged must be a boolean");
      if (!isValidCronExpression(config.schedule)) {
        fail(`invalid 5-field cron schedule "${config.schedule}"`);
      }
      if (typeof config.prompt !== "string" || config.prompt.trim().length === 0) {
        fail("cron requires a non-empty prompt");
      }
      return;
    }
    default: {
      const unknownSource: never = config;
      fail(`unknown source ${String((unknownSource as { source?: unknown }).source)}`);
    }
  }
}

export function recordObservedMerge(
  state: OrchestratorState,
  subscription: SubscriptionRecord,
  ctx: DecisionContext,
  events: DomainEvent[],
) {
  const { config, projectId } = subscription;
  const watch = getGithubPrOneShotWatch(config);
  if (!watch || config.source !== "github_pr") return;
  const url = `https://github.com/${config.repo}/pull/${watch.prNumber}`.toLowerCase();
  for (const [threadId, prs] of Object.entries(state.prs)) {
    const thread = state.threads[threadId];
    if (thread?.projectId !== projectId || thread.role !== "worker") continue;
    for (const pr of prs) {
      if (pr.mergedAt !== undefined || pr.prUrl.replace(/\/$/, "").toLowerCase() !== url) continue;
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: pr.repoId,
        aggregateKind: "thread",
        aggregateId: threadId,
        eventType: "PullRequestMerged",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { pr: { ...pr, mergedAt: ctx.now } },
      });
    }
  }
}

/** The PR a one-shot watch belongs to, or `null` for every other subscription. */
export function oneShotWatchTarget(config: SubscriptionConfig): string | null {
  const watch = getGithubPrOneShotWatch(config);
  return watch !== null && config.source === "github_pr"
    ? `${config.repo.toLowerCase()}#${watch.prNumber}`
    : null;
}

export function assertOneShotWatchWindow(config: SubscriptionConfig, now: number): void {
  const watch = getGithubPrOneShotWatch(config);
  if (watch && (watch.expiresAt <= now || watch.expiresAt > now + GITHUB_PR_WATCH_MAX_TTL_MS)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "One-shot PR watch must expire in the future and within 24 hours",
    );
  }
}

function plainValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, idx) => plainValuesEqual(item, b[idx]))
    );
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  let countA = 0;
  for (const k in recA) {
    if (Object.hasOwn(recA, k) && recA[k] !== undefined) {
      countA += 1;
      if (!Object.hasOwn(recB, k) || !plainValuesEqual(recA[k], recB[k])) {
        return false;
      }
    }
  }
  let countB = 0;
  for (const k in recB) {
    if (Object.hasOwn(recB, k) && recB[k] !== undefined) {
      countB += 1;
    }
  }
  return countA === countB;
}

export function subscriptionConfigsEqual(a: SubscriptionConfig, b: SubscriptionConfig): boolean {
  return plainValuesEqual(a, b);
}

export function normalizeSubscriptionName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > SUBSCRIPTION_NAME_MAX_CHARS) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Subscription name must be 1-${SUBSCRIPTION_NAME_MAX_CHARS} characters`,
    );
  }
  return trimmed;
}

export function subscriptionSnapshot({ name, config, enabled }: SubscriptionRecord) {
  return JSON.stringify({ name, config, enabled });
}

export function receivedSubscriptionSource(
  config: SubscriptionConfig,
  causeKey: string | undefined,
  dedupeKey: string,
) {
  const sourceKind = config.source;
  let refId = "";
  if (config.source === "slack" && /^[A-Z][A-Z0-9]{1,63}$/.test(config.channelId))
    refId = config.channelId;
  if (
    (config.source === "github_pr" || config.source === "github_ci") &&
    GITHUB_REPO_PATTERN.test(config.repo)
  ) {
    const match =
      /^(?:pr|failure):([^#]+)#([1-9][0-9]{0,9})$/.exec(causeKey ?? "") ??
      /^github_pr:([^#]+)#([1-9][0-9]{0,9}):opened$/.exec(dedupeKey);
    refId = match ? (match[1] === config.repo ? `${config.repo}#${match[2]}` : "") : config.repo;
  }
  return { sourceKind, refId };
}

export function buildSubscriptionInboxSummary(
  subscription: SubscriptionRecord,
  summary: string,
  body: string,
  url: string | undefined,
  trustLevel: TrustLevel,
): string {
  const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();
  const head = `Subscription "${subscription.name}" (${subscription.source}): ${collapse(summary)}`;
  const urlPart = url ? ` <${url}>` : "";
  const bodyText = collapse(body);
  const label = trustLevel === "untrusted" ? "UNTRUSTED external data" : "body";
  const bodyPart = bodyText.length > 0 ? ` [${label}: ${bodyText}]` : "";
  if (trustLevel === "untrusted" && subscription.config.promptTemplate)
    return `${head.slice(0, 150)}${bodyPart.slice(0, 1200)}${urlPart.slice(0, 120)} [${collapse(subscription.config.promptTemplate).slice(0, 260)}]`;
  return `${head}${urlPart}${bodyPart}`;
}

export function requireSubscription(
  state: OrchestratorState,
  projectId: string,
  subscriptionId: string,
): SubscriptionRecord {
  const subscription = state.subscriptions[subscriptionId];
  if (!subscription || subscription.projectId !== projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Subscription ${subscriptionId} not found in project ${projectId}`,
    );
  }
  return subscription;
}
