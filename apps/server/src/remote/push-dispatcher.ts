import type {
  CompanionRouteEndpoint,
  DecisionRiskLevel,
  DesktopNotificationEvent,
  DesktopNotificationKind,
  EncryptedRouteHintEnvelope,
  PushPrivacyMode,
  PushSubscriptionFilter,
} from "@anyprojects/contracts";
import { classifyAttentionTier } from "@anyprojects/contracts";
import type { ActivePushSubscriptionRecord } from "../db/phase5-rows.js";
import type { DesktopNotificationHub } from "../runtime/control-socket.js";
import { sealRouteHint } from "./e2ee-crypto.js";

const DEFAULT_MAX_QUEUE_SIZE = 256;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONCURRENCY = 1;

export const DEFAULT_OFFICIAL_PUSH_RELAY_URL =
  "https://anyprojects-push-relay.take-tennis-8227.workers.dev";

/** 公式中継の既定値は CLI 起動時だけ適用する。空文字列は明示的な無効化を表す。 */
export function resolveCliPushRelayUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw = env["ANYPROJECTS_PUSH_RELAY_URL"];
  if (raw === undefined) {
    return DEFAULT_OFFICIAL_PUSH_RELAY_URL;
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed === "" || lower === "off" || lower === "none" || lower === "false" || lower === "0") {
    return "";
  }
  return trimmed;
}

export type PushFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<
  Pick<Response, "ok" | "status" | "json"> & { readonly headers?: Pick<Headers, "get"> }
>;

export interface PushRelayPayload {
  readonly hostId: string;
  readonly platform: "ios" | "android";
  readonly pushToken: string;
  readonly kind: DesktopNotificationKind;
  readonly privacyMode: PushPrivacyMode;
  readonly title: string;
  readonly body: string;
  readonly projectId: string | null;
  readonly threadId?: string;
  readonly permissionId?: string;
  readonly suggestionId?: string;
  readonly arenaId?: string;
  readonly decisionId?: string;
  readonly verificationRunId?: string;
  readonly trustLevel?: "trusted" | "untrusted";
  readonly riskLevel?: DecisionRiskLevel;
  readonly requiresInteractiveReview?: boolean;
  readonly allowLockScreenApproval?: boolean;
  readonly encryptedRoutesHint?: EncryptedRouteHintEnvelope;
}

