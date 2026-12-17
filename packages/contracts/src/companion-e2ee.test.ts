import { describe, expect, it } from "vitest";
import { isSystemClientCommand } from "./commands.js";
import {
  buildMobilePairingDeepLink,
  COMPANION_E2EE_PROTOCOL,
  type CompanionTransportStatus,
  DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  type E2eeBoxFrame,
  type E2eeClientHelloFrame,
  type E2eeHandshakeFrame,
  type E2eePairAuthPayload,
  type E2eeResumeAuthPayload,
  type E2eeServerAuthOkPayload,
  type E2eeServerHelloFrame,
  type EncryptedRouteHintEnvelope,
  type MobilePairingTicketQrPayload,
  measurePairingQrByteLength,
  normalizeCloudflaredPublicHostname,
  PAIRING_QR_MAX_DATA_CODEWORDS,
  PAIRING_TICKET_TTL_MS,
  parseMobilePairingDeepLink,
  parseMobilePairingQrPayload,
} from "./companion-e2ee.js";
import type { DesktopNotificationEvent } from "./daemon.js";
import type { SystemEvent } from "./events.js";
import type { ClientFrame, ServerFrame, WorkspaceProjectionSnapshot } from "./protocol.js";
import {
  isClientFrameAllowedForAuthContext,
  isCommandAllowedForAuthContext,
  isCommandAllowedForRemoteScope,
  LOCAL_AUTH_CONTEXT,
  type PairedDeviceRecord,
  type RemoteAuthContext,
} from "./remote.js";

const SAMPLE_QR_PAYLOAD: MobilePairingTicketQrPayload = {
  v: 1,
  hostId: "01JABCDEF0123456789ABCDEFG",
  hostName: "Takehiro's MacBook Pro 🖥️",
  hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtestPubKeyBase64Url",
  ticketId: "tkt_01JABCDEF",
  ticketSecret: "sec_super_secret_token",
  expiresAt: 1_800_000_000_000,
  suggestedDeviceName: "iPhone 16 Pro 📱",
  scope: "supervisor",
  routes: [
    { kind: "lan", wsUrl: "ws://192.168.1.42:39810/ws", label: "Home Wi-Fi" },
    { kind: "tailscale", wsUrl: "wss://macbook.tailnet.ts.net/ws", label: "Tailscale" },
    { kind: "cloudflared", wsUrl: "wss://random-slug.trycloudflare.com/ws", label: "Cloudflare" },
  ],
};

describe("companion-e2ee constants and defaults", () => {
  it("exposes expected protocol version, TTL, and default push filter", () => {
    expect(COMPANION_E2EE_PROTOCOL).toBe("ap-e2ee-v1");
    expect(PAIRING_TICKET_TTL_MS).toBe(300_000);
    expect(Object.isFrozen(DEFAULT_PUSH_SUBSCRIPTION_FILTER)).toBe(true);
    expect(DEFAULT_PUSH_SUBSCRIPTION_FILTER).toEqual({
      untrustedApproval: true,
      permissionRequested: true,
      workerFinished: true,
      workerFailed: true,
      quotaFailover: true,
      reminderTriggered: true,
      conflictDetected: true,
      decisionRequested: true,
      verificationReady: true,
    });
  });
});

