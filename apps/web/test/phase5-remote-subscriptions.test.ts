import {
  type ClientFrame,
  type DaemonStatusSnapshot,
  LOCAL_AUTH_CONTEXT,
  type PairedDeviceRecord,
  PERMISSION_ESCALATION_CODES,
  type Permission,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type RemoteAuthContext,
  type ServerFrame,
  type SubscriptionRecord,
  type TailscaleStatus,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canSubmitPrompt,
  DRAINING_COMPOSER_BLOCKED_REASON,
  resolveComposerBlockedReason,
  SUPERVISOR_COMPOSER_BLOCKED_REASON,
} from "../src/App.js";
import { describeEscalationReason } from "../src/components/inspector-helpers.js";
import {
  buildPairingQuickUrl,
  resolvePairedDeviceStatus,
  sortPairedDevices,
} from "../src/components/RemoteAccessPanel.js";
import { describeRemoteAuthState } from "../src/components/RemotePairingGate.js";
import {
  describeUntrustedPermission,
  partitionPendingPermissionsByTrust,
  permissionPrompt,
} from "../src/components/RightInspector.js";
import {
  buildSubscriptionConfigFromDraft,
  DEFAULT_SUBSCRIPTION_DRAFT,
  isExternalSubscriptionSource,
} from "../src/components/SubscriptionsPanel.js";
import {
  appendPairingTokenToWsUrl,
  consumePairingTokenFromLocation,
  formatConnectionModeLabel,
  formatDrainBannerText,
  isPlausiblePairingToken,
  isTrustedPairingTokenWsUrl,
} from "../src/remote-auth.js";
import { createWorkspaceStore } from "../src/store.js";
import {
  createWorkspaceWsClient,
  resolveSameOriginRemoteWsUrl,
  type WebSocketLike,
} from "../src/ws-client.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: ClientFrame[] = [];

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientFrame);
  }

  close(): void {
    this.readyState = 3;
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  simulateMessage(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }

  simulateClose(code = 1006, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

function makeSub(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    id: "sub-1",
    projectId: "proj-1",
    name: "PR reviews",
    source: "github_pr",
    config: { source: "github_pr", repo: "tamat-llc/anyprojects", events: ["opened"] },
    cursorStateJson: null,
    enabled: true,
    trustLevel: "untrusted",
    lastTriggeredAt: null,
    lastError: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeDevice(overrides: Partial<PairedDeviceRecord> = {}): PairedDeviceRecord {
  return {
    id: "dev-1",
    deviceName: "iPhone",
    scope: "supervisor",
    tokenPrefix: "apd_12345678",
    createdAt: 1000,
    expiresAt: 10_000,
    lastUsedAt: null,
    revokedAt: null,
    ...overrides,
  };
}

function makePermission(overrides: Partial<Permission> = {}): Permission {
  return {
    id: "perm-1",
    threadId: "thread-1",
    turnId: "turn-1",
    engineGeneration: 1,
    acpRequestId: "req-1",
    toolName: "shell.exec",
    toolKind: "exec",
    inputSummary: "pnpm test",
    status: "pending",
    createdAt: 1000,
    resolvedAt: null,
    ...overrides,
  };
}

function createTestClient(pairingToken: string | null = null) {
  const sockets: MockWebSocket[] = [];
  let clientRef: ReturnType<typeof createWorkspaceWsClient> | null = null;
  const store = createWorkspaceStore({
    resubscribe: () => clientRef?.resubscribe(),
    requestBody: (mid) => clientRef?.requestBody(mid),
  });
  const client = createWorkspaceWsClient({
    store,
    url: "ws://127.0.0.1:43120/ws",
    initialProjectId: "proj-1",
    pairingToken,
    createSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });
  clientRef = client;
  return { store, client, sockets };
}

describe("Phase 5 Web store, remote auth, subscriptions, and drain UX", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("consumes ?token= from URL via history.replaceState and resolves Tailscale WS URL", () => {
    const replaced: string[] = [];
    const token = consumePairingTokenFromLocation(
      { href: "https://mac.tail123.ts.net/?foo=1&token=apd_secretToken#section" },
      {
        state: { ok: true },
        replaceState: (_data, _unused, url) => {
          replaced.push(String(url));
        },
      },
    );
    expect(token).toBe("apd_secretToken");
    expect(replaced).toEqual(["/?foo=1#section"]);

    expect(
      resolveSameOriginRemoteWsUrl({
        protocol: "https:",
        host: "mac.tail123.ts.net",
        hostname: "mac.tail123.ts.net",
      }),
    ).toBe("wss://mac.tail123.ts.net/ws");
    expect(
      resolveSameOriginRemoteWsUrl({
        protocol: "http:",
        host: "127.0.0.1:5173",
        hostname: "127.0.0.1",
      }),
    ).toBeNull();
    expect(isPlausiblePairingToken("apd_abc")).toBe(true);
    expect(isPlausiblePairingToken("apd_")).toBe(false);
    expect(isPlausiblePairingToken("bad token")).toBe(false);
  });

  it("handles Phase 5 snapshot fields, subscription delta ops, system events, and one-time token dismissal", () => {
    const { store, client, sockets } = createTestClient(null);
    const ws = sockets[0];
    expect(ws).toBeDefined();
    ws?.simulateOpen();

    const sub = makeSub();
    const device = makeDevice();
    const tsStatus: TailscaleStatus = {
      installed: true,
      running: true,
      dnsName: "host.tail.ts.net",
      tailnetIp: "100.64.0.1",
      serveUrl: "https://host.tail.ts.net",
      serveActive: true,
    };
    const daemonStatus: DaemonStatusSnapshot = {
      phase: "running",
      pid: 123,
      version: "0.5.0",
      protocolVersion: 1,
      startedAt: 1000,
      wsPort: 43120,
      safeMode: false,
      activeTurnCount: 2,
      pendingPermissionCount: 1,
      activeWorkerCount: 1,
    };

    ws?.simulateMessage({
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
        timeline: {},
        items: {},
        subscriptions: { [sub.id]: sub },
        pairedDevices: { [device.id]: device },
        tailscaleStatus: tsStatus,
        daemonStatus,
        authContext: LOCAL_AUTH_CONTEXT,
      },
    });

    expect(store.state.subscriptions[sub.id]?.name).toBe("PR reviews");
    expect(store.state.pairedDevices[device.id]?.deviceName).toBe("iPhone");
    expect(store.state.tailscaleStatus?.serveActive).toBe(true);
    expect(store.state.daemonStatus?.phase).toBe("running");

    // Subscription upserted & removed
    const cronSub = makeSub({
      id: "sub-2",
      name: "Daily",
      source: "cron",
      config: { source: "cron", schedule: "0 9 * * *", prompt: "Check PRs" },
      trustLevel: "trusted",
    });
    ws?.simulateMessage({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [{ op: "subscription.upserted", subscription: cronSub }],
    });
    expect(store.state.subscriptions["sub-2"]?.trustLevel).toBe("trusted");

    ws?.simulateMessage({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [{ op: "subscription.removed", subscriptionId: "sub-2" }],
    });
    expect(store.state.subscriptions["sub-2"]).toBeUndefined();

    // One-time device.tokenIssued then dismissIssuedToken
    const newDevice = makeDevice({ id: "dev-2", deviceName: "iPad", scope: "full" });
    ws?.simulateMessage({
      t: "device.tokenIssued",
      commandId: "cmd-issue",
      issued: { device: newDevice, token: "apd_oneTimeRawToken999" },
    });
    expect(store.state.issuedDeviceToken?.token).toBe("apd_oneTimeRawToken999");
    expect(store.state.pairedDevices["dev-2"]?.scope).toBe("full");

    client.dismissIssuedToken();
    expect(store.state.issuedDeviceToken).toBeNull();
    expect(store.state.pairedDevices["dev-2"]?.deviceName).toBe("iPad");

    // System events: DeviceTokenRevoked, TailscaleStatusUpdated, DaemonDrainChanged
    ws?.simulateMessage({
      t: "system",
      event: {
        type: "DeviceTokenRevoked",
        device: { ...newDevice, revokedAt: 5000 },
        at: 5000,
      },
    });
    expect(store.state.pairedDevices["dev-2"]?.revokedAt).toBe(5000);

    ws?.simulateMessage({
      t: "system",
      event: {
        type: "DaemonDrainChanged",
        status: { ...daemonStatus, phase: "draining", activeTurnCount: 1 },
        at: 5100,
      },
    });
    expect(store.state.daemonStatus?.phase).toBe("draining");
    if (!store.state.daemonStatus) throw new Error("Missing daemon status");
    expect(formatDrainBannerText(store.state.daemonStatus)).toBe(
      "Draining for update... (1 active turn remaining)",
    );

    client.dispose();
  });

  it("handles 4401/4403 remote auth closes without reconnect spam and allows re-auth with memory-only token", () => {
    vi.useFakeTimers();
    const { client, sockets } = createTestClient(null);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe("ws://127.0.0.1:43120/ws");

    // 4401: remoteAuthRequired, stops reconnect attempts
    sockets[0]?.simulateClose(4401, "Remote authentication required");
    expect(client.authState()).toBe("remoteAuthRequired");
    expect(client.status()).toBe("disconnected");
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);

    // Supply pairing token via RemotePairingGate callback
    expect(client.authenticateWithPairingToken("apd_freshToken")).toBe(true);
    expect(client.hasPairingToken()).toBe(true);
    expect(client.authState()).toBe("ok");
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.url).toBe("ws://127.0.0.1:43120/ws?token=apd_freshToken");
    sockets[1]?.simulateOpen();

    // 4403: remoteRevoked clears token and stops reconnect loop
    sockets[1]?.simulateClose(4403, "Device token revoked");
    expect(client.authState()).toBe("remoteRevoked");
    expect(client.hasPairingToken()).toBe(false);
    expect(client.status()).toBe("disconnected");
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);

    // 4404: local biometric lock pauses auto-reconnect without raising RemotePairingGate
    client.reconnectNow();
    expect(sockets).toHaveLength(3);
    sockets[2]?.simulateOpen();
    sockets[2]?.simulateClose(4404, "User cancelled biometric unlock");
    expect(client.authState()).toBe("ok");
    expect(client.status()).toBe("disconnected");
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(3);
    // Explicit user reconnect resumes cleanly
    client.reconnectNow();
    expect(sockets).toHaveLength(4);

    client.dispose();
  });

  it("enforces remote supervisor and full scope gating via isCommandAllowedForAuthContext", () => {
    const { store, client, sockets } = createTestClient("apd_sup");
    const ws = sockets[0];
    ws?.simulateOpen();

    const supervisorContext: RemoteAuthContext = {
      mode: "remote",
      scope: "supervisor",
      deviceId: "dev-sup",
      deviceName: "iPhone",
    };

    ws?.simulateMessage({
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
        timeline: {},
        items: {},
        authContext: supervisorContext,
      },
    });

    const sentBefore = ws?.sent.length ?? 0;
    // Supervisor cannot send prompts, manage subscriptions, drain, or issue tokens
    expect(client.sendPrompt({ projectId: "proj-1", threadId: "t-1", text: "Hello" }).sent).toBe(
      false,
    );
    expect(store.state.lastError?.code).toBe(REMOTE_SCOPE_FORBIDDEN_ERROR_CODE);
    expect(
      client.createSubscription({
        projectId: "proj-1",
        name: "Test",
        config: { source: "cron", schedule: "0 * * * *", prompt: "hi" },
      }).sent,
    ).toBe(false);
    expect(client.issueDeviceToken({ deviceName: "Tablet" }).sent).toBe(false);
    expect(client.beginDaemonDrain().sent).toBe(false);
    expect(ws?.sent.length).toBe(sentBefore);

    // Supervisor CAN resolve / batch-resolve permissions and approve autonomous continue
    expect(
      client.resolvePermission({
        projectId: "proj-1",
        permissionId: "perm-1",
        decision: "approved",
      }).sent,
    ).toBe(true);
    expect(
      client.batchResolvePermissions({
        projectId: "proj-1",
        permissionIds: ["perm-1", "perm-2"],
        decision: "denied",
      }).sent,
    ).toBe(true);
    expect(client.resumeAutonomousLoop({ projectId: "proj-1" }).sent).toBe(true);
    expect(ws?.sent.length).toBe(sentBefore + 3);

    // Remote Full allows prompts, subscriptions, drain, but blocks local-only pairing/tailscale
    ws?.simulateMessage({
      t: "snapshot",
      epoch: "ep-1",
      seq: 2,
      state: {
        projectId: "proj-1",
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
        authContext: {
          mode: "remote",
          scope: "full",
          deviceId: "dev-full",
          deviceName: "Laptop",
        },
      },
    });
    expect(client.beginDaemonDrain({ reason: "update" }).sent).toBe(true);
    expect(client.configureTailscaleServe({ enabled: true }).sent).toBe(false);
    expect(client.issueDeviceToken({ deviceName: "New" }).sent).toBe(false);
    expect(client.revokeDeviceToken({ deviceId: "dev-1" }).sent).toBe(false);

    client.dispose();
  });

  it("separates untrusted permissions, validates subscription drafts, and formats pairing/drain helpers", () => {
    const trustedPerm = makePermission({ id: "p-trusted" });
    const untrustedPerm = makePermission({
      id: "p-untrusted",
      toolName: "spawn_worker",
      toolKind: "mcp_spawn_worker",
      trustLevel: "untrusted",
      origin: "mcp_spawn_worker",
      subscriptionId: "sub-1",
    });
    const mixed = partitionPendingPermissionsByTrust([
      trustedPerm,
      untrustedPerm,
      makePermission({ privileged: true }),
    ]);
    expect(mixed.batchIds).toEqual(["p-trusted"]);
    expect(mixed.privilegedCount).toBe(1);
    const partitioned = partitionPendingPermissionsByTrust([trustedPerm, untrustedPerm]);
    expect(partitioned.trusted.map((p) => p.id)).toEqual(["p-trusted"]);
    expect(partitioned.untrusted.map((p) => p.id)).toEqual(["p-untrusted"]);
    expect(describeUntrustedPermission(untrustedPerm, "PR reviews")).toContain("PR reviews");
    expect(describeUntrustedPermission(untrustedPerm, "PR reviews")).toContain(
      "explicitly approves",
    );

    expect(isExternalSubscriptionSource("github_pr")).toBe(true);
    expect(isExternalSubscriptionSource("github_ci")).toBe(true);
    expect(isExternalSubscriptionSource("slack")).toBe(true);
    expect(isExternalSubscriptionSource("cron")).toBe(false);

    expect(
      buildSubscriptionConfigFromDraft({
        ...DEFAULT_SUBSCRIPTION_DRAFT,
        source: "cron",
        schedule: "bad cron",
        prompt: "hi",
      }).ok,
    ).toBe(false);

    const validCron = buildSubscriptionConfigFromDraft({
      ...DEFAULT_SUBSCRIPTION_DRAFT,
      source: "cron",
      schedule: "*/5 * * * *",
      prompt: "Audit PRs",
    });
    expect(validCron.ok).toBe(true);

    expect(
      resolveComposerBlockedReason({
        canSendPrompt: true,
        daemonAcceptsTurns: true,
        awaitingSync: true,
      }),
    ).toBe("Waiting for sync…");
    const ready = {
      workspaceCurrent: true,
      blockedReason: null,
      role: "chat",
      turnPending: false,
      turnActive: false,
    } as const;
    expect(canSubmitPrompt(ready)).toBe(true);
    expect(canSubmitPrompt({ ...ready, turnPending: true })).toBe(false);
    expect(canSubmitPrompt({ ...ready, turnActive: true })).toBe(false);
    const interrupt = {
      ...ready,
      role: "coordinator",
      turnPending: true,
      turnActive: true,
    } as const;
    expect(canSubmitPrompt(interrupt)).toBe(true);
    expect(canSubmitPrompt({ ...interrupt, workspaceCurrent: false })).toBe(false);
    expect(canSubmitPrompt({ ...interrupt, blockedReason: "draining" })).toBe(false);
    expect(resolveComposerBlockedReason({ canSendPrompt: false, daemonAcceptsTurns: true })).toBe(
      SUPERVISOR_COMPOSER_BLOCKED_REASON,
    );
    expect(resolveComposerBlockedReason({ canSendPrompt: true, daemonAcceptsTurns: false })).toBe(
      DRAINING_COMPOSER_BLOCKED_REASON,
    );
    expect(
      resolveComposerBlockedReason({ canSendPrompt: true, daemonAcceptsTurns: true }),
    ).toBeNull();

    expect(buildPairingQuickUrl("https://host.ts.net", "apd_xyz")).toBe(
      "https://host.ts.net/?token=apd_xyz",
    );
    expect(formatConnectionModeLabel(LOCAL_AUTH_CONTEXT)).toBe("Local");
    expect(
      formatConnectionModeLabel({
        mode: "remote",
        scope: "supervisor",
        deviceId: "d1",
        deviceName: "Phone",
      }),
    ).toBe("Remote: Supervisor");
    expect(describeRemoteAuthState("remoteRevoked", true)).toContain("revoked");

    const nowMs = 5_000;
    const active = makeDevice({ id: "d-act", createdAt: 100, expiresAt: 10_000 });
    const expired = makeDevice({ id: "d-exp", createdAt: 200, expiresAt: 2_000 });
    const revoked = makeDevice({
      id: "d-rev",
      createdAt: 300,
      expiresAt: 10_000,
      revokedAt: 4_000,
    });
    expect(resolvePairedDeviceStatus(active, nowMs)).toBe("active");
    expect(resolvePairedDeviceStatus(expired, nowMs)).toBe("expired");
    expect(resolvePairedDeviceStatus(revoked, nowMs)).toBe("revoked");
    expect(sortPairedDevices([expired, revoked, active], nowMs).map((d) => d.id)[0]).toBe("d-act");
  });

  it("never attaches or accepts pairing tokens for untrusted third-party WS origins", () => {
    const evilSockets: MockWebSocket[] = [];
    const evilStore = createWorkspaceStore({
      resubscribe: () => undefined,
      requestBody: () => undefined,
    });
    const evilClient = createWorkspaceWsClient({
      store: evilStore,
      url: "wss://attacker.example/ws",
      pairingToken: "apd_secretToken123",
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        evilSockets.push(ws);
        return ws;
      },
    });
    expect(evilSockets[0]?.url).toBe("wss://attacker.example/ws");
    expect(evilClient.hasPairingToken()).toBe(false);
    // Simulates attacker closing with 4401 to phish pairing token via RemotePairingGate.
    evilSockets[0]?.simulateClose(4401, "Auth required");
    expect(evilClient.authenticateWithPairingToken("apd_userEnteredSecret")).toBe(false);
    expect(evilSockets).toHaveLength(1);
    expect(evilClient.hasPairingToken()).toBe(false);
    evilClient.dispose();

    // `?ws=wss://attacker.example/ws` on a legitimate Tailscale origin must not leak ?token=
    const replacedUrls: string[] = [];
    vi.stubGlobal("window", {
      location: {
        href: "https://mac.tail123.ts.net/?ws=wss://attacker.example/ws&token=apd_fromUrl",
        protocol: "https:",
        host: "mac.tail123.ts.net",
        hostname: "mac.tail123.ts.net",
        search: "?ws=wss://attacker.example/ws&token=apd_fromUrl",
      },
      history: {
        state: null,
        replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
          replacedUrls.push(String(url));
        },
      },
    });
    const querySockets: MockWebSocket[] = [];
    const queryClient = createWorkspaceWsClient({
      store: createWorkspaceStore({
        resubscribe: () => undefined,
        requestBody: () => undefined,
      }),
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        querySockets.push(ws);
        return ws;
      },
    });
    expect(querySockets[0]?.url).toBe("wss://attacker.example/ws");
    expect(queryClient.authenticateWithPairingToken("apd_phished")).toBe(false);
    expect(querySockets).toHaveLength(1);
    queryClient.dispose();

    // Same-origin remote Tailscale page DOES attach token to same-origin wss://.../ws
    vi.stubGlobal("window", {
      location: {
        href: "https://mac.tail123.ts.net/?token=apd_legit",
        protocol: "https:",
        host: "mac.tail123.ts.net",
        hostname: "mac.tail123.ts.net",
        search: "?token=apd_legit",
      },
      history: {
        state: null,
        replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
          replacedUrls.push(String(url));
        },
      },
    });
    const sameOriginSockets: MockWebSocket[] = [];
    const sameOriginClient = createWorkspaceWsClient({
      store: createWorkspaceStore({
        resubscribe: () => undefined,
        requestBody: () => undefined,
      }),
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sameOriginSockets.push(ws);
        return ws;
      },
    });
    expect(sameOriginSockets[0]?.url).toBe("wss://mac.tail123.ts.net/ws?token=apd_legit");
    expect(replacedUrls).toContain("/");
    sameOriginClient.dispose();

    // Direct helper trust checks: loopback + configured Tailscale wss: vs untrusted ws:/third-party
    expect(isTrustedPairingTokenWsUrl("ws://127.0.0.1:43120/ws")).toBe(true);
    expect(isTrustedPairingTokenWsUrl("ws://localhost:43120/ws")).toBe(true);
    expect(isTrustedPairingTokenWsUrl("ws://[::1]:43120/ws")).toBe(true);
    expect(
      isTrustedPairingTokenWsUrl("wss://box.tail123.ts.net/ws", { allowTailscaleWss: true }),
    ).toBe(true);
    expect(
      isTrustedPairingTokenWsUrl("ws://box.tail123.ts.net/ws", { allowTailscaleWss: true }),
    ).toBe(false);
    expect(
      appendPairingTokenToWsUrl("wss://other.example/ws", "apd_tok", { allowTailscaleWss: true }),
    ).toBe("wss://other.example/ws");
  });
});

it("承認理由をすべて文言にし、未知のコードは表示しない", () => {
  for (const code of PERMISSION_ESCALATION_CODES)
    expect(describeEscalationReason({ code }), code).toBeTruthy();
  expect(describeEscalationReason({ code: "unassigned_local_folder", folderName: "docs" })).toBe(
    "Touches another connected folder (docs)",
  );
  expect(describeEscalationReason({ code: "future_code" as never })).toBeNull();
});

it("describes the actual permission and keeps unknown tool names visible", () => {
  const generic = { toolName: "calendar", toolKind: "mcp" };
  expect(permissionPrompt(generic)).toBe("Allow calendar?");
  expect(permissionPrompt({ ...generic, toolKind: "EXECUTE" })).toBe("Run this command?");
  expect(permissionPrompt({ ...generic, toolKind: "delete" })).toBe("Allow this deletion?");
  expect(permissionPrompt({ ...generic, origin: "mcp_spawn_worker" })).toBe("Start a new worker?");
  expect(permissionPrompt({ ...generic, origin: "mcp_fork_arena" })).toBe("Start a comparison?");
});
