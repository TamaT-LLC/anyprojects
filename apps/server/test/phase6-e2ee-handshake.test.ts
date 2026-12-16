import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_E2EE_PROTOCOL,
  type E2eeBoxFrame,
  type E2eeServerAuthOkPayload,
  type E2eeServerHelloFrame,
  measurePairingQrByteLength,
  PAIRING_QR_MAX_DATA_CODEWORDS,
  PAIRING_TICKET_TTL_MS,
  type ServerFrame,
} from "@anyprojects/contracts";
import Database from "better-sqlite3";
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

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "anyprojects-p6-hs-"));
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

type WebCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

class WebCryptoMobileClient {
  readonly ws: WebSocket;
  private c2sKey: WebCryptoKey | null = null;
  private s2cKey: WebCryptoKey | null = null;
  private sendSeq = 0;
  private expectedRecvSeq = 0;
  private readonly inbox: unknown[] = [];
  private readonly waiters: Array<(msg: unknown) => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const text = typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8");
      const parsed: unknown = JSON.parse(text);
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        this.inbox.push(parsed);
      }
    });
  }

  static async connect(url: string): Promise<WebCryptoMobileClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new WebCryptoMobileClient(ws);
  }

  nextRawMessage(): Promise<unknown> {
    const queued = this.inbox.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve, reject) => {
      const onClose = () => {
        reject(new Error("WebSocket closed before next message"));
      };
      this.ws.once("close", onClose);
      this.waiters.push((msg) => {
        this.ws.off("close", onClose);
        resolve(msg);
      });
    });
  }

  waitForClose(): Promise<{ code: number; reason: string }> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return Promise.resolve({ code: 1006, reason: "" });
    }
    return new Promise((resolve) => {
      this.ws.once("close", (code, reason) => {
        resolve({ code, reason: reason.toString("utf8") });
      });
    });
  }

  async performHandshake(options: {
    readonly pinnedHostPubKey: string;
    readonly authBuilder: (ctx: {
      readonly clientNonce: string;
      readonly serverNonce: string;
      readonly clientEphPubKey: string;
      readonly serverEphPubKey: string;
      readonly transcriptBytes: Uint8Array;
    }) => Promise<unknown>;
  }): Promise<E2eeServerAuthOkPayload> {
    const subtle = globalThis.crypto.subtle;
    const ecdhPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const clientEphPubKey = toB64Url(
      new Uint8Array(await subtle.exportKey("raw", ecdhPair.publicKey)),
    );
    const clientNonce = toB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));

    this.ws.send(
      JSON.stringify({
        t: "e2ee.clientHello",
        protocol: COMPANION_E2EE_PROTOCOL,
        clientNonce,
        clientEphPubKey,
      }),
    );

    const serverHello = (await this.nextRawMessage()) as E2eeServerHelloFrame;
    expect(serverHello.t).toBe("e2ee.serverHello");
    expect(serverHello.hostPubKey).toBe(options.pinnedHostPubKey);

    const transcriptBytes = encodeHandshakeTranscript({
      protocol: COMPANION_E2EE_PROTOCOL,
      clientNonce,
      serverNonce: serverHello.serverNonce,
      clientEphPubKey,
      serverEphPubKey: serverHello.serverEphPubKey,
    });

    const hostKey = await subtle.importKey(
      "spki",
      fromB64Url(serverHello.hostPubKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const sigOk = await subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      hostKey,
      fromB64Url(serverHello.signature),
      toAb(transcriptBytes),
    );
    expect(sigOk).toBe(true);

    const serverEph = await subtle.importKey(
      "raw",
      fromB64Url(serverHello.serverEphPubKey),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const sharedSecret = await subtle.deriveBits(
      { name: "ECDH", public: serverEph },
      ecdhPair.privateKey,
      256,
    );
    const salt = await subtle.digest("SHA-256", toAb(transcriptBytes));
    const baseKey = await subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveBits"]);

    const c2sBits = await subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode("ap-e2ee-v1:c2s") },
      baseKey,
      256,
    );
    const s2cBits = await subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode("ap-e2ee-v1:s2c") },
      baseKey,
      256,
    );
    this.c2sKey = await subtle.importKey("raw", c2sBits, "AES-GCM", false, ["encrypt"]);
    this.s2cKey = await subtle.importKey("raw", s2cBits, "AES-GCM", false, ["decrypt"]);

    const authPayload = await options.authBuilder({
      clientNonce,
      serverNonce: serverHello.serverNonce,
      clientEphPubKey,
      serverEphPubKey: serverHello.serverEphPubKey,
      transcriptBytes,
    });
    await this.sendEncrypted(authPayload);
    const authOk = (await this.nextDecrypted()) as E2eeServerAuthOkPayload;
    expect(authOk.t).toBe("e2ee.auth.ok");
    return authOk;
  }

  async createEncryptedBox(payload: unknown, seqOverride?: number): Promise<E2eeBoxFrame> {
    if (!this.c2sKey) {
      throw new Error("Handshake not completed");
    }
    const seq = seqOverride ?? this.sendSeq++;
    const iv = buildIv(seq);
    const ct = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: new TextEncoder().encode(E2EE_BOX_AAD),
        },
        this.c2sKey,
        new TextEncoder().encode(JSON.stringify(payload)),
      ),
    );
    return { t: "e2ee.box", seq, iv: toB64Url(iv), ct: toB64Url(ct) };
  }

  async sendEncrypted(payload: unknown): Promise<E2eeBoxFrame> {
    const box = await this.createEncryptedBox(payload);
    this.ws.send(JSON.stringify(box));
    return box;
  }

  async nextDecrypted<T = ServerFrame>(): Promise<T> {
    if (!this.s2cKey) {
      throw new Error("Handshake not completed");
    }
    const raw = (await this.nextRawMessage()) as E2eeBoxFrame;
    expect(raw.t).toBe("e2ee.box");
    expect(raw.seq).toBe(this.expectedRecvSeq);
    this.expectedRecvSeq += 1;

    const pt = await globalThis.crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromB64Url(raw.iv),
        additionalData: new TextEncoder().encode(E2EE_BOX_AAD),
      },
      this.s2cKey,
      fromB64Url(raw.ct),
    );
    return JSON.parse(new TextDecoder().decode(pt)) as T;
  }
}

