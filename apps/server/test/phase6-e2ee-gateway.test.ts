import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_E2EE_PROTOCOL,
  type E2eeBoxFrame,
  type E2eeServerAuthOkPayload,
  type E2eeServerHelloFrame,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import {
  E2EE_BOX_AAD,
  encodeHandshakeTranscript,
  loadOrCreateHostIdentity,
} from "../src/remote/e2ee-crypto.js";
import { E2eeCompanionGateway } from "../src/remote/e2ee-gateway.js";
import { DevicePairingService } from "../src/remote/pairing.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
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

      // Live revocation immediately closes E2EE virtual socket with 4403
      const closeP = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      wsGateway.disconnectDevice(ok.deviceId);
      expect(await closeP).toBe(4403);
    } finally {
      await e2eeGateway.close();
      await wsGateway.close();
      mainDb.close();
    }
  });
});
