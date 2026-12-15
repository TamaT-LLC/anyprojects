import type {
  CompanionRouteEndpoint,
  DesktopNotificationEvent,
  DesktopNotificationKind,
  EncryptedRouteHintEnvelope,
  PushPrivacyMode,
  PushSubscriptionFilter,
} from "@anyprojects/contracts";
import type { ActivePushSubscriptionRecord } from "../db/phase5-rows.js";
import type { DesktopNotificationHub } from "../runtime/control-socket.js";
import { sealRouteHint } from "./e2ee-crypto.js";

const DEFAULT_MAX_QUEUE_SIZE = 256;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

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
  readonly trustLevel?: "trusted" | "untrusted";
  readonly encryptedRoutesHint?: EncryptedRouteHintEnvelope;
}

export interface PushNotificationDispatcherOptions {
  readonly hostId: string;
  readonly notificationHub: DesktopNotificationHub;
  readonly listActiveSubscriptions: (nowMs?: number) => readonly ActivePushSubscriptionRecord[];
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
      ...(event.kind === "untrusted_approval" ? { trustLevel: "untrusted" as const } : {}),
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
    ...(event.trustLevel !== undefined ? { trustLevel: event.trustLevel } : {}),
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
  private readonly now: () => number;

  private readonly pendingJobs: PushJob[] = [];
  private readonly rateLimitUntilByTarget = new Map<string, number>();
  private readonly unsubscribeHub: () => void;
  private wakeupTimer: ReturnType<typeof setTimeout> | null = null;
  private processing = false;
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
    this.now = options.now ?? Date.now;

