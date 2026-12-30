import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_E2EE_PROTOCOL,
  DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  type DesktopNotificationEvent,
  type E2eeBoxFrame,
  type E2eeServerAuthOkPayload,
  type E2eeServerHelloFrame,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { CloudflaredService } from "../src/remote/cloudflared.js";
import { CompanionTransportManager } from "../src/remote/companion-manager.js";
import {
  E2EE_BOX_AAD,
  encodeHandshakeTranscript,
  loadOrCreateHostIdentity,
  openRouteHint,
} from "../src/remote/e2ee-crypto.js";
import { E2eeCompanionGateway } from "../src/remote/e2ee-gateway.js";
import { MdnsAdvertiser } from "../src/remote/mdns.js";
import { DevicePairingService } from "../src/remote/pairing.js";
import {
  DEFAULT_OFFICIAL_PUSH_RELAY_URL,
  PushNotificationDispatcher,
  type PushRelayPayload,
  resolveCliPushRelayUrl,
} from "../src/remote/push-dispatcher.js";
import { TailscaleService } from "../src/remote/tailscale.js";
import { CaffeinateService } from "../src/runtime/caffeinate.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { DesktopNotificationHub } from "../src/runtime/control-socket.js";
import { DaemonLifecycle } from "../src/runtime/daemon-lifecycle.js";
import type { ChildProcessSpawner, ManagedChildProcess } from "../src/runtime/managed-child.js";
import { startAnyProjectsServer } from "../src/server.js";
import { WsGateway } from "../src/ws/gateway.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "anyprojects-p6-push-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

class MockSpawnChild extends EventEmitter implements ManagedChildProcess {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly pid = 77_001;
  kill(signal?: NodeJS.Signals | number): boolean {
    queueMicrotask(() => this.emit("exit", null, signal ?? "SIGTERM"));
    return true;
  }
}

function createSilentSpawner(calls: Array<{ command: string; args: readonly string[] }>) {
  const spawner: ChildProcessSpawner = (command, args) => {
    calls.push({ command, args });
    const child = new MockSpawnChild();
    if (command === "/usr/bin/dns-sd") {
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          Buffer.from("12:00:00.000 Got a reply for service: Name now registered and active\n"),
        );
      });
    }
    return child;
  };
  return spawner;
}

