import {
  CHAT_SCOPE,
  type ClientFrame,
  type CompanionTransportStatus,
  type MobilePairingTicketQrPayload,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveDeepLinkTarget,
  resolveMobileNavTab,
  resolvePendingAuthGate,
  resolveRemoteScopeLanding,
  shouldAutoConnectMobileWs,
} from "../src/App.js";
import { buildMobileNavItems } from "../src/components/MobileBottomNav.js";
import {
  buildHostRouteEntries,
  buildPreferredTransportOptions,
  formatRouteE2eeBadge,
  resolvePushFilter,
  resolvePushPrivacyMode,
  resolveSelectedPreferredTransport,
  submitPairingInput,
} from "../src/components/MobileHostsSheet.js";
import {
  evaluateIssuedQrRouteState,
  evaluateMobilePairingReadiness,
  formatPairingExpiryText,
  resolveCompanionTransportDefaults,
} from "../src/components/RemoteAccessPanel.js";
import type { MobilePlatformBridge } from "../src/mobile-bridge.js";
import { renderQrSvg } from "../src/qr-svg.js";
import { createWorkspaceStore } from "../src/store.js";
import {
  loadMobileModelPreferences,
  loadPersistedUiSession,
  MOBILE_MODEL_PREFERENCES_KEY_PREFIX,
  saveMobileModelPreferences,
  savePersistedUiSession,
} from "../src/ui-session-storage.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: ClientFrame[] = [];
  closed = false;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientFrame);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  simulateMessage(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }

  simulateClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
}

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

function makeStubBridge(): MobilePlatformBridge {
  return {
    platform: "ios",
    getHosts: () => [],
    getActiveHostId: () => "host-1",
    getActiveRouteLabel: () => "LAN E2EE",
    selectHost: () => {},
    scanPairingQr: async () => null,
    removeHost: () => {},
    updateHostSettings: () => {},
    haptic: () => {},
    onDeepLink: () => () => {},
    onHostStateChanged: () => () => {},
    getPushSettings: () => ({
      enabled: true,
      permissions: true,
      taskCompleted: true,
      errors: true,
    }),
    updatePushSettings: () => {},
  };
}

function makeTicket(): MobilePairingTicketQrPayload {
  return {
    v: 1,
    hostId: "host-01",
    hostName: "Studio Mac",
    hostPubKey: "pub_key_base64url",
    ticketId: "ticket-01",
    ticketSecret: "secret-01",
    expiresAt: 1_800_000_000_000,
    suggestedDeviceName: "iPhone",
    scope: "full",
    routes: [{ kind: "lan", wsUrl: "ws://192.168.1.10:43120/ws", label: "LAN" }],
  };
}

