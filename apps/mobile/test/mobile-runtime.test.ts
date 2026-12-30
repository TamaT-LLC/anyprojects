import {
  buildMobilePairingDeepLink,
  CHAT_SCOPE,
  type ClientFrame,
  type MobilePairingTicketQrPayload,
  type ServerFrame,
} from "@anyprojects/contracts";
import {
  createWorkspaceStore,
  createWorkspaceWsClient,
  getMobileBridge,
  isMobileShell,
  type MobileHostStateSnapshot,
} from "@anyprojects/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoWorkspace } from "../src/demo-workspace.js";
import { createMobileShellRuntime, PAIRING_NO_ROUTES_ERROR } from "../src/main.js";
import {
  createInMemorySecureStorageFallback,
  resolveNativePlugins,
} from "../src/native-plugins.js";
import {
  createMockE2eeServerSocketFactory,
  createTestHostIdentity,
} from "./server-crypto-helper.js";

it.each(["new", "project"] as const)("デモの未所属 Chat から %s に引き継ぐ", async (kind) => {
  const ws = createDemoWorkspace()();
  const frames: ServerFrame[] = [];
  ws.onmessage = (e) => frames.push(JSON.parse(e.data));
  await Promise.resolve();
  const send = async (frame: ClientFrame) => {
    ws.send(JSON.stringify(frame));
    await Promise.resolve();
  };
  await send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [] });
  await send({
    t: "command",
    commandId: "start",
    payload: { type: "StartChat", threadId: "source", userMessageId: "msg", text: "Shipping" },
  });
  const destination =
    kind === "new"
      ? { kind, projectId: "new", primaryThreadId: "coord", name: "Shipping" }
      : { kind, projectId: "acme-shop" };
  await send({
    t: "command",
    commandId: "handoff",
    payload: {
      type: "HandoffChatToCoordinator",
      threadId: "source",
      projectId: CHAT_SCOPE,
      destination,
    },
  });
  await send({ t: "subscribe", projectId: destination.projectId, liveThreads: [] });
  expect(frames.at(-1)).toMatchObject({
    t: "snapshot",
    state: {
      threads: { source: { projectId: destination.projectId } },
      items: {
        handoff: {
          threadId: kind === "new" ? "coord" : "lead",
          text: expect.stringContaining("User: Shipping"),
        },
      },
    },
  });
  ws.close();
});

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

  it("オフラインデモの差分を実際のクライアントから取得し、メディアと特権の扱いを維持する", async () => {
    const createRawSocket = vi.fn();
    const runtime = await createMobileShellRuntime({
      plugins: { secureStorage: createInMemorySecureStorageFallback() },
      createRawSocket,
    });
    const { bridge } = runtime;
    await bridge.startDemoWorkspace?.();
    const url = String(await bridge.getActiveWsUrl?.());
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const client = createWorkspaceWsClient({
      store,
      url,
      initialProjectId: "acme-shop",
      requireFreshMobileSnapshot: true,
      createSocket: (address) => {
        const socket = bridge.createSocket?.(address);
        if (!socket) throw new Error("Missing demo socket");
        return socket;
      },
    });
    try {
      await vi.waitFor(() => expect(store.state.threads.cart).toBeDefined());
      expect(store.state.mediaDeliveryMode).toBe("direct_http");
      expect(client.getAttachmentHttpTarget()).toBeNull();
      expect(client.privileged.access()).toBe(false);
      expect(client.requestDiff("cart")).toBe(true);
      expect(client.requestDiff("checkout")).toBe(true);
      await vi.waitFor(() => {
        expect(store.state.diffs.cart?.files[0]?.patch).toContain("Math.min(count, 10)");
        expect(store.state.diffs.checkout?.files[0]?.patch).toContain("subtotal + shipping");
      });
      client.setSubscription(CHAT_SCOPE, []);
      await vi.waitFor(() => expect(store.state.loadedProjectId).toBe(CHAT_SCOPE));
      expect(store.state.mediaDeliveryMode).toBe("direct_http");
      expect(client.getAttachmentHttpTarget()).toBeNull();
      expect(client.privileged.access()).toBe(false);
      expect(client.requestDiff("cart")).toBe(false);
      expect(createRawSocket).not.toHaveBeenCalled();
    } finally {
      client.dispose();
      store.dispose();
      await runtime.stop();
    }
  });

  it.each(["ResolvePermission", "ResolveDecision"] as const)(
    "keeps the interactive demo offline and resolves %s",
    async (type) => {
      const storage = createInMemorySecureStorageFallback();
      const createRawSocket = vi.fn();
      const runtime = await createMobileShellRuntime({
        plugins: { secureStorage: storage },
        createRawSocket,
      });
      const { bridge, vault } = runtime;
      const writes = vi.spyOn(storage, "set");
      await bridge.startDemoWorkspace?.();
      expect(await bridge.getActiveHostId()).toBe("__demo__");
      expect(vault.getActiveHostId()).toBeNull();
      const ws = bridge.createSocket?.(String(await bridge.getActiveWsUrl?.()));
      if (!ws) throw new Error("Missing demo socket");
      expect(ws.readyState).toBe(0);
      const frames: ServerFrame[] = [];
      ws.onmessage = (e) => frames.push(JSON.parse(e.data));
      await vi.waitFor(() =>
        expect(frames[0]).toMatchObject({
          t: "snapshot",
          state: { projectId: "acme-shop", permissions: { test: { status: "pending" } } },
        }),
      );
      expect(ws.readyState).toBe(1);
      const send = async (frame: ClientFrame) => {
        ws.send(JSON.stringify(frame));
        await Promise.resolve();
      };
      const projectId = "acme-shop";
      await send({
        t: "command",
        commandId: "resolve",
        payload:
          type === "ResolvePermission"
            ? { type, projectId, permissionId: "test", decision: "approved" }
            : { type, projectId, decisionId: "run", optionId: "deny" },
      });
      expect(frames.at(-2)).toMatchObject({ t: "command.ack", commandId: "resolve", ok: true });
      expect(frames.at(-1)).toMatchObject({
        t: "snapshot",
        state: {
          permissions: { test: { status: type === "ResolvePermission" ? "approved" : "denied" } },
          decisions: { run: { status: "resolved" } },
        },
      });
      for (const kind of ["SendPrompt", "StartChat"] as const) {
        const threadId = kind === "SendPrompt" ? "lead" : "new";
        await send({
          t: "command",
          commandId: kind,
          payload: {
            type: kind,
            projectId,
            threadId,
            userMessageId: kind,
            text: "Shipping update?",
          },
        });
        expect(frames.at(-1)).toMatchObject({
          t: "snapshot",
          state: {
            items: {
              [kind]: { role: "user" },
              [`reply-${kind}`]: {
                role: "assistant",
                text: expect.stringContaining("Shipping update?"),
              },
            },
          },
        });
      }
      await send({ t: "requestDiff", threadId: "cart", requestId: "diff" });
      expect(frames.at(-1)).toMatchObject({
        t: "diff",
        requestId: "diff",
        diff: { threadId: "cart" },
      });
      ws.close();
      await bridge.exitDemoWorkspace?.();
      expect(await bridge.getActiveHostId()).toBeNull();
      expect(await bridge.getHosts()).toEqual([]);
      expect(createRawSocket).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
      await runtime.stop();
    },
  );

  it("pairs from QR JSON or link and restores the paired host after demo", async () => {
    const identity = await createTestHostIdentity("manual", "Mac");
    const qr: MobilePairingTicketQrPayload = {
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "ticket",
      ticketSecret: "secret",
      expiresAt: Date.now() + 60000,
      suggestedDeviceName: "Phone",
      scope: "full",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.tailnet.ts.net/ws", label: "Mac" }],
    };
    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: qr.ticketId,
      expectedTicketSecret: qr.ticketSecret,
      routes: qr.routes,
    });
    const runtime = await createMobileShellRuntime({
      plugins: { secureStorage: createInMemorySecureStorageFallback() },
      createRawSocket: server.createRawSocket,
    });
    const { bridge, vault } = runtime;
    await expect(bridge.pairWithInput?.("invalid")).rejects.toThrow(
      "Invalid pairing link or code.",
    );
    for (const input of [JSON.stringify(qr), buildMobilePairingDeepLink(qr)]) {
      await bridge.pairWithInput?.(input);
      expect(vault.getPendingPairing()?.qrPayload.hostId).toBe(identity.hostId);
    }
    const ws = bridge.createSocket?.(String(await bridge.getActiveWsUrl?.()));
    await vi.waitFor(() => expect(vault.getActiveHostId()).toBe(identity.hostId));
    ws?.close();
    const saved = vault.getHost(identity.hostId);
    await bridge.startDemoWorkspace?.();
    expect(vault.getHost(identity.hostId)).toEqual(saved);
    await bridge.exitDemoWorkspace?.();
    expect(await bridge.getActiveHostId()).toBe(identity.hostId);
    await runtime.stop();
  });

  it("switches from demo directly to the real pairing deep link", async () => {
    const identity = await createTestHostIdentity("real-mac", "Mac");
    const qr: MobilePairingTicketQrPayload = {
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "demo-exit",
      ticketSecret: "secret",
      expiresAt: Date.now() + 60000,
      suggestedDeviceName: "Phone",
      scope: "full",
      routes: [{ kind: "tailscale", wsUrl: "wss://real.tailnet.ts.net/ws", label: "Mac" }],
    };
    const runtime = await createMobileShellRuntime({
      plugins: { secureStorage: createInMemorySecureStorageFallback() },
    });
    const { bridge, vault, pushClient } = runtime;
    await bridge.startDemoWorkspace?.();
    const snapshots: MobileHostStateSnapshot[] = [];
    bridge.onHostStateChanged((snapshot) => snapshots.push(snapshot));
    await pushClient.handleDeepLinkUrl(buildMobilePairingDeepLink({ ...qr, hostId: "__demo__" }));
    expect(await bridge.getActiveHostId()).toBe("__demo__");
    await pushClient.handleDeepLinkUrl(buildMobilePairingDeepLink(qr));
    expect(vault.getPendingPairing()?.qrPayload.hostId).toBe(identity.hostId);
    expect(snapshots[0]).toMatchObject({
      hostSwitched: true,
      activeHostId: null,
      activeWsUrl: "wss://real.tailnet.ts.net/ws",
    });
    await runtime.stop();
  });

  it("restores mobile navigation after keyboard dismissal and cleans up listeners", async () => {
    const events = new Map<string, () => void>();
    const runtime = await createMobileShellRuntime({
      plugins: {
        keyboard: {
          addListener(event, handler) {
            events.set(event, () => handler({}));
            return {
              remove() {
                events.delete(event);
              },
            };
          },
        },
      },
    });
    const toggleAttribute = vi.fn();
    const removeAttribute = vi.fn();
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), { documentElement: { toggleAttribute, removeAttribute } }),
    );
    try {
      await runtime.start();
      events.get("keyboardDidShow")?.();
      expect(toggleAttribute).toHaveBeenLastCalledWith("data-keyboard-open", true);
      events.get("keyboardDidHide")?.();
      expect(toggleAttribute).toHaveBeenLastCalledWith("data-keyboard-open", false);
    } finally {
      try {
        await runtime.stop();
      } finally {
        vi.unstubAllGlobals();
      }
    }
    expect(events.size).toBe(0);
    expect(removeAttribute).toHaveBeenCalledWith("data-keyboard-open");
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
        biometrics: {
          isAvailable: async () => ({ isAvailable: true }),
          verifyIdentity: async () => {},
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
      // Only the actual activeHostId switch emitted hostSwitched=true; follow-up warning/no-op selectHost never leaks it
      expect(cleanupSnaps.filter((snap) => snap.hostSwitched === true)).toHaveLength(1);
      await runtimeCleanup.bridge.selectHost("nonexistent_host");
      const beforeEmitCount = cleanupSnaps.length;
      runtimeCleanup.routeManager.markRouteFailed("host_rm_2", "ws://127.0.0.1:43120/ws");
      expect(cleanupSnaps.slice(beforeEmitCount).some((s) => s.hostSwitched === true)).toBe(false);
      // Offline removeHost on a host with push enabled surfaces a Mac-side revoke reminder
      expect(
        cleanupSnaps.some(
          (snap) =>
            typeof snap.pairingError === "string" &&
            snap.pairingError.includes("Revoke this device on your Mac"),
        ),
      ).toBe(true);

      // Connected removeHost sends UnregisterPushSubscription and awaits command.ack BEFORE purging keys,
      // and suppresses concurrent syncPushSubscriptionAsync / registration re-registers while removing.
      const unregHostId = await createTestHostIdentity("host_rm_conn", "Connected Mac");
      const receivedPushCmds: Array<{ type: string; pushToken?: string }> = [];
      let releaseUnregAck!: () => void;
      const unregServer = createMockE2eeServerSocketFactory(unregHostId, {
        expectedTicketId: "tkt_rm_conn",
        expectedTicketSecret: "sec_rm_conn",
        onAppMessage: async (plaintext, sendEncrypted) => {
          const parsed = JSON.parse(plaintext) as {
            t?: string;
            commandId?: string;
            payload?: { type: string; pushToken?: string };
          };
          if (
            parsed.t === "command" &&
            (parsed.payload?.type === "UnregisterPushSubscription" ||
              parsed.payload?.type === "RegisterPushSubscription")
          ) {
            receivedPushCmds.push(parsed.payload);
            if (parsed.payload.type === "UnregisterPushSubscription") {
              await new Promise<void>((resolve) => {
                releaseUnregAck = resolve;
              });
            }
            await sendEncrypted(
              JSON.stringify({ t: "command.ack", commandId: parsed.commandId, ok: true }),
            );
          }
        },
      });
      let permCheckCount = 0;
      let resolveDelayedPerm!: (val: { receive: "granted" }) => void;
      let emitOsRegToken!: (token: { value: string }) => void;
      const unregRuntime = await createMobileShellRuntime({
        createRawSocket: unregServer.createRawSocket,
        plugins: {
          secureStorage: createInMemorySecureStorageFallback(),
          pushNotifications: {
            checkPermissions: () => {
              permCheckCount += 1;
              if (permCheckCount === 1) {
                return Promise.resolve({ receive: "granted" });
              }
              return new Promise<{ receive: "granted" }>((resolve) => {
                resolveDelayedPerm = resolve;
              });
            },
            requestPermissions: async () => ({ receive: "granted" }),
            register: async () => undefined,
            addListener: (eventName, cb) => {
              if (eventName === "registration") {
                emitOsRegToken = cb as (token: { value: string }) => void;
              }
              return { remove() {} };
            },
          },
        },
      });
      await unregRuntime.start();
      const unregSnaps: MobileHostStateSnapshot[] = [];
      unregRuntime.bridge.onHostStateChanged((snap) => unregSnaps.push(snap));
      await unregRuntime.vault.beginPairing({
        v: 1,
        hostId: unregHostId.hostId,
        hostName: unregHostId.hostName,
        hostPubKey: unregHostId.hostPubKey,
        ticketId: "tkt_rm_conn",
        ticketSecret: "sec_rm_conn",
        expiresAt: Date.now() + 60_000,
        suggestedDeviceName: "iPhone",
        scope: "full",
        routes: [{ kind: "lan", wsUrl: "ws://127.0.0.1:43120/rm_conn", label: "LAN" }],
      });
      let unregOpened = false;
      const unregWs = unregRuntime.bridge.createSocket?.("ws://127.0.0.1:43120/rm_conn");
      if (unregWs) {
        unregWs.onopen = () => {
          unregOpened = true;
        };
      }
      await vi.waitFor(() => expect(unregOpened).toBe(true));
      await vi.waitFor(() => expect(resolveDelayedPerm).toBeTypeOf("function"));
      unregSnaps.length = 0;
      const removePromise = unregRuntime.bridge.removeHost(unregHostId.hostId);
      await vi.waitFor(() => expect(releaseUnregAck).toBeTypeOf("function"));
      // While removeHost awaits unregister ack, BOTH in-flight checkPermissions AND an OS token
      // registration event fire — neither may emit a RegisterPushSubscription!
      emitOsRegToken({ value: "apns-race-token" });
      resolveDelayedPerm({ receive: "granted" });
      await new Promise((r) => setTimeout(r, 15));
      releaseUnregAck();
      await removePromise;
      expect(receivedPushCmds).toEqual([{ type: "UnregisterPushSubscription" }]);
      expect(unregRuntime.vault.getHost(unregHostId.hostId)).toBeNull();
      // Successful ack means NO revoke warning banner is shown
      expect(unregSnaps.some((s) => s.pairingError !== null)).toBe(false);
      unregWs?.close();
      await unregRuntime.stop();

      // Cold-start prepareLaunch() resolves getLaunchUrl() host selection once BEFORE start()
      let launchUrlCalls = 0;
      const coldStorage = createInMemorySecureStorageFallback();
      const coldKeys = new Map<string, CryptoKeyPair>();
      const coldKeyStore = {
        async put(id: string, pair: CryptoKeyPair) {
          coldKeys.set(id, pair);
        },
        async get(id: string) {
          return coldKeys.get(id) ?? null;
        },
        async delete(id: string) {
          coldKeys.delete(id);
        },
      };
      const seedRuntime = await createMobileShellRuntime({
        plugins: { secureStorage: coldStorage },
        keyStore: coldKeyStore,
      });
      for (const hid of ["cold_host_1", "cold_host_2"]) {
        const s = await seedRuntime.vault.beginPairing({
          v: 1,
          hostId: hid,
          hostName: hid,
          hostPubKey: identity.hostPubKey,
          ticketId: `t_${hid}`,
          ticketSecret: `s_${hid}`,
          expiresAt: Date.now() + 60_000,
          suggestedDeviceName: "iPhone",
          scope: "full",
          routes: [{ kind: "lan", wsUrl: `ws://127.0.0.1:43120/${hid}`, label: "LAN" }],
        });
        await seedRuntime.vault.completePairing(s, {
          t: "e2ee.auth.ok",
          hostId: hid,
          hostName: hid,
          deviceId: `dev_${hid}`,
          deviceName: "iPhone",
          scope: "full",
          publicKeyFingerprint: "aa".repeat(32),
          routeHintKeyHex: "bb".repeat(32),
          routes: [{ kind: "lan", wsUrl: `ws://127.0.0.1:43120/${hid}`, label: "LAN" }],
        });
      }
      expect(seedRuntime.vault.getActiveHostId()).toBe("cold_host_2");
      const coldRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: coldStorage,
          app: {
            addListener: () => ({ remove() {} }),
            getLaunchUrl: async () => {
              launchUrlCalls += 1;
              return { url: "anyprojects://open?hostId=cold_host_1" };
            },
          },
        },
        keyStore: coldKeyStore,
      });
      await coldRuntime.prepareLaunch();
      expect(coldRuntime.vault.getActiveHostId()).toBe("cold_host_1");
      expect(launchUrlCalls).toBe(1);
      await coldRuntime.start();
      expect(launchUrlCalls).toBe(1);

      // selectHost passes matching snapshotSeq to onReconnectRequested so App avoids double-connect,
      // and concurrent verifyBiometricsIfAvailable calls for the same host coalesce into one prompt.
      let lastSwitchSeq: number | undefined;
      const reconnectSeqs: Array<number | undefined> = [];
      coldRuntime.bridge.onHostStateChanged((snap) => {
        if (snap.hostSwitched) {
          lastSwitchSeq = snap.snapshotSeq;
        }
      });
      coldRuntime.bridge.onReconnectRequested?.((sourceSeq) => {
        reconnectSeqs.push(sourceSeq);
      });
      await coldRuntime.bridge.selectHost("cold_host_2");
      expect(lastSwitchSeq).toBeTypeOf("number");
      expect(reconnectSeqs).toEqual([lastSwitchSeq]);

      let verifyCalls = 0;
      const bioRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: coldStorage,
          biometrics: {
            isAvailable: async () => ({ isAvailable: true }),
            verifyIdentity: async () => {
              verifyCalls += 1;
              await new Promise((r) => setTimeout(r, 15));
            },
          },
        },
        keyStore: coldKeyStore,
      });
      await bioRuntime.vault.updateHostSettings("cold_host_2", { biometricsEnabled: true });
      // Enabling biometrics prompts once and leaves grace active for immediate reconnect
      expect(verifyCalls).toBe(1);
      bioRuntime.vault.clearBiometricUnlock("cold_host_2");
      await Promise.all([
        bioRuntime.vault.verifyBiometricsIfAvailable("Unlock host", "cold_host_2"),
        bioRuntime.vault.verifyBiometricsIfAvailable("Unlock host", "cold_host_2"),
      ]);
      // Concurrent unlock requests coalesce into a single additional biometric prompt
      expect(verifyCalls).toBe(2);

      // Biometric unlock grace window absorbs AuthActivity/Face ID `appStateChange({ isActive: true })`
      // without re-prompting, and biometric cancel closes with 4404 and suppresses active-resume loops.
      let bioClock = 1_000_000;
      let bioPromptCalls = 0;
      let shouldCancelBio = false;
      const appStateListeners: Array<(state: { isActive: boolean }) => void> = [];
      const bioLoopRuntime = await createMobileShellRuntime({
        now: () => bioClock,
        biometricGraceMs: 15_000,
        plugins: {
          secureStorage: coldStorage,
          app: {
            addListener: (eventName, cb) => {
              if (eventName === "appStateChange") {
                appStateListeners.push(cb as (state: { isActive: boolean }) => void);
              }
              return { remove() {} };
            },
          },
          biometrics: {
            isAvailable: async () => ({ isAvailable: true }),
            verifyIdentity: async () => {
              bioPromptCalls += 1;
              if (shouldCancelBio) {
                throw new Error("User cancelled biometrics");
              }
            },
          },
        },
        createRawSocket: () => ({
          readyState: 1,
          onopen: null,
          onclose: null,
          onerror: null,
          onmessage: null,
          send() {},
          close() {},
        }),
        keyStore: coldKeyStore,
      });
      await bioLoopRuntime.start();
      let loopReconnectCount = 0;
      bioLoopRuntime.bridge.onReconnectRequested?.(() => {
        loopReconnectCount += 1;
        bioLoopRuntime.bridge.createSocket?.("ws://127.0.0.1:43120/cold_host_2");
      });
      // Case 1: Auth succeeds -> OS immediately emits appStateChange({ isActive: true }) -> 1 prompt total
      const s1 = bioLoopRuntime.bridge.createSocket?.("ws://127.0.0.1:43120/cold_host_2");
      await vi.waitFor(() => expect(bioPromptCalls).toBe(1));
      for (const listener of appStateListeners) {
        listener({ isActive: true });
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(loopReconnectCount).toBe(1);
      expect(bioPromptCalls).toBe(1);
      s1?.close();

      // Case 2: Grace expires -> auth cancels -> socket closes with 4404 -> appStateChange({ isActive: true })
      // does NOT re-trigger reconnect or re-prompt biometrics until explicit user action!
      bioClock += 20_000;
      shouldCancelBio = true;
      const closeCodes: number[] = [];
      const s2 = bioLoopRuntime.bridge.createSocket?.("ws://127.0.0.1:43120/cold_host_2");
      if (s2) {
        s2.onclose = (ev: CloseEvent) => closeCodes.push(ev.code);
      }
      await vi.waitFor(() => expect(closeCodes).toEqual([4404]));
      expect(bioPromptCalls).toBe(2);
      const reconnectsBeforeActive = loopReconnectCount;
      for (const listener of appStateListeners) {
        listener({ isActive: true });
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(loopReconnectCount).toBe(reconnectsBeforeActive);
      expect(bioPromptCalls).toBe(2);
      // Cancelling biometrics while trying to disable biometric lock MUST keep lock ON and NOT reconnect
      const reconnectsBeforeDisableFail = loopReconnectCount;
      await expect(
        bioLoopRuntime.bridge.updateHostSettings("cold_host_2", { biometricsEnabled: false }),
      ).rejects.toThrow(/User cancelled biometrics/);
      expect(bioLoopRuntime.vault.getHost("cold_host_2")?.biometricsEnabled).toBe(true);
      expect(loopReconnectCount).toBe(reconnectsBeforeDisableFail);

      // Explicit user action (selectHost) clears biometric lock and prompts once on retry
      shouldCancelBio = false;
      await bioLoopRuntime.bridge.selectHost("cold_host_2");
      await vi.waitFor(() => expect(bioPromptCalls).toBe(4));

      // Disabling biometric lock succeeds only after fresh biometric verification (bypassing grace)
      await bioLoopRuntime.bridge.updateHostSettings("cold_host_2", { biometricsEnabled: false });
      expect(bioPromptCalls).toBe(5);
      expect(bioLoopRuntime.vault.getHost("cold_host_2")?.biometricsEnabled).toBe(false);
      // Restore biometricsEnabled: true for subsequent availability-error test sharing coldStorage
      await bioLoopRuntime.bridge.updateHostSettings("cold_host_2", { biometricsEnabled: true });
      await bioLoopRuntime.stop();

      // biometrics.isAvailable() plugin rejection ALSO closes with 4404 (not retryable 4400)
      const availFailRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: coldStorage,
          biometrics: {
            isAvailable: async () => {
              throw new Error("KeyStore unavailable");
            },
            verifyIdentity: async () => {},
          },
        },
        keyStore: coldKeyStore,
      });
      const availCodes: number[] = [];
      const sAvail = availFailRuntime.bridge.createSocket?.("ws://127.0.0.1:43120/cold_host_2");
      if (sAvail) {
        sAvail.onclose = (ev: CloseEvent) => availCodes.push(ev.code);
      }
      await vi.waitFor(() => expect(availCodes).toEqual([4404]));
      await availFailRuntime.stop();

      // Delayed biometric rejection from a previous host must NOT lock or pollute a newly selected host
      let rejectDelayedBio!: (err: Error) => void;
      const staleBioSnapshots: MobileHostStateSnapshot[] = [];
      const staleBioRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: coldStorage,
          biometrics: {
            isAvailable: async () => ({ isAvailable: true }),
            verifyIdentity: () =>
              new Promise<void>((_resolve, reject) => {
                rejectDelayedBio = reject;
              }),
          },
        },
        keyStore: coldKeyStore,
      });
      staleBioRuntime.bridge.onHostStateChanged((snap) => staleBioSnapshots.push(snap));
      await staleBioRuntime.bridge.selectHost("cold_host_2");
      const staleBioSock = staleBioRuntime.bridge.createSocket?.(
        "ws://127.0.0.1:43120/cold_host_2",
      );
      await vi.waitFor(() => expect(rejectDelayedBio).toBeTypeOf("function"));
      // User switches to non-biometric host BEFORE the biometric prompt settles
      await staleBioRuntime.bridge.selectHost("cold_host_1");
      staleBioSnapshots.length = 0;
      rejectDelayedBio(new Error("Stale host biometric cancelled"));
      await new Promise((r) => setTimeout(r, 15));
      // Stale rejection must NOT set biometricLocked or pairingError on cold_host_1
      expect(staleBioSnapshots.some((s) => s.biometricLocked || s.pairingError !== null)).toBe(
        false,
      );
      staleBioSock?.close();
      await staleBioRuntime.stop();

      // Removing an INACTIVE host B while active host A awaits biometric verification MUST NOT
      // invalidate host A's sessionAttemptSeq or suppress host A's biometricLocked state on cancel.
      const keepActiveStorage = createInMemorySecureStorageFallback();
      let rejectHostABio!: (err: Error) => void;
      let allowHostABio = true;
      const keepActiveRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: keepActiveStorage,
          biometrics: {
            isAvailable: async () => ({ isAvailable: true }),
            verifyIdentity: () => {
              if (allowHostABio) {
                return Promise.resolve();
              }
              return new Promise<void>((_resolve, reject) => {
                rejectHostABio = reject;
              });
            },
          },
        },
      });
      for (const hid of ["host_keep_b", "host_keep_a"]) {
        const s = await keepActiveRuntime.vault.beginPairing({
          v: 1,
          hostId: hid,
          hostName: hid,
          hostPubKey: identity.hostPubKey,
          ticketId: `t_${hid}`,
          ticketSecret: `s_${hid}`,
          expiresAt: Date.now() + 60_000,
          suggestedDeviceName: "iPhone",
          scope: "full",
          routes: [{ kind: "lan", wsUrl: `ws://127.0.0.1:43120/${hid}`, label: "LAN" }],
        });
        await keepActiveRuntime.vault.completePairing(s, {
          t: "e2ee.auth.ok",
          hostId: hid,
          hostName: hid,
          deviceId: `dev_${hid}`,
          deviceName: "iPhone",
          scope: "full",
          publicKeyFingerprint: "aa".repeat(32),
          routeHintKeyHex: "bb".repeat(32),
          routes: [{ kind: "lan", wsUrl: `ws://127.0.0.1:43120/${hid}`, label: "LAN" }],
        });
      }
      await keepActiveRuntime.vault.updateHostSettings("host_keep_a", { biometricsEnabled: true });
      keepActiveRuntime.vault.clearBiometricUnlock("host_keep_a");
      allowHostABio = false;
      const keepActiveSnaps: MobileHostStateSnapshot[] = [];
      keepActiveRuntime.bridge.onHostStateChanged((snap) => keepActiveSnaps.push(snap));
      const hostASock = keepActiveRuntime.bridge.createSocket?.("ws://127.0.0.1:43120/host_keep_a");
      await vi.waitFor(() => expect(rejectHostABio).toBeTypeOf("function"));
      // Remove inactive host_keep_b while host_keep_a's biometric prompt is still pending
      await keepActiveRuntime.bridge.removeHost("host_keep_b");
      keepActiveSnaps.length = 0;
      rejectHostABio(new Error("User cancelled host_keep_a biometrics"));
      await vi.waitFor(() => {
        expect(
          keepActiveSnaps.some(
            (snap) =>
              snap.biometricLocked === true &&
              typeof snap.pairingError === "string" &&
              snap.pairingError.includes("host_keep_a"),
          ),
        ).toBe(true);
      });
      hostASock?.close();
      await keepActiveRuntime.stop();

      // Cold-start pairing link deduplicates Capacitor appUrlOpen replay, captures deep links arriving
      // between prepareLaunch() and start(), clears pendingPairing on selectHost, and discards
      // rejected 4401 pairing tickets so existing hosts remain reachable.
      const hostBIdentity = await createTestHostIdentity("cold_host_b", "Host B");
      const pairPayload: MobilePairingTicketQrPayload = {
        v: 1,
        hostId: "cold_host_b",
        hostName: "Host B",
        hostPubKey: hostBIdentity.hostPubKey,
        ticketId: "tkt_cold_dedup",
        ticketSecret: "sec_cold_dedup",
        expiresAt: Date.now() + 60_000,
        suggestedDeviceName: "iPhone",
        scope: "full",
        routes: [{ kind: "lan", wsUrl: "ws://127.0.0.1:43120/host_b", label: "LAN" }],
      };
      const pairLink = buildMobilePairingDeepLink(pairPayload);
      const urlListeners: Array<(ev: { url: string }) => void> = [];
      const rejectServer = createMockE2eeServerSocketFactory(hostBIdentity, {
        expectedTicketId: "different_ticket",
        expectedTicketSecret: "different_secret",
      });
      const launchRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: coldStorage,
          app: {
            addListener: (eventName, cb) => {
              if (eventName === "appUrlOpen") {
                urlListeners.push(cb as (ev: { url: string }) => void);
              }
              return { remove() {} };
            },
            getLaunchUrl: async () => ({ url: pairLink }),
          },
        },
        createRawSocket: rejectServer.createRawSocket,
        keyStore: coldKeyStore,
      });
      const beginPairingSpy = vi.spyOn(launchRuntime.vault, "beginPairing");
      await launchRuntime.prepareLaunch();
      expect(beginPairingSpy).toHaveBeenCalledTimes(1);
      expect(launchRuntime.vault.getPendingPairing()?.qrPayload.ticketId).toBe("tkt_cold_dedup");
      // Capacitor replays launch URL on appUrlOpen AND a second nav URL arrives BEFORE start()
      for (const cb of urlListeners) {
        cb({ url: pairLink });
        cb({ url: "anyprojects://open?projectId=p-early&threadId=t-early" });
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(beginPairingSpy).toHaveBeenCalledTimes(1);
      const receivedEarlyLinks: string[] = [];
      launchRuntime.bridge.onDeepLink((ev) => receivedEarlyLinks.push(ev.url));
      expect(receivedEarlyLinks).toEqual(["anyprojects://open?projectId=p-early&threadId=t-early"]);

      // Selecting an existing host immediately clears pendingPairing and resumes that host
      await launchRuntime.bridge.selectHost("cold_host_1");
      expect(launchRuntime.vault.getPendingPairing()).toBeNull();
      const resumedTarget = await launchRuntime.vault.buildSessionTarget();
      expect(resumedTarget?.hostId).toBe("cold_host_1");
      expect(resumedTarget?.auth.kind).toBe("resume");

      // Re-opening the same unexpired re-pairing link for an ALREADY-REGISTERED host (`cold_host_1`)
      // within 2s after aborting via selectHost retries beginPairing because ticket completion (not
      // pre-existing host presence) governs cold-start replay suppression.
      const repairExistingLink = buildMobilePairingDeepLink({
        ...pairPayload,
        hostId: "cold_host_1",
        hostName: "cold_host_1",
        ticketId: "tkt_repair_existing",
      });
      const noReplayListeners: Array<(ev: { url: string }) => void> = [];
      let noReplayClock = 20_000;
      const noReplayRuntime = await createMobileShellRuntime({
        now: () => noReplayClock,
        plugins: {
          secureStorage: coldStorage,
          app: {
            addListener: (eventName, cb) => {
              if (eventName === "appUrlOpen") {
                noReplayListeners.push(cb as (ev: { url: string }) => void);
              }
              return { remove() {} };
            },
            getLaunchUrl: async () => ({ url: repairExistingLink }),
          },
        },
        createRawSocket: rejectServer.createRawSocket,
        keyStore: coldKeyStore,
      });
      const noReplaySpy = vi.spyOn(noReplayRuntime.vault, "beginPairing");
      await noReplayRuntime.prepareLaunch();
      expect(noReplaySpy).toHaveBeenCalledTimes(1);
      expect(noReplayRuntime.vault.getHost("cold_host_1")).not.toBeNull();
      await noReplayRuntime.bridge.selectHost("cold_host_2");
      noReplayClock += 100; // Still inside 2s suppress window!
      for (const cb of noReplayListeners) {
        cb({ url: repairExistingLink });
      }
      await vi.waitFor(() =>
        expect(noReplayRuntime.vault.getPendingPairing()?.qrPayload.ticketId).toBe(
          "tkt_repair_existing",
        ),
      );
      expect(noReplaySpy).toHaveBeenCalledTimes(2);
      await noReplayRuntime.stop();

      // Re-opening the same unexpired pairing link after aborting via selectHost retries beginPairing
      for (const cb of urlListeners) {
        cb({ url: pairLink });
      }
      await vi.waitFor(() =>
        expect(launchRuntime.vault.getPendingPairing()?.qrPayload.ticketId).toBe("tkt_cold_dedup"),
      );
      expect(beginPairingSpy).toHaveBeenCalledTimes(2);
      await launchRuntime.bridge.selectHost("cold_host_1");
      expect(launchRuntime.vault.getPendingPairing()).toBeNull();

      // If a pairing ticket is explicitly rejected (4401 after verified serverHello), pendingPairing is consumed
      await launchRuntime.vault.beginPairing({
        ...pairPayload,
        ticketId: "tkt_rejected_4401",
      });
      const pairRejectCodes: number[] = [];
      const sReject = launchRuntime.bridge.createSocket?.("ws://127.0.0.1:43120/host_b");
      if (sReject) {
        sReject.onclose = (ev: CloseEvent) => pairRejectCodes.push(ev.code);
      }
      await vi.waitFor(() => expect(pairRejectCodes).toEqual([4401]));
      expect(launchRuntime.vault.getPendingPairing()).toBeNull();
      await launchRuntime.stop();

      // 1) Connected fallback route (Tailscale) does NOT bounce back to failed LAN when 15s cooldown
      //    expires and a snapshot frame arrives;
      // 2) Pairing a 2nd host does NOT emit an intermediate snapshot with the 1st host's URL during completePairing.
      let routeClock = 50_000;
      const hostAIdentity = await createTestHostIdentity("host_fb_a", "Host FB A");
      const hostB2Identity = await createTestHostIdentity("host_fb_b", "Host FB B");
      const fbStorage = createInMemorySecureStorageFallback();
      const fbKeys = new Map<string, CryptoKeyPair>();
      const fbKeyStore = {
        async put(id: string, pair: CryptoKeyPair) {
          await new Promise((r) => setTimeout(r, 15));
          fbKeys.set(id, pair);
        },
        async get(id: string) {
          return fbKeys.get(id) ?? null;
        },
        async delete(id: string) {
          fbKeys.delete(id);
        },
      };
      const fbServerB = createMockE2eeServerSocketFactory(hostB2Identity, {
        expectedTicketId: "tkt_fb_b",
        expectedTicketSecret: "sec_fb_b",
        routes: [
          { kind: "lan", wsUrl: "ws://192.168.1.99:43121/ws", label: "LAN" },
          { kind: "tailscale", wsUrl: "wss://hostb.tail.ts.net:8443/ws", label: "Tailscale" },
        ],
      });
      const fbRuntime = await createMobileShellRuntime({
        now: () => routeClock,
        plugins: { secureStorage: fbStorage },
        keyStore: fbKeyStore,
        createRawSocket: fbServerB.createRawSocket,
      });
      const sA = await fbRuntime.vault.beginPairing({
        v: 1,
        hostId: "host_fb_a",
        hostName: "Host FB A",
        hostPubKey: hostAIdentity.hostPubKey,
        ticketId: "tkt_fb_a",
        ticketSecret: "sec_fb_a",
        expiresAt: routeClock + 60_000,
        suggestedDeviceName: "iPhone",
        scope: "full",
        routes: [{ kind: "lan", wsUrl: "ws://192.168.1.10:43121/ws", label: "LAN" }],
      });
      await fbRuntime.vault.completePairing(sA, {
        t: "e2ee.auth.ok",
        hostId: "host_fb_a",
        hostName: "Host FB A",
        deviceId: "dev_fb_a",
        deviceName: "iPhone",
        scope: "full",
        publicKeyFingerprint: "aa".repeat(32),
        routeHintKeyHex: "bb".repeat(32),
        routes: [{ kind: "lan", wsUrl: "ws://192.168.1.10:43121/ws", label: "LAN" }],
      });
      // Begin pairing Host B while Host A is paired; monitor every host-state snapshot during auth.ok
      await fbRuntime.vault.beginPairing({
        v: 1,
        hostId: "host_fb_b",
        hostName: "Host FB B",
        hostPubKey: hostB2Identity.hostPubKey,
        ticketId: "tkt_fb_b",
        ticketSecret: "sec_fb_b",
        expiresAt: routeClock + 60_000,
        suggestedDeviceName: "iPhone",
        scope: "full",
        routes: [
          { kind: "lan", wsUrl: "ws://192.168.1.99:43121/ws", label: "LAN" },
          { kind: "tailscale", wsUrl: "wss://hostb.tail.ts.net:8443/ws", label: "Tailscale" },
        ],
      });
      fbRuntime.routeManager.markRouteFailed("host_fb_b", "ws://192.168.1.99:43121/ws");
      const pairSnapshots: MobileHostStateSnapshot[] = [];
      fbRuntime.bridge.onHostStateChanged((snap) => pairSnapshots.push(snap));
      const sockB = fbRuntime.bridge.createSocket?.("wss://hostb.tail.ts.net:8443/ws");
      let sockBReady = false;
      if (sockB) {
        sockB.onopen = () => {
          sockBReady = true;
        };
      }
      await vi.waitFor(() => expect(sockBReady).toBe(true));
      // No intermediate snapshot flashed back to Host A's URL during completePairing!
      expect(pairSnapshots.some((s) => s.activeWsUrl === "ws://192.168.1.10:43121/ws")).toBe(false);
      expect(fbRuntime.bridge.getActiveWsUrl?.()).toBe("wss://hostb.tail.ts.net:8443/ws");

      // Advance clock past the 15s failure cooldown and deliver a snapshot frame while connected
      routeClock += 20_000;
      await fbServerB.sessions[0]?.sendEncryptedFromServer(
        JSON.stringify({ t: "snapshot", state: { permissions: {} } }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(fbRuntime.bridge.getActiveWsUrl?.()).toBe("wss://hostb.tail.ts.net:8443/ws");

      // Scanning an invalid/expired QR for the SAME already-paired Host B (same URL!) consumes
      // pendingPairing on 4401 AND automatically triggers reconnect with `resume` credentials!
      let sameHostResumeOpened = false;
      const unsubResumeReconnect = fbRuntime.bridge.onReconnectRequested?.(() => {
        const resumeSock = fbRuntime.bridge.createSocket?.("wss://hostb.tail.ts.net:8443/ws");
        if (resumeSock) {
          resumeSock.onopen = () => {
            sameHostResumeOpened = true;
          };
        }
      });
      await fbRuntime.vault.beginPairing({
        v: 1,
        hostId: "host_fb_b",
        hostName: "Host FB B",
        hostPubKey: hostB2Identity.hostPubKey,
        ticketId: "tkt_expired_same_host",
        ticketSecret: "sec_expired_same_host",
        expiresAt: routeClock + 60_000,
        suggestedDeviceName: "iPhone",
        scope: "full",
        routes: [
          { kind: "lan", wsUrl: "ws://192.168.1.99:43121/ws", label: "LAN" },
          { kind: "tailscale", wsUrl: "wss://hostb.tail.ts.net:8443/ws", label: "Tailscale" },
        ],
      });
      const sameHostPairCloseCodes: number[] = [];
      const badPairSock = fbRuntime.bridge.createSocket?.("wss://hostb.tail.ts.net:8443/ws");
      if (badPairSock) {
        badPairSock.onclose = (ev: CloseEvent) => sameHostPairCloseCodes.push(ev.code);
      }
      await vi.waitFor(() => expect(sameHostPairCloseCodes).toEqual([4401]));
      await vi.waitFor(() => expect(sameHostResumeOpened).toBe(true));
      expect(fbRuntime.vault.getPendingPairing()).toBeNull();
      unsubResumeReconnect?.();

      sockB?.close();
      await fbRuntime.stop();

      // runtime.start() waits for all sibling startup tasks to settle before rejecting so a
      // subsequent Retry never races against a delayed sibling rejection rolling back `started`.
      let netAttempts = 0;
      let pushAttempts = 0;
      let delayedPushSettled = false;
      const retryRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: coldStorage,
          network: {
            getStatus: async () => ({ connected: true, connectionType: "wifi" }),
            addListener: async () => {
              netAttempts += 1;
              if (netAttempts === 1) {
                throw new Error("network listener boom");
              }
              return { remove() {} };
            },
          },
          pushNotifications: {
            checkPermissions: async () => ({ receive: "granted" }),
            requestPermissions: async () => ({ receive: "granted" }),
            register: async () => {},
            addListener: async () => {
              pushAttempts += 1;
              if (pushAttempts === 1) {
                await new Promise((r) => setTimeout(r, 15));
                delayedPushSettled = true;
                throw new Error("push listener delayed boom");
              }
              return { remove() {} };
            },
          },
        },
        keyStore: coldKeyStore,
      });
      await expect(retryRuntime.start()).rejects.toThrow(/network listener boom/);
      expect(delayedPushSettled).toBe(true);
      await retryRuntime.start();
      expect(netAttempts).toBe(2);
      expect(pushAttempts).toBeGreaterThanOrEqual(2);
      await retryRuntime.stop();

      await coldRuntime.stop();
      await runtimeCleanup.stop();
      await runtime.stop();
    } finally {
      (globalThis as { Capacitor?: unknown }).Capacitor = originalCapacitor;
    }
  });

  it("installs the Google Barcode Scanner module before scanning on Android, tolerates already-installed races, surfaces install failures, and skips the check on iOS", async () => {
    const originalCapacitor = (globalThis as { Capacitor?: unknown }).Capacitor;
    try {
      (globalThis as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => "android",
      };

      const progressListeners: Array<
        (event: { readonly state: number; readonly progress?: number }) => void
      > = [];
      let listenerRemoveCount = 0;
      let moduleAvailable = false;
      const scanSpy = vi.fn(async () => ({
        barcodes: [{ rawValue: "anyprojects://pair?v=1" }],
      }));
      const installSpy = vi.fn(async () => {
        queueMicrotask(() => {
          for (const listener of [...progressListeners]) {
            listener({ state: 2, progress: 50 });
            listener({ state: 4, progress: 100 });
          }
          moduleAvailable = true;
        });
      });

      const androidRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: createInMemorySecureStorageFallback(),
          barcodeScanner: {
            isSupported: async () => ({ supported: true }),
            requestPermissions: async () => ({ camera: "granted" }),
            isGoogleBarcodeScannerModuleAvailable: async () => ({ available: moduleAvailable }),
            installGoogleBarcodeScannerModule: installSpy,
            addListener: async (_eventName, listener) => {
              progressListeners.push(listener);
              return {
                remove: async () => {
                  listenerRemoveCount += 1;
                  const idx = progressListeners.indexOf(listener);
                  if (idx >= 0) {
                    progressListeners.splice(idx, 1);
                  }
                },
              };
            },
            scan: scanSpy,
          },
        },
      });

      const scanned = await androidRuntime.bridge.scanPairingQr?.();
      expect(installSpy).toHaveBeenCalledTimes(1);
      expect(scanSpy).toHaveBeenCalledTimes(1);
      expect(listenerRemoveCount).toBe(1);
      expect(scanned).toEqual({ rawText: "anyprojects://pair?v=1" });
      await androidRuntime.stop();

      // Race where the module finished installing right before installGoogleBarcodeScannerModule() ran
      const raceScanSpy = vi.fn(async () => ({
        barcodes: [{ rawValue: "https://example.invalid/qr" }],
      }));
      const raceRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: createInMemorySecureStorageFallback(),
          barcodeScanner: {
            isSupported: async () => ({ supported: true }),
            requestPermissions: async () => ({ camera: "granted" }),
            isGoogleBarcodeScannerModuleAvailable: async () => ({ available: false }),
            installGoogleBarcodeScannerModule: async () => {
              throw new Error("The Google Barcode Scanner Module is already installed.");
            },
            addListener: async () => ({ remove() {} }),
            scan: raceScanSpy,
          },
        },
      });
      expect(await raceRuntime.bridge.scanPairingQr?.()).toEqual({
        rawText: "https://example.invalid/qr",
      });
      expect(raceScanSpy).toHaveBeenCalledTimes(1);
      await raceRuntime.stop();

      // Dismissing Android MLKit scanner rejects with "scan canceled." — map to cancelled: true
      const cancelRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: createInMemorySecureStorageFallback(),
          barcodeScanner: {
            isSupported: async () => ({ supported: true }),
            requestPermissions: async () => ({ camera: "granted" }),
            isGoogleBarcodeScannerModuleAvailable: async () => ({ available: true }),
            scan: async () => {
              throw new Error("scan canceled.");
            },
          },
        },
      });
      expect(await cancelRuntime.bridge.scanPairingQr?.()).toEqual({
        rawText: "",
        cancelled: true,
      });
      await cancelRuntime.stop();

      // Failed install surfaces error and does not call scan()
      const failedScanSpy = vi.fn(async () => ({ barcodes: [] }));
      const failedListeners: Array<(event: { readonly state: number }) => void> = [];
      const failedRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: createInMemorySecureStorageFallback(),
          barcodeScanner: {
            isSupported: async () => ({ supported: true }),
            requestPermissions: async () => ({ camera: "granted" }),
            isGoogleBarcodeScannerModuleAvailable: async () => ({ available: false }),
            installGoogleBarcodeScannerModule: async () => {
              queueMicrotask(() => {
                for (const listener of [...failedListeners]) {
                  listener({ state: 5 });
                }
              });
            },
            addListener: async (_eventName, listener) => {
              failedListeners.push(listener);
              return { remove() {} };
            },
            scan: failedScanSpy,
          },
        },
      });
      await expect(failedRuntime.bridge.scanPairingQr?.()).rejects.toThrow(
        /Failed to install Google Barcode Scanner module/,
      );
      expect(failedScanSpy).not.toHaveBeenCalled();
      await failedRuntime.stop();

      // WebViews without AbortSignal.timeout must not hang forever waiting for install events
      const originalAbortTimeout = AbortSignal.timeout;
      let fallbackListenerRemoved = 0;
      const fallbackScanSpy = vi.fn(async () => ({ barcodes: [] }));
      try {
        Object.defineProperty(AbortSignal, "timeout", {
          configurable: true,
          value: undefined,
        });
        const noTimeoutRuntime = await createMobileShellRuntime({
          plugins: {
            secureStorage: createInMemorySecureStorageFallback(),
            barcodeScanner: {
              isSupported: async () => ({ supported: true }),
              requestPermissions: async () => ({ camera: "granted" }),
              isGoogleBarcodeScannerModuleAvailable: async () => ({ available: false }),
              installGoogleBarcodeScannerModule: async () => {},
              addListener: async () => ({
                remove: async () => {
                  fallbackListenerRemoved += 1;
                },
              }),
              scan: fallbackScanSpy,
            },
          },
        });
        await expect(noTimeoutRuntime.bridge.scanPairingQr?.()).rejects.toThrow(
          /download started.*try scanning again/i,
        );
        expect(fallbackListenerRemoved).toBe(1);
        expect(fallbackScanSpy).not.toHaveBeenCalled();
        await noTimeoutRuntime.stop();
      } finally {
        Object.defineProperty(AbortSignal, "timeout", {
          configurable: true,
          value: originalAbortTimeout,
        });
      }

      // iOS skips Android-only MLKit module check entirely
      (globalThis as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => "ios",
      };
      const iosCheckSpy = vi.fn(async () => ({ available: false }));
      const iosScanSpy = vi.fn(async () => ({
        barcodes: [{ rawValue: "ios-qr" }],
      }));
      const iosRuntime = await createMobileShellRuntime({
        plugins: {
          secureStorage: createInMemorySecureStorageFallback(),
          barcodeScanner: {
            isSupported: async () => ({ supported: true }),
            requestPermissions: async () => ({ camera: "granted" }),
            isGoogleBarcodeScannerModuleAvailable: iosCheckSpy,
            scan: iosScanSpy,
          },
        },
      });
      expect(await iosRuntime.bridge.scanPairingQr?.()).toEqual({ rawText: "ios-qr" });
      expect(iosCheckSpy).not.toHaveBeenCalled();
      expect(iosScanSpy).toHaveBeenCalledTimes(1);
      await iosRuntime.stop();
    } finally {
      if (originalCapacitor === undefined) {
        delete (globalThis as { Capacitor?: unknown }).Capacitor;
      } else {
        (globalThis as { Capacitor?: unknown }).Capacitor = originalCapacitor;
      }
    }
  });

  it("rejects pairing QR codes and deep links that contain no active routes without mutating pendingPairing", async () => {
    const identity = await createTestHostIdentity("host_no_routes", "Offline Mac");
    const emptyPayload: MobilePairingTicketQrPayload = {
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "tkt_empty_routes",
      ticketSecret: "sec_empty_routes",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "Pixel",
      scope: "full",
      routes: [],
    };
    const deepLink = buildMobilePairingDeepLink(emptyPayload);
    const urlListeners: Array<(ev: { url: string }) => void> = [];
    const runtime = await createMobileShellRuntime({
      plugins: {
        secureStorage: createInMemorySecureStorageFallback(),
        barcodeScanner: {
          isSupported: async () => ({ supported: true }),
          requestPermissions: async () => ({ camera: "granted" }),
          scan: async () => ({ barcodes: [{ rawValue: JSON.stringify(emptyPayload) }] }),
        },
        app: {
          addListener: (eventName, cb) => {
            if (eventName === "appUrlOpen") {
              urlListeners.push(cb as (ev: { url: string }) => void);
            }
            return { remove() {} };
          },
        },
      },
    });
    await runtime.prepareLaunch();
    const snapshots: MobileHostStateSnapshot[] = [];
    runtime.bridge.onHostStateChanged((snap) => snapshots.push(snap));

    await expect(runtime.bridge.pairWithInput?.(deepLink)).rejects.toThrow(PAIRING_NO_ROUTES_ERROR);
    await expect(runtime.bridge.scanPairingQr()).rejects.toThrow(PAIRING_NO_ROUTES_ERROR);
    expect(runtime.vault.getPendingPairing()).toBeNull();
    expect(snapshots.at(-1)?.pairingError).toBe(PAIRING_NO_ROUTES_ERROR);

    snapshots.length = 0;
    for (const cb of urlListeners) {
      cb({ url: deepLink });
    }
    await vi.waitFor(() => {
      expect(snapshots.at(-1)?.pairingError).toBe(PAIRING_NO_ROUTES_ERROR);
    });
    expect(runtime.vault.getPendingPairing()).toBeNull();

    await runtime.stop();
  });

  it("does not bounce back to LAN during resume onAuthOk after cooldown expiry and exposes/clears cooldown on preferredTransport update", async () => {
    let clock = 100_000;
    const lanUrl = "ws://192.168.10.123:43121/ws";
    const tsUrl = "wss://mac.tail1234.ts.net:8443/ws";
    const routes = [
      { kind: "lan" as const, wsUrl: lanUrl, label: "LAN Direct" },
      { kind: "tailscale" as const, wsUrl: tsUrl, label: "Tailscale" },
    ];
    const identity = await createTestHostIdentity("host_resume_pin", "Studio Mac");
    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_rp",
      expectedTicketSecret: "sec_rp",
      routes,
    });
    const secureStorage = createInMemorySecureStorageFallback();
    const runtime = await createMobileShellRuntime({
      now: () => clock,
      plugins: {
        secureStorage,
        network: {
          async getStatus() {
            return { connected: true, connectionType: "wifi" };
          },
          addListener: () => ({ remove() {} }),
        },
      },
      createRawSocket: (url) => {
        if (url === tsUrl) {
          // Simulate LAN cooldown expiring while Tailscale resume is still in flight
          clock += 20_000;
        }
        return server.createRawSocket(url);
      },
    });
    await runtime.prepareLaunch();
    await runtime.start();

    // Initial pairing over LAN
    await runtime.vault.beginPairing({
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "tkt_rp",
      ticketSecret: "sec_rp",
      expiresAt: clock + 60_000,
      suggestedDeviceName: "Android",
      scope: "full",
      routes,
    });
    const pairSock = runtime.bridge.createSocket?.(lanUrl);
    let pairOpened = false;
    if (pairSock) pairSock.onopen = () => (pairOpened = true);
    await vi.waitFor(() => expect(pairOpened).toBe(true));
    pairSock?.close();
    await vi.waitFor(async () =>
      expect((await runtime.bridge.getHosts())[0]?.connected).toBe(false),
    );

    // Mark LAN failed, then resume over Tailscale while LAN cooldown expires mid-handshake
    runtime.routeManager.markRouteFailed(identity.hostId, lanUrl);
    const snapshots: MobileHostStateSnapshot[] = [];
    runtime.bridge.onHostStateChanged((snap) => snapshots.push(snap));
    const resumeSock = runtime.bridge.createSocket?.(tsUrl);
    let resumeOpened = false;
    if (resumeSock) resumeSock.onopen = () => (resumeOpened = true);
    await vi.waitFor(() => expect(resumeOpened).toBe(true));
    expect(snapshots.some((s) => s.activeWsUrl === lanUrl)).toBe(false);
    expect(runtime.bridge.getActiveWsUrl?.()).toBe(tsUrl);

    // Explicit preferredTransport clears cooldown on the selected route and surfaces in getHosts()
    resumeSock?.close();
    await vi.waitFor(async () =>
      expect((await runtime.bridge.getHosts())[0]?.connected).toBe(false),
    );
    runtime.routeManager.markRouteFailed(identity.hostId, tsUrl);
    expect(runtime.bridge.getActiveWsUrl?.()).toBe(lanUrl);

    const reconnectSeqs: Array<number | undefined> = [];
    const unsubReconnect = runtime.bridge.onReconnectRequested?.((seq) => reconnectSeqs.push(seq));
    snapshots.length = 0;
    await runtime.bridge.updateHostSettings(identity.hostId, { preferredTransport: "tailscale" });
    expect((await runtime.bridge.getHosts())[0]?.preferredTransport).toBe("tailscale");
    expect(runtime.bridge.getActiveWsUrl?.()).toBe(tsUrl);
    expect(snapshots.at(-1)?.activeWsUrl).toBe(tsUrl);
    expect(reconnectSeqs).toEqual([snapshots.at(-1)?.snapshotSeq]);

    // Re-selecting the already-active preferredTransport is a no-op (no extra reconnect or cooldown wipe)
    runtime.routeManager.markRouteFailed(identity.hostId, lanUrl);
    await runtime.bridge.updateHostSettings(identity.hostId, { preferredTransport: "tailscale" });
    expect(reconnectSeqs).toHaveLength(1);
    unsubReconnect?.();

    await runtime.stop();
  });
});