describe("parseMobilePairingQrPayload", () => {
  it("parses valid object and JSON string payloads including unicode and emoji", () => {
    expect(parseMobilePairingQrPayload(SAMPLE_QR_PAYLOAD)).toEqual(SAMPLE_QR_PAYLOAD);
    expect(parseMobilePairingQrPayload(JSON.stringify(SAMPLE_QR_PAYLOAD))).toEqual(
      SAMPLE_QR_PAYLOAD,
    );

    const japanesePayload: MobilePairingTicketQrPayload = {
      ...SAMPLE_QR_PAYLOAD,
      hostName: "開発用MacBook",
      suggestedDeviceName: "端末テスト🚀",
      scope: "full",
      routes: [],
    };
    expect(parseMobilePairingQrPayload(JSON.stringify(japanesePayload))).toEqual(japanesePayload);
  });

  it("strips unknown properties from parsed payloads", () => {
    const withExtras = {
      ...SAMPLE_QR_PAYLOAD,
      extraField: "ignored",
      routes: [{ ...SAMPLE_QR_PAYLOAD.routes[0], unexpected: 123 }],
    };
    expect(parseMobilePairingQrPayload(withExtras)).toEqual({
      ...SAMPLE_QR_PAYLOAD,
      routes: [SAMPLE_QR_PAYLOAD.routes[0]],
    });
  });

  it("rejects malformed inputs, invalid versions, scopes, and route URLs", () => {
    const invalidInputs: readonly unknown[] = [
      "",
      "   ",
      "{not-json",
      null,
      undefined,
      42,
      [],
      { ...SAMPLE_QR_PAYLOAD, v: 2 },
      { ...SAMPLE_QR_PAYLOAD, hostId: "" },
      { ...SAMPLE_QR_PAYLOAD, hostName: "" },
      { ...SAMPLE_QR_PAYLOAD, hostPubKey: "" },
      { ...SAMPLE_QR_PAYLOAD, ticketId: "" },
      { ...SAMPLE_QR_PAYLOAD, ticketSecret: "" },
      { ...SAMPLE_QR_PAYLOAD, expiresAt: Number.NaN },
      { ...SAMPLE_QR_PAYLOAD, expiresAt: Number.POSITIVE_INFINITY },
      { ...SAMPLE_QR_PAYLOAD, expiresAt: -1 },
      { ...SAMPLE_QR_PAYLOAD, suggestedDeviceName: 123 },
      { ...SAMPLE_QR_PAYLOAD, scope: "local" },
      { ...SAMPLE_QR_PAYLOAD, routes: "not-an-array" },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "bluetooth", wsUrl: "wss://x/ws", label: "bt" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "https://192.168.1.2/ws", label: "http" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "javascript:alert(1)", label: "xss" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "wss://host/ws with space", label: "bad" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "ws://", label: "empty-host" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "ws://localhost:1234", label: null }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "cloudflared", wsUrl: "wss://host.example/ws#fragment", label: "frag" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "ws://host.example:99999/ws", label: "bad-port" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "ws://host.example:0/ws", label: "zero-port" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "ws://[not-ipv6]:43121/ws", label: "bad-ipv6" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "ws://[1:2:3:4:5:6:7]:43121/ws", label: "short-ipv6" }],
      },
      {
        ...SAMPLE_QR_PAYLOAD,
        routes: [{ kind: "lan", wsUrl: "ws:///ws", label: "empty-authority" }],
      },
    ];

    for (const input of invalidInputs) {
      expect(parseMobilePairingQrPayload(input), JSON.stringify(input)).toBeNull();
    }

    const ipv6Payload: MobilePairingTicketQrPayload = {
      ...SAMPLE_QR_PAYLOAD,
      routes: [
        { kind: "lan", wsUrl: "ws://[fd00::1]:43121/ws", label: "IPv6 LAN" },
        { kind: "lan", wsUrl: "ws://[::1]:43121/ws", label: "Loopback IPv6" },
        { kind: "lan", wsUrl: "ws://[::ffff:192.168.1.10]:43121/ws", label: "IPv4-mapped IPv6" },
        { kind: "tailscale", wsUrl: "wss://mac.tailnet.ts.net/ws", label: "Tailscale" },
        {
          kind: "cloudflared",
          wsUrl: "wss://bright-meadow-42.trycloudflare.com/ws",
          label: "Cloudflare",
        },
      ],
    };
    expect(parseMobilePairingQrPayload(JSON.stringify(ipv6Payload))).toEqual(ipv6Payload);
  });

  it("validates Cloudflared hostnames and measures QR data codeword capacity including ECI overhead", () => {
    expect(normalizeCloudflaredPublicHostname("mac.example.com")).toBe("mac.example.com");
    expect(normalizeCloudflaredPublicHostname("https://MAC.example.com/")).toBe("mac.example.com");
    expect(normalizeCloudflaredPublicHostname("ws.example.com:8443")).toBe("ws.example.com:8443");
    expect(normalizeCloudflaredPublicHostname("mac.example.com/path")).toBeNull();
    expect(normalizeCloudflaredPublicHostname("https://user@mac.example.com")).toBeNull();
    expect(normalizeCloudflaredPublicHostname("mac.example.com:70000")).toBeNull();

    const asciiBase: MobilePairingTicketQrPayload = {
      ...SAMPLE_QR_PAYLOAD,
      hostName: "abc",
      suggestedDeviceName: "iPhone",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.ts.net/ws", label: "Tailscale" }],
    };
    const utf8SameBytes: MobilePairingTicketQrPayload = { ...asciiBase, hostName: "あ" }; // 3 UTF-8 bytes + 12-bit ECI header => +1 codeword vs ASCII
    expect(measurePairingQrByteLength(asciiBase)).toBeLessThan(PAIRING_QR_MAX_DATA_CODEWORDS);
    expect(measurePairingQrByteLength(utf8SameBytes)).toBe(
      measurePairingQrByteLength(asciiBase) + 1,
    );
  });
});