function connectLocalWs(url: string) {
  const ws = new WebSocket(url);
  const frames: ServerFrame[] = [];
  const waiters: Array<(frame: ServerFrame) => void> = [];
  ws.on("message", (raw) => {
    const frame = JSON.parse(
      typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8"),
    ) as ServerFrame;
    const w = waiters.shift();
    if (w) w(frame);
    else frames.push(frame);
  });
  return {
    ws,
    async open() {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
    },
    send(frame: unknown) {
      ws.send(JSON.stringify(frame));
    },
    nextFrame(): Promise<ServerFrame> {
      const f = frames.shift();
      if (f) return Promise.resolve(f);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

describe("CLI の Push Relay 設定", () => {
  it("環境変数が未設定なら公式の中継先を使う", () => {
    expect(DEFAULT_OFFICIAL_PUSH_RELAY_URL).toBe(
      "https://anyprojects-push-relay.take-tennis-8227.workers.dev",
    );
    expect(resolveCliPushRelayUrl({})).toBe(DEFAULT_OFFICIAL_PUSH_RELAY_URL);
  });

  it("独自の中継先は前後の空白だけを取り除く", () => {
    const url = "https://relay.example.com/v1/push";
    expect(resolveCliPushRelayUrl({ ANYPROJECTS_PUSH_RELAY_URL: `  ${url}  ` })).toBe(url);
  });

  it.each(["", "  ", "off", "none", "false", "0", " OFF ", "None", "FaLsE"])(
    "設定値 %j で中継を無効化する",
    (raw) => {
      expect(resolveCliPushRelayUrl({ ANYPROJECTS_PUSH_RELAY_URL: raw })).toBe("");
    },
  );

  it.each([
    { name: "CLI 既定", options: { relayUrl: resolveCliPushRelayUrl({}) }, sends: true },
    {
      name: "CLI 無効化",
      options: { relayUrl: resolveCliPushRelayUrl({ ANYPROJECTS_PUSH_RELAY_URL: "off" }) },
      sends: false,
    },
    { name: "直接呼び出しで設定省略", options: {}, sends: false },
  ])("$name の場合の送信先を確認する", async ({ options, sends }) => {
    vi.stubEnv("ANYPROJECTS_PUSH_RELAY_URL", undefined);
    const hub = new DesktopNotificationHub();
    const fetchFn = vi.fn(async () => new Response("{}"));
    const dispatcher = new PushNotificationDispatcher({
      hostId: "host-cli",
      notificationHub: hub,
      listActiveSubscriptions: () => [
        {
          deviceId: "device-cli",
          platform: "ios",
          pushToken: "tok-cli",
          privacyMode: "redacted",
          filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
          appVersion: null,
          relayUrl: null,
          updatedAt: 1,
          routeHintKeyHex: null,
        },
      ],
      deleteSubscription: () => undefined,
      isDeviceForeground: () => false,
      getActiveRoutes: () => [],
      ...options,
      fetchFn,
    });
    try {
      hub.publish({ kind: "worker_finished", projectId: "proj-1", title: "T", body: "B" });
      await dispatcher.flush();
      if (sends) {
        expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
          `${DEFAULT_OFFICIAL_PUSH_RELAY_URL}/v1/push`,
          expect.objectContaining({ method: "POST" }),
        );
      } else {
        expect(fetchFn).not.toHaveBeenCalled();
      }
    } finally {
      dispatcher.close();
      vi.unstubAllEnvs();
    }
  });
});

describe("Phase 6 PushNotificationDispatcher, DaemonLifecycle notifications, and server wiring", () => {
  it("dispatches filtered push notifications, redacts private payloads, encrypts route hints, suppresses foreground, and prunes 410", async () => {
    const mainDb = new MainDb(":memory:");
    const pairing = new DevicePairingService({ store: mainDb });
    const hub = new DesktopNotificationHub();

    const p1 = pairing.registerE2eeDevice({
      deviceName: "iPhone Summary",
      scope: "supervisor",
      publicKeySpkiBase64Url: Buffer.from(
        await globalThis.crypto.subtle.exportKey(
          "spki",
          (
            await globalThis.crypto.subtle.generateKey(
              { name: "ECDSA", namedCurve: "P-256" },
              true,
              ["sign"],
            )
          ).publicKey,
        ),
      ).toString("base64url"),
    });
    const p2 = pairing.registerE2eeDevice({
      deviceName: "Android Redacted",
      scope: "full",
      publicKeySpkiBase64Url: Buffer.from(
        await globalThis.crypto.subtle.exportKey(
          "spki",
          (
            await globalThis.crypto.subtle.generateKey(
              { name: "ECDSA", namedCurve: "P-256" },
              true,
              ["sign"],
            )
          ).publicKey,
        ),
      ).toString("base64url"),
    });

    mainDb.upsertPushSubscription({
      deviceId: p1.device.id,
      platform: "ios",
      pushToken: "apns-tok-1",
      privacyMode: "summary",
      filter: { ...DEFAULT_PUSH_SUBSCRIPTION_FILTER, workerFinished: false },
      updatedAt: 100,
    });
    mainDb.upsertPushSubscription({
      deviceId: p2.device.id,
      platform: "android",
      pushToken: "fcm-tok-2",
      privacyMode: "redacted",
      filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      updatedAt: 100,
    });

    const delivered: PushRelayPayload[] = [];
    let force410ForToken: string | null = null;
    let failOnceCount = 1;
    let foregroundDeviceId: string | null = null;

    const routes = [
      { kind: "tailscale" as const, wsUrl: "wss://mac.tail.ts.net/ws", label: "Tailscale" },
    ];
    const dispatcher = new PushNotificationDispatcher({
      hostId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      notificationHub: hub,
      listActiveSubscriptions: (nowMs) => mainDb.listActivePushSubscriptions(nowMs),
      deleteSubscription: (deviceId, pushToken) => {
        mainDb.deletePushSubscription(deviceId, pushToken);
      },
      isDeviceForeground: (deviceId) => foregroundDeviceId === deviceId,
      getActiveRoutes: () => routes,
      relayUrl: "https://relay.example.com",
      retryDelayMs: 5,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as PushRelayPayload;
        if (failOnceCount > 0) {
          failOnceCount -= 1;
          return { ok: false, status: 503, json: async () => ({ error: "unavailable" }) };
        }
        if (force410ForToken === body.pushToken) {
          return {
            ok: false,
            status: 410,
            json: async () => ({ ok: false, status: "unregistered" }),
          };
        }
        delivered.push(body);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });

    try {
      // 1. Untrusted approval delivered to both; p2 is redacted; p1 gets encryptedRoutesHint; 503 retries cleanly
      hub.publish({
        kind: "untrusted_approval",
        projectId: "proj-secret",
        threadId: "thread-1",
        permissionId: "perm-1",
        trustLevel: "untrusted",
        title: "Approval required (untrusted): spawn_worker",
        body: "Run secret task",
      });
      await dispatcher.flush();

      expect(delivered).toHaveLength(2);
      const iosPayload = delivered.find((d) => d.pushToken === "apns-tok-1");
      const androidPayload = delivered.find((d) => d.pushToken === "fcm-tok-2");
      if (!iosPayload || !androidPayload || !iosPayload.encryptedRoutesHint) {
        throw new Error("Expected both push payloads and encryptedRoutesHint");
      }

      expect(iosPayload.hostId).toBe("01ARZ3NDEKTSV4RRFFQ69G5FAV");
      expect(iosPayload.privacyMode).toBe("summary");
      expect(iosPayload.title).toContain("spawn_worker");
      expect(iosPayload.permissionId).toBe("perm-1");
      expect(
        openRouteHint<{ hostId: string; routes: typeof routes }>(
          p1.routeHintKeyHex,
          iosPayload.encryptedRoutesHint,
        ),
      ).toEqual({ hostId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", routes });

      expect(androidPayload.hostId).toBe("01ARZ3NDEKTSV4RRFFQ69G5FAV");
      expect(androidPayload.privacyMode).toBe("redacted");
      expect(androidPayload.title).toBe("Approval required");
      expect(androidPayload.projectId).toBeNull();
      expect(androidPayload.permissionId).toBeUndefined();
      expect(androidPayload.body).not.toContain("secret");

      // 2. Foreground suppression + filter check (worker_finished disabled on p1, foreground suppresses p2)
      delivered.length = 0;
      for (const kind of ["worker_failed", "conflict_detected", "decision_requested"] as const) {
        hub.publish({
          kind,
          projectId: "proj-1",
          threadId: "thread-w",
          title: "Briefing",
          body: "update",
          ...(kind === "decision_requested" ? { decisionKind: "context_proposal" as const } : {}),
        });
      }
      await dispatcher.flush();
      expect(delivered).toHaveLength(0);
      foregroundDeviceId = p2.device.id;
      hub.publish({
        kind: "worker_finished",
        projectId: "proj-1",
        threadId: "thread-w",
        title: "Worker completed",
        body: "done",
      });
      await dispatcher.flush();
      expect(delivered).toHaveLength(0);

      // 3. Relay 410 unregistered deletes subscription row immediately
      foregroundDeviceId = null;
      force410ForToken = "fcm-tok-2";
      hub.publish({
        kind: "quota_failover",
        projectId: "proj-1",
        threadId: "thread-1",
        suggestionId: "sugg-1",
        title: "Failover",
        body: "Switch engine",
      });
      await dispatcher.flush();
      expect(mainDb.listPushSubscriptionsForDevice(p2.device.id)).toHaveLength(0);
      expect(mainDb.listPushSubscriptionsForDevice(p1.device.id)).toHaveLength(1);
    } finally {
      dispatcher.close();
      mainDb.close();
    }
  });

  it("emits permissionId/trustLevel, quota_failover, and reminder_triggered notifications from DaemonLifecycle", async () => {
    const mainDb = new MainDb(":memory:");
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const hub = new DesktopNotificationHub();
    const published: DesktopNotificationEvent[] = [];
    hub.subscribe((ev) => published.push(ev));

    const lifecycle = new DaemonLifecycle({
      commandQueue,
      notifications: hub,
      version: "0.1.0",
      startedAt: 1000,
      getWsPort: () => 43120,
      isSafeMode: () => false,
      interruptActiveTurns: async () => 0,
      onShutdownRequested: () => undefined,
    });

    try {
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-1",
          primaryThreadId: "coord-1",
          name: "Demo",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-1",
          threadId: "worker-1",
          role: "worker",
          origin: "spawned",
          title: "Worker 1",
          preferredEngine: "codex",
        },
      });
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "worker-1",
          userMessageId: "msg-u-1",
          turnId: "turn-1",
          text: "Do work",
        },
      });
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RequestPermission",
          projectId: "proj-1",
          threadId: "worker-1",
          turnId: "turn-1",
          permissionId: "perm-dl-1",
          engineGeneration: 1,
          acpRequestId: "acp-1",
          toolName: "write_file",
          toolKind: "fs",
          inputSummary: "Write file",
          trustLevel: "trusted",
        },
      });
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordQuotaFailure",
          projectId: "proj-1",
          threadId: "coord-1",
          engine: "claude",
          suggestionId: "sugg-quota-1",
          errorDetail: "429 quota exceeded",
        },
      });
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-1",
          threadId: "worker-2",
          role: "worker",
          origin: "spawned",
          title: "Worker 2",
          preferredEngine: "codex",
        },
      });
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "ScheduleReminder",
          projectId: "proj-1",
          threadId: "worker-2",
          remindAt: 2000,
          note: "Check deploy",
        },
      });
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "TriggerDueReminder",
          projectId: "proj-1",
          threadId: "worker-2",
          triggeredAt: 2000,
        },
      });

      expect(
        published.some(
          (e) =>
            e.kind === "permission_requested" &&
            e.permissionId === "perm-dl-1" &&
            e.trustLevel === "trusted",
        ),
      ).toBe(true);
      expect(
        published.some((e) => e.kind === "quota_failover" && e.suggestionId === "sugg-quota-1"),
      ).toBe(true);
      expect(published.some((e) => e.kind === "reminder_triggered")).toBe(true);
    } finally {
      lifecycle.close();
      mainDb.close();
    }
  });

  it("wires companion transports, QR pairing ticket issuance, push registration, and clean shutdown in startAnyProjectsServer", async () => {
    const dir = await makeTempDir();
    const spawnedCalls: Array<{ command: string; args: readonly string[] }> = [];
    const spawner = createSilentSpawner(spawnedCalls);

    const deliveredPush: PushRelayPayload[] = [];
    const server = await startAnyProjectsServer({
      dataDir: dir,
      port: 0,
      e2eeLanPort: 0,
      e2eeTunnelPort: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      hostName: "Workstation Mac",
      cloudflaredSpawner: spawner,
      cloudflaredFetch: async () => ({ ok: true, status: 200 }),
      mdnsSpawner: spawner,
      caffeinateSpawner: spawner,
      pushRelayUrl: "https://relay.example.com",
      pushFetch: async (_url, init) => {
        deliveredPush.push(JSON.parse(String(init?.body)) as PushRelayPayload);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });

    // Default boot has ALL remote transports OFF -> zero subprocesses spawned!
    expect(spawnedCalls).toHaveLength(0);
    expect(server.companionManager.getStatus()).toMatchObject({
      hostName: "Workstation Mac",
      lanEnabled: false,
      tailscaleEnabled: false,
      cloudflaredEnabled: false,
      sleepPolicy: "ac_only",
      caffeinateActive: false,
    });

    const localClient = connectLocalWs(server.wsUrl);
    await localClient.open();

    try {
      // Configure LAN + Cloudflared via WS command
      localClient.send({
        t: "command",
        commandId: "cmd-cfg-1",
        payload: {
          type: "ConfigureCompanionTransports",
          lanEnabled: true,
          cloudflaredEnabled: true,
          sleepPolicy: "always",
        },
      });

      const frames: ServerFrame[] = [];
      for (let i = 0; i < 12; i += 1) {
        const f = await localClient.nextFrame();
        frames.push(f);
        if (f.t === "command.ack" && f.commandId === "cmd-cfg-1") {
          break;
        }
      }
      expect(frames.some((f) => f.t === "command.ack" && f.commandId === "cmd-cfg-1")).toBe(true);
      expect(spawnedCalls.some((c) => c.command === "cloudflared")).toBe(true);
      if (process.platform === "darwin") {
        expect(spawnedCalls.some((c) => c.command === "/usr/bin/caffeinate")).toBe(true);
        expect(spawnedCalls.some((c) => c.command === "/usr/bin/dns-sd")).toBe(true);
      }

      // Issue mobile pairing ticket -> receives mobile.pairingTicketIssued strictly before ack
      localClient.send({
        t: "command",
        commandId: "cmd-qr-1",
        payload: {
          type: "IssueMobilePairingTicket",
          suggestedDeviceName: "My iPhone",
          scope: "full",
        },
      });
      const ticketFrame = await localClient.nextFrame();
      const ackFrame = await localClient.nextFrame();
      expect(ticketFrame.t).toBe("mobile.pairingTicketIssued");
      if (ticketFrame.t === "mobile.pairingTicketIssued") {
        expect(ticketFrame.qrPayload.hostId).toBe(server.hostIdentity.hostId);
        expect(ticketFrame.qrPayload.hostName).toBe("Workstation Mac");
        expect(ticketFrame.qrPayload.scope).toBe("full");
      }
      expect(ackFrame).toMatchObject({ t: "command.ack", commandId: "cmd-qr-1", ok: true });

      // Local client cannot invoke RegisterPushSubscription (must be paired remote device)
      localClient.send({
        t: "command",
        commandId: "cmd-push-local",
        payload: {
          type: "RegisterPushSubscription",
          platform: "ios",
          pushToken: "tok",
        },
      });
      const pushErr = await localClient.nextFrame();
      expect(pushErr).toMatchObject({
        t: "command.error",
        commandId: "cmd-push-local",
        code: "REMOTE_SCOPE_FORBIDDEN",
      });

      // Pair an E2EE mobile client and test RegisterPushSubscription + clientPresence + UnregisterPushSubscription
      if (ticketFrame.t !== "mobile.pairingTicketIssued") {
        throw new Error("Expected pairing ticket");
      }
      const lanPort = server.e2eeGateway.getLanPort();
      expect(lanPort).toBeGreaterThan(0);

      const subtle = globalThis.crypto.subtle;
      const toAb = (b: Uint8Array) =>
        b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
      const fromB64 = (s: string) => new Uint8Array(toAb(Buffer.from(s, "base64url")));
      const toB64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");

      const mWs = new WebSocket(`ws://127.0.0.1:${lanPort}/ws`);
      await new Promise<void>((resolve) => mWs.once("open", () => resolve()));
      const mQueue: unknown[] = [];
      const mWaiters: Array<(v: unknown) => void> = [];
      mWs.on("message", (raw) => {
        const msg: unknown = JSON.parse(
          typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8"),
        );
        const w = mWaiters.shift();
        if (w) w(msg);
        else mQueue.push(msg);
      });
      const nextM = () =>
        mQueue.length > 0
          ? Promise.resolve(mQueue.shift())
          : new Promise<unknown>((resolve) => mWaiters.push(resolve));

      const ecdhPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
        "deriveBits",
      ]);
      const clientEph = toB64(new Uint8Array(await subtle.exportKey("raw", ecdhPair.publicKey)));
      const clientNonce = toB64(globalThis.crypto.getRandomValues(new Uint8Array(32)));
      mWs.send(
        JSON.stringify({
          t: "e2ee.clientHello",
          protocol: COMPANION_E2EE_PROTOCOL,
          clientNonce,
          clientEphPubKey: clientEph,
        }),
      );
      const sHello = (await nextM()) as E2eeServerHelloFrame;
      const transcript = encodeHandshakeTranscript({
        protocol: COMPANION_E2EE_PROTOCOL,
        clientNonce,
        serverNonce: sHello.serverNonce,
        clientEphPubKey: clientEph,
        serverEphPubKey: sHello.serverEphPubKey,
      });
      const sEph = await subtle.importKey(
        "raw",
        fromB64(sHello.serverEphPubKey),
        { name: "ECDH", namedCurve: "P-256" },
        false,
        [],
      );
      const shared = await subtle.deriveBits(
        { name: "ECDH", public: sEph },
        ecdhPair.privateKey,
        256,
      );
      const salt = await subtle.digest("SHA-256", toAb(transcript));
      const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
      const c2s = await subtle.importKey(
        "raw",
        await subtle.deriveBits(
          { name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode("ap-e2ee-v1:c2s") },
          base,
          256,
        ),
        "AES-GCM",
        false,
        ["encrypt"],
      );
      const s2c = await subtle.importKey(
        "raw",
        await subtle.deriveBits(
          { name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode("ap-e2ee-v1:s2c") },
          base,
          256,
        ),
        "AES-GCM",
        false,
        ["decrypt"],
      );
      let sSeq = 0;
      const sendBox = async (payload: unknown) => {
        const seq = sSeq++;
        const iv = new Uint8Array(12);
        new DataView(iv.buffer).setBigUint64(4, BigInt(seq), false);
        const ct = new Uint8Array(
          await subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(E2EE_BOX_AAD) },
            c2s,
            new TextEncoder().encode(JSON.stringify(payload)),
          ),
        );
        mWs.send(JSON.stringify({ t: "e2ee.box", seq, iv: toB64(iv), ct: toB64(ct) }));
      };
      const recvBox = async (): Promise<unknown> => {
        for (;;) {
          const box = (await nextM()) as E2eeBoxFrame;
          const pt = await subtle.decrypt(
            {
              name: "AES-GCM",
              iv: fromB64(box.iv),
              additionalData: new TextEncoder().encode(E2EE_BOX_AAD),
            },
            s2c,
            fromB64(box.ct),
          );
          const msg = JSON.parse(new TextDecoder().decode(pt)) as { readonly t?: string };
          if (msg.t === "system") {
            continue;
          }
          return msg;
        }
      };

      const devPair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
      ]);
      const devPub = toB64(new Uint8Array(await subtle.exportKey("spki", devPair.publicKey)));
      await sendBox({
        t: "e2ee.auth.pair",
        ticketId: ticketFrame.qrPayload.ticketId,
        ticketSecret: ticketFrame.qrPayload.ticketSecret,
        deviceName: "Paired iPhone",
        devicePubKey: devPub,
        platform: "ios",
      });
      const authOk = (await recvBox()) as E2eeServerAuthOkPayload;
      expect(authOk.t).toBe("e2ee.auth.ok");

      // Register push subscription bound to authenticated deviceId
      await sendBox({
        t: "command",
        commandId: "cmd-reg-push",
        payload: {
          type: "RegisterPushSubscription",
          platform: "ios",
          pushToken: "apns-live-1",
          privacyMode: "summary",
        },
      });
      const regAck = (await recvBox()) as ServerFrame;
      expect(regAck).toMatchObject({ t: "command.ack", commandId: "cmd-reg-push", ok: true });
      expect(server.mainDb.listPushSubscriptionsForDevice(authOk.deviceId)).toHaveLength(1);

      // SSRF check: unapproved relayUrl rejected cleanly on RegisterPushSubscription
      await sendBox({
        t: "command",
        commandId: "cmd-reg-ssrf",
        payload: {
          type: "RegisterPushSubscription",
          platform: "ios",
          pushToken: "apns-ssrf",
          relayUrl: "http://169.254.169.254/latest/meta-data",
        },
      });
      const ssrfErr = (await recvBox()) as ServerFrame;
      expect(ssrfErr).toMatchObject({ t: "command.error", commandId: "cmd-reg-ssrf" });

      // Foreground=true suppresses push delivery (deadline poll instead of fixed sleep)
      await sendBox({ t: "clientPresence", foreground: true });
      await vi.waitFor(() => {
        expect(server.wsGateway.isDeviceForeground(authOk.deviceId)).toBe(true);
      });
      server.notificationHub.publish({
        kind: "worker_finished",
        projectId: "proj-1",
        title: "Suppressed",
        body: "in foreground",
      });
      await server.pushDispatcher.flush();
      expect(deliveredPush).toHaveLength(0);

      // Foreground=false delivers push notification
      await sendBox({ t: "clientPresence", foreground: false });
      await vi.waitFor(() => {
        expect(server.wsGateway.isDeviceForeground(authOk.deviceId)).toBe(false);
      });
      server.notificationHub.publish({
        kind: "worker_finished",
        projectId: "proj-1",
        title: "Delivered",
        body: "in background",
      });
      await server.pushDispatcher.flush();
      expect(deliveredPush).toHaveLength(1);
      expect(deliveredPush[0]?.pushToken).toBe("apns-live-1");
      expect(deliveredPush[0]?.hostId).toBe(server.hostIdentity.hostId);

      // Unregister deletes row for authenticated device
      await sendBox({
        t: "command",
        commandId: "cmd-unreg-push",
        payload: { type: "UnregisterPushSubscription", pushToken: "apns-live-1" },
      });
      const unregAck = (await recvBox()) as ServerFrame;
      expect(unregAck).toMatchObject({ t: "command.ack", commandId: "cmd-unreg-push", ok: true });
      expect(server.mainDb.listPushSubscriptionsForDevice(authOk.deviceId)).toHaveLength(0);

      mWs.close();
    } finally {
      localClient.ws.close();
      await server.shutdown();
    }
  });

  it("re-validates queued push jobs on retry (revocation, redacted switch), retries 429 Retry-After, unblocks flush() on close(), survives LAN EADDRINUSE, and clears stale foreground via heartbeat", async () => {
    const dir = await makeTempDir();
    const mainDb = new MainDb(":memory:");
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const pairing = new DevicePairingService({ store: mainDb });
    const hub = new DesktopNotificationHub();

    const makeDevPub = async () =>
      Buffer.from(
        await globalThis.crypto.subtle.exportKey(
          "spki",
          (
            await globalThis.crypto.subtle.generateKey(
              { name: "ECDSA", namedCurve: "P-256" },
              true,
              ["sign"],
            )
          ).publicKey,
        ),
      ).toString("base64url");

    const dRevoke = pairing.registerE2eeDevice({
      deviceName: "RevokeQueued",
      scope: "supervisor",
      publicKeySpkiBase64Url: await makeDevPub(),
    });
    const dRedact = pairing.registerE2eeDevice({
      deviceName: "SwitchToRedacted",
      scope: "supervisor",
      publicKeySpkiBase64Url: await makeDevPub(),
    });

    mainDb.upsertPushSubscription({
      deviceId: dRevoke.device.id,
      platform: "ios",
      pushToken: "tok-revoke",
      privacyMode: "summary",
      filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      updatedAt: 200,
    });
    mainDb.upsertPushSubscription({
      deviceId: dRedact.device.id,
      platform: "ios",
      pushToken: "tok-redact",
      privacyMode: "summary",
      filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      updatedAt: 100,
    });

    // Block in-flight on job 1? Better: return 429 on first attempt for dRevoke, mutate DB during retry wait!
    let calls = 0;
    const delivered: PushRelayPayload[] = [];
    let releaseFirst429!: () => void;
    const first429Started = new Promise<void>((r) => {
      releaseFirst429 = r;
    });
    const dispatcher = new PushNotificationDispatcher({
      hostId: "host-reval",
      notificationHub: hub,
      listActiveSubscriptions: (nowMs) => mainDb.listActivePushSubscriptions(nowMs),
      deleteSubscription: (id, tok) => mainDb.deletePushSubscription(id, tok),
      isDeviceForeground: () => false,
      getActiveRoutes: () => [],
      relayUrl: "https://relay.example.com",
      retryDelayMs: 5,
      maxRetries: 1,
      fetchFn: async (_url, init) => {
        calls += 1;
        const payload = JSON.parse(String(init?.body)) as PushRelayPayload;
        if (calls === 1) {
          // While queued dRedact waits behind dRevoke's 429 backoff:
          // 1) revoke dRevoke so its retry must NOT send!
          // 2) switch dRedact to redacted so its retry sends redacted, NOT stale summary!
          pairing.revokeDevice(dRevoke.device.id);
          mainDb.upsertPushSubscription({
            deviceId: dRedact.device.id,
            platform: "ios",
            pushToken: "tok-redact",
            privacyMode: "redacted",
            filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
            updatedAt: 200,
          });
          releaseFirst429();
          return {
            ok: false,
            status: 429,
            headers: new Headers({ "retry-after": "0" }),
            json: async () => ({ error: "rate_limited" }),
          };
        }
        delivered.push(payload);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });

    hub.publish({
      kind: "worker_finished",
      projectId: "proj-1",
      title: "Secret Title",
      body: "Secret Body",
    });
    await first429Started;
    await dispatcher.flush();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.pushToken).toBe("tok-redact");
    expect(delivered[0]?.privacyMode).toBe("redacted");
    expect(delivered[0]?.title).toBe("Worker update");
    expect(delivered[0]?.hostId).toBe("host-reval");
    dispatcher.close();

    // close() during long backoff resolves pending flush() immediately
    const hangDispatcher = new PushNotificationDispatcher({
      hostId: "host-close",
      notificationHub: hub,
      listActiveSubscriptions: () => [
        {
          deviceId: dRedact.device.id,
          platform: "ios",
          pushToken: "tok-redact",
          privacyMode: "redacted",
          filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
          appVersion: null,
          relayUrl: null,
          updatedAt: 300,
          routeHintKeyHex: null,
        },
      ],
      deleteSubscription: () => undefined,
      isDeviceForeground: () => false,
      getActiveRoutes: () => [],
      relayUrl: "https://relay.example.com",
      retryDelayMs: 60_000,
      maxRetries: 2,
      fetchFn: async () => ({
        ok: false,
        status: 503,
        json: async () => ({ error: "unavailable" }),
      }),
    });
    hub.publish({
      kind: "worker_finished",
      projectId: "proj-1",
      title: "T",
      body: "B",
    });
    const flushP = hangDispatcher.flush();
    await new Promise((r) => setTimeout(r, 15));
    hangDispatcher.close();
    await flushP;

    // CompanionTransportManager survives EADDRINUSE on LAN bind during initialize(), and rejects configure() after close()
    const occupier = createServer();
    await new Promise<void>((resolve) => occupier.listen(0, "127.0.0.1", resolve));
    const occupiedPort = (occupier.address() as AddressInfo).port;
    const hostIdentity = await loadOrCreateHostIdentity(dir);
    mainDb.saveCompanionSettings({
      lanEnabled: true,
      tailscaleEnabled: false,
      cloudflaredEnabled: false,
      cloudflaredMode: { kind: "quick" },
      sleepPolicy: "ac_only",
      updatedAt: 1,
    });
    const wsGateway = new WsGateway({
      epoch: "epoch-hb",
      mainDb,
      commandQueue,
      port: 0,
      remoteAuthenticator: {
        authenticate: () => null,
        isDeviceActive: () => true,
      },
      remoteHeartbeatIntervalMs: 30,
    });
    const e2eeGw = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Busy Mac",
      getActiveRoutes: () => [],
      devicePairing: pairing,
      attachClient: (ws, ctx) => wsGateway.attachExternalAuthenticatedClient(ws, ctx),
      lanHost: "127.0.0.1",
      defaultLanPort: occupiedPort,
      tunnelPort: 0,
    });
    const cfSvc = new CloudflaredService({ spawner: createSilentSpawner([]) });
    const mdnsSvc = new MdnsAdvertiser({ platform: "linux" });
    const caffSvc = new CaffeinateService({ platform: "linux" });
    const tsSvc = new TailscaleService({
      runner: async () => ({ stdout: "{}", stderr: "", exitCode: 0 }),
    });
    const manager = new CompanionTransportManager({
      mainDb,
      hostIdentity,
      hostName: "Busy Mac",
      e2eeGateway: e2eeGw,
      cloudflared: cfSvc,
      mdns: mdnsSvc,
      tailscale: tsSvc,
      caffeinate: caffSvc,
      getCachedTailscaleStatus: () => null,
      setCachedTailscaleStatus: () => undefined,
      getActiveTurnCount: () => 0,
      lanPort: occupiedPort,
      tunnelPort: 0,
    });
    const initStatus = await manager.initialize();
    expect(initStatus.lanPort).toBeNull();
    expect(initStatus.lanError).toBeTruthy();
    await manager.close();
    await expect(manager.configure({ lanEnabled: false })).rejects.toThrow(/closed/);
    await new Promise<void>((resolve) => occupier.close(() => resolve()));

    // WsGateway ping/pong heartbeat terminates unresponsive remote socket and clears foreground: true
    await wsGateway.start();
    const silentRemote = new EventEmitter() as unknown as WebSocket & {
      readyState: number;
      terminated: boolean;
      ping: () => void;
      terminate: () => void;
      send: () => void;
      close: () => void;
    };
    silentRemote.readyState = WebSocket.OPEN;
    silentRemote.terminated = false;
    silentRemote.send = () => undefined;
    silentRemote.close = () => undefined;
    silentRemote.ping = () => {
      // Unresponsive: intentionally emit NO pong!
    };
    silentRemote.terminate = () => {
      silentRemote.terminated = true;
      silentRemote.readyState = WebSocket.CLOSED;
      (silentRemote as unknown as EventEmitter).emit("close", 1006, Buffer.alloc(0));
    };
    wsGateway.attachExternalAuthenticatedClient(silentRemote, {
      mode: "remote",
      scope: "supervisor",
      deviceId: dRedact.device.id,
      deviceName: "Silent Phone",
    });
    (silentRemote as unknown as EventEmitter).emit(
      "message",
      Buffer.from(JSON.stringify({ t: "clientPresence", foreground: true })),
    );
    expect(wsGateway.isDeviceForeground(dRedact.device.id)).toBe(true);
    await vi.waitFor(() => {
      expect(silentRemote.terminated).toBe(true);
      expect(wsGateway.isDeviceForeground(dRedact.device.id)).toBe(false);
    });

    await wsGateway.close();
    mainDb.close();
  });

  it("schedules Retry-After non-blockingly per job, enforces redirect=error, and avoids deleting re-registered relay subscriptions on 410", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      const mainDb = new MainDb(":memory:");
      const hub = new DesktopNotificationHub();
      const pairing = new DevicePairingService({ store: mainDb });
      const genPub = async () => {
        const kp = await globalThis.crypto.subtle.generateKey(
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["sign", "verify"],
        );
        return Buffer.from(await globalThis.crypto.subtle.exportKey("spki", kp.publicKey)).toString(
          "base64url",
        );
      };

      const devA = pairing.registerE2eeDevice({
        deviceName: "RateLimited",
        scope: "supervisor",
        publicKeySpkiBase64Url: await genPub(),
      });
      const devB = pairing.registerE2eeDevice({
        deviceName: "OtherRelay",
        scope: "supervisor",
        publicKeySpkiBase64Url: await genPub(),
      });

      mainDb.upsertPushSubscription({
        deviceId: devA.device.id,
        platform: "ios",
        pushToken: "tok-a",
        privacyMode: "summary",
        filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
        relayUrl: "https://relay-a.example.com",
        updatedAt: 200,
      });
      mainDb.upsertPushSubscription({
        deviceId: devB.device.id,
        platform: "ios",
        pushToken: "tok-b",
        privacyMode: "summary",
        filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
        relayUrl: "https://relay-b.example.com",
        updatedAt: 100,
      });

      const sentLog: Array<{
        url: string;
        token: string;
        redirect: string | undefined;
        at: number;
      }> = [];
      let devACalls = 0;

      const dispatcher = new PushNotificationDispatcher({
        hostId: "host-nonblock",
        notificationHub: hub,
        listActiveSubscriptions: (nowMs) => mainDb.listActivePushSubscriptions(nowMs),
        deleteSubscription: (id, tok, relay) => mainDb.deletePushSubscription(id, tok, relay),
        isDeviceForeground: () => false,
        getActiveRoutes: () => [],
        allowedRelayUrls: ["https://relay-a.example.com", "https://relay-b.example.com"],
        maxRetries: 1,
        retryDelayMs: 50,
        fetchFn: async (input, init) => {
          const url = String(input);
          const payload = JSON.parse(String(init?.body)) as PushRelayPayload;
          sentLog.push({
            url,
            token: payload.pushToken,
            redirect: init?.redirect,
            at: Date.now(),
          });
          if (payload.pushToken === "tok-a") {
            devACalls += 1;
            if (devACalls === 1) {
              return {
                ok: false,
                status: 429,
                headers: new Headers({ "retry-after": "5" }),
                json: async () => ({ error: "rate_limited" }),
              };
            }
          }
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      });

      hub.publish({
        kind: "worker_finished",
        projectId: "proj-nb",
        title: "Non-blocking retry",
        body: "Done",
      });

      // Allow microtasks for devA first 429 and devB immediate dispatch without advancing 5s timer
      await vi.advanceTimersByTimeAsync(100);
      expect(sentLog.map((s) => `${s.token}@${s.url}`)).toEqual([
        "tok-a@https://relay-a.example.com/v1/push",
        "tok-b@https://relay-b.example.com/v1/push",
      ]);
      expect(sentLog.every((s) => s.redirect === "error")).toBe(true);

      // Before 5000ms Retry-After expires, tok-a has NOT retried yet
      await vi.advanceTimersByTimeAsync(4_500);
      expect(devACalls).toBe(1);

      // Once 5000ms elapses, tok-a retries with the same token
      await vi.advanceTimersByTimeAsync(500);
      await dispatcher.flush();
      expect(devACalls).toBe(2);
      expect(sentLog.map((s) => s.token)).toEqual(["tok-a", "tok-b", "tok-a"]);
      dispatcher.close();

      // Conditional 410 delete: if device re-registered same token to relay B before relay A 410 arrives, preserve relay B row
      mainDb.upsertPushSubscription({
        deviceId: devA.device.id,
        platform: "ios",
        pushToken: "tok-a",
        privacyMode: "summary",
        filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
        relayUrl: "https://relay-b.example.com",
        updatedAt: 300,
      });
      const reregDispatcher = new PushNotificationDispatcher({
        hostId: "host-cond-del",
        notificationHub: hub,
        listActiveSubscriptions: () => [
          {
            deviceId: devA.device.id,
            platform: "ios",
            pushToken: "tok-a",
            privacyMode: "summary",
            filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
            appVersion: null,
            routeHintKeyHex: null,
            relayUrl: "https://relay-a.example.com",
            updatedAt: 200,
          },
        ],
        deleteSubscription: (id, tok, relay, updatedAt) =>
          mainDb.deletePushSubscription(id, tok, relay, updatedAt),
        isDeviceForeground: () => false,
        getActiveRoutes: () => [],
        allowedRelayUrls: ["https://relay-a.example.com"],
        fetchFn: async () => ({
          ok: false,
          status: 410,
          json: async () => ({ status: "unregistered" }),
        }),
      });
      hub.publish({
        kind: "worker_finished",
        projectId: "proj-del",
        title: "Stale 410",
        body: "Ignore",
      });
      await vi.advanceTimersByTimeAsync(10);
      await reregDispatcher.flush();
      expect(mainDb.listPushSubscriptionsForDevice(devA.device.id)).toHaveLength(1);
      expect(mainDb.listPushSubscriptionsForDevice(devA.device.id)[0]?.relayUrl).toBe(
        "https://relay-b.example.com",
      );

      // Also verify updatedAt guard on the SAME relay prevents stale 410 from wiping a fresher re-registration
      mainDb.upsertPushSubscription({
        deviceId: devA.device.id,
        platform: "ios",
        pushToken: "tok-a",
        privacyMode: "summary",
        filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
        relayUrl: "https://relay-a.example.com",
        updatedAt: 999,
      });
      hub.publish({
        kind: "worker_finished",
        projectId: "proj-del-same-relay",
        title: "Stale same-relay 410",
        body: "Ignore",
      });
      await vi.advanceTimersByTimeAsync(10);
      await reregDispatcher.flush();
      expect(mainDb.listPushSubscriptionsForDevice(devA.device.id)).toHaveLength(1);
      expect(mainDb.listPushSubscriptionsForDevice(devA.device.id)[0]?.updatedAt).toBe(999);
      reregDispatcher.close();
      mainDb.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers distinct targets concurrently when maxConcurrency > 1 while serializing same-target jobs", async () => {
    const mainDb = new MainDb(":memory:");
    const hub = new DesktopNotificationHub();
    const pairing = new DevicePairingService({ store: mainDb });
    const genPub = async () => {
      const kp = await globalThis.crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      );
      return Buffer.from(await globalThis.crypto.subtle.exportKey("spki", kp.publicKey)).toString(
        "base64url",
      );
    };
    const devSlow = pairing.registerE2eeDevice({
      deviceName: "Slow Phone",
      scope: "full",
      publicKeySpkiBase64Url: await genPub(),
    });
    const devFast = pairing.registerE2eeDevice({
      deviceName: "Fast Phone",
      scope: "full",
      publicKeySpkiBase64Url: await genPub(),
    });
    for (const [dev, tok] of [
      [devSlow, "tok-slow"],
      [devFast, "tok-fast"],
    ] as const) {
      mainDb.upsertPushSubscription({
        deviceId: dev.device.id,
        platform: "ios",
        pushToken: tok,
        privacyMode: "summary",
        filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
        relayUrl: "https://relay.example.com",
        updatedAt: 100,
      });
    }

    let releaseSlow!: () => void;
    const slowBlocked = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const order: string[] = [];
    const lookupCalls: string[] = [];

    const dispatcher = new PushNotificationDispatcher({
      hostId: "host-conc",
      notificationHub: hub,
      listActiveSubscriptions: () => mainDb.listActivePushSubscriptions(Date.now()),
      getActiveSubscription: (deviceId, pushToken) => {
        lookupCalls.push(`${deviceId}:${pushToken}`);
        return mainDb.getActivePushSubscription(deviceId, pushToken, Date.now());
      },
      deleteSubscription: (id, tok, relay, updatedAt) =>
        mainDb.deletePushSubscription(id, tok, relay, updatedAt),
      isDeviceForeground: () => false,
      getActiveRoutes: () => [],
      relayUrl: "https://relay.example.com",
      maxConcurrency: 4,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          pushToken: string;
          title: string;
        };
        order.push(`start:${body.pushToken}:${body.title}`);
        if (body.pushToken === "tok-slow") {
          await slowBlocked;
        }
        order.push(`end:${body.pushToken}:${body.title}`);
        return { ok: true, status: 200, json: async () => ({ status: "sent" }) };
      },
    });

    hub.publish({
      kind: "worker_finished",
      projectId: "proj-conc",
      title: "Event1",
      body: "Body1",
    });

    // Fast target must complete BEFORE slow target is unblocked (no head-of-line blocking)
    await vi.waitFor(() => {
      expect(order).toContain("end:tok-fast:Event1");
    });
    expect(order).not.toContain("end:tok-slow:Event1");
    expect(lookupCalls.length).toBeGreaterThanOrEqual(2);

    releaseSlow();
    await dispatcher.flush();
    expect(order).toContain("end:tok-slow:Event1");
    dispatcher.close();
    mainDb.close();
  });

  it("schedules retry wakeup timer while another target remains in-flight when concurrency slots are available", async () => {
    const mainDb = new MainDb(":memory:");
    const pairing = new DevicePairingService({ store: mainDb });
    const hub = new DesktopNotificationHub();
    const genPub = async () => {
      const kp = await globalThis.crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      );
      return Buffer.from(await globalThis.crypto.subtle.exportKey("spki", kp.publicKey)).toString(
        "base64url",
      );
    };
    const devSlow = pairing.registerE2eeDevice({
      deviceName: "Slow Retry",
      scope: "supervisor",
      publicKeySpkiBase64Url: await genPub(),
    });
    const devRetry = pairing.registerE2eeDevice({
      deviceName: "Fast Retry",
      scope: "supervisor",
      publicKeySpkiBase64Url: await genPub(),
    });
    for (const [deviceId, token] of [
      [devSlow.device.id, "tok-slow"],
      [devRetry.device.id, "tok-retry"],
    ] as const) {
      mainDb.upsertPushSubscription({
        deviceId,
        platform: "ios",
        pushToken: token,
        privacyMode: "summary",
        filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
        relayUrl: "https://relay.example.com",
        updatedAt: 100,
      });
    }

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let retryAttempts = 0;
    const completed: string[] = [];

    const dispatcher = new PushNotificationDispatcher({
      hostId: "host-retry-wakeup",
      notificationHub: hub,
      listActiveSubscriptions: () => mainDb.listActivePushSubscriptions(Date.now()),
      getActiveSubscription: (deviceId, pushToken) =>
        mainDb.getActivePushSubscription(deviceId, pushToken, Date.now()),
      deleteSubscription: (id, tok, relay, updatedAt) =>
        mainDb.deletePushSubscription(id, tok, relay, updatedAt),
      isDeviceForeground: () => false,
      getActiveRoutes: () => [],
      relayUrl: "https://relay.example.com",
      maxConcurrency: 2,
      retryDelayMs: 20,
      maxRetries: 1,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { pushToken: string };
        if (body.pushToken === "tok-slow") {
          await slowGate;
          completed.push("tok-slow");
          return { ok: true, status: 200, json: async () => ({ status: "sent" }) };
        }
        retryAttempts += 1;
        if (retryAttempts === 1) {
          return { ok: false, status: 503, json: async () => ({ status: "error" }) };
        }
        completed.push("tok-retry");
        return { ok: true, status: 200, json: async () => ({ status: "sent" }) };
      },
    });

    hub.publish({
      kind: "worker_finished",
      projectId: "proj-retry-wakeup",
      title: "Event",
      body: "Body",
    });

    // Retry target must fire its backoff wakeup and complete while tok-slow is still blocked.
    await vi.waitFor(
      () => {
        expect(completed).toContain("tok-retry");
      },
      { timeout: 1_500 },
    );
    expect(retryAttempts).toBe(2);
    expect(completed).not.toContain("tok-slow");

    releaseSlow();
    await dispatcher.flush();
    expect(completed).toEqual(["tok-retry", "tok-slow"]);
    dispatcher.close();

    // Exception in getActiveRoutes() must not drop queued push jobs or wedge flush()/target lock
    const fallbackDelivered: string[] = [];
    const fallbackDispatcher = new PushNotificationDispatcher({
      hostId: "host-routes-throw",
      notificationHub: hub,
      listActiveSubscriptions: () => mainDb.listActivePushSubscriptions(Date.now()),
      getActiveSubscription: (deviceId, pushToken) =>
        mainDb.getActivePushSubscription(deviceId, pushToken, Date.now()),
      deleteSubscription: (id, tok, relay, updatedAt) =>
        mainDb.deletePushSubscription(id, tok, relay, updatedAt),
      isDeviceForeground: () => false,
      getActiveRoutes: () => {
        throw new Error("networkInterfaces unavailable");
      },
      relayUrl: "https://relay.example.com",
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { pushToken: string };
        fallbackDelivered.push(body.pushToken);
        return { ok: true, status: 200, json: async () => ({ status: "sent" }) };
      },
    });
    hub.publish({
      kind: "worker_finished",
      projectId: "proj-routes-throw",
      title: "Fallback",
      body: "Delivered without route hint",
    });
    await fallbackDispatcher.flush();
    expect(fallbackDelivered.sort()).toEqual(["tok-retry", "tok-slow"]);
    fallbackDispatcher.close();

    // When maxConcurrency slots are full, drainQueue must NOT perform O(Q) lookups for deferred jobs
    let releaseSingle!: () => void;
    const singleGate = new Promise<void>((resolve) => {
      releaseSingle = resolve;
    });
    let pointLookupCount = 0;
    const cappedDispatcher = new PushNotificationDispatcher({
      hostId: "host-cap-lookups",
      notificationHub: hub,
      listActiveSubscriptions: () => mainDb.listActivePushSubscriptions(Date.now()),
      getActiveSubscription: (deviceId, pushToken) => {
        pointLookupCount += 1;
        return mainDb.getActivePushSubscription(deviceId, pushToken, Date.now());
      },
      deleteSubscription: (id, tok, relay, updatedAt) =>
        mainDb.deletePushSubscription(id, tok, relay, updatedAt),
      isDeviceForeground: () => false,
      getActiveRoutes: () => [],
      relayUrl: "https://relay.example.com",
      maxConcurrency: 1,
      fetchFn: async () => {
        await singleGate;
        return { ok: true, status: 200, json: async () => ({ status: "sent" }) };
      },
    });
    hub.publish({
      kind: "worker_finished",
      projectId: "proj-cap",
      title: "Cap",
      body: "Bounded lookups",
    });
    // Only 1 of the 2 queued targets should be looked up while the single slot is occupied,
    // and additional enqueues while saturated must skip O(Q) queue rebuilding.
    expect(pointLookupCount).toBe(1);
    const pendingRefWhileFull = (cappedDispatcher as unknown as { pendingJobs: unknown[] })
      .pendingJobs;
    hub.publish({
      kind: "worker_finished",
      projectId: "proj-cap-2",
      title: "Cap 2",
      body: "No O(Q) rebuild while saturated",
    });
    expect(pointLookupCount).toBe(1);
    expect((cappedDispatcher as unknown as { pendingJobs: unknown[] }).pendingJobs).toBe(
      pendingRefWhileFull,
    );
    releaseSingle();
    await cappedDispatcher.flush();
    expect(pointLookupCount).toBe(4);
    cappedDispatcher.close();

    // Re-pairing the same physical phone (same pushToken, new deviceId) atomically replaces the
    // stale deviceId's push subscription so only 1 notification is sent with the new privacyMode,
    // and unregistering from the new deviceId clears stale rows even when push was toggled off.
    const oldDev = pairing.registerE2eeDevice({
      deviceName: "Phone Old",
      scope: "full",
      publicKeySpkiBase64Url: await genPub(),
    }).device;
    const newDev = pairing.registerE2eeDevice({
      deviceName: "Phone New",
      scope: "full",
      publicKeySpkiBase64Url: await genPub(),
    }).device;
    mainDb.upsertPushSubscription({
      deviceId: oldDev.id,
      platform: "ios",
      pushToken: "tok-repaired-same-phone",
      privacyMode: "summary",
      filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      updatedAt: Date.now(),
    });
    mainDb.upsertPushSubscription({
      deviceId: newDev.id,
      platform: "ios",
      pushToken: "tok-repaired-same-phone",
      privacyMode: "redacted",
      filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      updatedAt: Date.now() + 1,
    });
    const repairedActive = mainDb
      .listActivePushSubscriptions(Date.now() + 2)
      .filter((s) => s.pushToken === "tok-repaired-same-phone");
    expect(repairedActive).toHaveLength(1);
    expect(repairedActive[0]?.deviceId).toBe(newDev.id);
    expect(repairedActive[0]?.privacyMode).toBe("redacted");

    // Delayed RegisterPushSubscription from OLDER pairing (`oldDev`) MUST NOT overwrite `newDev`
    // or downgrade privacyMode back from `redacted` to `summary`!
    mainDb.upsertPushSubscription({
      deviceId: oldDev.id,
      platform: "ios",
      pushToken: "tok-repaired-same-phone",
      privacyMode: "summary",
      filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      updatedAt: Date.now() + 2,
    });
    const afterDelayedOldReg = mainDb
      .listActivePushSubscriptions(Date.now() + 3)
      .filter((s) => s.pushToken === "tok-repaired-same-phone");
    expect(afterDelayedOldReg).toHaveLength(1);
    expect(afterDelayedOldReg[0]?.deviceId).toBe(newDev.id);
    expect(afterDelayedOldReg[0]?.privacyMode).toBe("redacted");

    // Delayed unregister from the OLDER pairing (`oldDev`) MUST NOT delete `newDev`'s newer subscription!
    const staleDeleteCount = mainDb.deletePushSubscriptionsForDeviceOrToken(
      oldDev.id,
      "tok-repaired-same-phone",
    );
    expect(staleDeleteCount).toBe(0);
    expect(
      mainDb
        .listActivePushSubscriptions(Date.now() + 2)
        .filter((s) => s.pushToken === "tok-repaired-same-phone"),
    ).toHaveLength(1);

    // Unregister from a third re-paired deviceId with push OFF clears the stale token row too
    const thirdDev = pairing.registerE2eeDevice({
      deviceName: "Phone Third",
      scope: "full",
      publicKeySpkiBase64Url: await genPub(),
    }).device;
    const deletedCount = mainDb.deletePushSubscriptionsForDeviceOrToken(
      thirdDev.id,
      "tok-repaired-same-phone",
    );
    expect(deletedCount).toBe(1);
    expect(
      mainDb
        .listActivePushSubscriptions(Date.now() + 3)
        .filter((s) => s.pushToken === "tok-repaired-same-phone"),
    ).toHaveLength(0);

    // Even AFTER thirdDev unregistered (0 rows in device_push_subscriptions), delayed
    // RegisterPushSubscription from older pairings (`oldDev` / `newDev`) MUST stay blocked!
    mainDb.upsertPushSubscription({
      deviceId: oldDev.id,
      platform: "ios",
      pushToken: "tok-repaired-same-phone",
      privacyMode: "summary",
      filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      updatedAt: Date.now() + 4,
    });
    expect(
      mainDb
        .listActivePushSubscriptions(Date.now() + 5)
        .filter((s) => s.pushToken === "tok-repaired-same-phone"),
    ).toHaveLength(0);

    // Token-scoped unregister for a rotated old token MUST NOT delete the same device's new token
    mainDb.upsertPushSubscription({
      deviceId: thirdDev.id,
      platform: "ios",
      pushToken: "tok-rotated-old",
      privacyMode: "summary",
      filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      updatedAt: Date.now() + 6,
    });
    mainDb.upsertPushSubscription({
      deviceId: thirdDev.id,
      platform: "ios",
      pushToken: "tok-rotated-new",
      privacyMode: "redacted",
      filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
      updatedAt: Date.now() + 7,
    });
    expect(
      mainDb.deletePushSubscriptionsForDeviceOrToken(
        thirdDev.id,
        "tok-rotated-old",
        Date.now() + 8,
      ),
    ).toBe(1);
    const remainingRotated = mainDb.listPushSubscriptionsForDevice(thirdDev.id);
    expect(remainingRotated.map((r) => r.pushToken)).toEqual(["tok-rotated-new"]);
    mainDb.close();
  });
});
