import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_E2EE_PROTOCOL,
  type E2eeBoxFrame,
  type E2eeServerAuthOkPayload,
  type E2eeServerAuthRejectedPayload,
  type E2eeServerHelloFrame,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { wirePhase5GatewayAndLifecycle } from "../src/phase5-wiring.js";
import {
  E2EE_BOX_AAD,
  encodeHandshakeTranscript,
  loadOrCreateHostIdentity,
} from "../src/remote/e2ee-crypto.js";
import { E2eeCompanionGateway } from "../src/remote/e2ee-gateway.js";
import { DevicePairingService } from "../src/remote/pairing.js";
import { TailscaleService } from "../src/remote/tailscale.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { ControlSocketServer, DesktopNotificationHub } from "../src/runtime/control-socket.js";
import { DaemonLifecycle } from "../src/runtime/daemon-lifecycle.js";
import { InboxScheduler } from "../src/runtime/inbox-scheduler.js";
import { SubscriptionRunner } from "../src/subscriptions/runner.js";
import { WsGateway } from "../src/ws/gateway.js";
import { classifyConnection } from "../src/ws/remote-auth.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "anyprojects-p6-gw-"));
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

function httpGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

function connectWsExpectHttpError(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error("Expected upgrade rejection, but WebSocket opened"));
    });
    ws.once("error", () => {
      // unexpected-response already resolves
    });
  });
}

function toAb(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function fromB64Url(s: string): Uint8Array<ArrayBuffer> {
  const b = Buffer.from(s, "base64url");
  return new Uint8Array(toAb(b));
}

function toB64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function buildIv(seq: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(seq), false);
  return iv;
}

