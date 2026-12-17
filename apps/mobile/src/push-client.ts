import {
  type ClientFrame,
  type MobilePairingTicketQrPayload,
  type PushPlatform,
  type PushPrivacyMode,
  type PushSubscriptionFilter,
  parseMobilePairingDeepLink,
} from "@anyprojects/contracts";
import type { MobileDeepLinkEvent, MobilePushSettings, MobileUnsubscribe } from "@anyprojects/web";
import { ulid } from "ulid";
import type { RouteHintEnvelopeInput } from "./e2ee-transport.js";
import type { HostVault } from "./host-vault.js";
import type {
  AppPluginLike,
  PluginListenerHandleLike,
  PushNotificationActionLike,
  PushNotificationSchemaLike,
  PushNotificationsPluginLike,
} from "./native-plugins.js";
import type { RouteManager } from "./route-manager.js";

export interface PushClientOptions {
  readonly pushNotifications: PushNotificationsPluginLike;
  readonly app: AppPluginLike;
  readonly vault: HostVault;
  readonly routeManager: RouteManager;
  readonly platform: PushPlatform;
  readonly privacyMode?: PushPrivacyMode;
  readonly sendClientFrame: (frame: ClientFrame, targetHostId?: string) => boolean;
  readonly onPairingDeepLink: (payload: MobilePairingTicketQrPayload) => Promise<void> | void;
  readonly now?: () => number;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pushSettingsToSubscriptionFilter(
  settings: MobilePushSettings,
): PushSubscriptionFilter {
  const active = settings.enabled;
  if (settings.filter) {
    return {
      untrustedApproval: active && settings.filter.untrustedApproval,
      permissionRequested: active && settings.filter.permissionRequested,
      workerFinished: active && settings.filter.workerFinished,
      workerFailed: active && settings.filter.workerFailed,
      quotaFailover: active && settings.filter.quotaFailover,
      reminderTriggered: active && settings.filter.reminderTriggered,
      conflictDetected: active && settings.filter.conflictDetected,
      decisionRequested: active && (settings.filter.decisionRequested ?? true),
      verificationReady: active && (settings.filter.verificationReady ?? true),
    };
  }
  return {
    untrustedApproval: active && settings.permissions,
    permissionRequested: active && settings.permissions,
    workerFinished: active && settings.taskCompleted,
    workerFailed: active && settings.errors,
    quotaFailover: active && settings.errors,
    reminderTriggered: active && settings.taskCompleted,
    conflictDetected: active && settings.errors,
    decisionRequested: active && settings.permissions,
    verificationReady: active && settings.taskCompleted,
  };
}

/**
 * Security guard: high/critical risk, untrusted, or interactive-review-flagged requests MUST NEVER
 * be auto-approved from a lock-screen push action; tapping always opens the app so the user
 * inspects and explicitly approves inside an unlocked session.
 */
export function isLockScreenApprovalBlocked(
  data: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!data) {
    return false;
  }
  const kind = data["kind"];
  const trustLevel = data["trustLevel"];
  const riskLevel = data["riskLevel"];
  const requiresInteractiveReview = data["requiresInteractiveReview"];
  const allowLockScreenApproval = data["allowLockScreenApproval"];
  return (
    kind === "untrusted_approval" ||
    trustLevel === "untrusted" ||
    riskLevel === "high" ||
    riskLevel === "critical" ||
    requiresInteractiveReview === true ||
    requiresInteractiveReview === "true" ||
    allowLockScreenApproval === false ||
    allowLockScreenApproval === "false"
  );
}

