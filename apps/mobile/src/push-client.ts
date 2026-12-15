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
  };
}

/**
 * Security guard: untrusted permission requests (`untrusted_approval` or `trustLevel === "untrusted"`)
 * MUST NEVER be auto-approved from a lock-screen push action; tapping always opens the app so
 * the user inspects and explicitly approves inside an unlocked session.
 */
export function isLockScreenApprovalBlocked(
  data: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!data) {
    return false;
  }
  const kind = data["kind"];
  const trustLevel = data["trustLevel"];
  return kind === "untrusted_approval" || trustLevel === "untrusted";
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
  const route = parsed.hostname || parsed.pathname.replace(/^\/+/, "") || undefined;
  return {
    url,
    ...(hostId ? { hostId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(threadId ? { threadId } : {}),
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

  if (!hostId && !projectId && !threadId) {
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
  if (isLockScreenApprovalBlocked(data)) {
    params.set("requiresInAppApproval", "1");
  }
  const query = params.toString();
  return {
    url: `anyprojects://open${query ? `?${query}` : ""}`,
    ...(hostId ? { hostId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(threadId ? { threadId } : {}),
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

  private static readonly MAX_QUEUED_DEEP_LINKS = 16;

  private pushToken: string | null = null;
  private lastSyncedSignature: string | null = null;
  private lastKnownPermission: "granted" | "denied" | "prompt" | null = null;
  private readonly deepLinkListeners = new Set<(event: MobileDeepLinkEvent) => void>();
  private readonly queuedDeepLinks: MobileDeepLinkEvent[] = [];
  private deepLinkListenerAttached = false;
  private readonly listenerHandles: PluginListenerHandleLike[] = [];
  private started = false;

  constructor(options: PushClientOptions) {
    this.pushNotifications = options.pushNotifications;
    this.app = options.app;
    this.vault = options.vault;
    this.routeManager = options.routeManager;
    this.platform = options.platform;
    this.privacyMode = options.privacyMode ?? "summary";
    this.sendClientFrame = options.sendClientFrame;
    this.onPairingDeepLink = options.onPairingDeepLink;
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

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;

    const regHandle = await this.pushNotifications.addListener("registration", (token) => {
      if (token.value) {
        this.pushToken = token.value;
        this.lastSyncedSignature = null;
        void this.syncPushSubscriptionAsync();
      }
    });
    const regErrHandle = await this.pushNotifications.addListener("registrationError", () => {
      // Non-fatal in simulators or when push capability is disabled.
    });
    const recvHandle = await this.pushNotifications.addListener(
      "pushNotificationReceived",
      (notification) => {
        void this.handlePushNotification(notification);
      },
    );
    const actionHandle = await this.pushNotifications.addListener(
      "pushNotificationActionPerformed",
      (action) => {
        void this.handlePushActionPerformed(action);
      },
    );
    const urlHandle = await this.app.addListener("appUrlOpen", (ev) => {
      void this.handleDeepLinkUrl(ev.url);
    });

    this.listenerHandles.push(regHandle, regErrHandle, recvHandle, actionHandle, urlHandle);

    try {
      const launch = await this.app.getLaunchUrl?.();
      if (launch?.url) {
        await this.handleDeepLinkUrl(launch.url);
      }
    } catch {
      // ignore launch URL errors
    }

    await this.registerIfGranted();
  }

  async stop(): Promise<void> {
    if (!this.started) {
      return;
    }
    this.started = false;
    while (this.listenerHandles.length > 0) {
      const handle = this.listenerHandles.pop();
      try {
        await handle?.remove();
      } catch {
        // ignore listener removal errors
      }
    }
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
    if (!host) {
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
      await this.onPairingDeepLink(pairing);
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