export interface PushNotificationDispatcherOptions {
  readonly hostId: string;
  readonly notificationHub: DesktopNotificationHub;
  readonly listActiveSubscriptions: (nowMs?: number) => readonly ActivePushSubscriptionRecord[];
  /** Optional PK point lookup to avoid full-table subscription scans during queue drains. */
  readonly getActiveSubscription?: (
    deviceId: string,
    pushToken: string,
    nowMs?: number,
  ) => ActivePushSubscriptionRecord | null;
  readonly deleteSubscription: (
    deviceId: string,
    pushToken: string,
    expectedRelayUrl?: string | null,
    expectedUpdatedAt?: number,
  ) => void;
  readonly isDeviceForeground: (deviceId: string) => boolean;
  readonly getActiveRoutes: () => readonly CompanionRouteEndpoint[];
  readonly relayUrl?: string;
  readonly allowedRelayUrls?: readonly string[];
  readonly fetchFn?: PushFetchFn;
  readonly maxQueueSize?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly maxRetryAfterMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxConcurrency?: number;
  readonly now?: () => number;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

function parseOriginUrl(raw: string | undefined): URL | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password || parsed.hash || parsed.search.length > 0) {
      return null;
    }
    const isHttps = parsed.protocol === "https:";
    const isLoopbackHttp = parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
    if (!isHttps && !isLoopbackHttp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Resolves the set of operator-approved push relay origins (SSRF boundary).
 * Never accepts arbitrary remote-supplied relay URLs outside this set.
 */
export function resolveAllowedPushRelayOrigins(
  configuredUrls: readonly (string | undefined)[],
): ReadonlySet<string> {
  const allowed = new Set<string>();
  for (const candidate of configuredUrls) {
    const parsed = parseOriginUrl(candidate);
    if (parsed) {
      allowed.add(parsed.origin);
    }
  }
  return allowed;
}

/**
 * Validates and normalizes a push relay target URL against the operator allowlist,
 * rejecting empty values, embedded credentials, query strings, fragments, non-HTTPS remote URLs,
 * unexpected paths, and unapproved origins.
 */
export function validatePushRelayUrl(
  baseUrl: string,
  allowedOrigins: ReadonlySet<string>,
): string | null {
  const parsed = parseOriginUrl(baseUrl);
  if (!parsed || !allowedOrigins.has(parsed.origin)) {
    return null;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath !== "" && cleanPath !== "/v1/push") {
    return null;
  }
  return `${parsed.origin}/v1/push`;
}

/**
 * Lock-screen quick-approval actions MUST be blocked whenever `trustLevel === "untrusted"`,
 * `riskLevel` is `"high"` or `"critical"`, or `requiresInteractiveReview === true` (docs/05 §2.2, §6.4).
 */
export function isLockScreenQuickApprovalBlocked(
  event: Pick<
    DesktopNotificationEvent,
    "kind" | "trustLevel" | "riskLevel" | "requiresInteractiveReview"
  >,
): boolean {
  return (
    event.kind === "untrusted_approval" ||
    event.trustLevel === "untrusted" ||
    event.riskLevel === "high" ||
    event.riskLevel === "critical" ||
    event.requiresInteractiveReview === true
  );
}

function isKindEnabledByFilter(
  kind: DesktopNotificationKind,
  filter: PushSubscriptionFilter,
): boolean {
  switch (kind) {
    case "untrusted_approval":
      return filter.untrustedApproval;
    case "permission_requested":
      return filter.permissionRequested;
    case "worker_finished":
      return filter.workerFinished;
    case "worker_failed":
      return filter.workerFailed;
    case "quota_failover":
      return filter.quotaFailover;
    case "reminder_triggered":
      return filter.reminderTriggered;
    case "conflict_detected":
      return filter.conflictDetected;
    case "decision_requested":
      return filter.decisionRequested ?? true;
    case "verification_ready":
      return filter.verificationReady ?? true;
    case "drain_ready":
      return false;
  }
}

function redactedTitleForKind(kind: DesktopNotificationKind): string {
  switch (kind) {
    case "untrusted_approval":
      return "Approval required";
    case "permission_requested":
      return "Permission requested";
    case "worker_finished":
      return "Worker update";
    case "worker_failed":
      return "Worker attention needed";
    case "quota_failover":
      return "Engine failover suggested";
    case "reminder_triggered":
      return "Reminder";
    case "conflict_detected":
      return "Conflict detected";
    case "decision_requested":
      return "Decision required";
    case "verification_ready":
      return "Verification ready";
    case "drain_ready":
      return "Daemon status";
  }
}

function buildPushRelayPayload(
  hostId: string,
  event: DesktopNotificationEvent,
  sub: ActivePushSubscriptionRecord,
  routes: readonly CompanionRouteEndpoint[],
): PushRelayPayload {
  let encryptedRoutesHint: EncryptedRouteHintEnvelope | undefined;
  if (sub.routeHintKeyHex && routes.length > 0) {
    try {
      const sealed = sealRouteHint(sub.routeHintKeyHex, { hostId, routes });
      encryptedRoutesHint = {
        v: 1,
        hostId,
        iv: sealed.iv,
        ct: sealed.ct,
      };
    } catch {
      encryptedRoutesHint = undefined;
    }
  }

  const lockScreenBlocked = isLockScreenQuickApprovalBlocked(event);
  const isApprovalKind =
    event.kind === "untrusted_approval" ||
    event.kind === "permission_requested" ||
    event.kind === "decision_requested";

  if (sub.privacyMode === "redacted") {
    return {
      hostId,
      platform: sub.platform,
      pushToken: sub.pushToken,
      kind: event.kind,
      privacyMode: "redacted",
      title: redactedTitleForKind(event.kind),
      body: "Open AnyProjects to view details",
      projectId: null,
      ...(event.kind === "untrusted_approval" || event.trustLevel === "untrusted"
        ? { trustLevel: "untrusted" as const }
        : {}),
      ...(event.riskLevel !== undefined ? { riskLevel: event.riskLevel } : {}),
      ...(event.requiresInteractiveReview === true || lockScreenBlocked
        ? { requiresInteractiveReview: true }
        : {}),
      ...(isApprovalKind ? { allowLockScreenApproval: !lockScreenBlocked } : {}),
      ...(encryptedRoutesHint !== undefined ? { encryptedRoutesHint } : {}),
    };
  }

  return {
    hostId,
    platform: sub.platform,
    pushToken: sub.pushToken,
    kind: event.kind,
    privacyMode: "summary",
    title: event.title,
    body: event.body,
    projectId: event.projectId,
    ...(event.threadId !== undefined ? { threadId: event.threadId } : {}),
    ...(event.permissionId !== undefined ? { permissionId: event.permissionId } : {}),
    ...(event.suggestionId !== undefined ? { suggestionId: event.suggestionId } : {}),
    ...(event.arenaId !== undefined ? { arenaId: event.arenaId } : {}),
    ...(event.decisionId !== undefined ? { decisionId: event.decisionId } : {}),
    ...(event.verificationRunId !== undefined
      ? { verificationRunId: event.verificationRunId }
      : {}),
    ...(event.trustLevel !== undefined ? { trustLevel: event.trustLevel } : {}),
    ...(event.riskLevel !== undefined ? { riskLevel: event.riskLevel } : {}),
    ...(event.requiresInteractiveReview === true || lockScreenBlocked
      ? { requiresInteractiveReview: true }
      : {}),
    ...(isApprovalKind ? { allowLockScreenApproval: !lockScreenBlocked } : {}),
    ...(encryptedRoutesHint !== undefined ? { encryptedRoutesHint } : {}),
  };
}

function parseRetryAfterMs(
  rawHeader: string | null | undefined,
  nowMs: number,
  maxMs: number,
): number | null {
  if (!rawHeader) {
    return null;
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxMs, Math.max(0, seconds * 1_000));
    }
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.min(maxMs, Math.max(0, parsedDateMs - nowMs));
  }
  return null;
}