describe("Phase 6 E2EE Gateway security, separation, and remote-auth ?client=mobile", () => {
  it("classifies ?client=mobile on loopback as remote even without proxy headers", () => {
    const res = classifyConnection({
      url: "/ws?client=mobile",
      headers: { host: "127.0.0.1:43120", origin: "capacitor://localhost" },
      socket: { remoteAddress: "127.0.0.1" },
    });
    expect(res).toEqual({
      kind: "remote",
      token: null,
      reason: "mobile client requested",
    });
  });

  it("rejects /health leaks, ?token=, Authorization Bearer, plaintext frames, and enforces rate limit", async () => {
    const dir = await makeTempDir();
    const hostIdentity = await loadOrCreateHostIdentity(dir);
    const mainDb = new MainDb(":memory:");
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const devicePairing = new DevicePairingService({ store: mainDb });
    const wsGateway = new WsGateway({ epoch: "epoch-sec", mainDb, commandQueue });

    const e2eeGateway = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Sec Mac",
      getActiveRoutes: () => [],
      devicePairing,
      attachClient: (ws, ctx) => wsGateway.attachExternalAuthenticatedClient(ws, ctx),
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
      rateLimitMaxAttempts: 3,
      rateLimitWindowMs: 60_000,
    });

    await e2eeGateway.reconfigure({ lanEnabled: true, tunnelListenerEnabled: true, lanPort: 0 });
    const lanPort = e2eeGateway.getLanPort();
    const tunnelPort = e2eeGateway.getTunnelPort();
    expect(lanPort).toBeGreaterThan(0);
    expect(tunnelPort).toBeGreaterThan(0);
    expect(lanPort).not.toBe(tunnelPort);

    try {
      if (lanPort === null) {
        throw new Error("Expected lanPort");
      }
      // 1. /health must NEVER leak epoch, safeMode, or host info
      const healthRes = await httpGet(lanPort, "/health");
      expect(healthRes.status).toBe(404);
      expect(healthRes.body).not.toContain("epoch-sec");

      // 2. ?token=apd_ and Authorization: Bearer apd_ rejected at upgrade (401)
      expect(await connectWsExpectHttpError(`ws://127.0.0.1:${lanPort}/ws?token=apd_secret`)).toBe(
        401,
      );
      expect(
        await connectWsExpectHttpError(`ws://127.0.0.1:${lanPort}/ws`, {
          Authorization: "Bearer apd_secret",
        }),
      ).toBe(401);

      // 3. Plaintext ClientFrame rejected immediately with 4401 (consumes rate limit attempt #1)
      const rawWs = new WebSocket(`ws://127.0.0.1:${tunnelPort}/ws`);
      await new Promise<void>((resolve) => rawWs.once("open", () => resolve()));
      const closePromise = new Promise<number>((resolve) =>
        rawWs.once("close", (code) => resolve(code)),
      );
      rawWs.send(JSON.stringify({ t: "subscribe", projectId: "", liveThreads: [] }));
      expect(await closePromise).toBe(4401);

      // 4. Rate limit on tunnelPort (3 attempts max -> 4th returns 429)
      for (let i = 0; i < 2; i += 1) {
        const ws = new WebSocket(`ws://127.0.0.1:${tunnelPort}/ws`);
        await new Promise<void>((resolve) => ws.once("open", () => resolve()));
        ws.close();
      }
      expect(await connectWsExpectHttpError(`ws://127.0.0.1:${tunnelPort}/ws`)).toBe(429);

      // 5. Closing LAN listener stops accepting connections immediately
      await e2eeGateway.reconfigure({
        lanEnabled: false,
        tunnelListenerEnabled: true,
        lanPort: 0,
      });
      expect(e2eeGateway.getLanPort()).toBeNull();
      expect(e2eeGateway.getTunnelPort()).toBe(tunnelPort);
    } finally {
      await e2eeGateway.close();
      await wsGateway.close();
      mainDb.close();
    }
  });

  it("enforces remote scope over E2EE, keeps companionStatus local-only, and disconnects on revoke", async () => {
    const dir = await makeTempDir();
    const hostIdentity = await loadOrCreateHostIdentity(dir);
    const mainDb = new MainDb(":memory:");
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const devicePairing = new DevicePairingService({ store: mainDb });

    const wsGateway = new WsGateway({
      epoch: "epoch-scope",
      mainDb,
      commandQueue,
      port: 0,
      remoteAuthenticator: {
        authenticate: (t) => devicePairing.authenticateToken(t),
        isDeviceActive: (id) => {
          const row = mainDb.getDeviceToken(id);
          return row !== null && row.revokedAt === null;
        },
      },
    });
    await wsGateway.start();

    const e2eeGateway = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Scope Mac",
      getActiveRoutes: () => [],
      devicePairing,
      attachClient: (ws, ctx) => wsGateway.attachExternalAuthenticatedClient(ws, ctx),
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
    });
    await e2eeGateway.reconfigure({ lanEnabled: true, tunnelListenerEnabled: false, lanPort: 0 });
    const lanPort = e2eeGateway.getLanPort();
    if (lanPort === null) {
      throw new Error("Expected lanPort");
    }

    try {
      const ticket = devicePairing.issuePairingTicket({
        hostId: hostIdentity.hostId,
        hostName: "Scope Mac",
        hostPubKey: hostIdentity.hostPublicKeyBase64Url,
        routes: [],
        scope: "supervisor",
      });

      const devicePair = await globalThis.crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      const devicePubKey = toB64Url(
        new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", devicePair.publicKey)),
      );

      const ws = new WebSocket(`ws://127.0.0.1:${lanPort}/ws`);
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));

      const queue: unknown[] = [];
      const waiters: Array<(msg: unknown) => void> = [];
      ws.on("message", (raw) => {
        const msg: unknown = JSON.parse(
          typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8"),
        );
        const w = waiters.shift();
        if (w) w(msg);
        else queue.push(msg);
      });
      const nextMsg = () => {
        const item = queue.shift();
        if (item !== undefined) return Promise.resolve(item);
        return new Promise<unknown>((resolve) => waiters.push(resolve));
      };

      const ecdhPair = await globalThis.crypto.subtle.generateKey(
        { name: "ECDH", namedCurve: "P-256" },
        true,
        ["deriveBits"],
      );
      const clientEphPubKey = toB64Url(
        new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", ecdhPair.publicKey)),
      );
      const clientNonce = toB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
      ws.send(
        JSON.stringify({
          t: "e2ee.clientHello",
          protocol: COMPANION_E2EE_PROTOCOL,
          clientNonce,
          clientEphPubKey,
        }),
      );
      const hello = (await nextMsg()) as E2eeServerHelloFrame;
      const transcript = encodeHandshakeTranscript({
        protocol: COMPANION_E2EE_PROTOCOL,
        clientNonce,
        serverNonce: hello.serverNonce,
        clientEphPubKey,
        serverEphPubKey: hello.serverEphPubKey,
      });
      const serverEph = await globalThis.crypto.subtle.importKey(
        "raw",
        fromB64Url(hello.serverEphPubKey),
        { name: "ECDH", namedCurve: "P-256" },
        false,
        [],
      );
      const shared = await globalThis.crypto.subtle.deriveBits(
        { name: "ECDH", public: serverEph },
        ecdhPair.privateKey,
        256,
      );
      const salt = await globalThis.crypto.subtle.digest("SHA-256", toAb(transcript));
      const base = await globalThis.crypto.subtle.importKey("raw", shared, "HKDF", false, [
        "deriveBits",
      ]);
      const c2s = await globalThis.crypto.subtle.importKey(
        "raw",
        await globalThis.crypto.subtle.deriveBits(
          { name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode("ap-e2ee-v1:c2s") },
          base,
          256,
        ),
        "AES-GCM",
        false,
        ["encrypt"],
      );
      const s2c = await globalThis.crypto.subtle.importKey(
        "raw",
        await globalThis.crypto.subtle.deriveBits(
          { name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode("ap-e2ee-v1:s2c") },
          base,
          256,
        ),
        "AES-GCM",
        false,
        ["decrypt"],
      );

      let sSeq = 0;
      let rSeq = 0;
      const sendBox = async (payload: unknown) => {
        const seq = sSeq++;
        const iv = buildIv(seq);
        const ct = new Uint8Array(
          await globalThis.crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(E2EE_BOX_AAD) },
            c2s,
            new TextEncoder().encode(JSON.stringify(payload)),
          ),
        );
        ws.send(JSON.stringify({ t: "e2ee.box", seq, iv: toB64Url(iv), ct: toB64Url(ct) }));
      };
      const recvBox = async (): Promise<ServerFrame | E2eeServerAuthOkPayload> => {
        const box = (await nextMsg()) as E2eeBoxFrame;
        expect(box.seq).toBe(rSeq++);
        const pt = await globalThis.crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: fromB64Url(box.iv),
            additionalData: new TextEncoder().encode(E2EE_BOX_AAD),
          },
          s2c,
          fromB64Url(box.ct),
        );
        return JSON.parse(new TextDecoder().decode(pt)) as ServerFrame | E2eeServerAuthOkPayload;
      };

      await sendBox({
        t: "e2ee.auth.pair",
        ticketId: ticket.ticketId,
        ticketSecret: ticket.ticketSecret,
        deviceName: "Supervisor Phone",
        devicePubKey,
      });
      const ok = (await recvBox()) as E2eeServerAuthOkPayload;
      expect(ok.t).toBe("e2ee.auth.ok");

      // Supervisor device attempting ConfigureCompanionTransports must receive REMOTE_SCOPE_FORBIDDEN
      await sendBox({
        t: "command",
        commandId: "cmd-forbid-1",
        payload: { type: "ConfigureCompanionTransports", lanEnabled: false },
      });
      const errFrame = (await recvBox()) as Extract<ServerFrame, { t: "command.error" }>;
      expect(errFrame).toEqual({
        t: "command.error",
        commandId: "cmd-forbid-1",
        code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        message: expect.stringContaining("supervisor"),
      });

      // CompanionTransportStatusUpdated is local-only (not delivered to remote E2EE),
      // while CompanionRoutesUpdated IS delivered to remote E2EE.
      wsGateway.broadcastSystemEvent({
        type: "CompanionTransportStatusUpdated",
        status: {
          hostId: hostIdentity.hostId,
          hostName: "Scope Mac",
          hostPublicKeyBase64Url: hostIdentity.hostPublicKeyBase64Url,
          hostKeyFingerprint: hostIdentity.hostKeyFingerprint,
          lanEnabled: true,
          lanPort,
          mdnsActive: true,
          tailscaleEnabled: false,
          cloudflaredEnabled: false,
          cloudflaredMode: { kind: "quick" },
          cloudflaredRunning: false,
          cloudflaredPublicUrl: null,
          sleepPolicy: "ac_only",
          caffeinateActive: false,
          activeRoutes: [],
        },
        at: Date.now(),
      });
      wsGateway.broadcastSystemEvent({
        type: "CompanionRoutesUpdated",
        hostId: hostIdentity.hostId,
        routes: [{ kind: "lan", wsUrl: `ws://127.0.0.1:${lanPort}/ws`, label: "LAN" }],
        at: Date.now(),
      });
      const sysFrame = (await recvBox()) as Extract<ServerFrame, { t: "system" }>;
      expect(sysFrame.t).toBe("system");
      expect(sysFrame.event.type).toBe("CompanionRoutesUpdated");

      // Live revocation via real Phase 5 RevokeDeviceToken wiring closes E2EE virtual socket with 4403
      const inboxScheduler = new InboxScheduler({ mainDb, commandQueue });
      const notifications = new DesktopNotificationHub();
      const daemonLifecycle = new DaemonLifecycle({
        commandQueue,
        notifications,
        version: "0.1.0",
        startedAt: Date.now(),
        getWsPort: () => wsGateway.port,
        isSafeMode: () => false,
        interruptActiveTurns: async () => 0,
        onShutdownRequested: () => undefined,
      });
      const controlSocketServer = new ControlSocketServer({
        controller: daemonLifecycle,
        notifications,
      });
      const subscriptionRunner = new SubscriptionRunner({
        listSubscriptions: () => [],
        getSubscription: () => null,
        recordTrigger: async () => undefined,
        recordPollState: async () => undefined,
        isSafeMode: () => false,
        getDaemonPhase: () => daemonLifecycle.getPhase(),
      });
      const tailscale = new TailscaleService({
        runner: async () => ({ stdout: "{}", stderr: "", exitCode: 0 }),
      });
      const unwire = wirePhase5GatewayAndLifecycle({
        mainDb,
        commandQueue,
        wsGateway,
        inboxScheduler,
        devicePairing,
        tailscale,
        daemonLifecycle,
        controlSocketServer,
        subscriptionRunner,
        getCachedTailscaleStatus: () => null,
        setCachedTailscaleStatus: () => undefined,
      });

      const closeP = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      const localRevokeWs = new WebSocket(`ws://127.0.0.1:${wsGateway.port}/ws`, {
        headers: { origin: `http://127.0.0.1:${wsGateway.port}` },
      });
      await new Promise<void>((resolve) => localRevokeWs.once("open", () => resolve()));
      localRevokeWs.send(
        JSON.stringify({
          t: "command",
          commandId: "cmd-revoke-entry",
          payload: { type: "RevokeDeviceToken", deviceId: ok.deviceId },
        }),
      );
      expect(await closeP).toBe(4403);
      const revokedRow = mainDb.getDeviceToken(ok.deviceId);
      expect(revokedRow).not.toBeNull();
      expect(typeof revokedRow?.revokedAt).toBe("number");
      localRevokeWs.close();
      unwire();
      await subscriptionRunner.stop();
      daemonLifecycle.close();
      inboxScheduler.close();
    } finally {
      await e2eeGateway.close();
      await wsGateway.close();
      mainDb.close();
    }
  });

  it("handles malformed upgrade URL with 400, closes disabled listener sockets without stalling or dropping other listeners, preserves tickets on DB failure, and avoids 4403 on resume DB errors", async () => {
    const dir = await makeTempDir();
    const hostIdentity = await loadOrCreateHostIdentity(dir);
    const mainDb = new MainDb(":memory:");
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const devicePairing = new DevicePairingService({ store: mainDb });
    const wsGateway = new WsGateway({ epoch: "epoch-edge", mainDb, commandQueue });

    const e2eeGateway = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Edge Mac",
      getActiveRoutes: () => [],
      devicePairing,
      attachClient: (ws, ctx) => wsGateway.attachExternalAuthenticatedClient(ws, ctx),
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
    });
    await e2eeGateway.reconfigure({ lanEnabled: true, tunnelListenerEnabled: true, lanPort: 0 });
    const lanPort = e2eeGateway.getLanPort();
    const tunnelPort = e2eeGateway.getTunnelPort();
    if (lanPort === null || tunnelPort === null) {
      throw new Error("Expected both listeners");
    }

    try {
      // 1. Out-of-range port in absolute-form request-target returns 400 without crashing server
      const badUpgradeStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: lanPort,
            path: "http://localhost:99999/ws",
            method: "GET",
            headers: {
              Connection: "Upgrade",
              Upgrade: "websocket",
              "Sec-WebSocket-Version": "13",
              "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
            },
          },
          (res) => resolve(res.statusCode ?? 0),
        );
        req.on("upgrade", (_res, socket) => {
          socket.destroy();
          reject(new Error("Should not upgrade malformed URL"));
        });
        req.on("error", reject);
        req.end();
      });
      expect(badUpgradeStatus).toBe(400);

      // 2. Disabling LAN terminates active LAN sockets immediately while preserving tunnel sockets
      const lanWs = new WebSocket(`ws://127.0.0.1:${lanPort}/ws`);
      const tunnelWs = new WebSocket(`ws://127.0.0.1:${tunnelPort}/ws`);
      await Promise.all([
        new Promise<void>((resolve) => lanWs.once("open", () => resolve())),
        new Promise<void>((resolve) => tunnelWs.once("open", () => resolve())),
      ]);
      const lanClosedP = new Promise<void>((resolve) => lanWs.once("close", () => resolve()));
      await e2eeGateway.reconfigure({ lanEnabled: false, tunnelListenerEnabled: true });
      await lanClosedP;
      expect(tunnelWs.readyState).toBe(WebSocket.OPEN);
      tunnelWs.close();

      // 3. DB error during e2ee.auth.pair does not consume the ticket, and DB error on resume does not return 4403
      const origInsert = devicePairing["store"].insertDeviceToken;
      let failNextInsert = true;
      (devicePairing["store"] as { insertDeviceToken: typeof origInsert }).insertDeviceToken = (
        row,
      ) => {
        if (failNextInsert) {
          failNextInsert = false;
          throw new Error("SQLITE_BUSY");
        }
        return origInsert.call(mainDb, row);
      };
      const ticket = devicePairing.issuePairingTicket({
        hostId: hostIdentity.hostId,
        hostName: "Edge Mac",
        hostPubKey: hostIdentity.hostPublicKeyBase64Url,
        routes: [],
      });
      const devPair = await globalThis.crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      const devPub = toB64Url(
        new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", devPair.publicKey)),
      );

      const pairAttempt = async (): Promise<{ code: number; deviceId?: string }> => {
        const ws = new WebSocket(`ws://127.0.0.1:${tunnelPort}/ws`);
        await new Promise<void>((resolve) => ws.once("open", () => resolve()));
        const msgs: unknown[] = [];
        const waiters: Array<(v: unknown) => void> = [];
        ws.on("message", (raw) => {
          const parsed: unknown = JSON.parse(String(raw));
          const w = waiters.shift();
          if (w) w(parsed);
          else msgs.push(parsed);
        });
        const nextMsg = () =>
          msgs.length > 0
            ? Promise.resolve(msgs.shift())
            : new Promise<unknown>((resolve) => waiters.push(resolve));
        const closedP = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
        const ecdh = await globalThis.crypto.subtle.generateKey(
          { name: "ECDH", namedCurve: "P-256" },
          true,
          ["deriveBits"],
        );
        const cNonce = toB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
        const cEph = toB64Url(
          new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", ecdh.publicKey)),
        );
        ws.send(
          JSON.stringify({
            t: "e2ee.clientHello",
            protocol: COMPANION_E2EE_PROTOCOL,
            clientNonce: cNonce,
            clientEphPubKey: cEph,
          }),
        );
        const sHello = (await nextMsg()) as E2eeServerHelloFrame;
        const transcript = encodeHandshakeTranscript({
          protocol: COMPANION_E2EE_PROTOCOL,
          clientNonce: cNonce,
          serverNonce: sHello.serverNonce,
          clientEphPubKey: cEph,
          serverEphPubKey: sHello.serverEphPubKey,
        });
        const sEph = await globalThis.crypto.subtle.importKey(
          "raw",
          fromB64Url(sHello.serverEphPubKey),
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        );
        const shared = await globalThis.crypto.subtle.deriveBits(
          { name: "ECDH", public: sEph },
          ecdh.privateKey,
          256,
        );
        const salt = await globalThis.crypto.subtle.digest("SHA-256", toAb(transcript));
        const base = await globalThis.crypto.subtle.importKey("raw", shared, "HKDF", false, [
          "deriveBits",
        ]);
        const c2s = await globalThis.crypto.subtle.importKey(
          "raw",
          await globalThis.crypto.subtle.deriveBits(
            {
              name: "HKDF",
              hash: "SHA-256",
              salt,
              info: new TextEncoder().encode("ap-e2ee-v1:c2s"),
            },
            base,
            256,
          ),
          "AES-GCM",
          false,
          ["encrypt"],
        );
        const s2c = await globalThis.crypto.subtle.importKey(
          "raw",
          await globalThis.crypto.subtle.deriveBits(
            {
              name: "HKDF",
              hash: "SHA-256",
              salt,
              info: new TextEncoder().encode("ap-e2ee-v1:s2c"),
            },
            base,
            256,
          ),
          "AES-GCM",
          false,
          ["decrypt"],
        );
        const iv = buildIv(0);
        const ct = new Uint8Array(
          await globalThis.crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(E2EE_BOX_AAD) },
            c2s,
            new TextEncoder().encode(
              JSON.stringify({
                t: "e2ee.auth.pair",
                ticketId: ticket.ticketId,
                ticketSecret: ticket.ticketSecret,
                deviceName: "Retry Phone",
                devicePubKey: devPub,
              }),
            ),
          ),
        );
        ws.send(JSON.stringify({ t: "e2ee.box", seq: 0, iv: toB64Url(iv), ct: toB64Url(ct) }));
        const outcome = await Promise.race([
          nextMsg().then((m) => ({ type: "msg" as const, msg: m as E2eeBoxFrame })),
          closedP.then((code) => ({ type: "close" as const, code })),
        ]);
        if (outcome.type === "close") {
          return { code: outcome.code };
        }
        const pt = await globalThis.crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: fromB64Url(outcome.msg.iv),
            additionalData: new TextEncoder().encode(E2EE_BOX_AAD),
          },
          s2c,
          fromB64Url(outcome.msg.ct),
        );
        const authOk = JSON.parse(new TextDecoder().decode(pt)) as E2eeServerAuthOkPayload;
        ws.close();
        return { code: 1000, deviceId: authOk.deviceId };
      };

      const failedFirst = await pairAttempt();
      expect(failedFirst.code).toBe(1011);
      // Ticket stayed unconsumed, so retrying succeeds cleanly!
      const succeededRetry = await pairAttempt();
      expect(succeededRetry.code).toBe(1000);
      expect(succeededRetry.deviceId).toBeTruthy();

      // Resume DB error on touchDevice closes with 1011 (NOT 4403 revoked)
      const origTouch = mainDb.touchDeviceToken.bind(mainDb);
      mainDb.touchDeviceToken = () => {
        throw new Error("SQLITE_IOERR");
      };
      const rWs = new WebSocket(`ws://127.0.0.1:${tunnelPort}/ws`);
      await new Promise<void>((resolve) => rWs.once("open", () => resolve()));
      const rMsgs: unknown[] = [];
      const rWaiters: Array<(v: unknown) => void> = [];
      rWs.on("message", (raw) => {
        const parsed: unknown = JSON.parse(String(raw));
        const w = rWaiters.shift();
        if (w) w(parsed);
        else rMsgs.push(parsed);
      });
      const nextR = () =>
        rMsgs.length > 0
          ? Promise.resolve(rMsgs.shift())
          : new Promise<unknown>((resolve) => rWaiters.push(resolve));
      const rClosedP = new Promise<number>((resolve) => rWs.once("close", (code) => resolve(code)));
      const rEcdh = await globalThis.crypto.subtle.generateKey(
        { name: "ECDH", namedCurve: "P-256" },
        true,
        ["deriveBits"],
      );
      const rNonce = toB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
      const rEph = toB64Url(
        new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", rEcdh.publicKey)),
      );
      rWs.send(
        JSON.stringify({
          t: "e2ee.clientHello",
          protocol: COMPANION_E2EE_PROTOCOL,
          clientNonce: rNonce,
          clientEphPubKey: rEph,
        }),
      );
      const rsHello = (await nextR()) as E2eeServerHelloFrame;
      const rTranscript = encodeHandshakeTranscript({
        protocol: COMPANION_E2EE_PROTOCOL,
        clientNonce: rNonce,
        serverNonce: rsHello.serverNonce,
        clientEphPubKey: rEph,
        serverEphPubKey: rsHello.serverEphPubKey,
      });
      const rsEph = await globalThis.crypto.subtle.importKey(
        "raw",
        fromB64Url(rsHello.serverEphPubKey),
        { name: "ECDH", namedCurve: "P-256" },
        false,
        [],
      );
      const rShared = await globalThis.crypto.subtle.deriveBits(
        { name: "ECDH", public: rsEph },
        rEcdh.privateKey,
        256,
      );
      const rSalt = await globalThis.crypto.subtle.digest("SHA-256", toAb(rTranscript));
      const rBase = await globalThis.crypto.subtle.importKey("raw", rShared, "HKDF", false, [
        "deriveBits",
      ]);
      const rc2s = await globalThis.crypto.subtle.importKey(
        "raw",
        await globalThis.crypto.subtle.deriveBits(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: rSalt,
            info: new TextEncoder().encode("ap-e2ee-v1:c2s"),
          },
          rBase,
          256,
        ),
        "AES-GCM",
        false,
        ["encrypt"],
      );
      const devSig = new Uint8Array(
        await globalThis.crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          devPair.privateKey,
          toAb(rTranscript),
        ),
      );
      const rIv = buildIv(0);
      const rCt = new Uint8Array(
        await globalThis.crypto.subtle.encrypt(
          { name: "AES-GCM", iv: rIv, additionalData: new TextEncoder().encode(E2EE_BOX_AAD) },
          rc2s,
          new TextEncoder().encode(
            JSON.stringify({
              t: "e2ee.auth.resume",
              deviceId: succeededRetry.deviceId,
              hostId: hostIdentity.hostId,
              clientNonce: rNonce,
              serverNonce: rsHello.serverNonce,
              signature: toB64Url(devSig),
            }),
          ),
        ),
      );
      rWs.send(JSON.stringify({ t: "e2ee.box", seq: 0, iv: toB64Url(rIv), ct: toB64Url(rCt) }));
      expect(await rClosedP).toBe(1011);
      mainDb.touchDeviceToken = origTouch;
    } finally {
      await e2eeGateway.close();
      await wsGateway.close();
      mainDb.close();
    }
  });

  it("delivers encrypted e2ee.revoked before closing with 4403 on active revoke and resume, and frees disabled listener ports before rebinding", async () => {
    const dir = await makeTempDir();
    const hostIdentity = await loadOrCreateHostIdentity(dir);
    const mainDb = new MainDb(":memory:");
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const devicePairing = new DevicePairingService({ store: mainDb });
    const wsGateway = new WsGateway({ epoch: "epoch-rev", mainDb, commandQueue });
    const e2eeGateway = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Revoke Mac",
      getActiveRoutes: () => [],
      devicePairing,
      attachClient: (ws, ctx) => wsGateway.attachExternalAuthenticatedClient(ws, ctx),
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
      tunnelPort: 0,
    });
    await e2eeGateway.reconfigure({ lanEnabled: true, lanPort: 0 });
    const lanPort = e2eeGateway.getLanPort();
    if (lanPort === null) {
      throw new Error("Expected LAN port");
    }

    try {
      const ticket = devicePairing.issuePairingTicket({
        hostId: hostIdentity.hostId,
        hostName: "Revoke Mac",
        hostPubKey: hostIdentity.hostPublicKeyBase64Url,
        routes: [],
      });
      const devPair = await globalThis.crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      );
      const devSpki = toB64Url(
        new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", devPair.publicKey)),
      );

      const connectAndSetup = async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${lanPort}/ws`);
        await new Promise<void>((resolve) => ws.once("open", () => resolve()));
        const frames: string[] = [];
        const waiters: Array<(msg: string) => void> = [];
        ws.on("message", (d) => {
          const text = typeof d === "string" ? d : Buffer.from(d as Buffer).toString("utf8");
          const w = waiters.shift();
          if (w) w(text);
          else frames.push(text);
        });
        const nextMsg = () => {
          const shifted = frames.shift();
          return shifted !== undefined
            ? Promise.resolve(shifted)
            : new Promise<string>((resolve) => waiters.push(resolve));
        };
        const closedP = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));

        const cEcdh = await globalThis.crypto.subtle.generateKey(
          { name: "ECDH", namedCurve: "P-256" },
          true,
          ["deriveBits"],
        );
        const cEph = toB64Url(
          new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", cEcdh.publicKey)),
        );
        const cNonce = toB64Url(globalThis.crypto.getRandomValues(new Uint8Array(24)));
        ws.send(
          JSON.stringify({
            t: "e2ee.clientHello",
            protocol: COMPANION_E2EE_PROTOCOL,
            clientNonce: cNonce,
            clientEphPubKey: cEph,
          }),
        );
        const sHello = JSON.parse(await nextMsg()) as E2eeServerHelloFrame;
        const transcript = encodeHandshakeTranscript({
          protocol: COMPANION_E2EE_PROTOCOL,
          clientNonce: cNonce,
          serverNonce: sHello.serverNonce,
          clientEphPubKey: cEph,
          serverEphPubKey: sHello.serverEphPubKey,
        });
        const sEphKey = await globalThis.crypto.subtle.importKey(
          "raw",
          fromB64Url(sHello.serverEphPubKey),
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        );
        const shared = await globalThis.crypto.subtle.deriveBits(
          { name: "ECDH", public: sEphKey },
          cEcdh.privateKey,
          256,
        );
        const salt = await globalThis.crypto.subtle.digest("SHA-256", toAb(transcript));
        const baseKey = await globalThis.crypto.subtle.importKey("raw", shared, "HKDF", false, [
          "deriveBits",
        ]);
        const c2s = await globalThis.crypto.subtle.importKey(
          "raw",
          await globalThis.crypto.subtle.deriveBits(
            {
              name: "HKDF",
              hash: "SHA-256",
              salt,
              info: new TextEncoder().encode("ap-e2ee-v1:c2s"),
            },
            baseKey,
            256,
          ),
          "AES-GCM",
          false,
          ["encrypt"],
        );
        const s2c = await globalThis.crypto.subtle.importKey(
          "raw",
          await globalThis.crypto.subtle.deriveBits(
            {
              name: "HKDF",
              hash: "SHA-256",
              salt,
              info: new TextEncoder().encode("ap-e2ee-v1:s2c"),
            },
            baseKey,
            256,
          ),
          "AES-GCM",
          false,
          ["decrypt"],
        );
        return { ws, nextMsg, closedP, c2s, s2c, cNonce, sHello, transcript };
      };

      type ImportedKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;
      const sealAndSend = async (
        ws: WebSocket,
        c2s: ImportedKey,
        seq: number,
        payload: unknown,
      ) => {
        const iv = buildIv(seq);
        const ct = new Uint8Array(
          await globalThis.crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(E2EE_BOX_AAD) },
            c2s,
            new TextEncoder().encode(JSON.stringify(payload)),
          ),
        );
        ws.send(JSON.stringify({ t: "e2ee.box", seq, iv: toB64Url(iv), ct: toB64Url(ct) }));
      };

      const openNext = async (nextMsg: () => Promise<string>, s2c: ImportedKey) => {
        const frame = JSON.parse(await nextMsg()) as E2eeBoxFrame;
        const pt = await globalThis.crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: toAb(fromB64Url(frame.iv)),
            additionalData: new TextEncoder().encode(E2EE_BOX_AAD),
          },
          s2c,
          toAb(fromB64Url(frame.ct)),
        );
        return JSON.parse(new TextDecoder().decode(pt)) as Record<string, unknown>;
      };

      // Pair first
      const c1 = await connectAndSetup();
      await sealAndSend(c1.ws, c1.c2s, 0, {
        t: "e2ee.auth.pair",
        ticketId: ticket.ticketId,
        ticketSecret: ticket.ticketSecret,
        deviceName: "Phone",
        devicePubKey: devSpki,
      });
      const authOk = (await openNext(c1.nextMsg, c1.s2c)) as unknown as E2eeServerAuthOkPayload;
      expect(authOk.t).toBe("e2ee.auth.ok");

      // Revoke active session via WsGateway -> expects encrypted e2ee.revoked frame before close 4403
      expect(wsGateway.disconnectDevice(authOk.deviceId)).toBe(1);
      const revokedNotice1 = await openNext(c1.nextMsg, c1.s2c);
      expect(revokedNotice1).toEqual({
        t: "e2ee.revoked",
        hostId: hostIdentity.hostId,
        deviceId: authOk.deviceId,
        reason: "Device token revoked",
      });
      expect(await c1.closedP).toBe(4403);

      // Resume revoked device -> expects encrypted e2ee.revoked frame before close 4403
      devicePairing.revokeDevice(authOk.deviceId);
      const c2 = await connectAndSetup();
      const sig = toB64Url(
        new Uint8Array(
          await globalThis.crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            devPair.privateKey,
            toAb(c2.transcript),
          ),
        ),
      );
      await sealAndSend(c2.ws, c2.c2s, 0, {
        t: "e2ee.auth.resume",
        deviceId: authOk.deviceId,
        hostId: hostIdentity.hostId,
        clientNonce: c2.cNonce,
        serverNonce: c2.sHello.serverNonce,
        signature: sig,
      });
      const revokedNotice2 = await openNext(c2.nextMsg, c2.s2c);
      expect(revokedNotice2).toEqual({
        t: "e2ee.revoked",
        hostId: hostIdentity.hostId,
        deviceId: authOk.deviceId,
        reason: "Device token revoked",
      });
      expect(await c2.closedP).toBe(4403);

      // Reconfigure disables LAN before binding tunnel on the previously used LAN port
      await e2eeGateway.reconfigure({
        lanEnabled: false,
        tunnelListenerEnabled: true,
        tunnelPort: lanPort,
      });
      expect(e2eeGateway.getLanPort()).toBeNull();
      expect(e2eeGateway.getTunnelPort()).toBe(lanPort);

      // Pre-auth oversized frame is terminated immediately at the TCP guard before ws buffers it
      const oversizedClosedP = new Promise<number>((resolveClose) => {
        const ws = new WebSocket(`ws://127.0.0.1:${lanPort}/ws`);
        ws.once("open", () => {
          ws.send(Buffer.alloc(256 * 1024, 0x41));
        });
        ws.once("close", (code) => resolveClose(code));
        ws.on("error", () => {});
      });
      expect(await oversizedClosedP).toBe(1006);
    } finally {
      await e2eeGateway.close();
      await wsGateway.close();
      mainDb.close();
    }

    // Pre-auth concurrent connection cap rejects excess unauthenticated upgrades with HTTP 503
    const capDb = new MainDb(":memory:");
    const capPairing = new DevicePairingService({ store: capDb });
    const capGateway = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Cap Mac",
      getActiveRoutes: () => [],
      devicePairing: capPairing,
      attachClient: () => () => {},
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
      maxPreAuthConnections: 2,
      rateLimitMaxAttempts: 50,
    });
    const openSockets: WebSocket[] = [];
    try {
      await capGateway.reconfigure({ lanEnabled: true });
      const capPort = capGateway.getLanPort();
      expect(capPort).toBeTypeOf("number");
      for (let i = 0; i < 2; i += 1) {
        const ws = new WebSocket(`ws://127.0.0.1:${capPort}/ws`);
        await new Promise<void>((resolveOpen, rejectOpen) => {
          ws.once("open", () => resolveOpen());
          ws.once("error", rejectOpen);
        });
        openSockets.push(ws);
      }
      const rejectedStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const ws = new WebSocket(`ws://127.0.0.1:${capPort}/ws`);
        ws.once("unexpected-response", (_req, res) => resolveStatus(res.statusCode ?? 0));
        ws.once("open", () => rejectStatus(new Error("Expected 503 for 3rd pre-auth socket")));
        ws.on("error", () => {});
      });
      expect(rejectedStatus).toBe(503);

      // Free slots and verify pre-auth byte guard STAYS active during close handshake:
      // invalid hello -> server sends 4401 close -> client ignores close & floods 256 KiB -> instant destroy!
      for (const ws of openSockets.splice(0)) {
        ws.terminate();
      }
      await new Promise((r) => setTimeout(r, 20));
      const closeFloodMs = await new Promise<number>((resolveMs, rejectMs) => {
        const startedAt = Date.now();
        const sock = createConnection({ host: "127.0.0.1", port: capPort ?? 0 });
        let upgraded = false;
        let flooded = false;
        const makeMaskedTextFrame = (payload: Buffer): Buffer => {
          const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
          const hdr =
            payload.length < 126
              ? Buffer.from([0x81, 0x80 | payload.length, ...mask])
              : Buffer.from([
                  0x81,
                  0x80 | 126,
                  (payload.length >> 8) & 0xff,
                  payload.length & 0xff,
                  ...mask,
                ]);
          const masked = Buffer.alloc(payload.length);
          for (let i = 0; i < payload.length; i += 1) {
            masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
          }
          return Buffer.concat([hdr, masked]);
        };
        sock.once("connect", () => {
          sock.write(
            "GET /ws HTTP/1.1\r\n" +
              "Host: 127.0.0.1\r\n" +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
              "Sec-WebSocket-Version: 13\r\n\r\n",
          );
        });
        sock.on("data", (chunk) => {
          if (!upgraded && chunk.toString("utf8").includes("101 Switching Protocols")) {
            upgraded = true;
            // Send invalid hello so server triggers failAndClose(4401)
            sock.write(makeMaskedTextFrame(Buffer.from('{"t":"bad"}', "utf8")));
            return;
          }
          if (upgraded && !flooded) {
            flooded = true;
            // Ignore server Close frame and immediately flood 256 KiB of raw bytes
            sock.write(Buffer.alloc(256 * 1024, 0x42));
          }
        });
        sock.once("close", () => resolveMs(Date.now() - startedAt));
        sock.on("error", () => {});
        setTimeout(() => {
          sock.destroy();
          rejectMs(new Error("Pre-auth close flood was not terminated promptly"));
        }, 3_000).unref();
      });
      expect(closeFloodMs).toBeLessThan(800);

      // Invalid e2ee.auth.pair ticket emits an authenticated encrypted e2ee.auth.rejected box before 4401
      const badPairWs = new WebSocket(`ws://127.0.0.1:${capPort}/ws`);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        badPairWs.once("open", () => resolveOpen());
        badPairWs.once("error", rejectOpen);
      });
      const badQueue: unknown[] = [];
      const badWaiters: Array<(msg: unknown) => void> = [];
      badPairWs.on("message", (raw) => {
        const parsedMsg: unknown = JSON.parse(
          typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8"),
        );
        const w = badWaiters.shift();
        if (w) w(parsedMsg);
        else badQueue.push(parsedMsg);
      });
      const badNextMsg = () => {
        const item = badQueue.shift();
        if (item !== undefined) return Promise.resolve(item);
        return new Promise<unknown>((resolveMsg) => badWaiters.push(resolveMsg));
      };
      const badClosePromise = new Promise<number>((resolveCode) => {
        badPairWs.once("close", (code) => resolveCode(code));
      });
      const badEcdh = await globalThis.crypto.subtle.generateKey(
        { name: "ECDH", namedCurve: "P-256" },
        true,
        ["deriveBits"],
      );
      const badClientEph = toB64Url(
        new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", badEcdh.publicKey)),
      );
      const badClientNonce = toB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
      badPairWs.send(
        JSON.stringify({
          t: "e2ee.clientHello",
          protocol: COMPANION_E2EE_PROTOCOL,
          clientNonce: badClientNonce,
          clientEphPubKey: badClientEph,
        }),
      );
      const badHello = (await badNextMsg()) as E2eeServerHelloFrame;
      const badTranscript = encodeHandshakeTranscript({
        protocol: COMPANION_E2EE_PROTOCOL,
        clientNonce: badClientNonce,
        serverNonce: badHello.serverNonce,
        clientEphPubKey: badClientEph,
        serverEphPubKey: badHello.serverEphPubKey,
      });
      const badServerEph = await globalThis.crypto.subtle.importKey(
        "raw",
        fromB64Url(badHello.serverEphPubKey),
        { name: "ECDH", namedCurve: "P-256" },
        false,
        [],
      );
      const badShared = await globalThis.crypto.subtle.deriveBits(
        { name: "ECDH", public: badServerEph },
        badEcdh.privateKey,
        256,
      );
      const badSalt = await globalThis.crypto.subtle.digest("SHA-256", toAb(badTranscript));
      const badBase = await globalThis.crypto.subtle.importKey("raw", badShared, "HKDF", false, [
        "deriveBits",
      ]);
      const badC2s = await globalThis.crypto.subtle.importKey(
        "raw",
        await globalThis.crypto.subtle.deriveBits(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: badSalt,
            info: new TextEncoder().encode("ap-e2ee-v1:c2s"),
          },
          badBase,
          256,
        ),
        "AES-GCM",
        false,
        ["encrypt"],
      );
      const badS2c = await globalThis.crypto.subtle.importKey(
        "raw",
        await globalThis.crypto.subtle.deriveBits(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: badSalt,
            info: new TextEncoder().encode("ap-e2ee-v1:s2c"),
          },
          badBase,
          256,
        ),
        "AES-GCM",
        false,
        ["decrypt"],
      );
      const badDevicePair = await globalThis.crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      const badDevicePub = toB64Url(
        new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", badDevicePair.publicKey)),
      );
      const badIv = buildIv(0);
      const badCt = new Uint8Array(
        await globalThis.crypto.subtle.encrypt(
          { name: "AES-GCM", iv: badIv, additionalData: new TextEncoder().encode(E2EE_BOX_AAD) },
          badC2s,
          new TextEncoder().encode(
            JSON.stringify({
              t: "e2ee.auth.pair",
              ticketId: "tkt_missing",
              ticketSecret: "sec_missing",
              deviceName: "Bad Phone",
              devicePubKey: badDevicePub,
            }),
          ),
        ),
      );
      badPairWs.send(
        JSON.stringify({ t: "e2ee.box", seq: 0, iv: toB64Url(badIv), ct: toB64Url(badCt) }),
      );
      const rejectBox = (await badNextMsg()) as E2eeBoxFrame;
      expect(rejectBox.t).toBe("e2ee.box");
      expect(rejectBox.seq).toBe(0);
      const rejectPlaintext = await globalThis.crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: fromB64Url(rejectBox.iv),
          additionalData: new TextEncoder().encode(E2EE_BOX_AAD),
        },
        badS2c,
        fromB64Url(rejectBox.ct),
      );
      const rejectPayload = JSON.parse(
        new TextDecoder().decode(rejectPlaintext),
      ) as E2eeServerAuthRejectedPayload;
      expect(rejectPayload.t).toBe("e2ee.auth.rejected");
      expect(rejectPayload.hostId).toBe(hostIdentity.hostId);
      expect(rejectPayload.reason.length).toBeGreaterThan(0);
      expect(await badClosePromise).toBe(4401);
    } finally {
      for (const ws of openSockets) {
        ws.terminate();
      }
      await capGateway.close();
      capDb.close();
    }
  });
});