    this.unsubscribeHub = options.notificationHub.subscribe((event) => {
      this.enqueueForEvent(event);
    });
  }

  private getAllowedOrigins(defaultRelay: string): ReadonlySet<string> {
    return resolveAllowedPushRelayOrigins([defaultRelay, ...(this.options.allowedRelayUrls ?? [])]);
  }

  private findCurrentValidSubscription(
    job: PushJob,
    defaultRelay: string,
    allowedOrigins: ReadonlySet<string>,
  ): { readonly sub: ActivePushSubscriptionRecord; readonly relayEndpoint: string } | null {
    let subscriptions: readonly ActivePushSubscriptionRecord[];
    try {
      subscriptions = this.options.listActiveSubscriptions(this.now());
    } catch {
      return null;
    }
    const sub = subscriptions.find(
      (candidate) => candidate.deviceId === job.deviceId && candidate.pushToken === job.pushToken,
    );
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
    return { sub, relayEndpoint };
  }

  enqueueForEvent(event: DesktopNotificationEvent): void {
    if (this.closed) {
      return;
    }
    const defaultRelay = this.options.relayUrl ?? process.env["ANYPROJECTS_PUSH_RELAY_URL"] ?? "";
    const allowedOrigins = this.getAllowedOrigins(defaultRelay);
    if (allowedOrigins.size === 0) {
      return;
    }
    let subscriptions: readonly ActivePushSubscriptionRecord[];
    try {
      subscriptions = this.options.listActiveSubscriptions(this.now());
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
        nextAttemptAt: this.now(),
      });
      added = true;
    }

    if (added) {
      this.clearWakeupTimer();
      if (!this.processing) {
        void this.drainQueue();
      }
    }
  }

  async flush(): Promise<void> {
    if (!this.processing && this.pendingJobs.length === 0 && this.wakeupTimer === null) {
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
  }

  private scheduleWakeup(delayMs: number): void {
    this.clearWakeupTimer();
    if (this.closed || this.pendingJobs.length === 0) {
      return;
    }
    this.wakeupTimer = setTimeout(
      () => {
        this.wakeupTimer = null;
        if (!this.closed && !this.processing) {
          void this.drainQueue();
        }
      },
      Math.max(0, delayMs),
    );
    this.wakeupTimer.unref?.();
  }

  private resolveIdleIfDone(force = false): void {
    if (!force && (this.processing || this.pendingJobs.length > 0 || this.wakeupTimer !== null)) {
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

  private getEffectiveAttemptAt(
    job: PushJob,
    nowMs: number,
    defaultRelay: string,
    allowedOrigins: ReadonlySet<string>,
  ): number {
    const liveTarget = this.findCurrentValidSubscription(job, defaultRelay, allowedOrigins);
    if (!liveTarget) {
      return job.nextAttemptAt;
    }
    const targetKey = `${liveTarget.relayEndpoint}\0${liveTarget.sub.pushToken}`;
    const blockedUntil = this.rateLimitUntilByTarget.get(targetKey);
    if (blockedUntil === undefined) {
      return job.nextAttemptAt;
    }
    if (blockedUntil <= nowMs) {
      this.rateLimitUntilByTarget.delete(targetKey);
      return job.nextAttemptAt;
    }
    return Math.max(job.nextAttemptAt, blockedUntil);
  }

  private async drainQueue(): Promise<void> {
    if (this.processing) {
      return;
    }
    this.processing = true;
    try {
      while (!this.closed && this.pendingJobs.length > 0) {
        const nowMs = this.now();
        const defaultRelay =
          this.options.relayUrl ?? process.env["ANYPROJECTS_PUSH_RELAY_URL"] ?? "";
        const allowedOrigins = this.getAllowedOrigins(defaultRelay);
        let readyIndex = -1;
        let earliestFutureAt = Number.POSITIVE_INFINITY;
        for (let i = 0; i < this.pendingJobs.length; i += 1) {
          const candidate = this.pendingJobs[i];
          if (!candidate) {
            continue;
          }
          const effectiveAttemptAt = this.getEffectiveAttemptAt(
            candidate,
            nowMs,
            defaultRelay,
            allowedOrigins,
          );
          if (effectiveAttemptAt <= nowMs) {
            readyIndex = i;
            break;
          }
          if (effectiveAttemptAt < earliestFutureAt) {
            earliestFutureAt = effectiveAttemptAt;
          }
        }
        if (readyIndex < 0) {
          if (Number.isFinite(earliestFutureAt)) {
            this.scheduleWakeup(Math.max(0, earliestFutureAt - nowMs));
          }
          return;
        }
        const [job] = this.pendingJobs.splice(readyIndex, 1);
        if (!job) {
          continue;
        }
        await this.deliverJobAttempt(job);
      }
    } finally {
      this.processing = false;
      this.resolveIdleIfDone();
    }
  }

  private async deliverJobAttempt(job: PushJob): Promise<void> {
    if (this.closed) {
      return;
    }
    const defaultRelay = this.options.relayUrl ?? process.env["ANYPROJECTS_PUSH_RELAY_URL"] ?? "";
    const allowedOrigins = this.getAllowedOrigins(defaultRelay);
    const liveTarget = this.findCurrentValidSubscription(job, defaultRelay, allowedOrigins);
    if (!liveTarget) {
      // Subscription was revoked, unregistered, filtered out, disallowed, or moved foreground.
      return;
    }

    const targetKey = `${liveTarget.relayEndpoint}\0${liveTarget.sub.pushToken}`;
    const activeDeadline = this.rateLimitUntilByTarget.get(targetKey);
    const currentNow = this.now();
    if (activeDeadline !== undefined) {
      if (activeDeadline <= currentNow) {
        this.rateLimitUntilByTarget.delete(targetKey);
      } else {
        if (this.pendingJobs.length >= this.maxQueueSize) {
          this.pendingJobs.shift();
        }
        this.pendingJobs.push({
          ...job,
          nextAttemptAt: Math.max(job.nextAttemptAt, activeDeadline),
        });
        return;
      }
    }

    const expectedUpdatedAt = liveTarget.sub.updatedAt;
    const payload = buildPushRelayPayload(
      this.options.hostId,
      job.event,
      liveTarget.sub,
      this.options.getActiveRoutes(),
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
        const existingDeadline = this.rateLimitUntilByTarget.get(targetKey) ?? 0;
        this.rateLimitUntilByTarget.set(targetKey, Math.max(existingDeadline, deadline));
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