interface PushJob {
  readonly event: DesktopNotificationEvent;
  readonly deviceId: string;
  readonly pushToken: string;
  attempt: number;
  nextAttemptAt: number;
}

interface ResolvedLiveTarget {
  readonly sub: ActivePushSubscriptionRecord;
  readonly relayEndpoint: string;
  readonly targetKey: string;
}

function cancelUnconsumedBody(res: unknown): void {
  const body = (res as { readonly body?: { readonly cancel?: () => Promise<void> } } | null)?.body;
  if (body && typeof body.cancel === "function") {
    void body.cancel().catch(() => undefined);
  }
}

/**
 * Subscribes to `DesktopNotificationHub` and asynchronously delivers filtered push payloads to
 * allowlisted `ANYPROJECTS_PUSH_RELAY_URL` endpoints, re-validating subscription active state
 * and privacy mode before every send/retry.
 */
export class PushNotificationDispatcher {
  private readonly options: PushNotificationDispatcherOptions;
  private readonly fetchFn: PushFetchFn;
  private readonly maxQueueSize: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly now: () => number;

  private readonly pendingJobs: PushJob[] = [];
  private readonly rateLimitUntilByTarget = new Map<string, number>();
  private readonly inFlightTargetKeys = new Set<string>();
  private readonly unsubscribeHub: () => void;
  private cachedDefaultRelay: string | undefined;
  private cachedAllowedOrigins: ReadonlySet<string> | null = null;
  private wakeupTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeupAt: number | null = null;
  private draining = false;
  private inFlightCount = 0;
  private closed = false;
  private idleResolvers: Array<() => void> = [];

  constructor(options: PushNotificationDispatcherOptions) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.now = options.now ?? Date.now;

