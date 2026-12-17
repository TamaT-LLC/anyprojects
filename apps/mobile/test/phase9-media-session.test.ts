import { createHash } from "node:crypto";
import {
  buildMobilePairingDeepLink,
  type ClientFrame,
  type MediaArtifact,
  type MobilePairingTicketQrPayload,
  type ServerFrame,
} from "@anyprojects/contracts";
import {
  createMediaSessionManager,
  registerMediaSessionLifecycle,
} from "@anyprojects/web/media-session.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryDeviceKeyStore } from "../src/host-vault.js";
import { createMobileShellRuntime } from "../src/main.js";
import { createInMemorySecureStorageFallback } from "../src/native-plugins.js";
import {
  createMockE2eeServerSocketFactory,
  createTestHostIdentity,
} from "./server-crypto-helper.js";

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeWebmArtifact(overrides: Partial<MediaArtifact> = {}): MediaArtifact {
  return {
    id: "art-webm-1",
    projectId: "proj-1",
    repoId: "repo-1",
    threadId: "th-1",
    source: { kind: "turn", turnId: "turn-1" },
    kind: "video",
    relativePath: "test-results/failure.webm",
    label: "Failure Video",
    mimeType: "video/webm",
    byteLength: 16,
    sha256: "a".repeat(64),
    trustLevel: "trusted",
    availability: "available",
    createdAt: 1_000,
    ...overrides,
  };
}

