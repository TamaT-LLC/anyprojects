import {
  buildMobilePairingDeepLink,
  type ClientFrame,
  type MobilePairingTicketQrPayload,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import { bytesToHex } from "../src/e2ee-transport.js";
import { HostVault } from "../src/host-vault.js";
import {
  type AppPluginLike,
  createInMemorySecureStorageFallback,
  type PushNotificationActionLike,
  type PushNotificationSchemaLike,
  type PushNotificationsPluginLike,
} from "../src/native-plugins.js";
import {
  isLockScreenApprovalBlocked,
  PushClient,
  pushSettingsToSubscriptionFilter,
} from "../src/push-client.js";
import { RouteManager } from "../src/route-manager.js";
import { sealRouteHintWithWebCrypto } from "./server-crypto-helper.js";

describe("push-client", () => {
  it("registers APNs/FCM token, handles anyprojects://pair deep links, and blocks lock-screen auto-approve for untrusted_approval", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage, platform: "ios" });
    const routeHintKeyHex = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));

    const pending = await vault.beginPairing({
      v: 1,
      hostId: "host-push-1",
      hostName: "Mac Mini",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "tkt",
      ticketSecret: "sec",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "supervisor",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.ts.net/ws", label: "Tailscale" }],
    });
    await vault.completePairing(pending, {
      t: "e2ee.auth.ok",
      hostId: "host-push-1",
      hostName: "Mac Mini",
      deviceId: "dev-1",
      deviceName: "iPhone",
      scope: "supervisor",
      publicKeyFingerprint: "11".repeat(32),
      routeHintKeyHex,
      routes: pending.qrPayload.routes,
    });

    const hooks: {
      onReg: ((token: { readonly value: string }) => void) | null;
      onAction: ((action: PushNotificationActionLike) => void) | null;
      onUrlOpen: ((ev: { readonly url: string }) => void) | null;
    } = {
      onReg: null,
      onAction: null,
      onUrlOpen: null,
    };

    let requestPermissionsCalls = 0;
    let mockPermission: "prompt" | "granted" = "prompt";
    const pushNotifications: PushNotificationsPluginLike = {
      async checkPermissions() {
        return { receive: mockPermission };
      },
      async requestPermissions() {
        requestPermissionsCalls += 1;
        mockPermission = "granted";
        return { receive: "granted" };
      },
      async register() {
        hooks.onReg?.({ value: "apns_device_token_abc" });
      },
      addListener(eventName, listener) {
        if (eventName === "registration") {
          hooks.onReg = listener as (token: { readonly value: string }) => void;
        } else if (eventName === "pushNotificationActionPerformed") {
          hooks.onAction = listener as (action: PushNotificationActionLike) => void;
        }
        return { remove() {} };
      },
    };
    const app: AppPluginLike = {
      addListener(eventName, listener) {
        if (eventName === "appUrlOpen") {
          hooks.onUrlOpen = listener as (ev: { readonly url: string }) => void;
        }
        return { remove() {} };
      },
    };

    const routeManager = new RouteManager({
      vault,
      zeroconf: {},
      network: {
        async getStatus() {
          return { connected: true, connectionType: "wifi" };
        },
        addListener: () => ({ remove() {} }),
      },
      app,
    });

    const sentFrames: ClientFrame[] = [];
    const pairingPayloads: MobilePairingTicketQrPayload[] = [];
    const client = new PushClient({
      pushNotifications,
      app,
      vault,
      routeManager,
      platform: "ios",
      sendClientFrame: (frame) => {
        sentFrames.push(frame);
        return true;
      },
      onPairingDeepLink: (payload) => {
        pairingPayloads.push(payload);
      },
    });

    const deepLinkEvents: unknown[] = [];
    client.onDeepLink((ev) => deepLinkEvents.push(ev));

    await client.start();
    expect(requestPermissionsCalls).toBe(0);
    expect(client.getPushToken()).toBeNull();
    expect(sentFrames).toHaveLength(0);

    await client.requestAndRegister();
    expect(requestPermissionsCalls).toBe(1);
    expect(client.getPushToken()).toBe("apns_device_token_abc");
    await vi.waitFor(() => expect(sentFrames).toHaveLength(1));
    expect(sentFrames[0]).toMatchObject({
      t: "command",
      payload: {
        type: "RegisterPushSubscription",
        platform: "ios",
        pushToken: "apns_device_token_abc",
      },
    });

    // Verify privacyMode & filter from MobilePushSettings are honored on RegisterPushSubscription
    await vault.updatePushSettings("host-push-1", {
      privacyMode: "redacted",
      filter: {
        untrustedApproval: true,
        permissionRequested: true,
        workerFinished: false,
        workerFailed: true,
        quotaFailover: false,
        reminderTriggered: false,
        conflictDetected: true,
      },
    });
    expect(client.syncPushSubscription(true)).toBe(true);
    expect(sentFrames[sentFrames.length - 1]).toMatchObject({
      t: "command",
      payload: {
        type: "RegisterPushSubscription",
        privacyMode: "redacted",
        filter: {
          untrustedApproval: true,
          permissionRequested: true,
          workerFinished: false,
          workerFailed: true,
          quotaFailover: false,
          reminderTriggered: false,
          conflictDetected: true,
        },
      },
    });

    // Lock-screen untrusted_approval / high-risk / critical / requiresInteractiveReview MUST be blocked
    expect(isLockScreenApprovalBlocked({ kind: "untrusted_approval" })).toBe(true);
    expect(
      isLockScreenApprovalBlocked({ kind: "permission_requested", trustLevel: "untrusted" }),
    ).toBe(true);
    expect(
      isLockScreenApprovalBlocked({
        kind: "decision_requested",
        trustLevel: "trusted",
        riskLevel: "high",
      }),
    ).toBe(true);
    expect(
      isLockScreenApprovalBlocked({
        kind: "decision_requested",
        trustLevel: "trusted",
        riskLevel: "critical",
      }),
    ).toBe(true);
    expect(
      isLockScreenApprovalBlocked({
        kind: "decision_requested",
        trustLevel: "trusted",
        riskLevel: "low",
        requiresInteractiveReview: true,
      }),
    ).toBe(true);
    expect(
      isLockScreenApprovalBlocked({
        kind: "decision_requested",
        trustLevel: "trusted",
        riskLevel: "low",
        allowLockScreenApproval: false,
      }),
    ).toBe(true);
    expect(
      isLockScreenApprovalBlocked({
        kind: "permission_requested",
        trustLevel: "trusted",
        riskLevel: "low",
      }),
    ).toBe(false);

    // Filter mapping includes Phase 7 flags (both explicit and legacy fallback)
    expect(
      pushSettingsToSubscriptionFilter({
        enabled: true,
        permissions: true,
        taskCompleted: false,
        errors: true,
      }),
    ).toMatchObject({
      decisionRequested: true,
      verificationReady: false,
    });

    const hint = await sealRouteHintWithWebCrypto(routeHintKeyHex, "host-push-1", [
      { kind: "cloudflared", wsUrl: "wss://updated.trycloudflare.com/ws", label: "Cloudflare" },
    ]);
    const notification: PushNotificationSchemaLike = {
      id: "notif-1",
      title: "Untrusted approval needed",
      data: {
        kind: "untrusted_approval",
        trustLevel: "untrusted",
        hostId: "host-push-1",
        projectId: "proj-1",
        threadId: "thread-1",
        permissionId: "perm-99",
        encryptedRoutesHint: hint,
      },
    };
    const outcome = await client.handlePushActionPerformed({
      actionId: "APPROVE_FROM_LOCK_SCREEN",
      notification,
    });
    expect(outcome.blockedLockScreenApproval).toBe(true);
    expect(outcome.deepLink?.url).toContain("requiresInAppApproval=1");
    // Ensure NO ResolvePermission command was ever sent from push action!
    expect(
      sentFrames.some((f) => f.t === "command" && f.payload.type === "ResolvePermission"),
    ).toBe(false);

    // High-risk decision_requested action must also block lock-screen quick approval and propagate decisionId
    const highRiskOutcome = await client.handlePushActionPerformed({
      actionId: "APPROVE_FROM_LOCK_SCREEN",
      notification: {
        id: "notif-dec-1",
        title: "Approve unsandboxed verification?",
        data: {
          kind: "decision_requested",
          trustLevel: "trusted",
          riskLevel: "critical",
          requiresInteractiveReview: true,
          hostId: "host-push-1",
          projectId: "proj-1",
          threadId: "thread-1",
          decisionId: "dec-99",
        },
      },
    });
    expect(highRiskOutcome.blockedLockScreenApproval).toBe(true);
    expect(highRiskOutcome.deepLink?.url).toContain("decisionId=dec-99");
    expect(highRiskOutcome.deepLink?.url).toContain("requiresInAppApproval=1");
    expect(sentFrames.some((f) => f.t === "command" && f.payload.type === "ResolveDecision")).toBe(
      false,
    );
    expect(routeManager.selectBestRouteForActiveTarget()?.wsUrl).toBe(
      "wss://updated.trycloudflare.com/ws",
    );

    // Deep link pairing invocation via onUrlOpen
    const qrPayload: MobilePairingTicketQrPayload = {
      v: 1,
      hostId: "host-new",
      hostName: "New Host",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEnew",
      ticketId: "tkt_new",
      ticketSecret: "sec_new",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    };
    const link = buildMobilePairingDeepLink(qrPayload);
    hooks.onUrlOpen?.({ url: link });
    await vi.waitFor(() => {
      expect(pairingPayloads).toHaveLength(1);
    });
    expect(pairingPayloads[0]).toEqual(qrPayload);
    expect(hooks.onAction).not.toBeNull();
    expect(deepLinkEvents.length).toBeGreaterThanOrEqual(1);

    await client.stop();
  });

  it("buffers startup deep-link navigation events until the first onDeepLink listener attaches", async () => {
    const secureStorage = createInMemorySecureStorageFallback();
    const vault = new HostVault({ secureStorage });
    const routeManager = new RouteManager({
      vault,
      zeroconf: {},
      network: {
        getStatus: async () => ({ connected: true, connectionType: "wifi" }),
        addListener: () => ({ remove() {} }),
      },
      app: {
        addListener: () => ({ remove() {} }),
      },
    });
    const urlOpenRef: { listener?: (event: { readonly url: string }) => void } = {};
    const client = new PushClient({
      pushNotifications: {
        checkPermissions: async () => ({ receive: "prompt" }),
        requestPermissions: async () => ({ receive: "denied" }),
        register: async () => undefined,
        addListener: () => ({ remove() {} }),
      },
      app: {
        addListener: (eventName, listener) => {
          if (eventName === "appUrlOpen") {
            urlOpenRef.listener = listener as (event: { readonly url: string }) => void;
          }
          return { remove() {} };
        },
        getLaunchUrl: async () => ({ url: "anyprojects://open?projectId=p1&threadId=t1" }),
      },
      vault,
      routeManager,
      platform: "ios",
      sendClientFrame: () => false,
      onPairingDeepLink: () => undefined,
    });
    await client.start();
    const received: string[] = [];
    const unsub = client.onDeepLink((ev) => received.push(ev.url));
    expect(received).toEqual(["anyprojects://open?projectId=p1&threadId=t1"]);
    unsub();
    // Events emitted after the first UI listener detached must not be re-buffered.
    urlOpenRef.listener?.({ url: "anyprojects://open?projectId=p2&threadId=t2" });
    const receivedSecond: string[] = [];
    const unsubSecond = client.onDeepLink((ev) => receivedSecond.push(ev.url));
    expect(receivedSecond).toEqual([]);
    unsubSecond();
    const sentFrames: unknown[] = [];
    const regRef: { cb?: (token: { readonly value: string }) => void } = {};
    const permVault = new HostVault({
      secureStorage: createInMemorySecureStorageFallback(),
      keyStore: { put: async () => {}, get: async () => null, delete: async () => {} },
      platform: "ios",
    });
    const permSession = await permVault.beginPairing({
      v: 1,
      hostId: "host-perm",
      hostName: "Mac",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest",
      ticketId: "t_perm",
      ticketSecret: "s_perm",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [],
    });
    await permVault.completePairing(permSession, {
      t: "e2ee.auth.ok",
      hostId: "host-perm",
      hostName: "Mac",
      deviceId: "dev-perm",
      deviceName: "iPhone",
      scope: "full",
      publicKeyFingerprint: "aa".repeat(32),
      routeHintKeyHex: "bb".repeat(32),
      routes: [],
    });
    const denyClient = new PushClient({
      pushNotifications: {
        checkPermissions: async () => ({ receive: "denied" }),
        requestPermissions: async () => ({ receive: "denied" }),
        register: async () => undefined,
        addListener: (ev, cb) => {
          if (ev === "registration") regRef.cb = cb as (token: { readonly value: string }) => void;
          return { remove() {} };
        },
      },
      app: { addListener: () => ({ remove() {} }) },
      vault: permVault,
      routeManager,
      platform: "ios",
      sendClientFrame: (f) => {
        sentFrames.push(f);
        return true;
      },
      onPairingDeepLink: () => undefined,
    });
    await denyClient.start();
    regRef.cb?.({ value: "apns-tok-denied" });
    await vi.waitFor(() => expect(denyClient.getPushToken()).toBe("apns-tok-denied"));
    await expect(denyClient.syncPushSubscriptionAsync(true, "host-perm")).resolves.toMatchObject({
      sent: false,
      osPermission: "denied",
    });
    expect(sentFrames).toHaveLength(0);
    await permVault.updatePushSettings("host-perm", { enabled: false });
    await expect(denyClient.syncPushSubscriptionAsync(true, "host-perm")).resolves.toMatchObject({
      sent: true,
      osPermission: "denied",
    });
    expect(sentFrames[0]).toMatchObject({
      t: "command",
      payload: { type: "UnregisterPushSubscription", pushToken: "apns-tok-denied" },
    });
    await denyClient.stop();

    await client.stop();
  });

  it("cleans up partial listener handles on start() failure and allows subsequent start()", async () => {
    const vault = new HostVault({
      secureStorage: createInMemorySecureStorageFallback(),
      keyStore: { put: async () => {}, get: async () => null, delete: async () => {} },
      platform: "ios",
    });
    const routeManager = new RouteManager({
      vault,
      zeroconf: {},
      network: {
        getStatus: async () => ({ connected: true, connectionType: "wifi" }),
        addListener: () => ({ remove() {} }),
      },
      app: { addListener: () => ({ remove() {} }) },
    });

    const removed = vi.fn();
    let failUrlListener = true;
    let onRegToken: ((token: { value: string }) => void) | undefined;
    const client = new PushClient({
      pushNotifications: {
        checkPermissions: async () => ({ receive: "prompt" }),
        requestPermissions: async () => ({ receive: "denied" }),
        register: async () => undefined,
        addListener: async (eventName, cb) => {
          if (eventName === "registration") {
            onRegToken = cb as (token: { value: string }) => void;
          }
          return { remove: removed };
        },
      },
      app: {
        addListener: async () => {
          if (failUrlListener) {
            throw new Error("appUrlOpen unavailable");
          }
          return { remove: removed };
        },
      },
      vault,
      routeManager,
      platform: "ios",
      sendClientFrame: () => false,
      onPairingDeepLink: () => undefined,
    });

    await expect(client.start()).rejects.toThrow("appUrlOpen unavailable");
    expect(removed).toHaveBeenCalledTimes(4);

    failUrlListener = false;
    await expect(client.start()).resolves.toBeUndefined();
    await client.stop();
    expect(removed).toHaveBeenCalledTimes(9);

    // 1) appUrlOpen registration failure during resolveLaunchUrl() still processes getLaunchUrl()
    let failEarlyUrl = true;
    let urlClock = 10_000;
    const urlCallbacks: Array<(ev: { url: string }) => void> = [];
    const launchClient = new PushClient({
      pushNotifications: {
        checkPermissions: async () => ({ receive: "denied" }),
        requestPermissions: async () => ({ receive: "denied" }),
        register: async () => undefined,
        addListener: async () => ({ remove: () => undefined }),
      },
      app: {
        addListener: async (eventName, cb) => {
          if (eventName === "appUrlOpen") {
            if (failEarlyUrl) {
              throw new Error("temporary appUrlOpen failure");
            }
            urlCallbacks.push(cb as (ev: { url: string }) => void);
          }
          return { remove: () => undefined };
        },
        getLaunchUrl: async () => ({ url: "anyprojects://open?projectId=p-init&threadId=t-init" }),
      },
      vault,
      routeManager,
      platform: "ios",
      sendClientFrame: () => false,
      onPairingDeepLink: () => undefined,
      now: () => urlClock,
    });
    const receivedUrls: string[] = [];
    launchClient.onDeepLink((ev) => receivedUrls.push(ev.url));
    await launchClient.resolveLaunchUrl();
    expect(receivedUrls).toEqual(["anyprojects://open?projectId=p-init&threadId=t-init"]);

    // 2) Once start() attaches appUrlOpen, immediate replay (<=2s) is ignored, while opening the
    //    same navigation link after the replay window (>2s) IS processed!
    failEarlyUrl = false;
    await launchClient.start();
    urlClock += 500;
    for (const cb of urlCallbacks) {
      cb({ url: "anyprojects://open?projectId=p-init&threadId=t-init" });
    }
    expect(receivedUrls).toEqual(["anyprojects://open?projectId=p-init&threadId=t-init"]);
    urlClock += 3_000;
    for (const cb of urlCallbacks) {
      cb({ url: "anyprojects://open?projectId=p-init&threadId=t-init" });
    }
    expect(receivedUrls).toEqual([
      "anyprojects://open?projectId=p-init&threadId=t-init",
      "anyprojects://open?projectId=p-init&threadId=t-init",
    ]);
    await launchClient.stop();

    // 3) Newer appUrlOpen arriving while getLaunchUrl() is pending preempts the stale launch URL
    //    AND resolveLaunchUrl() awaits the newer event's async handler before resolving.
    let releaseLaunch!: (val: { url: string }) => void;
    const launchGate = new Promise<{ url: string }>((resolve) => {
      releaseLaunch = resolve;
    });
    const raceUrlListeners: Array<(ev: { url: string }) => void> = [];
    let asyncHandlerFinished = false;
    const raceClient = new PushClient({
      pushNotifications: {
        checkPermissions: async () => ({ receive: "denied" }),
        requestPermissions: async () => ({ receive: "denied" }),
        register: async () => undefined,
        addListener: async () => ({ remove: () => undefined }),
      },
      app: {
        addListener: async (eventName, cb) => {
          if (eventName === "appUrlOpen") {
            raceUrlListeners.push(cb as (ev: { url: string }) => void);
          }
          return { remove: () => undefined };
        },
        getLaunchUrl: () => launchGate,
      },
      vault,
      routeManager,
      platform: "ios",
      sendClientFrame: () => false,
      onPairingDeepLink: async () => {
        await new Promise((r) => setTimeout(r, 20));
        asyncHandlerFinished = true;
      },
    });
    const raceReceived: string[] = [];
    raceClient.onDeepLink((ev) => raceReceived.push(ev.url));
    const resolveP = raceClient.resolveLaunchUrl();
    await vi.waitFor(() => expect(raceUrlListeners).toHaveLength(1));
    for (const cb of raceUrlListeners) {
      cb({ url: "anyprojects://open?projectId=p-newer&threadId=t-newer" });
      cb({
        url: buildMobilePairingDeepLink({
          v: 1,
          hostId: "host_race_wait",
          hostName: "Race Mac",
          hostPubKey: "AA".repeat(16),
          ticketId: "tkt_race_wait",
          ticketSecret: "sec_race_wait",
          expiresAt: Date.now() + 60_000,
          suggestedDeviceName: "iPhone",
          scope: "full",
          routes: [{ kind: "lan", wsUrl: "ws://127.0.0.1:43121/ws", label: "LAN" }],
        }),
      });
    }
    releaseLaunch({ url: "anyprojects://open?projectId=p-stale&threadId=t-stale" });
    await resolveP;
    expect(asyncHandlerFinished).toBe(true);
    expect(raceReceived).toEqual(["anyprojects://open?projectId=p-newer&threadId=t-newer"]);
    await raceClient.stop();

    // 4) Even if getLaunchUrl() rejects, resolveLaunchUrl() still awaits any appUrlOpen handler
    //    received during startup resolution so prepareLaunch() never resolves prematurely.
    let rejectLaunch!: (err: Error) => void;
    const rejectLaunchGate = new Promise<{ url: string }>((_resolve, reject) => {
      rejectLaunch = reject;
    });
    const errRaceListeners: Array<(ev: { url: string }) => void> = [];
    let errAsyncHandlerFinished = false;
    const errRaceClient = new PushClient({
      pushNotifications: {
        checkPermissions: async () => ({ receive: "denied" }),
        requestPermissions: async () => ({ receive: "denied" }),
        register: async () => undefined,
        addListener: async () => ({ remove: () => undefined }),
      },
      app: {
        addListener: async (eventName, cb) => {
          if (eventName === "appUrlOpen") {
            errRaceListeners.push(cb as (ev: { url: string }) => void);
          }
          return { remove: () => undefined };
        },
        getLaunchUrl: () => rejectLaunchGate,
      },
      vault,
      routeManager,
      platform: "ios",
      sendClientFrame: () => false,
      onPairingDeepLink: async () => {
        await new Promise((r) => setTimeout(r, 20));
        errAsyncHandlerFinished = true;
      },
    });
    const errResolveP = errRaceClient.resolveLaunchUrl();
    await vi.waitFor(() => expect(errRaceListeners).toHaveLength(1));
    for (const cb of errRaceListeners) {
      cb({
        url: buildMobilePairingDeepLink({
          v: 1,
          hostId: "host_err_race_wait",
          hostName: "Err Race Mac",
          hostPubKey: "BB".repeat(16),
          ticketId: "tkt_err_race_wait",
          ticketSecret: "sec_err_race_wait",
          expiresAt: Date.now() + 60_000,
          suggestedDeviceName: "iPhone",
          scope: "full",
          routes: [{ kind: "lan", wsUrl: "ws://127.0.0.1:43121/ws", label: "LAN" }],
        }),
      });
    }
    rejectLaunch(new Error("getLaunchUrl plugin crash"));
    await errResolveP;
    expect(errAsyncHandlerFinished).toBe(true);
    await errRaceClient.stop();

    // 5) createUnregisterPushFrames always includes device-wide unregister (no pushToken) AND
    //    adds token-scoped unregister when an OS push token is known so rotated old tokens are cleared too.
    expect(client.createUnregisterPushFrames().map((f) => f.frame)).toEqual([
      {
        t: "command",
        commandId: expect.any(String),
        payload: { type: "UnregisterPushSubscription" },
      },
    ]);
    await client.start();
    onRegToken?.({ value: "apns-rotated-token" });
    expect(client.createUnregisterPushFrames().map((f) => f.frame)).toEqual([
      {
        t: "command",
        commandId: expect.any(String),
        payload: { type: "UnregisterPushSubscription" },
      },
      {
        t: "command",
        commandId: expect.any(String),
        payload: { type: "UnregisterPushSubscription", pushToken: "apns-rotated-token" },
      },
    ]);
    await client.stop();
  });
});