describe("Phase 6 Mobile Companion Web UX", () => {
  it("submits a pasted pairing link once and clears the ticket after submission", async () => {
    const field = { value: "  anyprojects://pair?p=sample  ", disabled: false };
    const submit = vi.fn(async () => {
      expect(field.disabled).toBe(true);
      return true;
    });
    await Promise.all([submitPairingInput(field, submit), submitPairingInput(field, submit)]);
    expect(submit).toHaveBeenCalledExactlyOnceWith("anyprojects://pair?p=sample");
    expect(field).toEqual({ value: "", disabled: false });
    await submitPairingInput(field, submit);
    expect(submit).toHaveBeenCalledTimes(1);
  });
  it("keeps a rejected pairing link editable until a successful retry", async () => {
    const field = { value: "  anyprojects://pair?p=typo  ", disabled: false };
    await submitPairingInput(field, async () => false);
    expect(field).toEqual({ value: "  anyprojects://pair?p=typo  ", disabled: false });
    field.value = "anyprojects://pair?p=fixed";
    await submitPairingInput(field, async () => true);
    expect(field).toEqual({ value: "", disabled: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { __ANYPROJECTS_MOBILE__?: unknown }).__ANYPROJECTS_MOBILE__;
    delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
  });

  it("switchEndpoint clears pending streams & diff timers, resets backoff, and reconnectNow cancels backoff timer", () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    const scheduledRafs = new Map<number, FrameRequestCallback>();
    let rafId = 0;
    (
      globalThis as { requestAnimationFrame?: (cb: FrameRequestCallback) => number }
    ).requestAnimationFrame = (cb) => {
      rafId += 1;
      scheduledRafs.set(rafId, cb);
      return rafId;
    };
    (globalThis as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame = (id) => {
      scheduledRafs.delete(id);
    };

    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const client = createWorkspaceWsClient({
      store,
      url: "wss://mac.tail123.ts.net/ws",
      batchStreams: true,
      diffRequestTimeoutMs: 5_000,
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const first = sockets[0];
      expect(first?.url).toBe("wss://mac.tail123.ts.net/ws");
      first?.simulateOpen();

      // Seed streaming message and queue a coalesced rAF stream chunk on endpoint 1.
      first?.simulateMessage({
        t: "snapshot",
        epoch: "ep-1",
        seq: 1,
        state: {
          projectId: "proj-1",
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: { "th-1": ["msg-1"] },
          items: {
            "msg-1": {
              kind: "message",
              id: "msg-1",
              turnId: "turn-1",
              threadId: "th-1",
              role: "assistant",
              text: "hello",
              status: "streaming",
              createdAt: 100,
            },
          },
        },
      });
      first?.simulateMessage({ t: "stream", mid: "msg-1", off: 5, text: " stale-chunk" });
      expect(scheduledRafs.size).toBe(1);

      // Start a diff request so a timeout timer is active on endpoint 1.
      expect(client.requestDiff("th-1")).toBe(true);
      expect(store.state.diffLoading["th-1"]).toBe(true);

      // Same-host route switch preserves activeProjectId; host switch with resetSubscription replaces it before connect.
      const socketCountBeforeSwitch = sockets.length;
      client.switchEndpoint({ url: "ws://192.168.1.50:43120/ws" });
      expect(sockets.length).toBe(socketCountBeforeSwitch + 1);

      expect(first?.closed).toBe(true);
      // Pending rAF stream chunk must have been cancelled and cleared.
      expect(scheduledRafs.size).toBe(0);
      expect(store.state.items["msg-1"]).toMatchObject({ text: "hello" });
      expect(store.state.diffLoading["th-1"]).toBeUndefined();
      expect(client.wsUrl).toBe("ws://192.168.1.50:43120/ws");

      const second = sockets[1];
      expect(second?.url).toBe("ws://192.168.1.50:43120/ws");
      second?.simulateOpen();
      expect(second?.sent.find((f) => f.t === "subscribe")).toMatchObject({
        t: "subscribe",
        projectId: "proj-1",
      });
      expect(client.setClientPresence(true)).toBe(true);
      expect(second?.sent.at(-1)).toEqual({ t: "clientPresence", foreground: true });

      // Host switch sets resetSubscription: true so new connection subscribes to CHAT_SCOPE instead of old proj-1.
      client.switchEndpoint({ url: "wss://host-b.ts.net/ws", resetSubscription: true });
      const third = sockets[2];
      third?.simulateOpen();
      expect(third?.sent.find((f) => f.t === "subscribe")).toMatchObject({
        t: "subscribe",
        projectId: CHAT_SCOPE,
      });

      // Advancing past old diff timeout must not set a stale error.
      vi.advanceTimersByTime(6_000);
      expect(store.state.diffError["th-1"]).toBeNull();

      // Disconnect triggers backoff; reconnectNow cancels backoff timer and connects immediately.
      third?.simulateClose();
      expect(client.status()).toBe("reconnecting");
      expect(sockets).toHaveLength(3);

      client.reconnectNow();
      expect(sockets).toHaveLength(4);
      sockets[3]?.simulateOpen();
      expect(client.status()).toBe("connected");
    } finally {
      client.dispose();
    }
  });

  it("never auto-resends dropped commands on disconnect and tracks companion status + QR pairing tickets in memory", () => {
    const sockets: MockWebSocket[] = [];
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    try {
      const ws = sockets[0];
      // Disconnected sendPrompt returns NOT_CONNECTED and never queues for auto-resend.
      const dropped = client.sendPrompt({
        threadId: "th-1",
        projectId: "proj-1",
        text: "Do not auto-resend",
      });
      expect(dropped.sent).toBe(false);
      expect(store.state.lastError?.code).toBe("NOT_CONNECTED");

      ws?.simulateOpen();
      expect(ws?.sent.some((frame) => frame.t === "command")).toBe(false);

      // Issue mobile pairing ticket and receive mobile.pairingTicketIssued + CompanionTransportStatusUpdated.
      const issued = client.issueMobilePairingTicket({
        suggestedDeviceName: "iPhone",
        scope: "full",
      });
      expect(issued.sent).toBe(true);

      const ticket = makeTicket();
      ws?.simulateMessage({
        t: "mobile.pairingTicketIssued",
        commandId: issued.commandId,
        qrPayload: ticket,
      });
      expect(store.state.issuedPairingTicket).toEqual(ticket);

      const companionStatus: CompanionTransportStatus = {
        hostId: "host-01",
        hostName: "Studio Mac",
        hostPublicKeyBase64Url: "pub",
        hostKeyFingerprint: "fp-123",
        lanEnabled: true,
        lanPort: 43120,
        mdnsActive: true,
        tailscaleEnabled: false,
        cloudflaredEnabled: true,
        cloudflaredMode: { kind: "quick" },
        cloudflaredRunning: true,
        cloudflaredPublicUrl: "https://demo.trycloudflare.com",
        sleepPolicy: "ac_only",
        caffeinateActive: true,
        activeRoutes: [{ kind: "lan", wsUrl: "ws://192.168.1.10:43120/ws", label: "LAN" }],
      };
      ws?.simulateMessage({
        t: "system",
        event: {
          type: "CompanionTransportStatusUpdated",
          at: 1000,
          status: companionStatus,
        },
      });
      expect(store.state.companionStatus?.caffeinateActive).toBe(true);
      expect(store.state.companionStatus?.activeRoutes).toHaveLength(1);

      // CompanionRoutesUpdated updates activeRoutes in place.
      ws?.simulateMessage({
        t: "system",
        event: {
          type: "CompanionRoutesUpdated",
          at: 1001,
          hostId: "host-01",
          routes: [
            { kind: "lan", wsUrl: "ws://192.168.1.10:43120/ws", label: "LAN" },
            { kind: "cloudflared", wsUrl: "wss://demo.trycloudflare.com/ws", label: "Cloudflare" },
          ],
        },
      });
      expect(store.state.companionStatus?.activeRoutes).toHaveLength(2);

      // Browser DeviceTokenIssued without matching consumedTicketId preserves active mobile QR ticket.
      ws?.simulateMessage({
        t: "system",
        event: {
          type: "DeviceTokenIssued",
          at: 1002,
          device: {
            id: "dev-browser-1",
            deviceName: "Safari",
            scope: "supervisor",
            tokenPrefix: "apd_brw",
            createdAt: 1002,
            expiresAt: null,
            lastUsedAt: null,
            revokedAt: null,
          },
        },
      });
      expect(store.state.issuedPairingTicket).toEqual(ticket);

      // Mobile pairing DeviceTokenIssued with matching consumedTicketId clears the one-time QR ticket.
      ws?.simulateMessage({
        t: "system",
        event: {
          type: "DeviceTokenIssued",
          at: 1003,
          consumedTicketId: ticket.ticketId,
          device: {
            id: "dev-1",
            deviceName: "iPhone",
            scope: "full",
            tokenPrefix: "e2ee_",
            authMethod: "e2ee_key",
            publicKeyFingerprint: "sha256:abcd",
            createdAt: 1003,
            expiresAt: null,
            lastUsedAt: null,
            revokedAt: null,
          },
        },
      });
      expect(store.state.issuedPairingTicket).toBeNull();
      expect(store.state.pairedDevices["dev-1"]?.authMethod).toBe("e2ee_key");

      // Snapshot with same epoch preserves a newly issued QR, whereas snapshot with a new epoch clears it.
      const ticket2 = makeTicket();
      ws?.simulateMessage({
        t: "snapshot",
        epoch: "epoch-local-1",
        seq: 1,
        state: {
          projectId: CHAT_SCOPE,
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: {},
          items: {},
        },
      });
      ws?.simulateMessage({
        t: "mobile.pairingTicketIssued",
        commandId: "cmd-qr-2",
        qrPayload: ticket2,
      });
      expect(store.state.issuedPairingTicket).toEqual(ticket2);
      ws?.simulateMessage({
        t: "snapshot",
        epoch: "epoch-local-1",
        seq: 1,
        state: {
          projectId: CHAT_SCOPE,
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: {},
          items: {},
        },
      });
      expect(store.state.issuedPairingTicket).toEqual(ticket2);
      ws?.simulateMessage({
        t: "snapshot",
        epoch: "epoch-local-2",
        seq: 1,
        state: {
          projectId: CHAT_SCOPE,
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: {},
          items: {},
        },
      });
      expect(store.state.issuedPairingTicket).toBeNull();

      // Host switch resets companion state and project state cleanly.
      store.resetForHostSwitch();
      expect(store.state.companionStatus).toBeNull();
      expect(store.state.pairedDevices).toEqual({});
      expect(store.state.epoch).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("enforces RAM-only draft protection in mobile shell while allowing sanitized per-host model prefs", () => {
    const sessionStorageMock = new MemoryStorage();
    const localStorageMock = new MemoryStorage();
    (globalThis as { __ANYPROJECTS_MOBILE__?: MobilePlatformBridge }).__ANYPROJECTS_MOBILE__ =
      makeStubBridge();

    savePersistedUiSession(
      {
        selectedProjectId: "proj-secret",
        draftsByThread: { "th-1": "sensitive prompt draft" },
        goalDraftsByProject: { "proj-1": { editing: true, heading: "Goal", body: "secret" } },
      },
      sessionStorageMock,
    );
    expect(sessionStorageMock.length).toBe(0);
    expect(loadPersistedUiSession(sessionStorageMock)).toEqual({});

    saveMobileModelPreferences(
      "host-1",
      {
        chatOptions: {
          [CHAT_SCOPE]: { engine: "claude", model: "claude-sonnet-4-5", effort: "high" },
        },
        recentModels: [{ engine: "claude", model: "claude-sonnet-4-5", effort: "high" }],
      },
      localStorageMock,
    );
    const storedKey = `${MOBILE_MODEL_PREFERENCES_KEY_PREFIX}host-1`;
    const raw = localStorageMock.getItem(storedKey);
    expect(raw).not.toBeNull();
    expect(raw).not.toContain("sensitive prompt draft");
    expect(loadMobileModelPreferences("host-1", localStorageMock)).toMatchObject({
      recentModels: [{ engine: "claude", model: "claude-sonnet-4-5", effort: "high" }],
    });
  });

  it("computes RemoteAccessPanel defaults, expiry text, and valid SVG QR for pairing payload", () => {
    const defaults = resolveCompanionTransportDefaults(null);
    expect(defaults.lanEnabled).toBe(false);
    expect(defaults.tailscaleEnabled).toBe(false);
    expect(defaults.cloudflaredEnabled).toBe(false);
    expect(defaults.sleepPolicy).toBe("ac_only");

    expect(formatPairingExpiryText(1_000 + 125_000, 1_000)).toBe("Expires in 2m 05s");
    expect(formatPairingExpiryText(1_000, 2_000)).toBe("Expired");

    const qr = renderQrSvg(JSON.stringify(makeTicket()));
    expect(qr.moduleCount).toBeGreaterThanOrEqual(21);
    expect(qr.pathD.length).toBeGreaterThan(20);
  });

  it("resolves MobileBottomNav tabs, route badges, scope-based landing, and deep links", () => {
    expect(buildMobileNavItems({ attentionCount: 3, showHostsTab: true }).map((i) => i.id)).toEqual(
      ["chat", "projects", "inbox", "work", "hosts"],
    );
    expect(
      buildMobileNavItems({ attentionCount: 0, showHostsTab: false, workDisabled: true }).find(
        (i) => i.id === "work",
      )?.disabled,
    ).toBe(true);

    expect(
      formatRouteE2eeBadge({
        activeTransport: "local_mdns",
        routeKind: "lan",
        activeRouteLabel: "LAN",
      }),
    ).toBe("LAN E2EE");
    expect(
      formatRouteE2eeBadge({
        activeTransport: "tailscale",
        routeKind: "tailscale",
        activeRouteLabel: "Tailscale",
      }),
    ).toBe("Tailscale E2EE");
    expect(
      formatRouteE2eeBadge({
        activeTransport: "cloudflare",
        routeKind: "cloudflared",
        activeRouteLabel: "Cloudflare",
      }),
    ).toBe("Cloudflare E2EE");

    expect(resolvePushPrivacyMode(null)).toBe("summary");
    expect(
      resolvePushPrivacyMode({
        enabled: true,
        permissions: true,
        taskCompleted: true,
        errors: true,
        privacyMode: "redacted",
      }),
    ).toBe("redacted");
    expect(resolvePushFilter(null).untrustedApproval).toBe(true);

    expect(
      resolveRemoteScopeLanding({
        authContext: { mode: "remote", scope: "supervisor", deviceId: "d1", deviceName: "Phone" },
        hasSavedProject: false,
      }),
    ).toBe("inbox");
    expect(
      resolveRemoteScopeLanding({
        authContext: { mode: "remote", scope: "full", deviceId: "d2", deviceName: "Phone" },
        hasSavedProject: false,
      }),
    ).toBe("chat");

    expect(
      resolveMobileNavTab({
        hostsOpen: false,
        leftOpen: false,
        rightOpen: true,
        rightTab: "thread",
      }),
    ).toBe("work");
    expect(
      resolveMobileNavTab({ hostsOpen: false, leftOpen: false, rightOpen: true, rightTab: "diff" }),
    ).toBe("work");
    expect(
      resolveMobileNavTab({
        hostsOpen: false,
        leftOpen: false,
        rightOpen: true,
        rightTab: "inspector",
      }),
    ).toBe("inbox");

    // Moved-chat / missing-thread deep link gracefully falls back to Inbox instead of erroring.
    expect(
      resolveDeepLinkTarget(
        {
          url: "anyprojects://open?threadId=moved-1&route=inbox",
          threadId: "moved-1",
          route: "inbox",
        },
        { projects: {}, threads: {} },
      ),
    ).toEqual({ kind: "tab", tab: "inspector" });

    // Loaded thread routes directly to its actual project (even if moved from old project).
    expect(
      resolveDeepLinkTarget(
        {
          url: "anyprojects://open?projectId=old-proj&threadId=th-9",
          projectId: "old-proj",
          threadId: "th-9",
        },
        { projects: { "new-proj": {} }, threads: { "th-9": { projectId: "new-proj" } } },
      ),
    ).toEqual({ kind: "thread", projectId: "new-proj", threadId: "th-9" });
  });

  it("rejects string qrPayload, skips stale store fallback on resetSubscription, and clears pairing ticket on reconnect after disconnect", () => {
    const sockets: MockWebSocket[] = [];
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const client = createWorkspaceWsClient({
      store,
      url: "wss://host-a.ts.net/ws",
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      autoConnect: true,
    });

    try {
      const s1 = sockets[0];
      s1?.simulateOpen();
      s1?.simulateMessage({
        t: "snapshot",
        epoch: "ep-a",
        seq: 12,
        state: {
          projectId: CHAT_SCOPE,
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: { "th-a": [] },
          items: {},
        },
      });
      store.selectThread("th-a");
      expect(store.state.selectedThreadId).toBe("th-a");

      // String qrPayload must be rejected by isServerFrame without crashing store
      s1?.simulateMessage({
        t: "mobile.pairingTicketIssued",
        commandId: "cmd-str",
        qrPayload: JSON.stringify({
          v: 1,
          hostId: "h1",
          hostName: "H1",
          hostPubKey: "pub",
          ticketId: "tkt1",
          ticketSecret: "sec1",
          expiresAt: Date.now() + 60_000,
          suggestedDeviceName: "iPhone",
          scope: "supervisor",
          routes: [],
        }),
      } as unknown as Parameters<MockWebSocket["simulateMessage"]>[0]);
      expect(store.state.issuedPairingTicket).toBeNull();

      // Valid object qrPayload populates ticket, survives same-connection snapshot, clears on reconnect
      s1?.simulateMessage({
        t: "mobile.pairingTicketIssued",
        commandId: "cmd-obj",
        qrPayload: {
          v: 1,
          hostId: "h1",
          hostName: "H1",
          hostPubKey: "pub",
          ticketId: "tkt2",
          ticketSecret: "sec2",
          expiresAt: Date.now() + 60_000,
          suggestedDeviceName: "iPhone",
          scope: "supervisor",
          routes: [{ kind: "lan", wsUrl: "ws://192.168.1.10:43121/ws", label: "LAN" }],
        },
      });
      expect(store.state.issuedPairingTicket?.ticketId).toBe("tkt2");

      // Reconnect after disconnect clears potentially stale QR ticket even on same epoch
      s1?.simulateClose();
      client.reconnectNow();
      const s2 = sockets[1];
      s2?.simulateOpen();
      expect(store.state.issuedPairingTicket).toBeNull();

      // switchEndpoint({ resetSubscription: true }) skips old store selectedThreadId / epoch / lastSeq
      client.switchEndpoint({ url: "wss://host-b.ts.net/ws", resetSubscription: true });
      const s3 = sockets[2];
      s3?.simulateOpen();
      const subFrame = s3?.sent.find((f) => f.t === "subscribe");
      expect(subFrame).toEqual({
        t: "subscribe",
        projectId: CHAT_SCOPE,
        liveThreads: [],
      });

      // Mobile auth gating: 0-host startup skips doomed autoConnect, and 4401/4403 never raise
      // the web RemotePairingGate on mobile (leaving MobileHostsSheet / Scan Pairing QR accessible).
      const emptyBridge = {
        getActiveWsUrl: () => null,
      } as unknown as MobilePlatformBridge;
      expect(shouldAutoConnectMobileWs(null, undefined)).toBe(true);
      expect(shouldAutoConnectMobileWs(emptyBridge, undefined)).toBe(false);
      expect(shouldAutoConnectMobileWs(emptyBridge, "wss://mac.ts.net:8443/ws")).toBe(true);

      s3?.simulateClose(4403);
      expect(client.authState()).toBe("remoteRevoked");
      expect(resolvePendingAuthGate(client.authState(), false)).toBe("remoteRevoked");

      // Pairing readiness & issued QR route state helpers
      const allOff = resolveCompanionTransportDefaults(null);
      expect(evaluateMobilePairingReadiness(allOff)).toMatchObject({
        ready: false,
        status: "no_transports",
        suggestEnableLan: true,
      });
      const tailscaleStartingStatus: CompanionTransportStatus = {
        hostId: "h1",
        hostName: "Mac",
        hostPublicKeyBase64Url: "pub",
        hostKeyFingerprint: "fp",
        lanEnabled: false,
        lanPort: null,
        lanError: "bind EADDRINUSE",
        mdnsActive: false,
        mdnsError: "dns-sd failed",
        tailscaleEnabled: true,
        cloudflaredEnabled: false,
        cloudflaredMode: { kind: "quick" },
        cloudflaredRunning: false,
        cloudflaredPublicUrl: null,
        sleepPolicy: "ac_only",
        caffeinateActive: false,
        activeRoutes: [],
      };
      const tailscaleStarting = resolveCompanionTransportDefaults(tailscaleStartingStatus);
      expect(tailscaleStarting.lanError).toBe("bind EADDRINUSE");
      expect(tailscaleStarting.mdnsError).toBe("dns-sd failed");
      expect(evaluateMobilePairingReadiness(tailscaleStarting)).toMatchObject({
        ready: false,
        status: "starting",
        suggestEnableLan: true,
      });
      const lanStarting = { ...tailscaleStarting, lanEnabled: true };
      expect(evaluateMobilePairingReadiness(lanStarting).suggestEnableLan).toBe(false);

      const lanRoute = { kind: "lan" as const, wsUrl: "ws://192.168.1.10:43121/ws", label: "LAN" };
      const tsRoute = {
        kind: "tailscale" as const,
        wsUrl: "wss://mac.ts.net:8443/ws",
        label: "Tailscale",
      };
      expect(
        evaluateMobilePairingReadiness({ ...lanStarting, activeRoutes: [lanRoute] }).ready,
      ).toBe(true);
      expect(evaluateIssuedQrRouteState([], [lanRoute]).status).toBe("empty");
      expect(evaluateIssuedQrRouteState([lanRoute], []).status).toBe("stale");
      expect(evaluateIssuedQrRouteState([lanRoute, tsRoute], [tsRoute, lanRoute]).status).toBe(
        "current",
      );
      expect(evaluateIssuedQrRouteState([lanRoute], [lanRoute, tsRoute]).status).toBe("stale");
      expect(resolvePendingAuthGate(client.authState(), true)).toBeNull();
      expect(resolvePendingAuthGate("remoteAuthRequired", false)).toBe("remoteAuthRequired");
      expect(resolvePendingAuthGate("remoteAuthRequired", true)).toBeNull();

      // MobileHostsSheet saved route display & preferred transport selector helpers
      expect(
        buildHostRouteEntries({
          localUrl: "ws://192.168.10.123:43121/ws",
          tailscaleUrl: "wss://mac.ts.net:8443/ws",
          cloudflareUrl: "wss://mac.trycloudflare.com/ws",
          customRouteUrl: "wss://custom.example.com/ws",
          activeTransport: "local_mdns",
          wsUrl: "ws://192.168.10.123:43121/ws",
        }),
      ).toEqual([
        {
          transport: "local_lan",
          label: "LAN (mDNS)",
          wsUrl: "ws://192.168.10.123:43121/ws",
          active: true,
        },
        {
          transport: "tailscale",
          label: "Tailscale",
          wsUrl: "wss://mac.ts.net:8443/ws",
          active: false,
        },
        {
          transport: "cloudflare",
          label: "Cloudflare",
          wsUrl: "wss://mac.trycloudflare.com/ws",
          active: false,
        },
        {
          transport: "relay",
          label: "Custom",
          wsUrl: "wss://custom.example.com/ws",
          active: false,
        },
      ]);
      // Duplicate URL between two transports marks only the activeTransport as active
      expect(
        buildHostRouteEntries({
          tailscaleUrl: "wss://shared.ts.net/ws",
          cloudflareUrl: "wss://shared.ts.net/ws",
          activeTransport: "cloudflare",
          wsUrl: "wss://shared.ts.net/ws",
        }).map((e) => [e.transport, e.active]),
      ).toEqual([
        ["tailscale", false],
        ["cloudflare", true],
      ]);
      // Distinct mDNS and stored LAN URLs both render, marking only the active fallback LAN row
      expect(
        buildHostRouteEntries({
          mdnsUrl: "ws://192.168.1.99:43121/ws",
          localUrl: "ws://192.168.1.42:43121/ws",
          activeTransport: "local_lan",
          wsUrl: "ws://192.168.1.42:43121/ws",
        }),
      ).toEqual([
        {
          transport: "local_mdns",
          label: "LAN (mDNS)",
          wsUrl: "ws://192.168.1.99:43121/ws",
          active: false,
        },
        {
          transport: "local_lan",
          label: "LAN",
          wsUrl: "ws://192.168.1.42:43121/ws",
          active: true,
        },
      ]);
      // Identical mDNS and stored LAN URLs deduplicate into one row and stay active for local_lan
      expect(
        buildHostRouteEntries({
          mdnsUrl: "ws://192.168.1.42:43121/ws",
          localUrl: "ws://192.168.1.42:43121/ws",
          activeTransport: "local_lan",
          wsUrl: "ws://192.168.1.42:43121/ws",
        }),
      ).toEqual([
        {
          transport: "local_mdns",
          label: "LAN (mDNS)",
          wsUrl: "ws://192.168.1.42:43121/ws",
          active: true,
        },
      ]);
      // Secondary active LAN URL not covered by localUrl/mdnsUrl is still appended as active
      expect(
        buildHostRouteEntries({
          localUrl: "ws://192.168.1.42:43121/ws",
          tailscaleUrl: "wss://mac.ts.net:8443/ws",
          activeTransport: "local_lan",
          wsUrl: "ws://192.168.1.77:43121/ws",
        }),
      ).toEqual([
        {
          transport: "local_lan",
          label: "LAN",
          wsUrl: "ws://192.168.1.42:43121/ws",
          active: false,
        },
        {
          transport: "tailscale",
          label: "Tailscale",
          wsUrl: "wss://mac.ts.net:8443/ws",
          active: false,
        },
        {
          transport: "local_lan",
          label: "LAN",
          wsUrl: "ws://192.168.1.77:43121/ws",
          active: true,
        },
      ]);
      expect(buildHostRouteEntries({})).toEqual([]);
      expect(resolveSelectedPreferredTransport(undefined)).toBe("auto");
      expect(resolveSelectedPreferredTransport("local_mdns")).toBe("local_lan");
      expect(resolveSelectedPreferredTransport("tailscale")).toBe("tailscale");
      expect(
        buildPreferredTransportOptions({
          localUrl: "ws://192.168.10.123:43121/ws",
          tailscaleUrl: "wss://mac.ts.net:8443/ws",
          preferredTransport: "cloudflare",
        }),
      ).toEqual([
        { value: "auto", label: "Auto" },
        { value: "local_lan", label: "LAN" },
        { value: "tailscale", label: "Tailscale" },
        { value: "cloudflare", label: "Cloudflare" },
      ]);
    } finally {
      client.dispose();
    }
  });
});
