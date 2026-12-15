import {
  buildMobilePairingDeepLink,
  type MobilePairingTicketQrPayload,
} from "@anyprojects/contracts";
import { getMobileBridge, isMobileShell, type MobileHostStateSnapshot } from "@anyprojects/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMobileShellRuntime } from "../src/main.js";
import {
  createInMemorySecureStorageFallback,
  resolveNativePlugins,
} from "../src/native-plugins.js";
import {
  createMockE2eeServerSocketFactory,
  createTestHostIdentity,
} from "./server-crypto-helper.js";

describe("mobile-shell runtime & MobilePlatformBridge", () => {
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;

  afterEach(() => {
    delete (globalThis as { __ANYPROJECTS_MOBILE__?: unknown }).__ANYPROJECTS_MOBILE__;
    if (originalWebSocket === undefined) {
      delete (globalThis as { WebSocket?: unknown }).WebSocket;
    } else {
      (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    }
  });

  it("wires __ANYPROJECTS_MOBILE__ with createSocket, activeWsUrl, biometrics, push settings, host switching, and 4403 purge", async () => {
    const identity1 = await createTestHostIdentity("host_rt_1", "Runtime Mac 1");
    const identity2 = await createTestHostIdentity("host_rt_2", "Runtime Mac 2");
    const qrPayload1: MobilePairingTicketQrPayload = {
      v: 1,
      hostId: identity1.hostId,
      hostName: identity1.hostName,
      hostPubKey: identity1.hostPubKey,
      ticketId: "tkt_rt_1",
      ticketSecret: "sec_rt_1",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone 16",
      scope: "supervisor",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac1.tailnet.ts.net/ws", label: "Tailscale" }],
    };

    const server1 = createMockE2eeServerSocketFactory(identity1, {
      expectedTicketId: "tkt_rt_1",
      expectedTicketSecret: "sec_rt_1",
      routes: qrPayload1.routes,
    });

    const hapticImpactSpy = vi.fn(async () => {});
    const hapticNotificationSpy = vi.fn(async () => {});
    const secureStorage = createInMemorySecureStorageFallback();

    const runtime = await createMobileShellRuntime({
      createRawSocket: server1.createRawSocket,
      plugins: {
        secureStorage,
        barcodeScanner: {
          async isSupported() {
            return { supported: true };
          },
          async requestPermissions() {
            return { camera: "granted" };
          },
          async scan() {
            return {
              barcodes: [{ rawValue: buildMobilePairingDeepLink(qrPayload1) }],
            };
          },
        },
        haptics: {
          impact: hapticImpactSpy,
          notification: hapticNotificationSpy,
        },
      },
    });
    await runtime.start();

    expect(isMobileShell()).toBe(true);
    const bridge = getMobileBridge();
    expect(bridge).not.toBeNull();
    if (!bridge?.createSocket) {
      throw new Error("Expected mobile bridge with createSocket");
    }

    const snapshots: MobileHostStateSnapshot[] = [];
    const unsubState = bridge.onHostStateChanged((snap) => snapshots.push(snap));
    const reconnectSpy = vi.fn();
    const unsubReconnect = bridge.onReconnectRequested?.(reconnectSpy);

    // Haptics delegation
    await bridge.haptic("light");
    await bridge.haptic("success");
    expect(hapticImpactSpy).toHaveBeenCalledWith({ style: "LIGHT" });
    expect(hapticNotificationSpy).toHaveBeenCalledWith({ type: "SUCCESS" });

    // Scan QR code to start pairing
    const scanned = await bridge.scanPairingQr();
    expect(scanned?.rawText).toContain("anyprojects://pair?p=");
    expect(runtime.vault.getPendingPairing()?.qrPayload.hostId).toBe(identity1.hostId);
    expect(await bridge.getActiveWsUrl?.()).toBe("wss://mac1.tailnet.ts.net/ws");
    expect(reconnectSpy).toHaveBeenCalledTimes(1);

    // Connect via bridge.createSocket (exact path used by apps/web/src/App.tsx)
    const ws = bridge.createSocket("ws://127.0.0.1:43120/ws");
    const openedSpy = vi.fn();
    ws.onopen = openedSpy;

    await vi.waitFor(() => {
      expect(openedSpy).toHaveBeenCalledTimes(1);
    });
    expect(server1.connectedUrls).toEqual(["wss://mac1.tailnet.ts.net/ws"]);
    expect(runtime.vault.getActiveHostId()).toBe(identity1.hostId);

    const hosts = await bridge.getHosts();
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({
      hostId: identity1.hostId,
      scope: "supervisor",
      biometricsEnabled: false,
      connected: true,
      activeTransport: "tailscale",
      routeKind: "tailscale",
      wsUrl: "wss://mac1.tailnet.ts.net/ws",
    });

    // Update biometrics & push privacyMode / filter via MobilePlatformBridge
    await bridge.updateHostSettings(identity1.hostId, { biometricsEnabled: true });
    const updatedPush = await bridge.updatePushSettings(identity1.hostId, {
      privacyMode: "redacted",
      filter: {
        untrustedApproval: true,
        permissionRequested: true,
        workerFinished: false,
        workerFailed: true,
        quotaFailover: true,
        reminderTriggered: false,
        conflictDetected: true,
      },
    });
    expect(updatedPush?.privacyMode).toBe("redacted");
    expect(updatedPush?.filter?.workerFinished).toBe(false);
    expect((await bridge.getHosts())[0]?.biometricsEnabled).toBe(true);

    // Server pushes CompanionRoutesUpdated over encrypted E2EE channel -> updates activeWsUrl & activeRouteKind
    await server1.sessions[0]?.sendEncryptedFromServer(
      JSON.stringify({
        t: "system",
        event: {
          type: "CompanionRoutesUpdated",
          at: Date.now(),
          hostId: identity1.hostId,
          routes: [
            { kind: "lan", wsUrl: "ws://192.168.1.25:39810/ws", label: "Home Wi-Fi" },
            ...qrPayload1.routes,
          ],
        },
      }),
    );
    await vi.waitFor(() => {
      expect(runtime.routeManager.selectBestRouteForActiveTarget()?.wsUrl).toBe(
        "ws://192.168.1.25:39810/ws",
      );
    });
    const latestSnap = snapshots[snapshots.length - 1];
    expect(latestSnap?.activeWsUrl).toBe("ws://192.168.1.25:39810/ws");
    expect(latestSnap?.activeRouteKind).toBe("lan");

    // Add second host directly into vault and verify selectHost emits hostSwitched: true + activeWsUrl
    const pending2 = await runtime.vault.beginPairing({
      v: 1,
      hostId: identity2.hostId,
      hostName: identity2.hostName,
      hostPubKey: identity2.hostPubKey,
      ticketId: "tkt_rt_2",
      ticketSecret: "sec_rt_2",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone 16",
      scope: "full",
      routes: [
        { kind: "cloudflared", wsUrl: "wss://mac2.trycloudflare.com/ws", label: "Cloudflare" },
      ],
    });
    await runtime.vault.completePairing(pending2, {
      t: "e2ee.auth.ok",
      hostId: identity2.hostId,
      hostName: identity2.hostName,
      deviceId: "dev_rt_2",
      deviceName: "iPhone 16",
      scope: "full",
      publicKeyFingerprint: identity2.hostKeyFingerprint,
      routeHintKeyHex: "cc".repeat(32),
      routes: pending2.qrPayload.routes,
    });
    await bridge.selectHost(identity1.hostId);
    const switchSnap = snapshots.find(
      (s) => s.hostSwitched === true && s.activeHostId === identity1.hostId,
    );
    expect(switchSnap).toBeDefined();
    expect(switchSnap?.activeWsUrl).toBe("ws://192.168.1.25:39810/ws");

    // Server revokes host 1 with authenticated e2ee.revoked + 4403 -> vault purges host 1 credentials
    await server1.sessions[0]?.sendEncryptedFromServer(
      JSON.stringify({
        t: "e2ee.revoked",
        hostId: identity1.hostId,
        deviceId: "dev_test_01",
        reason: "revoked",
      }),
    );
    server1.sessions[0]?.closeFromServer(4403, "revoked");
    await vi.waitFor(async () => {
      const remaining = await bridge.getHosts();
      expect(remaining.map((h) => h.hostId)).toEqual([identity2.hostId]);
    });

    unsubState();
    unsubReconnect?.();
    await runtime.stop();
  });

  it("fails closed on missing native SecureStorage, adapts Capacitor v8 plugins, and rejects mismatched CompanionRoutesUpdated hostId", async () => {
    const originalCapacitor = (globalThis as { Capacitor?: unknown }).Capacitor;
    const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
    try {
      const localSetSpy = vi.fn();
      (globalThis as { localStorage?: Storage }).localStorage = {
        getItem: () => null,
        setItem: localSetSpy,
        removeItem: () => {},
        clear: () => {},
        key: () => null,
        length: 0,
      };

      // Native Capacitor shell without SecureStorage plugin must fail closed (never RAM fallback)
      (globalThis as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => "ios",
        isPluginAvailable: () => false,
      };
      const nativeFailClosed = await resolveNativePlugins();
      await expect(nativeFailClosed.secureStorage.set({ key: "k", value: "v" })).rejects.toThrow(
        /unavailable/i,
      );

      // Non-native web must use RAM fallback without touching localStorage
      (globalThis as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => false,
        getPlatform: () => "web",
      };
      const webPlugins = await resolveNativePlugins();
      await webPlugins.secureStorage.set({ key: "web_k", value: "web_v" });
      expect(await webPlugins.secureStorage.get({ key: "web_k" })).toEqual({ value: "web_v" });
      expect(localSetSpy).not.toHaveBeenCalled();

      // Capacitor.Plugins adapter for @aparajita/capacitor-secure-storage (getItem/setItem/removeItem)
      const backing = new Map<string, string>();
      const checkBiometrySpy = vi.fn(async () => ({ isAvailable: true, biometryType: 2 }));
      const authenticateSpy = vi.fn(async () => {});
      (globalThis as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => "ios",
        Plugins: {
          SecureStorage: {
            async getItem(key: string) {
              return backing.get(key) ?? null;
            },
            async setItem(key: string, value: string) {
              backing.set(key, value);
            },
            async removeItem(key: string) {
              backing.delete(key);
            },
          },
          BiometricAuth: {
            checkBiometry: checkBiometrySpy,
            authenticate: authenticateSpy,
          },
        },
      };
      const adapted = await resolveNativePlugins();
      await adapted.secureStorage.set({ key: "k1", value: "v1" });
      expect(await adapted.secureStorage.get({ key: "k1" })).toEqual({ value: "v1" });
      expect(await adapted.biometrics.isAvailable()).toMatchObject({ isAvailable: true });
      await adapted.biometrics.verifyIdentity({ reason: "Unlock key" });
      expect(authenticateSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalCapacitor === undefined) {
        delete (globalThis as { Capacitor?: unknown }).Capacitor;
      } else {
        (globalThis as { Capacitor?: unknown }).Capacitor = originalCapacitor;
      }
      if (originalLocalStorage === undefined) {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      } else {
        (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
      }
    }

    // Mismatched CompanionRoutesUpdated hostId must be ignored
    const identity = await createTestHostIdentity("host_mismatch_1", "Mac");
    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "t_mis",
      expectedTicketSecret: "s_mis",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.ts.net/ws", label: "Tailscale" }],
    });
    const runtime = await createMobileShellRuntime({
      createRawSocket: server.createRawSocket,
      plugins: { secureStorage: createInMemorySecureStorageFallback() },
    });
    await runtime.start();
    const pending = await runtime.vault.beginPairing({
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "t_mis",
      ticketSecret: "s_mis",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.ts.net/ws", label: "Tailscale" }],
    });
    if (!runtime.bridge.createSocket) {
      throw new Error("Expected bridge.createSocket");
    }
    const ws = runtime.bridge.createSocket("ws://127.0.0.1:43120/ws");
    const opened = vi.fn();
    ws.onopen = opened;
    await vi.waitFor(() => {
      expect(opened).toHaveBeenCalledTimes(1);
    });
    await server.sessions[0]?.sendEncryptedFromServer(
      JSON.stringify({
        t: "system",
        event: {
          type: "CompanionRoutesUpdated",
          at: Date.now(),
          hostId: "other_attacker_host",
          routes: [{ kind: "lan", wsUrl: "ws://10.0.0.99:9999/ws", label: "Evil" }],
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(runtime.routeManager.selectBestRouteForActiveTarget()?.wsUrl).toBe(
      "wss://mac.ts.net/ws",
    );
    expect(pending.qrPayload.hostId).toBe(identity.hostId);
    await runtime.stop();
  });

  it("consumes pending pairing on auth.ok, surfaces error, closes socket, and never replays ticket if keyStore.put fails", async () => {
    const identity = await createTestHostIdentity("host_keyput_fail", "Mac Fail");
    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "t_fail",
      expectedTicketSecret: "s_fail",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac-fail.ts.net/ws", label: "Tailscale" }],
    });

    const runtime = await createMobileShellRuntime({
      createRawSocket: server.createRawSocket,
      plugins: { secureStorage: createInMemorySecureStorageFallback() },
      keyStore: {
        async put() {
          throw new Error("IndexedDB quota exceeded");
        },
        async get() {
          return null;
        },
        async delete() {},
      },
    });
    await runtime.start();

    const snapshots: MobileHostStateSnapshot[] = [];
    runtime.bridge.onHostStateChanged((snap) => snapshots.push(snap));

    await runtime.vault.beginPairing({
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "t_fail",
      ticketSecret: "s_fail",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac-fail.ts.net/ws", label: "Tailscale" }],
    });

    if (!runtime.bridge.createSocket) {
      throw new Error("Expected bridge.createSocket");
    }

    const onOpen = vi.fn();
    const onClose = vi.fn();
    const ws = runtime.bridge.createSocket("ws://127.0.0.1:43120/ws");
    ws.onopen = onOpen;
    ws.onclose = onClose;

    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(onOpen).not.toHaveBeenCalled();
    expect(runtime.vault.getPendingPairing()).toBeNull();
    expect(runtime.vault.listHosts()).toHaveLength(0);
    expect(
      snapshots.some(
        (s) =>
          typeof s.pairingError === "string" && s.pairingError.includes("IndexedDB quota exceeded"),
      ),
    ).toBe(true);
    expect(server.sessions).toHaveLength(1);

    // Subsequent reconnect attempt must NOT replay the spent pairing ticket
    const retryClose = vi.fn();
    const retryWs = runtime.bridge.createSocket("ws://127.0.0.1:43120/ws");
    retryWs.onclose = retryClose;
    await vi.waitFor(() => {
      expect(retryClose).toHaveBeenCalledTimes(1);
    });
    expect(server.sessions).toHaveLength(1);
    await runtime.stop();
  });

  it("adapts BiometricAuthNative Proxy with checkBiometry/authenticate, returns denied osPermission without syncing subscription, and does not cool routes on persistence errors", async () => {
    const identity = await createTestHostIdentity("host_rt_bio");
    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "t_bio",
      expectedTicketSecret: "s_bio",
      routes: [{ kind: "cloudflared", wsUrl: "wss://bio.trycloudflare.com/ws", label: "CF" }],
    });
    const sentFrames: unknown[] = [];
    const originalCapacitor = (globalThis as { Capacitor?: unknown }).Capacitor;
    try {
      const proxyBiometric = new Proxy(
        {
          checkBiometry: async () => ({ isAvailable: true, biometryType: 1 }),
          authenticate: async () => undefined,
        },
        {
          get(target, prop) {
            if (prop in target) {
              return (target as Record<PropertyKey, unknown>)[prop];
            }
            // Simulate Capacitor ES Proxy returning a rejecting stub for unimplemented methods
            return async () => {
              throw new Error(`${String(prop)} not implemented`);
            };
          },
        },
      );
      (globalThis as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => "ios",
        isPluginAvailable: (name: string) => name === "BiometricAuthNative",
        Plugins: {
          BiometricAuthNative: proxyBiometric,
        },
      };
      const resolvedPlugins = await import("../src/native-plugins.js").then((m) =>
        m.resolveNativePlugins({
          secureStorage: createInMemorySecureStorageFallback(),
        }),
      );
      (globalThis as { Capacitor?: unknown }).Capacitor = originalCapacitor;

      const runtime = await createMobileShellRuntime({
        createRawSocket: server.createRawSocket,
        plugins: {
          secureStorage: createInMemorySecureStorageFallback(),
          biometrics: resolvedPlugins.biometrics,
          pushNotifications: {
            checkPermissions: async () => ({ receive: "denied" }),
            requestPermissions: async () => ({ receive: "denied" }),
            register: async () => undefined,
            addListener: () => ({ remove() {} }),
          },
        },
      });
      await runtime.start();

      // BiometricAuthNative checkBiometry + authenticate must work through Proxy
      await expect(runtime.plugins.biometrics.isAvailable()).resolves.toMatchObject({
        isAvailable: true,
      });
      await expect(
        runtime.plugins.biometrics.verifyIdentity({ reason: "Unlock host" }),
      ).resolves.toBeUndefined();

      await runtime.vault.beginPairing({
        v: 1,
        hostId: identity.hostId,
        hostName: identity.hostName,
        hostPubKey: identity.hostPubKey,
        ticketId: "t_bio",
        ticketSecret: "s_bio",
        expiresAt: Date.now() + 60_000,
        suggestedDeviceName: "iPhone",
        scope: "full",
        routes: [{ kind: "cloudflared", wsUrl: "wss://bio.trycloudflare.com/ws", label: "CF" }],
      });
      const ws = runtime.bridge.createSocket?.("wss://bio.trycloudflare.com/ws");
      if (!ws) {
        throw new Error("Expected bridge.createSocket");
      }
      await new Promise<void>((resolve) => {
        ws.onopen = () => resolve();
      });

      const updatedPush = await runtime.bridge.updatePushSettings(identity.hostId, {
        enabled: true,
      });
      expect(updatedPush).toMatchObject({ enabled: true, osPermission: "denied" });
      expect(sentFrames).toHaveLength(0);

      // Simulate removeHost on a real paired host when keyStore.delete + pendingList both fail:
      // logical removal switches to fallback host, records cleanup warning, and reconnects once.
      const cleanupStoreMap = new Map<string, string>();
      const cleanupKeyMap = new Map<string, CryptoKeyPair>();
      let failDeleteMode = false;
      const runtimeCleanup = await createMobileShellRuntime({
        createRawSocket: server.createRawSocket,
        plugins: {
          secureStorage: {
            async get({ key }) {
              if (key === "anyprojects.mobile.vault.pendingKeyDeletes" && failDeleteMode) {
                throw new Error("Busy");
              }
              return { value: cleanupStoreMap.get(key) ?? null };
            },
            async set({ key, value }) {
              if (key === "anyprojects.mobile.vault.pendingKeyDeletes" && failDeleteMode) {
                throw new Error("Busy");
              }
              cleanupStoreMap.set(key, value);
            },
            async remove({ key }) {
              cleanupStoreMap.delete(key);
            },
            async keys() {
              return { value: [...cleanupStoreMap.keys()] };
            },
          },
        },
        keyStore: {
          async put(id, pair) {
            cleanupKeyMap.set(id, pair);
          },
          async get(id) {
            return cleanupKeyMap.get(id) ?? null;
          },
          async delete(id) {
            if (failDeleteMode) {
              throw new Error("Key delete fail");
            }
            cleanupKeyMap.delete(id);
          },
        },
      });
      await runtimeCleanup.start();
      const seedCleanupHost = async (hostId: string) => {
        const sess = await runtimeCleanup.vault.beginPairing({
          v: 1,
          hostId,
          hostName: hostId,
          hostPubKey: identity.hostPubKey,
          ticketId: `t_${hostId}`,
          ticketSecret: `s_${hostId}`,
          expiresAt: Date.now() + 60_000,
          suggestedDeviceName: "iPhone",
          scope: "full",
          routes: [{ kind: "lan", wsUrl: "ws://127.0.0.1:43120/ws", label: "LAN" }],
        });
        await runtimeCleanup.vault.completePairing(sess, {
          t: "e2ee.auth.ok",
          hostId,
          hostName: hostId,
          deviceId: `dev_${hostId}`,
          deviceName: "iPhone",
          scope: "full",
          publicKeyFingerprint: "aa".repeat(32),
          routeHintKeyHex: "bb".repeat(32),
          routes: [{ kind: "lan", wsUrl: "ws://127.0.0.1:43120/ws", label: "LAN" }],
        });
      };
      await seedCleanupHost("host_rm_2");
      await seedCleanupHost("host_rm_1");
      expect(runtimeCleanup.vault.getActiveHostId()).toBe("host_rm_1");

      let cleanupReconnects = 0;
      const cleanupSnaps: MobileHostStateSnapshot[] = [];
      runtimeCleanup.bridge.onReconnectRequested?.(() => {
        cleanupReconnects += 1;
      });
      runtimeCleanup.bridge.onHostStateChanged((snap) => cleanupSnaps.push(snap));
      failDeleteMode = true;
      await expect(runtimeCleanup.bridge.removeHost("host_rm_1")).resolves.toBeUndefined();
      expect(runtimeCleanup.vault.listHosts().map((h) => h.hostId)).toEqual(["host_rm_2"]);
      expect(runtimeCleanup.vault.getActiveHostId()).toBe("host_rm_2");
      expect(
        cleanupSnaps.some(
          (snap) =>
            typeof snap.pairingError === "string" &&
            snap.pairingError.includes("host_rm_1") &&
            snap.pairingError.includes("device key cleanup deferred"),
        ),
      ).toBe(true);
      expect(cleanupReconnects).toBe(1);
      await runtimeCleanup.stop();
      await runtime.stop();
    } finally {
      (globalThis as { Capacitor?: unknown }).Capacitor = originalCapacitor;
    }
  });
});