describe("mobile pairing deep link helpers", () => {
  it("round-trips payloads through anyprojects://pair?p=<base64url> with Node Buffer parity", () => {
    const link = buildMobilePairingDeepLink(SAMPLE_QR_PAYLOAD);
    expect(link.startsWith("anyprojects://pair?p=")).toBe(true);

    const encodedPart = link.slice("anyprojects://pair?p=".length);
    expect(encodedPart).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(encodedPart, "base64url").toString("utf8")).toBe(
      JSON.stringify(SAMPLE_QR_PAYLOAD),
    );

    expect(parseMobilePairingDeepLink(link)).toEqual(SAMPLE_QR_PAYLOAD);
  });

  it("handles trailing slash, extra params, percent-encoded p, and fragments", () => {
    const encoded = Buffer.from(JSON.stringify(SAMPLE_QR_PAYLOAD), "utf8").toString("base64url");
    expect(parseMobilePairingDeepLink(`anyprojects://pair/?utm=qr&p=${encoded}#frag`)).toEqual(
      SAMPLE_QR_PAYLOAD,
    );
    expect(parseMobilePairingDeepLink(`anyprojects://pair?p=%65${encoded.slice(1)}`)).toEqual(
      SAMPLE_QR_PAYLOAD,
    );
  });

  it("rejects malformed or tampered deep links", () => {
    const badUtf8Base64Url = Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url");
    const nonJsonBase64Url = Buffer.from("not json", "utf8").toString("base64url");
    const invalidPayloadBase64Url = Buffer.from(
      JSON.stringify({ ...SAMPLE_QR_PAYLOAD, v: 99 }),
      "utf8",
    ).toString("base64url");

    for (const url of [
      "",
      "https://pair?p=abc",
      "anyprojects://other?p=abc",
      "anyprojects://pair",
      "anyprojects://pair?",
      "anyprojects://pair?foo=bar",
      "anyprojects://pair?p=",
      "anyprojects://pair?p=a&p=b",
      "anyprojects://pair?p=%ZZ",
      "anyprojects://pair?p=a",
      "anyprojects://pair?p=ab$d",
      "anyprojects://pair?p=ab=",
      `anyprojects://pair?p=${badUtf8Base64Url}`,
      `anyprojects://pair?p=${nonJsonBase64Url}`,
      `anyprojects://pair?p=${invalidPayloadBase64Url}`,
    ]) {
      expect(parseMobilePairingDeepLink(url), url).toBeNull();
    }
  });
});