    this.unsubscribeHub = options.notificationHub.subscribe((event) => {
      this.enqueueForEvent(event);
    });
  }

  private getAllowedOrigins(defaultRelay: string): ReadonlySet<string> {
    if (this.cachedAllowedOrigins !== null && this.cachedDefaultRelay === defaultRelay) {
      return this.cachedAllowedOrigins;
    }
    const origins = resolveAllowedPushRelayOrigins([
      defaultRelay,
      ...(this.options.allowedRelayUrls ?? []),
    ]);
    this.cachedDefaultRelay = defaultRelay;
    this.cachedAllowedOrigins = origins;
    return origins;
  }

  private validateSubscriptionForJob(
    job: PushJob,
    sub: ActivePushSubscriptionRecord | null | undefined,
    defaultRelay: string,
    allowedOrigins: ReadonlySet<string>,
  ): ResolvedLiveTarget | null {
    if (!sub) {
      return null;
    }
    if (!isKindEnabledByFilter(job.event.kind, sub.filter)) {
      return null;
    }
    if (this.options.isDeviceForeground(sub.deviceId)) {
      return null;
    }
    const relayEndpoint = validatePushRelayUrl(sub.relayUrl ?? defaultRelay, allowedOrigins);
    if (!relayEndpoint) {
      return null;
    }
    return {
      sub,
      relayEndpoint,
      targetKey: `${relayEndpoint}\0${sub.pushToken}`,
    };
  }

  enqueueForEvent(event: DesktopNotificationEvent): void {
    if (
      classifyAttentionTier(event) === "briefing" &&
      (event.kind === "worker_failed" ||
        event.kind === "conflict_detected" ||
        event.kind === "decision_requested")
    )
      return;
    if (this.closed) {
      return;
    }
    const defaultRelay = this.options.relayUrl ?? process.env["ANYPROJECTS_PUSH_RELAY_URL"] ?? "";
    const allowedOrigins = this.getAllowedOrigins(defaultRelay);
    if (allowedOrigins.size === 0) {
      return;
    }
    const nowMs = this.now();
    let subscriptions: readonly ActivePushSubscriptionRecord[];
    try {
      subscriptions = this.options.listActiveSubscriptions(nowMs);
    } catch {
      return;
    }
    if (subscriptions.length === 0) {
      return;
    }

    let added = false;

    for (const sub of subscriptions) {
      if (!isKindEnabledByFilter(event.kind, sub.filter)) {
        continue;
      }
      if (this.options.isDeviceForeground(sub.deviceId)) {
        continue;
      }
      const relayEndpoint = validatePushRelayUrl(sub.relayUrl ?? defaultRelay, allowedOrigins);
      if (!relayEndpoint) {
        continue;
      }
      if (this.pendingJobs.length >= this.maxQueueSize) {
        this.pendingJobs.shift();
      }
      this.pendingJobs.push({
        event,
        deviceId: sub.deviceId,
        pushToken: sub.pushToken,
        attempt: 0,
        nextAttemptAt: nowMs,
      });
      added = true;
    }

    if (added) {
      this.clearWakeupTimer();
      this.drainQueue();
    }
  }

  async flush(): Promise<void> {
    if (
      !this.draining &&
      this.inFlightCount === 0 &&
      this.pendingJobs.length === 0 &&
      this.wakeupTimer === null
    ) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.unsubscribeHub();
    this.pendingJobs.length = 0;
    this.rateLimitUntilByTarget.clear();
    this.clearWakeupTimer();
    this.resolveIdleIfDone(true);
  }

  private clearWakeupTimer(): void {
    if (this.wakeupTimer) {
      clearTimeout(this.wakeupTimer);
      this.wakeupTimer = null;
    }
    this.wakeupAt = null;
  }

  private scheduleWakeup(targetAt: number, nowMs: number): void {
    if (this.closed || this.pendingJobs.length === 0) {
      this.clearWakeupTimer();
      return;
    }
    if (this.wakeupTimer !== null && this.wakeupAt !== null && this.wakeupAt <= targetAt) {
      return;
    }
    this.clearWakeupTimer();
    this.wakeupAt = targetAt;
    this.wakeupTimer = setTimeout(
      () => {
        this.wakeupTimer = null;
        this.wakeupAt = null;
        if (!this.closed) {
          this.drainQueue();
        }
      },
      Math.max(0, targetAt - nowMs),
    );
    this.wakeupTimer.unref?.();
  }

  private resolveIdleIfDone(force = false): void {
    if (
      !force &&
      (this.draining ||
        this.inFlightCount > 0 ||
        this.pendingJobs.length > 0 ||
        this.wakeupTimer !== null)
    ) {
      return;
    }
    if (this.idleResolvers.length === 0) {
      return;
    }
    const waiters = this.idleResolvers;
    this.idleResolvers = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  private pruneExpiredRateLimits(nowMs: number): void {
    if (this.rateLimitUntilByTarget.size === 0) {
      return;
    }
    for (const [key, until] of this.rateLimitUntilByTarget.entries()) {
      if (until <= nowMs) {
        this.rateLimitUntilByTarget.delete(key);
      }
    }
  }

  private drainQueue(): void {
    if (this.draining || this.closed) {
      return;
    }
    this.draining = true;
    try {
      if (this.pendingJobs.length === 0 || this.inFlightCount >= this.maxConcurrency) {
        return;
      }

      const nowMs = this.now();
      this.pruneExpiredRateLimits(nowMs);
      const defaultRelay = this.options.relayUrl ?? process.env["ANYPROJECTS_PUSH_RELAY_URL"] ?? "";
      const allowedOrigins = this.getAllowedOrigins(defaultRelay);

      // Lazily populate at most ONE snapshot or per-pass PK lookup cache so queue scanning is O(Q), not O(Q^2).
      let bulkSubMap: Map<string, ActivePushSubscriptionRecord> | null | undefined;
      let pointLookupCache: Map<string, ActivePushSubscriptionRecord | null> | undefined;
      const lookupSub = (
        deviceId: string,
        pushToken: string,
      ): ActivePushSubscriptionRecord | null => {
        const subKey = `${deviceId}\0${pushToken}`;
        if (this.options.getActiveSubscription) {
          pointLookupCache ??= new Map();
          if (pointLookupCache.has(subKey)) {
            return pointLookupCache.get(subKey) ?? null;
          }
          let found: ActivePushSubscriptionRecord | null = null;
          try {
            found = this.options.getActiveSubscription(deviceId, pushToken, nowMs);
          } catch {
            found = null;
          }
          pointLookupCache.set(subKey, found);
          return found;
        }
        if (bulkSubMap === undefined) {
          try {
            const list = this.options.listActiveSubscriptions(nowMs);
            bulkSubMap = new Map<string, ActivePushSubscriptionRecord>();
            for (const item of list) {
              bulkSubMap.set(`${item.deviceId}\0${item.pushToken}`, item);
            }
          } catch {
            bulkSubMap = null;
          }
        }
        return bulkSubMap?.get(subKey) ?? null;
      };

      const toDispatch: Array<{ readonly job: PushJob; readonly liveTarget: ResolvedLiveTarget }> =
        [];
      const plannedTargetKeys = new Set<string>();
      const remaining: PushJob[] = [];
      let earliestFutureAt = Number.POSITIVE_INFINITY;

      for (let i = 0; i < this.pendingJobs.length; i += 1) {
        const candidate = this.pendingJobs[i];
        if (!candidate) {
          continue;
        }
        // Once all concurrency slots are saturated, defer remaining jobs without performing
        // redundant O(Q) DB lookups; the next completion will re-enter drainQueue().
        if (this.inFlightCount + toDispatch.length >= this.maxConcurrency) {
          for (let j = i; j < this.pendingJobs.length; j += 1) {
            const deferred = this.pendingJobs[j];
            if (deferred) {
              remaining.push(deferred);
            }
          }
          break;
        }
        // Fast-path: future retry/backoff jobs do not need a DB lookup yet.
        if (candidate.nextAttemptAt > nowMs) {
          remaining.push(candidate);
          if (candidate.nextAttemptAt < earliestFutureAt) {
            earliestFutureAt = candidate.nextAttemptAt;
          }
          continue;
        }

        const sub = lookupSub(candidate.deviceId, candidate.pushToken);
        const liveTarget = this.validateSubscriptionForJob(
          candidate,
          sub,
          defaultRelay,
          allowedOrigins,
        );
        if (!liveTarget) {
          // Subscription was revoked, unregistered, filtered out, disallowed, or moved foreground.
          continue;
        }

        const blockedUntil = this.rateLimitUntilByTarget.get(liveTarget.targetKey);
        if (blockedUntil !== undefined && blockedUntil > nowMs) {
          remaining.push(candidate);
          if (blockedUntil < earliestFutureAt) {
            earliestFutureAt = blockedUntil;
          }
          continue;
        }

        // Keep at most one in-flight request per targetKey so 429 Retry-After applies cleanly,
        // while dispatching independent devices/targets concurrently up to maxConcurrency.
        if (
          this.inFlightCount + toDispatch.length < this.maxConcurrency &&
          !this.inFlightTargetKeys.has(liveTarget.targetKey) &&
          !plannedTargetKeys.has(liveTarget.targetKey)
        ) {
          plannedTargetKeys.add(liveTarget.targetKey);
          toDispatch.push({ job: candidate, liveTarget });
        } else {
          remaining.push(candidate);
        }
      }

      this.pendingJobs.length = 0;
      for (const job of remaining) {
        this.pendingJobs.push(job);
      }

      if (toDispatch.length > 0) {
        let activeRoutes: readonly CompanionRouteEndpoint[] = [];
        try {
          activeRoutes = this.options.getActiveRoutes();
        } catch {
          activeRoutes = [];
        }
        for (const item of toDispatch) {
          this.inFlightTargetKeys.add(item.liveTarget.targetKey);
          this.inFlightCount += 1;
          void this.deliverJobAttempt(item.job, item.liveTarget, activeRoutes).finally(() => {
            this.inFlightCount -= 1;
            this.inFlightTargetKeys.delete(item.liveTarget.targetKey);
            if (!this.closed) {
              this.drainQueue();
            }
            this.resolveIdleIfDone();
          });
        }
      }

      if (
        !this.closed &&
        this.inFlightCount < this.maxConcurrency &&
        this.pendingJobs.length > 0 &&
        Number.isFinite(earliestFutureAt)
      ) {
        this.scheduleWakeup(earliestFutureAt, nowMs);
      } else if (this.pendingJobs.length === 0 || !Number.isFinite(earliestFutureAt)) {
        this.clearWakeupTimer();
      }
    } finally {
      this.draining = false;
      this.resolveIdleIfDone();
    }
  }

  private async deliverJobAttempt(
    job: PushJob,
    liveTarget: ResolvedLiveTarget,
    activeRoutes: readonly CompanionRouteEndpoint[],
  ): Promise<void> {
    if (this.closed) {
      return;
    }

    const expectedUpdatedAt = liveTarget.sub.updatedAt;
    const payload = buildPushRelayPayload(
      this.options.hostId,
      job.event,
      liveTarget.sub,
      activeRoutes,
    );
    const body = JSON.stringify(payload);
    let retryWaitMs = this.retryDelayMs * (job.attempt + 1);

    try {
      const res = await this.fetchFn(liveTarget.relayEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });

      let unregistered = res.status === 410;
      if (!unregistered && !res.ok) {
        try {
          const data: unknown = await res.json();
          if (
            typeof data === "object" &&
            data !== null &&
            (data as { readonly status?: unknown }).status === "unregistered"
          ) {
            unregistered = true;
          }
        } catch {
          // ignore non-JSON error bodies
        }
      } else {
        // Drain/cancel unconsumed body on 200 OK or 410 so undici reuses keep-alive sockets.
        cancelUnconsumedBody(res);
      }

      if (unregistered) {
        try {
          this.options.deleteSubscription(
            liveTarget.sub.deviceId,
            liveTarget.sub.pushToken,
            liveTarget.sub.relayUrl,
            expectedUpdatedAt,
          );
        } catch {
          // ignore DB deletion failures
        }
        return;
      }

      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return;
      }

      if (res.status === 429) {
        const parsedAfter = parseRetryAfterMs(
          res.headers?.get("retry-after"),
          this.now(),
          this.maxRetryAfterMs,
        );
        if (parsedAfter !== null && parsedAfter > 0) {
          retryWaitMs = parsedAfter;
        }
        const deadline = this.now() + Math.max(0, retryWaitMs);
        const existingDeadline = this.rateLimitUntilByTarget.get(liveTarget.targetKey) ?? 0;
        this.rateLimitUntilByTarget.set(liveTarget.targetKey, Math.max(existingDeadline, deadline));
      }
    } catch {
      // transient network / timeout / redirect error -> retry up to maxRetries
    }

    if (job.attempt < this.maxRetries && !this.closed) {
      if (this.pendingJobs.length >= this.maxQueueSize) {
        this.pendingJobs.shift();
      }
      this.pendingJobs.push({
        event: job.event,
        deviceId: job.deviceId,
        pushToken: job.pushToken,
        attempt: job.attempt + 1,
        nextAttemptAt: this.now() + Math.max(0, retryWaitMs),
      });
    }
  }
}