describe("Phase 6 E2EE pairing tickets, DB v5 migration, and full WebCrypto handshake", () => {
  it("enforces single-use and 5-minute TTL on pairing tickets", () => {
    let nowMs = 1_000_000;
    const db = new MainDb(":memory:");
    const pairing = new DevicePairingService({ store: db, now: () => nowMs });

    const ticket = pairing.issuePairingTicket({
      hostId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      hostName: "Studio Mac",
      hostPubKey: "pub",
      routes: [],
      scope: "full",
    });
    expect(ticket.expiresAt).toBe(nowMs + 5 * 60 * 1_000);

    // Wrong secret does not redeem
    expect(pairing.redeemPairingTicket(ticket.ticketId, "wrong")).toBeNull();

    // Valid secret redeems once, second attempt fails
    expect(pairing.redeemPairingTicket(ticket.ticketId, ticket.ticketSecret)).toEqual({
      ticketId: ticket.ticketId,
      scope: "full",
      suggestedDeviceName: "Mobile Companion",
    });
    expect(pairing.redeemPairingTicket(ticket.ticketId, ticket.ticketSecret)).toBeNull();

    // Expired ticket fails and is pruned
    const expired = pairing.issuePairingTicket({
      hostId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      hostName: "Studio Mac",
      hostPubKey: "pub",
      routes: [],
      ttlMs: 1_000,
    });
    nowMs += 1_000;
    expect(pairing.redeemPairingTicket(expired.ticketId, expired.ticketSecret)).toBeNull();
    db.close();
  });

  it("upgrades a legacy v4 database idempotently to v5 with companion & push tables", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "legacy-v4.db");
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, default_coordinator_engine TEXT NOT NULL,
        default_worker_engine TEXT NOT NULL, auto_failover_enabled INTEGER NOT NULL DEFAULT 0,
        worktree_setup_script TEXT, max_concurrent_workers INTEGER NOT NULL DEFAULT 3,
        max_autonomous_turns INTEGER NOT NULL DEFAULT 10, created_at INTEGER NOT NULL,
        library_status TEXT NOT NULL DEFAULT 'active', library_changed_at INTEGER NOT NULL DEFAULT 0,
        library_version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE project_repositories (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, root_path TEXT NOT NULL,
        default_base_branch TEXT NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, attached INTEGER NOT NULL DEFAULT 1, checkout_identity TEXT
      );
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, project_id TEXT, chat_context_start INTEGER NOT NULL DEFAULT 0,
        repo_id TEXT, role TEXT NOT NULL, origin TEXT NOT NULL, arena_group_id TEXT,
        parent_thread_id TEXT, fork_from_seq INTEGER, title TEXT NOT NULL,
        preferred_engine TEXT NOT NULL, preferred_model TEXT, preferred_effort TEXT,
        status TEXT NOT NULL, read_only INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        library_status TEXT NOT NULL DEFAULT 'active', library_changed_at INTEGER NOT NULL DEFAULT 0,
        library_version INTEGER NOT NULL DEFAULT 0, requires_worktree INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE arenas (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, repo_id TEXT, title TEXT NOT NULL,
        prompt TEXT NOT NULL, base_commit TEXT NOT NULL, context_version INTEGER NOT NULL,
        context_snapshot_sha256 TEXT, source_thread_id TEXT NOT NULL, source_seq INTEGER NOT NULL,
        engines_json TEXT NOT NULL, worker_thread_ids_json TEXT NOT NULL, status TEXT NOT NULL,
        winner_thread_id TEXT, dedup_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE device_tokens (
        id TEXT PRIMARY KEY, device_name TEXT NOT NULL, scope TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER
      );
    `);
    legacy.pragma("user_version = 4");
    legacy
      .prepare(
        `INSERT INTO device_tokens (id, device_name, scope, token_hash, token_prefix, created_at, expires_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      )
      .run("legacy-dev-1", "Legacy Browser", "supervisor", "hash_legacy_1", "apd_leg", 1000);
    legacy.close();

    const migrated = new MainDb(dbPath);
    expect(migrated.getCompanionSettings()).toEqual({
      lanEnabled: false,
      tailscaleEnabled: false,
      cloudflaredEnabled: false,
      cloudflaredMode: { kind: "quick" },
      sleepPolicy: "ac_only",
      updatedAt: 0,
    });
    const saved = migrated.saveCompanionSettings({
      lanEnabled: true,
      tailscaleEnabled: false,
      cloudflaredEnabled: true,
      cloudflaredMode: { kind: "quick" },
      sleepPolicy: "always",
      updatedAt: 1234,
    });
    expect(migrated.getCompanionSettings()).toEqual(saved);
    migrated.close();

    // Reopen DB after migration and inspect PRAGMA user_version, legacy device, and push subscriptions
    const verifyRaw = new Database(dbPath, { readonly: true });
    expect(Number(verifyRaw.pragma("user_version", { simple: true }))).toBeGreaterThanOrEqual(5);
    verifyRaw.close();

    const reopened = new MainDb(dbPath);
    const legacyRow = reopened.getDeviceToken("legacy-dev-1");
    expect(legacyRow?.deviceName).toBe("Legacy Browser");
    expect(legacyRow?.authMethod).toBe("token");
    expect(legacyRow?.tokenHash).toBe("hash_legacy_1");
    reopened.upsertPushSubscription({
      deviceId: "legacy-dev-1",
      platform: "ios",
      pushToken: "apns-v5-test",
      privacyMode: "redacted",
      filter: {
        untrustedApproval: true,
        permissionRequested: true,
        workerFinished: false,
        workerFailed: true,
        quotaFailover: true,
        reminderTriggered: true,
        conflictDetected: true,
      },
      updatedAt: 2000,
    });
    expect(reopened.listPushSubscriptionsForDevice("legacy-dev-1")).toHaveLength(1);
    expect(reopened.getCompanionSettings()).toEqual(saved);

    const pairing = new DevicePairingService({ store: reopened });
    expect(() =>
      pairing.issuePairingTicket({
        hostId: "host-1",
        hostName: "Mac",
        hostPubKey: "pub",
        routes: [],
        ttlMs: PAIRING_TICKET_TTL_MS + 1,
      }),
    ).toThrow(/PAIRING_TICKET_TTL_MS|300000/);
    reopened.close();
  });

  it("completes WebCrypto pair -> resume -> WsGateway snapshot/command -> replay & revocation rejection", async () => {
    const dir = await makeTempDir();
    const hostIdentity = await loadOrCreateHostIdentity(dir);
    const mainDb = new MainDb(":memory:");
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const devicePairing = new DevicePairingService({ store: mainDb });

    const wsGateway = new WsGateway({
      epoch: "epoch-p6",
      mainDb,
      commandQueue,
      remoteAuthenticator: {
        authenticate: (t) => devicePairing.authenticateToken(t),
        isDeviceActive: (id) => {
          const row = mainDb.getDeviceToken(id);
          return row !== null && row.revokedAt === null;
        },
      },
    });

    const routes = [{ kind: "lan" as const, wsUrl: "ws://127.0.0.1:43121/ws", label: "LAN" }];
    const e2eeGateway = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Test Mac",
      getActiveRoutes: () => routes,
      devicePairing,
      attachClient: (ws, ctx) => wsGateway.attachExternalAuthenticatedClient(ws, ctx),
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
    });
    await e2eeGateway.reconfigure({ lanEnabled: true, tunnelListenerEnabled: false, lanPort: 0 });
    const lanPort = e2eeGateway.getLanPort();
    expect(lanPort).toBeGreaterThan(0);

    try {
      const ticket = devicePairing.issuePairingTicket({
        hostId: hostIdentity.hostId,
        hostName: "Test Mac",
        hostPubKey: hostIdentity.hostPublicKeyBase64Url,
        routes,
        scope: "supervisor",
      });

      // Non-extractable device signing keypair (mirrors iOS/Android WKWebView/WebView)
      const deviceSigningPair = await globalThis.crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      const devicePubKey = toB64Url(
        new Uint8Array(
          await globalThis.crypto.subtle.exportKey("spki", deviceSigningPair.publicKey),
        ),
      );

      // 1. Pair over E2EE WebSocket
      const client1 = await WebCryptoMobileClient.connect(`ws://127.0.0.1:${lanPort}/ws`);
      const pairOk = await client1.performHandshake({
        pinnedHostPubKey: hostIdentity.hostPublicKeyBase64Url,
        authBuilder: async () => ({
          t: "e2ee.auth.pair",
          ticketId: ticket.ticketId,
          ticketSecret: ticket.ticketSecret,
          deviceName: "Test iPhone",
          devicePubKey,
          platform: "ios",
        }),
      });
      expect(pairOk.deviceName).toBe("Test iPhone");
      expect(pairOk.scope).toBe("supervisor");
      expect(pairOk.routeHintKeyHex).toMatch(/^[0-9a-f]{64}$/);
      expect(pairOk.routes).toEqual(routes);

      // Subscribe over encrypted channel and receive encrypted snapshot
      const box1 = await client1.sendEncrypted({
        t: "subscribe",
        projectId: "",
        liveThreads: [],
      });
      const snap = await client1.nextDecrypted<Extract<ServerFrame, { t: "snapshot" }>>();
      expect(snap.t).toBe("snapshot");
      expect(snap.state.authContext).toEqual({
        mode: "remote",
        scope: "supervisor",
        deviceId: pairOk.deviceId,
        deviceName: "Test iPhone",
      });
      expect(snap.state.pairedDevices).toBeUndefined();
      expect(snap.state.companionStatus).toBeUndefined();

      // Replaying seq=1 box must close the socket with 4401
      client1.ws.send(JSON.stringify(box1));
      const replayClose = await client1.waitForClose();
      expect(replayClose.code).toBe(4401);

      // 2. Reusing the same pairing ticket must fail
      const replayTicketClient = await WebCryptoMobileClient.connect(
        `ws://127.0.0.1:${lanPort}/ws`,
      );
      const closePromise = replayTicketClient.waitForClose();
      await expect(
        replayTicketClient.performHandshake({
          pinnedHostPubKey: hostIdentity.hostPublicKeyBase64Url,
          authBuilder: async () => ({
            t: "e2ee.auth.pair",
            ticketId: ticket.ticketId,
            ticketSecret: ticket.ticketSecret,
            deviceName: "Attacker",
            devicePubKey,
          }),
        }),
      ).rejects.toThrow();
      expect((await closePromise).code).toBe(4401);

      // 3. Resume with non-extractable ECDSA device key signature
      const client2 = await WebCryptoMobileClient.connect(`ws://127.0.0.1:${lanPort}/ws`);
      const resumeOk = await client2.performHandshake({
        pinnedHostPubKey: hostIdentity.hostPublicKeyBase64Url,
        authBuilder: async ({ clientNonce, serverNonce, transcriptBytes }) => {
          const sig = new Uint8Array(
            await globalThis.crypto.subtle.sign(
              { name: "ECDSA", hash: "SHA-256" },
              deviceSigningPair.privateKey,
              toAb(transcriptBytes),
            ),
          );
          return {
            t: "e2ee.auth.resume",
            deviceId: pairOk.deviceId,
            hostId: hostIdentity.hostId,
            clientNonce,
            serverNonce,
            signature: toB64Url(sig),
          };
        },
      });
      expect(resumeOk.deviceId).toBe(pairOk.deviceId);
      expect(resumeOk.routeHintKeyHex).toBeUndefined();

      // 4. Revoke device -> resume fails with 4403
      client2.ws.close();
      devicePairing.revokeDevice(pairOk.deviceId);
      const revokedClient = await WebCryptoMobileClient.connect(`ws://127.0.0.1:${lanPort}/ws`);
      const revokedClose = revokedClient.waitForClose();
      await expect(
        revokedClient.performHandshake({
          pinnedHostPubKey: hostIdentity.hostPublicKeyBase64Url,
          authBuilder: async ({ clientNonce, serverNonce, transcriptBytes }) => {
            const sig = new Uint8Array(
              await globalThis.crypto.subtle.sign(
                { name: "ECDSA", hash: "SHA-256" },
                deviceSigningPair.privateKey,
                toAb(transcriptBytes),
              ),
            );
            return {
              t: "e2ee.auth.resume",
              deviceId: pairOk.deviceId,
              hostId: hostIdentity.hostId,
              clientNonce,
              serverNonce,
              signature: toB64Url(sig),
            };
          },
        }),
      ).rejects.toThrow();
      expect((await revokedClose).code).toBe(4403);
    } finally {
      await e2eeGateway.close();
      await wsGateway.close();
      mainDb.close();
    }
  });

  it("compacts route labels or trims routes to stay within 669 QR codewords when 3 routes have long hostnames", () => {
    const db = new MainDb(":memory:");
    const pairing = new DevicePairingService({ store: db });
    const longRoutes = [
      {
        kind: "lan" as const,
        wsUrl: "ws://192.168.100.250:43121/ws",
        label: "LAN Direct",
      },
      {
        kind: "tailscale" as const,
        wsUrl: `wss://${"very-long-tailnet-host-alpha".padEnd(40, "a")}.tail1234.ts.net:8443/ws`,
        label: "Tailscale Serve Over Private Tailnet",
      },
      {
        kind: "cloudflared" as const,
        wsUrl: `wss://${"very-long-tunnel-subdomain".padEnd(40, "b")}.example.com/ws`,
        label: "Cloudflare Named Tunnel Public Endpoint",
      },
    ];
    const ticket = pairing.issuePairingTicket({
      hostId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      hostName: "Takehiro MacBook Pro Studio",
      hostPubKey: "A".repeat(88),
      routes: longRoutes,
    });
    expect(measurePairingQrByteLength(ticket)).toBeLessThanOrEqual(PAIRING_QR_MAX_DATA_CODEWORDS);
    expect(ticket.routes.length).toBeGreaterThanOrEqual(1);
    expect(ticket.routes.some((r) => r.kind !== "lan")).toBe(true);
    expect(ticket.routes.every((r) => ["LAN", "TS", "CF"].includes(r.label))).toBe(true);
    db.close();
  });
});