describe("Wave 1 companion contracts integration", () => {
  it("classifies new system commands and enforces remote scope boundaries", () => {
    expect(isSystemClientCommand({ type: "IssueMobilePairingTicket", scope: "supervisor" })).toBe(
      true,
    );
    expect(
      isSystemClientCommand({
        type: "ConfigureCompanionTransports",
        lanEnabled: true,
        cloudflaredMode: { kind: "quick" },
        sleepPolicy: "ac_only",
      }),
    ).toBe(true);
    expect(
      isSystemClientCommand({
        type: "RegisterPushSubscription",
        platform: "ios",
        pushToken: "apns-token-1",
        privacyMode: "redacted",
        filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      }),
    ).toBe(true);
    expect(isSystemClientCommand({ type: "UnregisterPushSubscription" })).toBe(true);

    expect(isCommandAllowedForRemoteScope("IssueMobilePairingTicket", "full")).toBe(false);
    expect(isCommandAllowedForRemoteScope("ConfigureCompanionTransports", "full")).toBe(false);
    expect(isCommandAllowedForAuthContext("IssueMobilePairingTicket", LOCAL_AUTH_CONTEXT)).toBe(
      true,
    );
    expect(isCommandAllowedForAuthContext("ConfigureCompanionTransports", LOCAL_AUTH_CONTEXT)).toBe(
      true,
    );

    expect(isCommandAllowedForRemoteScope("RegisterPushSubscription", "supervisor")).toBe(true);
    expect(isCommandAllowedForRemoteScope("UnregisterPushSubscription", "supervisor")).toBe(true);

    const remoteSupervisor: RemoteAuthContext = {
      mode: "remote",
      scope: "supervisor",
      deviceId: "dev-mob-1",
      deviceName: "iPhone",
    };
    const presenceFrame: ClientFrame = { t: "clientPresence", foreground: false };
    expect(isClientFrameAllowedForAuthContext(presenceFrame, remoteSupervisor)).toBe(true);
    expect(isClientFrameAllowedForAuthContext(presenceFrame, LOCAL_AUTH_CONTEXT)).toBe(true);
  });

  it("supports new E2EE frames, device metadata, notifications, snapshot, and system events", () => {
    const clientHello: E2eeClientHelloFrame = {
      t: "e2ee.clientHello",
      protocol: COMPANION_E2EE_PROTOCOL,
      clientNonce: "nonce-c",
      clientEphPubKey: "eph-c",
    };
    const serverHello: E2eeServerHelloFrame = {
      t: "e2ee.serverHello",
      protocol: COMPANION_E2EE_PROTOCOL,
      hostId: "host-1",
      serverNonce: "nonce-s",
      serverEphPubKey: "eph-s",
      hostPubKey: "host-pub",
      signature: "sig",
    };
    const box: E2eeBoxFrame = { t: "e2ee.box", seq: 1, iv: "iv-b64", ct: "ct-b64" };
    const frames: readonly E2eeHandshakeFrame[] = [clientHello, serverHello, box];
    expect(frames).toHaveLength(3);

    const pairAuth: E2eePairAuthPayload = {
      t: "e2ee.auth.pair",
      ticketId: "t1",
      ticketSecret: "s1",
      deviceName: "Pixel 9",
      devicePubKey: "dev-pub",
      platform: "android",
    };
    const resumeAuth: E2eeResumeAuthPayload = {
      t: "e2ee.auth.resume",
      deviceId: "dev-1",
      hostId: "host-1",
      clientNonce: "nc",
      serverNonce: "ns",
      signature: "sig",
    };
    const okAuth: E2eeServerAuthOkPayload = {
      t: "e2ee.auth.ok",
      hostId: "host-1",
      hostName: "Mac",
      deviceId: "dev-1",
      deviceName: "Pixel 9",
      scope: "supervisor",
      publicKeyFingerprint: "fp-hex",
      routeHintKeyHex: "00".repeat(32),
      routes: SAMPLE_QR_PAYLOAD.routes,
    };
    const hint: EncryptedRouteHintEnvelope = {
      v: 1,
      hostId: "host-1",
      iv: "iv-b64",
      ct: "ct-b64",
    };
    expect([pairAuth.t, resumeAuth.t, okAuth.t, hint.v]).toEqual([
      "e2ee.auth.pair",
      "e2ee.auth.resume",
      "e2ee.auth.ok",
      1,
    ]);

    const paired: PairedDeviceRecord = {
      id: "dev-1",
      deviceName: "Pixel 9",
      scope: "supervisor",
      tokenPrefix: "apd_e2ee_key",
      authMethod: "e2ee_key",
      publicKeyFingerprint: "fp-hex",
      createdAt: 1,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
    };
    expect(paired.authMethod).toBe("e2ee_key");

    const status: CompanionTransportStatus = {
      hostId: "host-1",
      hostName: "Mac",
      hostPublicKeyBase64Url: "pub",
      hostKeyFingerprint: "fp",
      lanEnabled: true,
      lanPort: 39810,
      mdnsActive: true,
      tailscaleEnabled: false,
      cloudflaredEnabled: true,
      cloudflaredMode: {
        kind: "named",
        auth: { kind: "token", token: "tok" },
        publicHostname: "ap.example.com",
      },
      cloudflaredRunning: true,
      cloudflaredPublicUrl: "wss://ap.example.com/ws",
      sleepPolicy: "ac_only",
      caffeinateActive: true,
      activeRoutes: SAMPLE_QR_PAYLOAD.routes,
    };

    const notification: DesktopNotificationEvent = {
      id: "n1",
      kind: "quota_failover",
      projectId: "p1",
      threadId: "t1",
      suggestionId: "sug-1",
      permissionId: "perm-1",
      arenaId: "arena-1",
      trustLevel: "untrusted",
      title: "Failover",
      body: "Quota hit",
      createdAt: 1,
    };
    const reminderNotification: DesktopNotificationEvent = {
      id: "n2",
      kind: "reminder_triggered",
      projectId: "p1",
      threadId: "t1",
      title: "Reminder",
      body: "Check build",
      createdAt: 2,
    };
    expect([notification.kind, reminderNotification.kind]).toEqual([
      "quota_failover",
      "reminder_triggered",
    ]);

    const serverFrame: ServerFrame = {
      t: "mobile.pairingTicketIssued",
      commandId: "cmd-1",
      qrPayload: SAMPLE_QR_PAYLOAD,
    };
    const events: readonly SystemEvent[] = [
      { type: "CompanionTransportStatusUpdated", at: 1, status },
      {
        type: "CompanionRoutesUpdated",
        at: 2,
        hostId: "host-1",
        routes: SAMPLE_QR_PAYLOAD.routes,
      },
    ];
    const snapshotPatch: Pick<WorkspaceProjectionSnapshot, "companionStatus"> = {
      companionStatus: status,
    };
    expect(serverFrame.t).toBe("mobile.pairingTicketIssued");
    expect(events).toHaveLength(2);
    expect(snapshotPatch.companionStatus?.hostId).toBe("host-1");
  });
});