export function parseNavigationDeepLink(url: string): MobileDeepLinkEvent | null {
  if (typeof url !== "string" || url.length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "anyprojects:") {
    return null;
  }
  const hostId = parsed.searchParams.get("hostId") ?? undefined;
  const projectId = parsed.searchParams.get("projectId") ?? undefined;
  const threadId = parsed.searchParams.get("threadId") ?? undefined;
  const decisionId = parsed.searchParams.get("decisionId") ?? undefined;
  const verificationRunId = parsed.searchParams.get("verificationRunId") ?? undefined;
  const route = parsed.hostname || parsed.pathname.replace(/^\/+/, "") || undefined;
  return {
    url,
    ...(hostId ? { hostId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(decisionId ? { decisionId } : {}),
    ...(verificationRunId ? { verificationRunId } : {}),
    ...(route ? { route } : {}),
  };
}

export function buildPushDeepLinkEvent(
  notification: PushNotificationSchemaLike,
  fallbackHostId: string | null,
): MobileDeepLinkEvent | null {
  const data = notification.data;
  if (!data) {
    return null;
  }
  const explicitUrl = typeof data["url"] === "string" ? data["url"] : undefined;
  if (explicitUrl) {
    const parsed = parseNavigationDeepLink(explicitUrl);
    if (parsed) {
      return parsed;
    }
  }
  const hostId =
    typeof data["hostId"] === "string" && data["hostId"].length > 0
      ? data["hostId"]
      : (fallbackHostId ?? undefined);
  const projectId =
    typeof data["projectId"] === "string" && data["projectId"].length > 0
      ? data["projectId"]
      : undefined;
  const threadId =
    typeof data["threadId"] === "string" && data["threadId"].length > 0
      ? data["threadId"]
      : undefined;
  const decisionId =
    typeof data["decisionId"] === "string" && data["decisionId"].length > 0
      ? data["decisionId"]
      : undefined;
  const verificationRunId =
    typeof data["verificationRunId"] === "string" && data["verificationRunId"].length > 0
      ? data["verificationRunId"]
      : undefined;

  if (!hostId && !projectId && !threadId && !decisionId && !verificationRunId) {
    return null;
  }

  const params = new URLSearchParams();
  if (hostId) {
    params.set("hostId", hostId);
  }
  if (projectId) {
    params.set("projectId", projectId);
  }
  if (threadId) {
    params.set("threadId", threadId);
  }
  if (decisionId) {
    params.set("decisionId", decisionId);
  }
  if (verificationRunId) {
    params.set("verificationRunId", verificationRunId);
  }
  if (isLockScreenApprovalBlocked(data)) {
    params.set("requiresInAppApproval", "1");
  }
  const query = params.toString();
  return {
    url: `anyprojects://open${query ? `?${query}` : ""}`,
    ...(hostId ? { hostId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(decisionId ? { decisionId } : {}),
    ...(verificationRunId ? { verificationRunId } : {}),
    route: "open",
  };
}

/**
 * Manages APNs/FCM push registration, `RegisterPushSubscription` sync, lock-screen safety guards,
 * encrypted route-hint extraction, and `anyprojects://` deep-link dispatch.
 */
export class PushClient {
  private readonly pushNotifications: PushNotificationsPluginLike;
  private readonly app: AppPluginLike;
  private readonly vault: HostVault;
  private readonly routeManager: RouteManager;
  private readonly platform: PushPlatform;
  private readonly privacyMode: PushPrivacyMode;
  private readonly sendClientFrame: (frame: ClientFrame, targetHostId?: string) => boolean;
  private readonly onPairingDeepLink: (
    payload: MobilePairingTicketQrPayload,
  ) => Promise<void> | void;
  private readonly now: () => number;

  private static readonly MAX_QUEUED_DEEP_LINKS = 16;
  private static readonly LAUNCH_REPLAY_SUPPRESS_MS = 2_000;

  private pushToken: string | null = null;
  private lastSyncedSignature: string | null = null;
  private lastKnownPermission: "granted" | "denied" | "prompt" | null = null;
  private readonly deepLinkListeners = new Set<(event: MobileDeepLinkEvent) => void>();
  private readonly queuedDeepLinks: MobileDeepLinkEvent[] = [];
  private deepLinkListenerAttached = false;
  private readonly listenerHandles: PluginListenerHandleLike[] = [];
  private appUrlHandle: PluginListenerHandleLike | null = null;
  private appUrlGeneration = 0;
  private stopGeneration = 0;
  private started = false;
  private startGeneration = 0;
  private launchUrlResolved = false;
  private launchUrlResolving = false;
  private receivedAppUrlDuringLaunchResolve = false;
  private readonly launchResolveTasks: Promise<unknown>[] = [];
  private suppressNextAppUrlOpen: { readonly url: string; readonly expiresAt: number } | null =
    null;
  private readonly pairingTicketsInFlight = new Set<string>();
  private readonly removingHostCounts = new Map<string, number>();

  constructor(options: PushClientOptions) {
    this.pushNotifications = options.pushNotifications;
    this.app = options.app;
    this.vault = options.vault;
    this.routeManager = options.routeManager;
    this.platform = options.platform;
    this.privacyMode = options.privacyMode ?? "summary";
    this.sendClientFrame = options.sendClientFrame;
    this.onPairingDeepLink = options.onPairingDeepLink;
    this.now = options.now ?? Date.now;
  }

  getPushToken(): string | null {
    return this.pushToken;
  }

  onDeepLink(listener: (event: MobileDeepLinkEvent) => void): MobileUnsubscribe {
    this.deepLinkListenerAttached = true;
    this.deepLinkListeners.add(listener);
    try {
      while (this.queuedDeepLinks.length > 0) {
        const event = this.queuedDeepLinks.shift();
        if (event) {
          listener(event);
        }
      }
    } catch (err: unknown) {
      this.deepLinkListeners.delete(listener);
      throw err;
    }
    return () => {
      this.deepLinkListeners.delete(listener);
    };
  }

  private emitDeepLink(event: MobileDeepLinkEvent): void {
    if (this.deepLinkListeners.size === 0) {
      if (
        !this.deepLinkListenerAttached &&
        this.queuedDeepLinks.length < PushClient.MAX_QUEUED_DEEP_LINKS
      ) {
        this.queuedDeepLinks.push(event);
      }
      return;
    }
    for (const listener of this.deepLinkListeners) {
      listener(event);
    }
  }

  private async removeHandles(handles: readonly PluginListenerHandleLike[]): Promise<void> {
    for (const handle of handles) {
      try {
        await handle.remove();
      } catch {
        // ignore listener removal errors
      }
    }
  }

  private async acquireListenerHandles(
    registrations: readonly (() => PluginListenerHandleLike | Promise<PluginListenerHandleLike>)[],
  ): Promise<PluginListenerHandleLike[]> {
    const settled = await Promise.allSettled(
      registrations.map((register) => Promise.resolve().then(register)),
    );
    const handles: PluginListenerHandleLike[] = [];
    let firstError: { readonly value: unknown } | null = null;
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        handles.push(outcome.value);
      } else if (firstError === null) {
        firstError = { value: outcome.reason };
      }
    }
    if (firstError !== null) {
      await this.removeHandles(handles);
      throw firstError.value;
    }
    return handles;
  }

  private createAppUrlRegistration(
    urlGen: number,
  ): () => PluginListenerHandleLike | Promise<PluginListenerHandleLike> {
    return () =>
      this.app.addListener("appUrlOpen", (ev) => {
        if (this.appUrlGeneration !== urlGen) {
          return;
        }
        if (this.suppressNextAppUrlOpen !== null) {
          const pending = this.suppressNextAppUrlOpen;
          this.suppressNextAppUrlOpen = null;
          if (ev.url === pending.url && this.now() <= pending.expiresAt) {
            // For pairing URLs, only suppress the cold-start replay if that exact ticket is still
            // pending, in flight, or already completed — never block re-pairing an existing host.
            const pairing = parseMobilePairingDeepLink(ev.url);
            if (
              !pairing ||
              this.vault.getPendingPairing()?.qrPayload.ticketId === pairing.ticketId ||
              this.pairingTicketsInFlight.has(pairing.ticketId) ||
              this.vault.hasCompletedPairingTicket(pairing.ticketId)
            ) {
              return;
            }
          }
        }
        const task = this.handleDeepLinkUrl(ev.url).catch(() => undefined);
        if (this.launchUrlResolving) {
          this.receivedAppUrlDuringLaunchResolve = true;
          this.launchResolveTasks.push(task);
        }
      });
  }

  private async ensureAppUrlListener(): Promise<void> {
    if (this.appUrlHandle !== null) {
      return;
    }
    const urlGen = this.appUrlGeneration + 1;
    this.appUrlGeneration = urlGen;
    const handle = await this.createAppUrlRegistration(urlGen)();
    if (this.appUrlGeneration !== urlGen) {
      await this.removeHandles([handle]);
      return;
    }
    this.appUrlHandle = handle;
  }

  /**
   * Subscribes to `appUrlOpen` and resolves the cold-start launch deep link once (before initial
   * UI mount) so no deep links are missed during startup and Capacitor launch-URL replays are
   * deduplicated cleanly.
   */
  async resolveLaunchUrl(): Promise<void> {
    if (this.launchUrlResolved) {
      return;
    }
    this.launchUrlResolved = true;
    const stopGenAtStart = this.stopGeneration;
    this.launchUrlResolving = true;
    this.receivedAppUrlDuringLaunchResolve = false;
    this.launchResolveTasks.length = 0;
    try {
      try {
        await this.ensureAppUrlListener();
      } catch {
        // Defer listener registration failure to start() so startup UI still renders with Retry banner.
      }
      if (this.stopGeneration !== stopGenAtStart) {
        return;
      }
      try {
        const launch = await this.app.getLaunchUrl?.();
        if (
          launch?.url &&
          this.stopGeneration === stopGenAtStart &&
          !this.receivedAppUrlDuringLaunchResolve
        ) {
          this.suppressNextAppUrlOpen = {
            url: launch.url,
            expiresAt: this.now() + PushClient.LAUNCH_REPLAY_SUPPRESS_MS,
          };
          await this.handleDeepLinkUrl(launch.url);
        }
      } catch {
        // ignore launch URL errors; still await any appUrlOpen deep links received in parallel
      }
      // Wait for any deep links that arrived via appUrlOpen during startup resolution so
      // selectHost() / beginPairing() finish BEFORE WebApp mounts its initial WebSocket.
      while (this.launchResolveTasks.length > 0 && this.stopGeneration === stopGenAtStart) {
        const pendingTasks = this.launchResolveTasks.splice(0, this.launchResolveTasks.length);
        await Promise.all(pendingTasks);
      }
    } finally {
      this.launchUrlResolving = false;
      this.receivedAppUrlDuringLaunchResolve = false;
      this.launchResolveTasks.length = 0;
    }
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    const runGen = this.startGeneration + 1;
    this.startGeneration = runGen;
    this.started = true;

    const needsAppUrlListener = this.appUrlHandle === null;
    const urlGen = needsAppUrlListener ? this.appUrlGeneration + 1 : this.appUrlGeneration;
    if (needsAppUrlListener) {
      this.appUrlGeneration = urlGen;
    }

    try {
      const registrations: Array<
        () => PluginListenerHandleLike | Promise<PluginListenerHandleLike>
      > = [
        () =>
          this.pushNotifications.addListener("registration", (token) => {
            if (!this.started || this.startGeneration !== runGen) {
              return;
            }
            if (token.value) {
              this.pushToken = token.value;
              this.lastSyncedSignature = null;
              void this.syncPushSubscriptionAsync();
            }
          }),
        () =>
          this.pushNotifications.addListener("registrationError", () => {
            // Non-fatal in simulators or when push capability is disabled.
          }),
        () =>
          this.pushNotifications.addListener("pushNotificationReceived", (notification) => {
            if (!this.started || this.startGeneration !== runGen) {
              return;
            }
            void this.handlePushNotification(notification);
          }),
        () =>
          this.pushNotifications.addListener("pushNotificationActionPerformed", (action) => {
            if (!this.started || this.startGeneration !== runGen) {
              return;
            }
            void this.handlePushActionPerformed(action);
          }),
      ];
      if (needsAppUrlListener) {
        registrations.push(this.createAppUrlRegistration(urlGen));
      }
      const handles = await this.acquireListenerHandles(registrations);
      if (!this.started || this.startGeneration !== runGen) {
        await this.removeHandles(handles);
        return;
      }
      if (needsAppUrlListener) {
        const appHandle = handles.pop();
        if (appHandle) {
          this.appUrlHandle = appHandle;
        }
      }
      this.listenerHandles.push(...handles);
    } catch (err: unknown) {
      if (this.startGeneration === runGen) {
        this.started = false;
        this.startGeneration += 1;
      }
      if (needsAppUrlListener && this.appUrlGeneration === urlGen) {
        this.appUrlGeneration += 1;
      }
      throw err;
    }

    await Promise.all([
      this.launchUrlResolved ? Promise.resolve() : this.resolveLaunchUrl(),
      this.registerIfGranted(),
    ]);
  }

  async stop(): Promise<void> {
    this.stopGeneration += 1;
    this.startGeneration += 1;
    this.appUrlGeneration += 1;
    const handlesToRemove = this.listenerHandles.splice(0, this.listenerHandles.length);
    if (this.appUrlHandle !== null) {
      handlesToRemove.push(this.appUrlHandle);
      this.appUrlHandle = null;
    }
    this.started = false;
    if (handlesToRemove.length === 0) {
      return;
    }
    await this.removeHandles(handlesToRemove);
  }

  async getPermissionState(): Promise<"granted" | "denied" | "prompt"> {
    try {
      const perms = await this.pushNotifications.checkPermissions();
      if (perms.receive === "granted") {
        this.lastKnownPermission = "granted";
        return "granted";
      }
      if (perms.receive === "denied") {
        this.lastKnownPermission = "denied";
        return "denied";
      }
      this.lastKnownPermission = "prompt";
      return "prompt";
    } catch {
      this.lastKnownPermission = "prompt";
      return "prompt";
    }
  }

  async registerIfGranted(): Promise<boolean> {
    try {
      const perms = await this.pushNotifications.checkPermissions();
      if (perms.receive === "granted") {
        this.lastKnownPermission = "granted";
        await this.pushNotifications.register();
        return true;
      }
      this.lastKnownPermission = perms.receive === "denied" ? "denied" : "prompt";
      return false;
    } catch {
      return false;
    }
  }

  async requestAndRegister(): Promise<boolean> {
    try {
      let perms = await this.pushNotifications.checkPermissions();
      if (perms.receive === "prompt" || perms.receive === "prompt-with-rationale") {
        perms = await this.pushNotifications.requestPermissions();
      }
      if (perms.receive === "granted") {
        this.lastKnownPermission = "granted";
        await this.pushNotifications.register();
        return true;
      }
      this.lastKnownPermission = perms.receive === "denied" ? "denied" : "prompt";
      return false;
    } catch {
      // Push registration failure must never block app startup.
      return false;
    }
  }

  resetSyncState(): void {
    this.lastSyncedSignature = null;
  }

  /**
   * Suppresses outgoing push subscription syncs for a host while it is being removed so
   * in-flight async permission checks or OS token registration events cannot re-register
   * push notifications after `UnregisterPushSubscription` has been sent.
   */
  beginHostRemoval(hostId: string): () => void {
    this.removingHostCounts.set(hostId, (this.removingHostCounts.get(hostId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const remaining = (this.removingHostCounts.get(hostId) ?? 0) - 1;
      if (remaining <= 0) {
        this.removingHostCounts.delete(hostId);
      } else {
        this.removingHostCounts.set(hostId, remaining);
      }
    };
  }

  /**
   * Builds the unregister commands for permanent host removal: always includes a device-wide
   * `UnregisterPushSubscription` (no pushToken) so older rotated tokens on this deviceId are also
   * removed, plus a token-scoped unregister when a current OS token is known so stale rows from
   * prior pairings holding that token are cleaned up too.
   */
  createUnregisterPushFrames(): ReadonlyArray<{
    readonly commandId: string;
    readonly frame: ClientFrame;
  }> {
    const deviceWideCommandId = ulid();
    const frames: Array<{ readonly commandId: string; readonly frame: ClientFrame }> = [
      {
        commandId: deviceWideCommandId,
        frame: {
          t: "command",
          commandId: deviceWideCommandId,
          payload: { type: "UnregisterPushSubscription" },
        },
      },
    ];
    if (this.pushToken) {
      const tokenCommandId = ulid();
      frames.push({
        commandId: tokenCommandId,
        frame: {
          t: "command",
          commandId: tokenCommandId,
          payload: {
            type: "UnregisterPushSubscription",
            pushToken: this.pushToken,
          },
        },
      });
    }
    return frames;
  }

  async syncPushSubscriptionAsync(
    force = false,
    targetHostId?: string,
  ): Promise<{
    readonly sent: boolean;
    readonly osPermission: "granted" | "denied" | "prompt";
  }> {
    const osPermission = await this.getPermissionState();
    const sent = this.syncPushSubscription(force, targetHostId, osPermission);
    return { sent, osPermission };
  }

  syncPushSubscription(
    force = false,
    targetHostId?: string,
    permissionOverride?: "granted" | "denied" | "prompt",
  ): boolean {
    if (!this.pushToken) {
      return false;
    }
    const host =
      targetHostId !== undefined ? this.vault.getHost(targetHostId) : this.vault.getActiveHost();
    if (!host || (this.removingHostCounts.get(host.hostId) ?? 0) > 0) {
      return false;
    }
    const settings = host.pushSettings;
    const permission = permissionOverride ?? this.lastKnownPermission;
    // Registering requires confirmed OS permission, while unregistering must succeed even when denied.
    if (settings.enabled && permission !== "granted") {
      return false;
    }
    const privacyMode = settings.privacyMode ?? this.privacyMode;
    const filter = pushSettingsToSubscriptionFilter(settings);
    const signature = JSON.stringify({
      hostId: host.hostId,
      pushToken: this.pushToken,
      enabled: settings.enabled,
      privacyMode,
      filter,
    });
    if (!force && signature === this.lastSyncedSignature) {
      return false;
    }

    const frame: ClientFrame = settings.enabled
      ? {
          t: "command",
          commandId: ulid(),
          payload: {
            type: "RegisterPushSubscription",
            platform: this.platform,
            pushToken: this.pushToken,
            privacyMode,
            filter,
          },
        }
      : {
          t: "command",
          commandId: ulid(),
          payload: {
            type: "UnregisterPushSubscription",
            pushToken: this.pushToken,
          },
        };

    const sent = this.sendClientFrame(frame, host.hostId);
    if (sent) {
      this.lastSyncedSignature = signature;
    }
    return sent;
  }

  async handleDeepLinkUrl(url: string): Promise<boolean> {
    const pairing = parseMobilePairingDeepLink(url);
    if (pairing) {
      if (
        this.vault.getPendingPairing()?.qrPayload.ticketId === pairing.ticketId ||
        this.pairingTicketsInFlight.has(pairing.ticketId)
      ) {
        return true;
      }
      this.pairingTicketsInFlight.add(pairing.ticketId);
      try {
        await this.onPairingDeepLink(pairing);
      } finally {
        this.pairingTicketsInFlight.delete(pairing.ticketId);
      }
      return true;
    }
    const nav = parseNavigationDeepLink(url);
    if (nav) {
      if (nav.hostId && this.vault.getHost(nav.hostId)) {
        await this.vault.selectHost(nav.hostId);
      }
      this.emitDeepLink(nav);
      return true;
    }
    return false;
  }

  async handlePushNotification(notification: PushNotificationSchemaLike): Promise<void> {
    const data = notification.data;
    if (!data) {
      return;
    }
    const rawHint = data["encryptedRoutesHint"];
    if (rawHint !== undefined) {
      const hostId =
        typeof data["hostId"] === "string" && data["hostId"].length > 0
          ? data["hostId"]
          : this.vault.getActiveHostId();
      if (hostId && (typeof rawHint === "string" || isPlainRecord(rawHint))) {
        try {
          await this.routeManager.applyEncryptedRouteHint(
            hostId,
            rawHint as RouteHintEnvelopeInput | string,
          );
        } catch {
          // Ignore malformed or mismatched encrypted route hints safely.
        }
      }
    }
  }

  async handlePushActionPerformed(action: PushNotificationActionLike): Promise<{
    readonly blockedLockScreenApproval: boolean;
    readonly deepLink: MobileDeepLinkEvent | null;
  }> {
    await this.handlePushNotification(action.notification);
    const data = action.notification.data;

    // Never execute lock-screen auto-approve for untrusted_approval; always route to in-app review.
    const blockedLockScreenApproval =
      isLockScreenApprovalBlocked(data) &&
      action.actionId !== "tap" &&
      action.actionId !== "default";

    const event = buildPushDeepLinkEvent(action.notification, this.vault.getActiveHostId());
    if (event) {
      if (event.hostId && this.vault.getHost(event.hostId)) {
        await this.vault.selectHost(event.hostId);
      }
      this.emitDeepLink(event);
    }
    return {
      blockedLockScreenApproval,
      deepLink: event,
    };
  }
}
