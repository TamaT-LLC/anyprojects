import {
  buildMobilePairingDeepLink,
  type MobilePairingTicketQrPayload,
} from "@anyprojects/contracts";
import { getMobileBridge, isMobileShell } from "@anyprojects/web/mobile-bridge.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMobileShellRuntime } from "../src/main.js";
import { createInMemorySecureStorageFallback } from "../src/native-plugins.js";
import {
  createMockE2eeServerSocketFactory,
  createTestHostIdentity,
} from "./server-crypto-helper.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 35));
}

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

  it("wires __ANYPROJECTS_MOBILE__, scans pairing QR, handles CompanionRoutesUpdated, and purges on 4403", async () => {
    const identity = await createTestHostIdentity("host_rt_1", "Runtime Mac");
    const qrPayload: MobilePairingTicketQrPayload = {
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "tkt_rt_1",
      ticketSecret: "sec_rt_1",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone 16",
      scope: "supervisor",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.tailnet.ts.net/ws", label: "Tailscale" }],
    };

    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_rt_1",
      expectedTicketSecret: "sec_rt_1",
      routes: qrPayload.routes,
    });

    const hapticImpactSpy = vi.fn(async () => {});
    const hapticNotificationSpy = vi.fn(async () => {});
    const secureStorage = createInMemorySecureStorageFallback();

    // Stub global WebSocket constructor so installWebSocketShim wraps it
    (globalThis as { WebSocket?: unknown }).WebSocket = class StubWs {};

    const runtime = await createMobileShellRuntime({
      createRawSocket: server.createRawSocket,
      installWebSocketShim: true,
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
              barcodes: [{ rawValue: buildMobilePairingDeepLink(qrPayload) }],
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
    if (!bridge) {
      throw new Error("Expected mobile bridge");
    }

    // Haptics delegation
    await bridge.haptic("light");
    await bridge.haptic("success");
    expect(hapticImpactSpy).toHaveBeenCalledWith({ style: "LIGHT" });
    expect(hapticNotificationSpy).toHaveBeenCalledWith({ type: "SUCCESS" });

    // Scan QR code to start pairing
    const scanned = await bridge.scanPairingQr();
    expect(scanned?.rawText).toContain("anyprojects://pair?p=");
    expect(runtime.vault.getPendingPairing()?.qrPayload.hostId).toBe(identity.hostId);

    // Connect via shimmed WebSocket (what @anyprojects/web's WorkspaceWsClient invokes)
    const WsCtor = globalThis.WebSocket as unknown as new (
      url: string,
    ) => {
      onopen: (() => void) | null;
      onclose: ((ev: CloseEvent) => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      send: (d: string) => void;
      close: () => void;
    };
    const ws = new WsCtor("ws://127.0.0.1:43120/ws");
    const openedSpy = vi.fn();
    ws.onopen = openedSpy;

    await flushMicrotasks();
    expect(openedSpy).toHaveBeenCalledTimes(1);
    expect(server.connectedUrls).toEqual(["wss://mac.tailnet.ts.net/ws"]);
    expect(runtime.vault.getActiveHostId()).toBe(identity.hostId);

    const hosts = await bridge.getHosts();
    expect(hosts).toHaveLength(1);
    expect(hosts[0]?.connected).toBe(true);
    expect(hosts[0]?.activeTransport).toBe("tailscale");

    // Server pushes CompanionRoutesUpdated over encrypted E2EE channel
    await server.sessions[0]?.sendEncryptedFromServer(
      JSON.stringify({
        t: "system",
        event: {
          type: "CompanionRoutesUpdated",
          at: Date.now(),
          hostId: identity.hostId,
          routes: [
            { kind: "lan", wsUrl: "ws://192.168.1.25:39810/ws", label: "Home Wi-Fi" },
            ...qrPayload.routes,
          ],
        },
      }),
    );
    await flushMicrotasks();
    expect(runtime.routeManager.selectBestRouteForActiveTarget()?.wsUrl).toBe(
      "ws://192.168.1.25:39810/ws",
    );

    // Server revokes device with 4403 -> vault purges host credentials
    server.sessions[0]?.closeFromServer(4403, "revoked");
    await flushMicrotasks();
    expect(await bridge.getHosts()).toHaveLength(0);
    expect(await bridge.getActiveHostId()).toBeNull();

    await runtime.stop();
  });
});