describe("Phase 9 Mobile Companion Media Session", () => {
  const originalCapacitor = (globalThis as { Capacitor?: unknown }).Capacitor;
  const originalNavigator = (globalThis as { navigator?: unknown }).navigator;

  afterEach(() => {
    delete (globalThis as { __ANYPROJECTS_MOBILE__?: unknown }).__ANYPROJECTS_MOBILE__;
    if (originalCapacitor === undefined) {
      delete (globalThis as { Capacitor?: unknown }).Capacitor;
    } else {
      (globalThis as { Capacitor?: unknown }).Capacitor = originalCapacitor;
    }
    if (originalNavigator === undefined) {
      delete (globalThis as { navigator?: unknown }).navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", {
        value: originalNavigator,
        configurable: true,
      });
    }
    vi.restoreAllMocks();
  });

  it("detects iOS platform/WKWebView to pass preferMp4: true for video/webm and omits it on Android", async () => {
    const videoBytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]);
    const videoSha = sha256Hex(videoBytes);
    const receivedFrames: ClientFrame[] = [];

    const identity = await createTestHostIdentity("host_ios_1", "Mac iOS Test");
    const qrPayload: MobilePairingTicketQrPayload = {
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "tkt_ios_1",
      ticketSecret: "sec_ios_1",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone 16",
      scope: "supervisor",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.tailnet.ts.net/ws", label: "Tailscale" }],
    };

    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_ios_1",
      expectedTicketSecret: "sec_ios_1",
      routes: qrPayload.routes,
      onAppMessage: async (plaintext, serverSend) => {
        const frame = JSON.parse(plaintext) as ClientFrame;
        receivedFrames.push(frame);
        if (frame.t === "media.open") {
          const opened: ServerFrame = {
            t: "mediaOpened",
            requestId: frame.requestId,
            transferId: "tr-ios-1",
            mimeType: frame.preferMp4 ? "video/mp4" : "video/webm",
            totalBytes: videoBytes.byteLength,
            sha256: videoSha,
            ...(frame.preferMp4 ? { transcodeStatus: "transcoded" } : {}),
          };
          await serverSend(JSON.stringify(opened));
        } else if (frame.t === "media.readChunk") {
          const slice = videoBytes.subarray(frame.offset, frame.offset + frame.length);
          const chunk: ServerFrame = {
            t: "mediaChunk",
            requestId: frame.requestId,
            transferId: frame.transferId,
            offset: frame.offset,
            dataBase64Url: Buffer.from(slice).toString("base64url"),
            eof: true,
          };
          await serverSend(JSON.stringify(chunk));
        }
      },
    });

    // 1. iOS WKWebView platform -> preferMp4: true
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      getPlatform: () => "ios",
      isNativePlatform: () => true,
    };

    const iosRuntime = await createMobileShellRuntime({
      keyStore: createInMemoryDeviceKeyStore(),
      createRawSocket: server.createRawSocket,
      createMediaObjectUrl: () => "blob:ios-mp4-1",
      revokeMediaObjectUrl: vi.fn(),
      plugins: {
        secureStorage: createInMemorySecureStorageFallback(),
        barcodeScanner: {
          scan: async () => ({
            barcodes: [{ rawValue: buildMobilePairingDeepLink(qrPayload) }],
          }),
        },
      },
    });
    await iosRuntime.start();
    expect(iosRuntime.preferMp4).toBe(true);

    await iosRuntime.bridge.scanPairingQr();
    const ws = iosRuntime.bridge.createSocket?.("ws://127.0.0.1:43120/ws");
    if (!ws) throw new Error("Expected mobile socket");
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onclose = (ev) => reject(new Error(`ws closed early: ${ev.code} ${ev.reason}`));
    });

    const outcome = await iosRuntime.mediaSession.loadArtifact(
      makeWebmArtifact({ sha256: videoSha, byteLength: videoBytes.byteLength }),
      { userInitiated: true },
    );
    expect(outcome).toEqual({
      status: "ready",
      url: "blob:ios-mp4-1",
      mimeType: "video/mp4",
      transcoded: true,
    });
    const openFrame = receivedFrames.find((f) => f.t === "media.open");
    expect(openFrame).toMatchObject({ t: "media.open", artifactId: "art-webm-1", preferMp4: true });

    ws.close();
    await iosRuntime.stop();

    // 2. Android platform -> preferMp4: false
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      getPlatform: () => "android",
      isNativePlatform: () => true,
    };
    const androidRuntime = await createMobileShellRuntime({
      plugins: {
        secureStorage: createInMemorySecureStorageFallback(),
      },
    });
    expect(androidRuntime.preferMp4).toBe(false);
    await androidRuntime.stop();
  });

  it("calls mediaSession.disposeAll() on host switch, e2ee.revoked, and Capacitor appStateChange (!isActive)", async () => {
    const identity1 = await createTestHostIdentity("host_disp_1", "Mac One");
    const identity2 = await createTestHostIdentity("host_disp_2", "Mac Two");
    const qr1: MobilePairingTicketQrPayload = {
      v: 1,
      hostId: identity1.hostId,
      hostName: identity1.hostName,
      hostPubKey: identity1.hostPubKey,
      ticketId: "tkt_d_1",
      ticketSecret: "sec_d_1",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "supervisor",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac1.tailnet.ts.net/ws", label: "Tailscale" }],
    };
    const qr2: MobilePairingTicketQrPayload = {
      ...qr1,
      hostId: identity2.hostId,
      hostName: identity2.hostName,
      hostPubKey: identity2.hostPubKey,
      ticketId: "tkt_d_2",
      ticketSecret: "sec_d_2",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac2.tailnet.ts.net/ws", label: "Tailscale" }],
    };

    const server1 = createMockE2eeServerSocketFactory(identity1, {
      expectedTicketId: "tkt_d_1",
      expectedTicketSecret: "sec_d_1",
      routes: qr1.routes,
    });
    const server2 = createMockE2eeServerSocketFactory(identity2, {
      expectedTicketId: "tkt_d_2",
      expectedTicketSecret: "sec_d_2",
      routes: qr2.routes,
    });

    const appStateListeners: Array<(state: { readonly isActive: boolean }) => void> = [];
    const customMediaDisposeSpy = vi.fn();
    const customMediaSession = {
      ...createMediaSessionManager({
        getDeliveryMode: () => "e2ee_chunk",
        requestMediaTicket: vi.fn(),
        openMediaTransfer: vi.fn(),
        readMediaChunk: vi.fn(),
        closeMediaTransfer: vi.fn(),
      }),
      disposeAll: customMediaDisposeSpy,
    };

    // Also verify a registered web MediaSessionManager is disposed in lockstep
    const revokedUrls: string[] = [];
    const clearedViews: string[] = [];
    let blobSeq = 0;
    const imgBytes = new Uint8Array([1, 2, 3, 4]);
    const imgSha = sha256Hex(imgBytes);
    const webSession = createMediaSessionManager({
      getDeliveryMode: () => "e2ee_chunk",
      requestMediaTicket: vi.fn(),
      openMediaTransfer: async () => ({
        transferId: "tr-w-1",
        mimeType: "image/png",
        totalBytes: imgBytes.byteLength,
        sha256: imgSha,
      }),
      readMediaChunk: async (transferId, offset) => ({
        transferId,
        offset,
        dataBase64Url: Buffer.from(imgBytes).toString("base64url"),
        eof: true,
      }),
      closeMediaTransfer: vi.fn(),
      createObjectUrl: () => `blob:web-${++blobSeq}`,
      revokeObjectUrl: (url) => revokedUrls.push(url),
    });
    webSession.registerMountedView(() => clearedViews.push("cleared"));
    const unregisterWeb = registerMediaSessionLifecycle(webSession);

    const loadWebBlob = async () => {
      const res = await webSession.loadArtifact(
        makeWebmArtifact({
          id: "art-img-mob",
          kind: "image",
          mimeType: "image/png",
          byteLength: imgBytes.byteLength,
          sha256: imgSha,
        }),
      );
      expect(res.status).toBe("ready");
    };

    let scanNextQr: MobilePairingTicketQrPayload = qr1;
    const runtime = await createMobileShellRuntime({
      mediaSession: customMediaSession,
      createRawSocket: (url) =>
        url.includes("mac2") ? server2.createRawSocket(url) : server1.createRawSocket(url),
      plugins: {
        secureStorage: createInMemorySecureStorageFallback(),
        barcodeScanner: {
          scan: async () => ({
            barcodes: [{ rawValue: buildMobilePairingDeepLink(scanNextQr) }],
          }),
        },
        app: {
          getState: async () => ({ isActive: true }),
          addListener: (eventName, listener) => {
            if (eventName === "appStateChange") {
              appStateListeners.push(listener as (state: { readonly isActive: boolean }) => void);
            }
            return { remove() {} };
          },
        },
      },
    });
    await runtime.start();

    try {
      // Pair host 1 and connect
      await runtime.bridge.scanPairingQr();
      const ws1 = runtime.bridge.createSocket?.("ws://127.0.0.1:43120/ws");
      if (!ws1) throw new Error("Expected ws1");
      await new Promise<void>((resolve) => {
        ws1.onopen = () => resolve();
      });

      // Pair host 2
      scanNextQr = qr2;
      await runtime.bridge.scanPairingQr();
      const ws2 = runtime.bridge.createSocket?.("ws://127.0.0.1:43120/ws");
      if (!ws2) throw new Error("Expected ws2");
      await new Promise<void>((resolve) => {
        ws2.onopen = () => resolve();
      });

      // 1. Trigger Capacitor appStateChange({ isActive: false }) -> must call disposeAll() & revoke Blob URLs
      clearedViews.length = 0;
      await loadWebBlob();
      const countBeforeBg = customMediaDisposeSpy.mock.calls.length;
      for (const listener of appStateListeners) {
        listener({ isActive: false });
      }
      expect(customMediaDisposeSpy.mock.calls.length).toBeGreaterThan(countBeforeBg);
      expect(revokedUrls).toContain("blob:web-1");
      expect(clearedViews).toHaveLength(1);

      // Bring back to foreground
      for (const listener of appStateListeners) {
        listener({ isActive: true });
      }

      // 2. Host switch -> must call disposeAll() & revoke Blob URLs
      await loadWebBlob();
      const countBeforeSwitch = customMediaDisposeSpy.mock.calls.length;
      await runtime.bridge.selectHost(identity1.hostId);
      expect(customMediaDisposeSpy.mock.calls.length).toBeGreaterThan(countBeforeSwitch);
      expect(revokedUrls).toContain("blob:web-2");

      // Reconnect ws1 on host 1
      const ws1Again = runtime.bridge.createSocket?.("ws://127.0.0.1:43120/ws");
      if (!ws1Again) throw new Error("Expected ws1Again");
      await new Promise<void>((resolve) => {
        ws1Again.onopen = () => resolve();
      });

      // 3. e2ee.revoked -> must call disposeAll() & revoke Blob URLs
      await loadWebBlob();
      const countBeforeRevoke = customMediaDisposeSpy.mock.calls.length;
      const latestSession1 = server1.sessions.at(-1);
      if (!latestSession1) throw new Error("Expected server1 session");
      await latestSession1.sendEncryptedFromServer(
        JSON.stringify({
          t: "e2ee.revoked",
          hostId: identity1.hostId,
          deviceId: "dev_test_01",
          reason: "Device revoked by user",
        }),
      );
      await vi.waitFor(() => {
        expect(customMediaDisposeSpy.mock.calls.length).toBeGreaterThan(countBeforeRevoke);
      });
      expect(revokedUrls).toContain("blob:web-3");
    } finally {
      unregisterWeb();
      await runtime.stop();
    }
  });
});
