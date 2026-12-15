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
import { isLockScreenApprovalBlocked, PushClient } from "../src/push-client.js";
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

    // Lock-screen untrusted_approval action MUST be blocked from auto-approving and instead open in-app
    expect(isLockScreenApprovalBlocked({ kind: "untrusted_approval" })).toBe(true);
    expect(
      isLockScreenApprovalBlocked({ kind: "permission_requested", trustLevel: "untrusted" }),
    ).toBe(true);
    expect(
      isLockScreenApprovalBlocked({ kind: "permission_requested", trustLevel: "trusted" }),
    ).toBe(false);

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
});
