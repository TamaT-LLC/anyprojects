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
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export type PushFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Pick<Response, "ok" | "status" | "json">>;

export interface PushRelayPayload {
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
  readonly deleteSubscription: (deviceId: string, pushToken: string) => void;
  readonly isDeviceForeground: (deviceId: string) => boolean;
  readonly getActiveRoutes: () => readonly CompanionRouteEndpoint[];
  readonly relayUrl?: string;
  readonly fetchFn?: PushFetchFn;
  readonly maxQueueSize?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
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

interface PushJob {
  readonly event: DesktopNotificationEvent;
  readonly subscription: ActivePushSubscriptionRecord;
  readonly routes: readonly CompanionRouteEndpoint[];
  readonly relayEndpoint: string;
}

function normalizeRelayPushUrl(baseUrl: string): string | null {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const clean = trimmed.replace(/\/+$/, "");
  return clean.endsWith("/v1/push") ? clean : `${clean}/v1/push`;
}

/**
 * Subscribes to `DesktopNotificationHub` and asynchronously delivers filtered push payloads to
 * `ANYPROJECTS_PUSH_RELAY_URL`, suppressing foreground devices and encrypting route hints.
 */
export class PushNotificationDispatcher {
  private readonly options: PushNotificationDispatcherOptions;
  private readonly fetchFn: PushFetchFn;
  private readonly maxQueueSize: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;

  private readonly pendingJobs: PushJob[] = [];
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly unsubscribeHub: () => void;
  private processing = false;
  private closed = false;
  private idleResolvers: Array<() => void> = [];

  constructor(options: PushNotificationDispatcherOptions) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.now = options.now ?? Date.now;

    this.unsubscribeHub = options.notificationHub.subscribe((event) => {
      this.enqueueForEvent(event);
    });
  }

  enqueueForEvent(event: DesktopNotificationEvent): void {
    if (this.closed) {
      return;
    }
    const defaultRelay = this.options.relayUrl ?? process.env["ANYPROJECTS_PUSH_RELAY_URL"] ?? "";
    let subscriptions: readonly ActivePushSubscriptionRecord[];
    try {
      subscriptions = this.options.listActiveSubscriptions(this.now());
    } catch {
      return;
    }
    if (subscriptions.length === 0) {
      return;
    }

    const routes = this.options.getActiveRoutes();
    let added = false;

    for (const sub of subscriptions) {
      if (!isKindEnabledByFilter(event.kind, sub.filter)) {
        continue;
      }
      if (this.options.isDeviceForeground(sub.deviceId)) {
        continue;
      }
      const relayEndpoint = normalizeRelayPushUrl(sub.relayUrl ?? defaultRelay);
      if (!relayEndpoint) {
        continue;
      }
      if (this.pendingJobs.length >= this.maxQueueSize) {
        this.pendingJobs.shift();
      }
      this.pendingJobs.push({
        event,
        subscription: sub,
        routes,
        relayEndpoint,
      });
      added = true;
    }

    if (added && !this.processing) {
      void this.drainQueue();
    }
  }

  async flush(): Promise<void> {
    if (!this.processing && this.pendingJobs.length === 0) {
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
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.resolveIdle();
  }

  private resolveIdle(): void {
    if (this.idleResolvers.length === 0) {
      return;
    }
    const waiters = this.idleResolvers;
    this.idleResolvers = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  private async drainQueue(): Promise<void> {
    if (this.processing) {
      return;
    }
    this.processing = true;
    try {
      while (!this.closed && this.pendingJobs.length > 0) {
        const job = this.pendingJobs.shift();
        if (!job) {
          continue;
        }
        await this.deliverJobWithRetry(job);
      }
    } finally {
      this.processing = false;
      this.resolveIdle();
    }
  }

  private async deliverJobWithRetry(job: PushJob): Promise<void> {
    const payload = buildPushRelayPayload(
      this.options.hostId,
      job.event,
      job.subscription,
      job.routes,
    );
    const body = JSON.stringify(payload);

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (this.closed) {
        return;
      }
      try {
        const res = await this.fetchFn(job.relayEndpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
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
            this.options.deleteSubscription(job.subscription.deviceId, job.subscription.pushToken);
          } catch {
            // ignore DB deletion failures
          }
          return;
        }

        if (res.ok || (res.status >= 400 && res.status < 500)) {
          return;
        }
      } catch {
        // transient network / timeout error -> retry up to maxRetries
      }

      if (attempt < this.maxRetries && !this.closed && this.retryDelayMs > 0) {
        await this.sleep(this.retryDelayMs * (attempt + 1));
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.activeTimers.delete(timer);
        resolve();
      }, ms);
      timer.unref?.();
      this.activeTimers.add(timer);
    });
  }
}
