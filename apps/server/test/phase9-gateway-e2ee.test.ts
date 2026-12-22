import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  type ClientFrame,
  COMPANION_E2EE_PROTOCOL,
  type E2eeBoxFrame,
  type E2eeServerAuthOkPayload,
  type E2eeServerHelloFrame,
  type FilePreviewAction,
  LOCAL_AUTH_CONTEXT,
  LOCAL_WS_TOKEN_HEADER,
  MAX_E2EE_MEDIA_CHUNK_BYTES,
  MEDIA_TICKET_TTL_MS,
  type MediaArtifact,
  type MediaTicketTarget,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ClientOptions, WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import {
  createMediaGatewayBackend,
  DiffBlobRegistry,
  MediaCasStore,
  MediaTranscoder,
} from "../src/media/index.js";
import { wirePhase5GatewayAndLifecycle } from "../src/phase5-wiring.js";
import {
  deriveSessionKeys,
  E2EE_BOX_AAD,
  E2eeBoxChannel,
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
import {
  type MediaGatewayBackend,
  MediaTicketSigner,
  reconstructMediaTicketTarget,
} from "../src/ws/media-ticket.js";

const EXPECTED_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; sandbox";

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

class TestWsClient {
  readonly ws: WebSocket;
  readonly frames: ServerFrame[] = [];
  private readonly waiters: Array<() => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8")) as ServerFrame;
      this.frames.push(parsed);
      while (this.waiters.length > 0) {
        this.waiters.shift()?.();
      }
    });
  }

  static async connect(url: string, options?: ClientOptions): Promise<TestWsClient> {
    const ws = new WebSocket(url, options);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new TestWsClient(ws);
  }

  send(frame: ClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  async waitFor(
    predicate: (frame: ServerFrame, all: readonly ServerFrame[]) => boolean,
    timeoutMs = 5_000,
  ): Promise<ServerFrame> {
    for (const frame of this.frames) {
      if (predicate(frame, this.frames)) {
        return frame;
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve, reject) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for WS frame: ${JSON.stringify(this.frames)}`));
        }, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      for (const frame of this.frames) {
        if (predicate(frame, this.frames)) {
          return frame;
        }
      }
    }
    throw new Error("Timed out waiting for WS frame");
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

interface HttpRawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}

function sendHttpRequest(options: {
  readonly port: number;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
}): Promise<HttpRawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function fromB64Url(s: string): Uint8Array<ArrayBuffer> {
  const b = Buffer.from(s, "base64url");
  return new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
}

function toB64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

async function connectE2eeClient(input: {
  readonly port: number;
  readonly hostId: string;
  readonly ticket: { readonly ticketId: string; readonly ticketSecret: string };
  readonly deviceName?: string;
}): Promise<{
  readonly ws: WebSocket;
  readonly deviceId: string;
  readonly frames: ServerFrame[];
  sendFrame: (frame: ClientFrame) => void;
  waitForFrame: (
    predicate: (frame: ServerFrame, all: readonly ServerFrame[]) => boolean,
    timeoutMs?: number,
  ) => Promise<ServerFrame>;
  waitForClose: (timeoutMs?: number) => Promise<{ readonly code: number; readonly reason: string }>;
  close: () => Promise<void>;
}> {
  const devicePair = await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const devicePubKey = toB64Url(
    new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", devicePair.publicKey)),
  );
  const ephPair = await globalThis.crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const clientEphPubKey = toB64Url(
    new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", ephPair.publicKey)),
  );
  const clientNonceBytes = randomBytes(16);
  const clientNonce = clientNonceBytes.toString("base64url");

  const ws = new WebSocket(`ws://127.0.0.1:${input.port}/ws`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  ws.send(
    JSON.stringify({
      t: "e2ee.clientHello",
      protocol: COMPANION_E2EE_PROTOCOL,
      clientNonce,
      clientEphPubKey,
    }),
  );

  const serverHello = await new Promise<E2eeServerHelloFrame>((resolve, reject) => {
    ws.once("message", (raw) => {
      resolve(JSON.parse(raw.toString("utf8")) as E2eeServerHelloFrame);
    });
    ws.once("error", reject);
  });

  const serverEphPub = await globalThis.crypto.subtle.importKey(
    "raw",
    fromB64Url(serverHello.serverEphPubKey),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedBits = await globalThis.crypto.subtle.deriveBits(
    { name: "ECDH", public: serverEphPub },
    ephPair.privateKey,
    256,
  );
  const transcript = encodeHandshakeTranscript({
    protocol: COMPANION_E2EE_PROTOCOL,
    clientNonce: clientNonceBytes,
    serverNonce: Buffer.from(serverHello.serverNonce, "base64url"),
    clientEphPubKey: Buffer.from(clientEphPubKey, "base64url"),
    serverEphPubKey: Buffer.from(serverHello.serverEphPubKey, "base64url"),
  });
  const keys = deriveSessionKeys(Buffer.from(sharedBits), transcript);

  const channel = new E2eeBoxChannel({
    sendKey: keys.c2sKey,
    recvKey: keys.s2cKey,
    requireExactSeq: true,
  });

  const frames: ServerFrame[] = [];
  const waiters: Array<() => void> = [];
  let resolveAuthOk!: (payload: E2eeServerAuthOkPayload) => void;
  const authOkPromise = new Promise<E2eeServerAuthOkPayload>((resolve) => {
    resolveAuthOk = resolve;
  });

  ws.on("message", (raw) => {
    const box = JSON.parse(raw.toString("utf8")) as E2eeBoxFrame;
    const plaintext = channel.open({ seq: box.seq, iv: box.iv, ct: box.ct }, E2EE_BOX_AAD);
    const msg = JSON.parse(plaintext.toString("utf8")) as Record<string, unknown>;
    if (msg["t"] === "e2ee.auth.ok") {
      resolveAuthOk(msg as unknown as E2eeServerAuthOkPayload);
      return;
    }
    if (msg["t"] === "e2ee.revoked") {
      return;
    }
    frames.push(msg as unknown as ServerFrame);
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  });

  const pairBox = channel.seal(
    JSON.stringify({
      t: "e2ee.auth.pair",
      ticketId: input.ticket.ticketId,
      ticketSecret: input.ticket.ticketSecret,
      deviceName: input.deviceName ?? "iPhone 16",
      devicePubKey,
    }),
    E2EE_BOX_AAD,
  );
  ws.send(JSON.stringify({ t: "e2ee.box", seq: pairBox.seq, iv: pairBox.iv, ct: pairBox.ct }));

  const authOk = await authOkPromise;

  return {
    ws,
    deviceId: authOk.deviceId,
    frames,
    sendFrame: (frame: ClientFrame) => {
      const box = channel.seal(JSON.stringify(frame), E2EE_BOX_AAD);
      ws.send(JSON.stringify({ t: "e2ee.box", seq: box.seq, iv: box.iv, ct: box.ct }));
    },
    waitForFrame: async (predicate, timeoutMs = 1_500) => {
      for (const frame of frames) {
        if (predicate(frame, frames)) {
          return frame;
        }
      }
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise<void>((resolve, reject) => {
          const remaining = Math.max(1, deadline - Date.now());
          const timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for E2EE frame: ${JSON.stringify(frames)}`));
          }, remaining);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        for (const frame of frames) {
          if (predicate(frame, frames)) {
            return frame;
          }
        }
      }
      throw new Error("Timed out waiting for E2EE frame");
    },
    waitForClose: (timeoutMs = 5_000) =>
      new Promise((resolve, reject) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve({ code: 1005, reason: "" });
          return;
        }
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for E2EE close")),
          timeoutMs,
        );
        ws.once("close", (code, reason) => {
          clearTimeout(timer);
          resolve({ code, reason: reason.toString("utf8") });
        });
      }),
    close: async () => {
      if (ws.readyState === WebSocket.CLOSED) {
        return;
      }
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 9 Wave 2: MediaTicketSigner", () => {
  it("signs and verifies HMAC-SHA256 tickets with timing-safe verification and expiry", () => {
    let nowMs = 1_000_000;
    const signer = new MediaTicketSigner({ now: () => nowMs });
    const { token, expiresAt } = signer.sign({
      principal: { kind: "local", bootEpoch: "epoch-1" },
      target: { kind: "artifact", artifactId: "art-1", preferMp4: true },
      sha256: "a".repeat(64),
      threadId: "thread-1",
    });
    expect(expiresAt).toBe(1_000_000 + MEDIA_TICKET_TTL_MS);

    const verified = signer.verify(token);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.claims).toMatchObject({
        v: 1,
        principal: { kind: "local", bootEpoch: "epoch-1" },
        targetKind: "artifact",
        targetId: "art-1",
        sha256: "a".repeat(64),
        preferMp4: true,
        exp: expiresAt,
      });
      expect(reconstructMediaTicketTarget(verified.claims)).toEqual({
        kind: "artifact",
        artifactId: "art-1",
        preferMp4: true,
      });
    }

    // Tampered payload or signature must fail
    const [payloadB64, sigB64] = token.split(".");
    const tamperedPayload = `${payloadB64?.slice(0, -2)}AA.${sigB64}`;
    expect(signer.verify(tamperedPayload)).toEqual({ ok: false, reason: "invalid_signature" });
    expect(signer.verify(`${payloadB64}.bad-sig`)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    expect(signer.verify("not-a-ticket")).toEqual({ ok: false, reason: "malformed" });

    // Different boot secret rejects ticket
    const otherSigner = new MediaTicketSigner({ now: () => nowMs });
    expect(otherSigner.verify(token)).toEqual({ ok: false, reason: "invalid_signature" });

    // Expiry check
    nowMs = expiresAt;
    expect(signer.verify(token)).toEqual({ ok: false, reason: "expired" });
  });

  it("reconstructs diff_blob targets accurately", () => {
    const signer = new MediaTicketSigner({ now: () => 500 });
    const { token } = signer.sign({
      principal: { kind: "remote", deviceId: "dev-1" },
      target: {
        kind: "diff_blob",
        threadId: "thread-9",
        repoId: "repo-1",
        blobOid: "b".repeat(40),
        path: "assets/logo.png",
      },
      sha256: "c".repeat(64),
    });
    const verified = signer.verify(token, 501);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(reconstructMediaTicketTarget(verified.claims)).toEqual({
        kind: "diff_blob",
        threadId: "thread-9",
        repoId: "repo-1",
        blobOid: "b".repeat(40),
        path: "assets/logo.png",
      });
    }
  });
});

describe("Phase 9 Wave 2: WsGateway Direct HTTP Range, INV-MED-001, and E2EE Chunk Streaming", () => {
  async function createFullHarness(options?: {
    readonly mediaBackend?: MediaGatewayBackend;
    readonly realMedia?: boolean;
    readonly mediaStreamIdleTimeoutMs?: number;
    readonly mediaTransferTtlMs?: number;
    readonly bufferedAmountHighWaterMark?: number;
    readonly now?: () => number;
  }) {
    const dir = makeTempDir("p9-gw-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    let clock = 10_000;
    const commandQueue = new CommandQueue({
      mainDb,
      eventSink,
      now: () => {
        clock += 10;
        return clock;
      },
    });
    const pairing = new DevicePairingService({
      store: mainDb,
      now: () => options?.now?.() ?? Date.now(),
    });
    const hostIdentity = await loadOrCreateHostIdentity(dir);
    const tailscale = new TailscaleService({
      runner: async () => ({ stdout: "{}", stderr: "", exitCode: 0 }),
    });
    const inboxScheduler = new InboxScheduler({ mainDb, commandQueue });
    const notificationHub = new DesktopNotificationHub();
    const daemonLifecycle = new DaemonLifecycle({
      commandQueue,
      notifications: notificationHub,
      version: "0.1.0",
      startedAt: Date.now(),
      getWsPort: () => 0,
      isSafeMode: () => false,
      interruptActiveTurns: async () => 0,
      onShutdownRequested: () => undefined,
    });
    const controlSocketServer = new ControlSocketServer({
      controller: daemonLifecycle,
      notifications: notificationHub,
    });
    const subscriptionRunner = new SubscriptionRunner({
      listSubscriptions: () => [],
      getSubscription: () => null,
      recordTrigger: async () => undefined,
      recordPollState: async () => undefined,
      isSafeMode: () => false,
      getDaemonPhase: () => daemonLifecycle.getPhase(),
    });

    const casStore = new MediaCasStore({ dataDir: dir });
    const mediaBackend = options?.realMedia
      ? createMediaGatewayBackend({
          mainDb,
          dataDir: dir,
          casStore,
          transcoder: new MediaTranscoder({ dataDir: dir, casStore }),
          diffBlobRegistry: new DiffBlobRegistry(),
          getState: () => commandQueue.getState(),
        })
      : options?.mediaBackend;
    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "epoch-p9",
      mainDb,
      commandQueue,
      port: 0,
      ...(mediaBackend ? { mediaBackend } : {}),
      ...(options?.mediaStreamIdleTimeoutMs !== undefined
        ? { mediaStreamIdleTimeoutMs: options.mediaStreamIdleTimeoutMs }
        : {}),
      ...(options?.mediaTransferTtlMs !== undefined
        ? { mediaTransferTtlMs: options.mediaTransferTtlMs }
        : {}),
      ...(options?.bufferedAmountHighWaterMark !== undefined
        ? { bufferedAmountHighWaterMark: options.bufferedAmountHighWaterMark }
        : {}),
      ...(options?.now ? { now: options.now } : {}),
    });

    const unwire = wirePhase5GatewayAndLifecycle({
      mainDb,
      commandQueue,
      wsGateway: gateway,
      inboxScheduler,
      devicePairing: pairing,
      tailscale,
      daemonLifecycle,
      controlSocketServer,
      subscriptionRunner,
      getCachedTailscaleStatus: () => null,
      setCachedTailscaleStatus: () => undefined,
      hostIdentity,
      ...(mediaBackend ? { mediaBackend } : {}),
      ...(options?.now ? { now: options.now } : {}),
    });

    await gateway.start();

    const e2eeGateway = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Phase9 Mac",
      getActiveRoutes: () => [],
      devicePairing: pairing,
      attachClient: (ws, ctx, opts) => gateway.attachExternalAuthenticatedClient(ws, ctx, opts),
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
      ...(options?.now ? { now: options.now } : {}),
    });
    await e2eeGateway.reconfigure({ lanEnabled: true, tunnelListenerEnabled: false, lanPort: 0 });

    // Seed a project and primary thread
    await commandQueue.enqueueClientCommand("cmd-create-proj", {
      type: "CreateProject",
      projectId: "proj-1",
      name: "Media Proj",
      primaryThreadId: "coord-1",
    });

    cleanups.push(async () => {
      unwire();
      await subscriptionRunner.stop();
      daemonLifecycle.close();
      inboxScheduler.close();
      await e2eeGateway.close();
      await gateway.close();
      mainDb.close();
    });

    return {
      mediaBackend,
      casStore,
      dir,
      mainDb,
      commandQueue,
      pairing,
      hostIdentity,
      gateway,
      e2eeGateway,
    };
  }

  async function setupPreview(harness: Awaited<ReturnType<typeof createFullHarness>>) {
    const rootPath = makeTempDir("file-preview-project-");
    execFileSync("git", ["init", "-b", "main"], { cwd: rootPath });
    await harness.commandQueue.enqueueClientCommand("create-preview-project", {
      type: "CreateProject",
      projectId: "preview-project",
      primaryThreadId: "preview-coordinator",
      name: "Preview Test",
      repoId: "preview-repo",
      rootPath,
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "codex",
      defaultWorkerEngine: "codex",
    });
    const local = await TestWsClient.connect(harness.gateway.baseWsUrl, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: harness.gateway.localWsToken, Origin: "file://" },
    });
    cleanups.push(() => local.close());
    const lan = harness.e2eeGateway.getLanPort();
    if (!lan) throw new Error("Missing E2EE LAN port");
    const connect = async (scope: "full" | "supervisor") => {
      const client = await connectE2eeClient({
        port: lan,
        hostId: harness.hostIdentity.hostId,
        ticket: harness.pairing.issuePairingTicket({
          hostId: harness.hostIdentity.hostId,
          hostName: "Test Mac",
          hostPubKey: harness.hostIdentity.hostPublicKeyBase64Url,
          routes: [],
          scope,
        }),
      });
      cleanups.push(() => client.close());
      client.sendFrame({ t: "clientPresence", foreground: true });
      client.sendFrame({ t: "subscribe", projectId: "preview-project", liveThreads: [] });
      await client.waitForFrame((f) => f.t === "snapshot");
      return client;
    };
    local.send({ t: "subscribe", projectId: "preview-project", liveThreads: [] });
    await local.waitFor((f) => f.t === "snapshot");
    const result =
      (requestId: string) =>
      (f: ServerFrame): f is Extract<ServerFrame, { t: "filePreview.result" }> =>
        f.t === "filePreview.result" && f.requestId === requestId;
    const localCall = async (requestId: string, action: FilePreviewAction) => {
      local.send({ t: "filePreview.request", requestId, action });
      const frame = await local.waitFor(result(requestId));
      if (frame.t !== "filePreview.result") throw new Error("Missing preview result");
      return frame.result;
    };
    const remoteCall = async (
      client: Awaited<ReturnType<typeof connect>>,
      requestId: string,
      action: FilePreviewAction,
    ) => {
      client.sendFrame({ t: "filePreview.request", requestId, action });
      const frame = await client.waitForFrame(result(requestId));
      if (frame.t !== "filePreview.result") throw new Error("Missing preview result");
      return frame.result;
    };

    return { rootPath, local, connect, result, localCall, remoteCall };
  }

  it("Worker の過去の未信頼ターンを Worktree と削除後のリポジトリ参照に引き継ぐ", async () => {
    const harness = await createFullHarness({ realMedia: true });
    const { rootPath, localCall } = await setupPreview(harness);
    const state = harness.commandQueue.getState();
    const base = state.threads["preview-coordinator"];
    if (!base) throw new Error("Coordinator がありません");
    const projectId = "preview-project";
    const threadId = "worker";
    const worktreePath = join(harness.dir, "worktrees", projectId, threadId);
    mkdirSync(worktreePath, { recursive: true });
    const worker = { ...base, id: threadId, role: "worker" as const, repoId: "preview-repo" };
    const turn = {
      id: "first",
      threadId,
      engineSessionId: null,
      triggerKind: "subscription" as const,
      trustLevel: "untrusted" as const,
      status: "completed" as const,
      preambleBlobSha256: null,
      startCheckpointRef: null,
      endCheckpointRef: null,
      errorKind: null,
      errorDetail: null,
      startedAt: 1,
      endedAt: 2,
    };
    const history = {
      ...state,
      threads: { ...state.threads, worker },
      turns: {
        first: turn,
        last: { ...turn, id: "last", startedAt: 3, endedAt: 4, trustLevel: "trusted" as const },
      },
    };
    const tree = {
      threadId,
      repoId: "preview-repo",
      worktreePath,
      branchName: null,
      baseBranch: "main",
      baseCommit: "base",
    };
    const spy = vi
      .spyOn(harness.commandQueue, "getState")
      .mockReturnValue({ ...history, worktrees: { worker: tree } });
    try {
      const bytes = Buffer.from("000000106674797069736f6d00000000", "hex");
      writeFileSync(join(worktreePath, "clip.mp4"), bytes);
      writeFileSync(join(rootPath, "saved.mp4"), bytes);
      const read = (id: string, root: string, name: string) =>
        localCall(id, { kind: "open", projectId, path: join(root, name) });
      const gated = { kind: "media", artifact: { threadId, trustLevel: "untrusted" } };
      expect(await read("worker", worktreePath, "clip.mp4")).toMatchObject(gated);
      expect(await read("missing", worktreePath, "missing.mp4")).toEqual({
        kind: "unavailable",
        reason: "not_found",
      });
      expect(await read("repo", rootPath, "saved.mp4")).toMatchObject({
        artifact: { trustLevel: "trusted" },
      });
      spy.mockReturnValue(history);
      expect(await read("slot", worktreePath, "saved.mp4")).toMatchObject(gated);
    } finally {
      spy.mockRestore();
    }
  });

  it("ファイルチップのプロジェクト内配信とアーカイブ済み Worker の CAS を認可境界内で開く", async () => {
    const harness = await createFullHarness({ realMedia: true });
    const { rootPath, local, connect, localCall, remoteCall } = await setupPreview(harness);
    const [phone, supervisor] = await Promise.all([connect("full"), connect("supervisor")]);
    const projectId = "preview-project";
    const name = "anyprojects-v0.1.0-x-launch.mp4";
    const bytes = Buffer.concat([
      Buffer.from("000000106674797069736f6d00000000", "hex"),
      randomBytes(136000),
    ]);
    const path = join(rootPath, name);
    writeFileSync(path, bytes);
    const action = { kind: "open", projectId, path } as const;
    const target = { kind: "project_file", projectId, path } as const;
    const outside = { ...target, path: `/Users/takehiro/Downloads/${name}` };
    const expectStream = async (requestId: string, openTarget: MediaTicketTarget) => {
      phone.sendFrame({ t: "media.open", requestId, target: openTarget });
      const opened = await phone.waitForFrame(
        (f) => f.t === "mediaOpened" && f.requestId === requestId,
      );
      if (opened.t !== "mediaOpened") throw new Error("open");
      expect(opened.sha256).toBe(sha256Hex(bytes));
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < bytes.length; offset += MAX_E2EE_MEDIA_CHUNK_BYTES) {
        const id = `${requestId}-${offset}`;
        phone.sendFrame({
          t: "media.readChunk",
          requestId: id,
          transferId: opened.transferId,
          offset,
          length: MAX_E2EE_MEDIA_CHUNK_BYTES,
        });
        const chunk = await phone.waitForFrame((f) => f.t === "mediaChunk" && f.requestId === id);
        if (chunk.t !== "mediaChunk") throw new Error("chunk");
        chunks.push(Buffer.from(chunk.dataBase64Url, "base64url"));
      }
      expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    };
    expect(await localCall("video", action)).toMatchObject({
      kind: "media",
      artifact: { sha256: sha256Hex(bytes) },
      target,
    });
    expect(await remoteCall(phone, "video-remote", action)).toMatchObject({
      kind: "media",
      target,
    });
    await expectStream("inside", target);
    local.send({ t: "media.issueTicket", requestId: "ticket", target });
    const ticket = await local.waitFor((f) => f.t === "mediaTicket");
    if (ticket.t !== "mediaTicket") throw new Error("ticket");
    const url = new URL(ticket.url);
    expect(url.pathname).toMatch(/^\/media\/[a-f0-9]{64}$/);
    const response = await sendHttpRequest({
      port: Number(url.port),
      path: url.pathname + url.search,
      headers: { Range: "bytes=7-999" },
    });
    expect(response.status).toBe(206);
    expect(response.body).toEqual(bytes.subarray(7, 1000));
    const seek = () =>
      sendHttpRequest({
        port: Number(url.port),
        path: url.pathname + url.search,
        headers: { Range: "bytes=120000-120099" },
      });
    expect((await seek()).body).toEqual(bytes.subarray(120000, 120100));
    const backend = harness.mediaBackend;
    if (!backend) throw new Error("配信先がありません");
    const resolved = await backend.resolveTarget(LOCAL_AUTH_CONTEXT, target);
    if (!resolved.ok || !resolved.readRange) throw new Error("範囲取得に失敗しました");
    const read = resolved.readRange;
    const release = resolved.retain();
    const secondRelease = resolved.retain();
    release();
    release();
    expect(await read(7, 8)).toEqual(bytes.subarray(7, 15));
    secondRelease();
    await expect(read(7, 8)).rejects.toThrow();
    // ファイル世代が一致してもチケットと異なるダイジェストでは配信しない。
    const resolve = backend.resolveTarget.bind(backend);
    const digestSpy = vi.spyOn(backend, "resolveTarget").mockImplementationOnce(async (...args) => {
      const source = await resolve(...args);
      return source.ok ? { ...source, sha256: "0".repeat(64) } : source;
    });
    try {
      expect((await seek()).status).toBe(403);
    } finally {
      digestSpy.mockRestore();
    }
    // 同じ内容でもファイルの世代が変わったチケットは再利用させない。
    utimesSync(path, 100, 100);
    expect((await seek()).status).toBe(403);
    writeFileSync(path, bytes.subarray(0, 1000));
    expect((await seek()).status).toBe(403);
    const deny = async (
      client: typeof phone,
      requestId: string,
      t: "media.open" | "media.issueTicket",
      item = target,
    ) => {
      client.sendFrame({ t, requestId, target: item });
      expect(
        await client.waitForFrame((f) => f.t === "mediaError" && f.requestId === requestId),
      ).toMatchObject({ code: "FORBIDDEN" });
    };
    for (const t of ["media.open", "media.issueTicket"] as const) {
      await deny(supervisor, `scope-${t}`, t);
      phone.sendFrame({ t: "clientPresence", foreground: false });
      await deny(phone, `background-${t}`, t);
      phone.sendFrame({ t: "clientPresence", foreground: true });
      await deny(phone, `external-${t}`, t, outside);
    }
    local.send({ t: "media.issueTicket", requestId: "outside-ticket", target: outside });
    expect(
      await local.waitFor((f) => f.t === "mediaError" && f.requestId === "outside-ticket"),
    ).toMatchObject({ code: "FORBIDDEN" });
    const external = { ...action, path: outside.path };
    expect(await remoteCall(phone, "absent", external)).toEqual({
      kind: "unavailable",
      reason: "outside_project",
    });
    const hash = sha256Hex(bytes);
    const cas = harness.casStore.getCasPath(hash);
    mkdirSync(dirname(cas), { recursive: true });
    writeFileSync(cas, bytes);
    const db = harness.mainDb.writer;
    for (const [id, status, time] of [
      ["old", "archived", 1],
      ["latest", "archived", 2],
      ["trash", "trashed", 3],
    ] as const) {
      db.prepare(`INSERT INTO threads(id,project_id,role,origin,title,preferred_engine,status,created_at,updated_at,library_status,library_version)
 VALUES (?,?,'worker','spawned','video','codex','archived',1,1,?,1)`).run(id, projectId, status);
      db.prepare(`INSERT INTO media_artifacts(id,project_id,thread_id,source_kind,source_id,kind,relative_path,mime_type,byte_length,sha256,trust_level,availability,created_at)
 VALUES (?,?,?,'turn','turn-1','video',?,'video/mp4',?,?,'untrusted','available',?)`).run(
        id,
        projectId,
        id,
        `out/${name}`,
        bytes.length,
        hash,
        time,
      );
    }
    const spy = vi
      .spyOn(harness.commandQueue, "getState")
      .mockReturnValue(harness.mainDb.readOrchestratorState());
    const casTarget = { kind: "artifact", artifactId: "latest" } as const;
    expect(await remoteCall(phone, "found", external)).toMatchObject({
      kind: "media",
      artifact: { id: "latest", trustLevel: "untrusted" },
      target: casTarget,
    });
    await expectStream("archived", casTarget);
    phone.sendFrame({ t: "media.open", requestId: "trash", artifactId: "trash" });
    expect(
      await phone.waitForFrame((f) => f.t === "mediaError" && f.requestId === "trash"),
    ).toMatchObject({ code: "HIDDEN" });
    spy.mockRestore();
  });
  it("delivers a Mac-selected text snapshot only to its paired Full device over E2EE and revokes it live", async () => {
    const harness = await createFullHarness();
    const { rootPath, connect, result, localCall, remoteCall } = await setupPreview(harness);
    const [phone, otherPhone, supervisor] = await Promise.all([
      connect("full"),
      connect("full"),
      connect("supervisor"),
    ]);
    const scope = { projectId: "preview-project", threadId: "preview-coordinator" };
    const begin = {
      ...scope,
      t: "attachment",
      requestId: "attach",
      id: "up",
      op: "begin",
      name: "file.txt",
      mimeType: "text/plain",
    } as const;
    supervisor.sendFrame(begin);
    expect(await supervisor.waitForFrame((f) => f.t === "attachment.result")).toMatchObject({
      error: "REMOTE_SCOPE_FORBIDDEN",
    });
    const transfer = async (r: import("@anyprojects/contracts").AttachmentRequest) => {
      phone.sendFrame(r);
      const reply = await phone.waitForFrame(
        (f) => f.t === "attachment.result" && f.requestId === r.requestId,
      );
      if (reply.t !== "attachment.result" || reply.error) throw new Error("添付転送失敗");
      return reply;
    };
    await transfer(begin);
    // 同じ接続で履歴画像の取得に失敗しても、送信中のファイルを失わない。
    phone.sendFrame({ ...begin, op: "read", id: "missing", requestId: "missing-read", offset: 0 });
    expect(
      await phone.waitForFrame(
        (f) => f.t === "attachment.result" && f.requestId === "missing-read",
      ),
    ).toMatchObject({ error: expect.any(String) });
    await transfer({ ...begin, op: "chunk", offset: 0, data: "YWJj", requestId: "chunk" });
    const uploaded = await transfer({ ...begin, op: "finish", offset: 3, requestId: "finish" });
    if (!uploaded.item) throw new Error("添付なし");
    expect(
      await transfer({ ...begin, op: "read", id: uploaded.item.id, offset: 0, requestId: "read" }),
    ).toMatchObject({ data: "YWJj" });
    const endpoint = new URL(`http://127.0.0.1:${harness.gateway.port}/api/attachments`);
    endpoint.search = new URLSearchParams({
      ...scope,
      filename: "図 (1)\u0027.svg",
      mimeType: "image/svg+xml",
    }).toString();
    const headers = { [LOCAL_WS_TOKEN_HEADER]: harness.gateway.localWsToken };
    expect((await fetch(endpoint)).status).toBe(401);
    for (const scope of ["full", "supervisor"] as const) {
      const remote = harness.pairing.issueToken({ deviceName: "Attachment", scope });
      const result = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${remote.token}` },
        body: "<svg/>",
      });
      expect(result.status).toBe(scope === "full" ? 201 : 403);
    }
    for (const declared of [true, false]) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const request = httpRequest(
          endpoint,
          {
            method: "POST",
            headers: { ...headers, ...(declared ? { "Content-Length": 21 * 1024 * 1024 } : {}) },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        request.on("error", reject);
        if (declared) request.flushHeaders();
        else request.write(Buffer.alloc(20 * 1024 * 1024 + 1));
      });
      expect(status).toBe(413);
    }
    const res = await fetch(endpoint, { method: "POST", headers, body: "<svg/>" });
    expect(res.status).toBe(201);
    const svg = (await res.json()) as { id: string; kind: string };
    expect(svg.kind).toBe("file");
    endpoint.searchParams.set("id", svg.id);
    const download = await fetch(endpoint, { headers });
    expect(download.headers.get("content-disposition")).toBe(
      "attachment; filename=\"_ (1)'.svg\"; filename*=UTF-8''%E5%9B%B3%20%281%29%27.svg",
    );
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(download.headers.get("content-security-policy")).toContain("sandbox");
    expect(await download.text()).toBe("<svg/>");
    const folder = makeTempDir("preview-folder-");
    const projectId = "preview-project";
    const worktreePath = join(harness.dir, "worktrees", projectId, "preview-coordinator");
    mkdirSync(worktreePath, { recursive: true });
    const state = harness.commandQueue.getState();
    const previewState = vi.spyOn(harness.commandQueue, "getState").mockReturnValue({
      ...state,
      repositories: {
        ...state.repositories,
        folder: {
          id: "folder",
          projectId,
          rootPath: folder,
          kind: "folder",
          defaultBaseBranch: "",
          isPrimary: false,
        },
      },
      worktrees: {
        ...state.worktrees,
        "preview-coordinator": {
          threadId: "preview-coordinator",
          repoId: "preview-repo",
          worktreePath,
          branchName: null,
          baseBranch: "main",
          baseCommit: "base",
        },
      },
    });
    const open = { kind: "open", projectId, path: join(rootPath, "main.ts") } as const;
    for (const [index, root] of [rootPath, folder, worktreePath].entries()) {
      const action = { ...open, path: join(root, "main.ts") };
      const text = `日本語の本文${index}`;
      writeFileSync(action.path, text);
      const expected = {
        kind: "direct",
        file: { text, relativePath: "main.ts", startLine: 1, totalLines: 1, truncated: false },
      };
      expect(await localCall(`open-local-${index}`, action)).toMatchObject(expected);
      phone.sendFrame({ t: "clientPresence", foreground: false });
      expect(await remoteCall(phone, `background-${index}`, action)).toEqual({
        kind: "unavailable",
        reason: "forbidden",
      });
      phone.sendFrame({ t: "clientPresence", foreground: true });
      expect(await remoteCall(phone, `open-phone-${index}`, action)).toMatchObject(expected);
    }
    const denied = { kind: "unavailable", reason: "forbidden" };
    expect(await remoteCall(supervisor, "supervisor-open", open)).toEqual(denied);
    expect(await localCall("other-project", { ...open, projectId: "other" })).toEqual(denied);
    const issued = harness.pairing.issueToken({ deviceName: "Browser", scope: "full" });
    const browser = await TestWsClient.connect(harness.gateway.baseWsUrl, {
      headers: {
        Authorization: `Bearer ${issued.token}`,
        "X-Forwarded-Proto": "https",
        Host: "mac.tail999.ts.net",
      },
    });
    cleanups.push(() => browser.close());
    browser.send({ t: "clientPresence", foreground: true });
    browser.send({ t: "subscribe", projectId, liveThreads: [] });
    await browser.waitFor((f) => f.t === "snapshot");
    browser.send({ t: "filePreview.request", requestId: "direct-browser", action: open });
    expect(await browser.waitFor(result("direct-browser"))).toMatchObject({ result: denied });
    previewState.mockRestore();
    const share = {
      kind: "share" as const,
      projectId: "preview-project",
      path: join(rootPath, "saved.ts"),
      deviceId: phone.deviceId,
      text: "const selectedByOwner = true;",
    };
    expect(await localCall("outside", { ...share, path: "/outside/another.ts" })).toEqual({
      kind: "unavailable",
    });
    expect(await remoteCall(phone, "remote-cannot-share", share)).toEqual({ kind: "unavailable" });
    const published = await localCall("publish", share);
    if (published.kind !== "share") throw new Error("Local sharing failed");
    const id = published.file.id;
    expect(JSON.stringify(published)).not.toContain(share.text);
    expect(
      await remoteCall(otherPhone, "wrong-device-list", {
        kind: "list",
        projectId: share.projectId,
      }),
    ).toEqual({ kind: "list", files: [] });
    expect(await remoteCall(otherPhone, "wrong-device-read", { kind: "read", id })).toEqual({
      kind: "unavailable",
    });
    expect(await remoteCall(supervisor, "supervisor-read", { kind: "read", id })).toEqual({
      kind: "unavailable",
    });
    expect(await remoteCall(phone, "read", { kind: "read", id })).toMatchObject({
      kind: "read",
      file: { id, text: share.text },
    });
    const replacement = await localCall("replace", { ...share, text: "const fresh = true;" });
    if (replacement.kind !== "share") throw new Error("Replacement sharing failed");
    const newId = replacement.file.id;
    expect(await phone.waitForFrame((f) => f.t === "filePreview.revoked" && f.id === id)).toEqual({
      t: "filePreview.revoked",
      id,
    });
    expect(await remoteCall(phone, "after-replacement", { kind: "read", id })).toEqual({
      kind: "unavailable",
    });
    expect(await remoteCall(phone, "read-new", { kind: "read", id: newId })).toMatchObject({
      kind: "read",
      file: { id: newId, text: "const fresh = true;" },
    });
    expect(await localCall("revoke", { kind: "revoke", id: newId })).toEqual({ kind: "revoked" });
    expect(
      await phone.waitForFrame((f) => f.t === "filePreview.revoked" && f.id === newId),
    ).toEqual({
      t: "filePreview.revoked",
      id: newId,
    });
    expect(await remoteCall(phone, "after-revocation", { kind: "read", id: newId })).toEqual({
      kind: "unavailable",
    });
    const closed = phone.waitForClose();
    harness.pairing.revokeDevice(phone.deviceId);
    if (phone.ws.readyState === WebSocket.OPEN)
      phone.sendFrame({ t: "filePreview.request", requestId: "revoked-open", action: open });
    await closed;
    expect(phone.frames.some(result("revoked-open"))).toBe(false);
  });

  it("enforces immutable deliveryTransport, isolates SnapshotBroadcastCache, and enforces INV-MED-001", async () => {
    const dir = makeTempDir("p9-media-files-");
    const pngPath = join(dir, "sample.png");
    const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    writeFileSync(pngPath, pngBytes);
    const pngSha = sha256Hex(pngBytes);

    let activeRetainers = 0;
    const backend: MediaGatewayBackend = {
      resolveTarget: (_auth, target) => {
        if (target.kind === "artifact" && target.artifactId === "art-1") {
          activeRetainers += 1;
          let released = false;
          return {
            ok: true,
            filePath: pngPath,
            mimeType: "image/png",
            byteLength: pngBytes.byteLength,
            sha256: pngSha,
            projectId: "proj-1",
            threadId: "coord-1",
            retain: () => () => {
              if (!released) {
                released = true;
                activeRetainers -= 1;
              }
            },
          };
        }
        return { ok: false, code: "NOT_FOUND", message: "Missing artifact" };
      },
    };

    const harness = await createFullHarness({ mediaBackend: backend });
    const lanPort = harness.e2eeGateway.getLanPort();
    if (!lanPort) {
      throw new Error("Expected LAN port");
    }

    // 1. Local Electron (Origin: file://) client
    const localClient = await TestWsClient.connect(harness.gateway.baseWsUrl, {
      headers: {
        [LOCAL_WS_TOKEN_HEADER]: harness.gateway.localWsToken,
        Origin: "file://",
      },
    });
    cleanups.push(() => localClient.close());
    expect(harness.gateway.listClientDeliveryTransports()).toEqual(["local"]);

    // 2. Direct remote client
    const remoteIssued = harness.pairing.issueToken({
      deviceName: "Remote Browser",
      scope: "full",
    });
    const remoteClient = await TestWsClient.connect(`ws://127.0.0.1:${harness.gateway.port}/ws`, {
      headers: {
        Authorization: `Bearer ${remoteIssued.token}`,
        "X-Forwarded-Proto": "https",
        Host: "mac.tail999.ts.net",
      },
    });
    cleanups.push(() => remoteClient.close());
    expect(harness.gateway.listClientDeliveryTransports()).toEqual(["local", "direct_remote"]);

    // 3. E2EE client
    const e2eeTicket = harness.pairing.issuePairingTicket({
      hostId: harness.hostIdentity.hostId,
      hostName: "Phase9 Mac",
      hostPubKey: harness.hostIdentity.hostPublicKeyBase64Url,
      routes: [],
      scope: "supervisor",
    });
    const e2eeClient = await connectE2eeClient({
      port: lanPort,
      hostId: harness.hostIdentity.hostId,
      ticket: e2eeTicket,
    });
    cleanups.push(() => e2eeClient.close());
    expect(harness.gateway.listClientDeliveryTransports()).toEqual([
      "local",
      "direct_remote",
      "e2ee",
    ]);

    // Verify snapshot mediaDeliveryMode for each transport
    localClient.send({ t: "subscribe", projectId: "proj-1", liveThreads: ["coord-1"] });
    const localSnap = await localClient.waitFor((f) => f.t === "snapshot");
    expect(localSnap.t === "snapshot" && localSnap.state.mediaDeliveryMode).toBe("direct_http");

    remoteClient.send({ t: "subscribe", projectId: "proj-1", liveThreads: ["coord-1"] });
    const remoteSnap = await remoteClient.waitFor((f) => f.t === "snapshot");
    expect(remoteSnap.t === "snapshot" && remoteSnap.state.mediaDeliveryMode).toBe("direct_http");

    e2eeClient.sendFrame({ t: "subscribe", projectId: "proj-1", liveThreads: ["coord-1"] });
    const e2eeSnap = await e2eeClient.waitForFrame((f) => f.t === "snapshot");
    expect(e2eeSnap.t === "snapshot" && e2eeSnap.state.mediaDeliveryMode).toBe("e2ee_chunk");

    // SnapshotBroadcastCache isolation during ManageLibraryItem (rename) broadcast
    const prevLocalSnaps = localClient.frames.filter((f) => f.t === "snapshot").length;
    const prevE2eeSnaps = e2eeClient.frames.filter((f) => f.t === "snapshot").length;
    localClient.send({
      t: "command",
      commandId: "cmd-rename-proj",
      payload: {
        type: "ManageLibraryItem",
        projectId: "proj-1",
        target: { kind: "project" },
        action: { kind: "rename", name: "Renamed Proj" },
        expectedVersion: 0,
      },
    });
    const localSnap2 = await localClient.waitFor(
      (f, all) =>
        f.t === "snapshot" && all.filter((x) => x.t === "snapshot").length > prevLocalSnaps,
    );
    const e2eeSnap2 = await e2eeClient.waitForFrame(
      (f, all) =>
        f.t === "snapshot" && all.filter((x) => x.t === "snapshot").length > prevE2eeSnaps,
    );
    expect(localSnap2.t === "snapshot" && localSnap2.state.mediaDeliveryMode).toBe("direct_http");
    expect(e2eeSnap2.t === "snapshot" && e2eeSnap2.state.mediaDeliveryMode).toBe("e2ee_chunk");

    // INV-MED-001: E2EE client requesting media.issueTicket MUST get FORBIDDEN immediately
    e2eeClient.sendFrame({
      t: "media.issueTicket",
      requestId: "req-e2ee-forbidden",
      target: { kind: "artifact", artifactId: "art-1" },
    });
    const e2eeErr = await e2eeClient.waitForFrame(
      (f) => f.t === "mediaError" && f.requestId === "req-e2ee-forbidden",
    );
    expect(e2eeErr).toMatchObject({
      t: "mediaError",
      requestId: "req-e2ee-forbidden",
      code: "FORBIDDEN",
    });

    // Local client (Origin: file://) receives absolute URL using WS Host
    localClient.send({
      t: "media.issueTicket",
      requestId: "req-local-ticket",
      target: { kind: "artifact", artifactId: "art-1" },
    });
    const localTicket = await localClient.waitFor(
      (f) => f.t === "mediaTicket" && f.requestId === "req-local-ticket",
    );
    expect(localTicket.t === "mediaTicket" && localTicket.url).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:${harness.gateway.port}/media/art-1\\?ticket=`),
    );

    // Direct remote client receives absolute HTTPS URL from X-Forwarded-Proto + Host
    remoteClient.send({
      t: "media.issueTicket",
      requestId: "req-remote-ticket",
      target: { kind: "artifact", artifactId: "art-1" },
    });
    const remoteTicket = await remoteClient.waitFor(
      (f) => f.t === "mediaTicket" && f.requestId === "req-remote-ticket",
    );
    expect(remoteTicket.t === "mediaTicket" && remoteTicket.url).toMatch(
      /^https:\/\/mac\.tail999\.ts\.net\/media\/art-1\?ticket=/,
    );

    // Issuing tickets must not leak retainers
    expect(activeRetainers).toBe(0);
  });

  it("serves Direct HTTP /media/:targetId with RFC 9110 Range, security headers, proxy/hidden/revocation guards, and diff_blob", async () => {
    const dir = makeTempDir("p9-http-range-");
    const videoPath = join(dir, "clip.mp4");
    const videoBytes = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"); // 36 bytes
    writeFileSync(videoPath, videoBytes);
    const videoSha = sha256Hex(videoBytes);

    const diffPngBytes = Buffer.from("PNG_DIFF_BLOB_DATA_1234567890");
    const diffSha = sha256Hex(diffPngBytes);
    const diffOid = "d".repeat(40);

    let nowMs = 5_000_000;
    let activeRetainers = 0;

    const backend: MediaGatewayBackend = {
      resolveTarget: (_auth, target) => {
        if (target.kind === "artifact" && target.artifactId === "art-video") {
          activeRetainers += 1;
          let released = false;
          return {
            ok: true,
            filePath: videoPath,
            mimeType: "video/mp4",
            byteLength: videoBytes.byteLength,
            sha256: videoSha,
            projectId: "proj-1",
            threadId: "coord-1",
            retain: () => () => {
              if (!released) {
                released = true;
                activeRetainers -= 1;
              }
            },
          };
        }
        if (target.kind === "diff_blob" && target.blobOid === diffOid) {
          activeRetainers += 1;
          let released = false;
          return {
            ok: true,
            mimeType: "image/png",
            byteLength: diffPngBytes.byteLength,
            sha256: diffSha,
            projectId: "proj-1",
            threadId: "coord-1",
            readRange: async (offset, length) => diffPngBytes.subarray(offset, offset + length),
            openReadStream: (range) =>
              Readable.from([
                range ? diffPngBytes.subarray(range.start, range.end + 1) : diffPngBytes,
              ]),
            retain: () => () => {
              if (!released) {
                released = true;
                activeRetainers -= 1;
              }
            },
          };
        }
        return { ok: false, code: "NOT_FOUND", message: "Not found" };
      },
    };

    const harness = await createFullHarness({ mediaBackend: backend, now: () => nowMs });
    const port = harness.gateway.port;

    const localClient = await TestWsClient.connect(harness.gateway.baseWsUrl, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: harness.gateway.localWsToken },
    });
    cleanups.push(() => localClient.close());

    // Issue local artifact ticket
    localClient.send({
      t: "media.issueTicket",
      requestId: "t-vid",
      target: { kind: "artifact", artifactId: "art-video" },
    });
    const vidTicketFrame = await localClient.waitFor(
      (f) => f.t === "mediaTicket" && f.requestId === "t-vid",
    );
    if (vidTicketFrame.t !== "mediaTicket") {
      throw new Error("Expected mediaTicket");
    }
    const vidPathWithQuery =
      new URL(vidTicketFrame.url).pathname + new URL(vidTicketFrame.url).search;
    const vidTicketToken = new URL(vidTicketFrame.url).searchParams.get("ticket") ?? "";

    // Media ticket must NEVER work on /health or WS upgrade
    const healthAttempt = await sendHttpRequest({
      port,
      path: `/health?ticket=${encodeURIComponent(vidTicketToken)}`,
    });
    expect(healthAttempt.status).toBe(401);

    // Non-GET/HEAD -> 405
    const postAttempt = await sendHttpRequest({ port, path: vidPathWithQuery, method: "POST" });
    expect(postAttempt.status).toBe(405);
    expect(postAttempt.headers["allow"]).toBe("GET, HEAD");

    // Local ticket with proxy header or non-loopback Host MUST be rejected (403)
    const proxiedAttempt = await sendHttpRequest({
      port,
      path: vidPathWithQuery,
      headers: { "x-forwarded-for": "203.0.113.1" },
    });
    expect(proxiedAttempt.status).toBe(403);

    const nonLoopbackHostAttempt = await sendHttpRequest({
      port,
      path: vidPathWithQuery,
      headers: { Host: "evil.example.com" },
    });
    expect(nonLoopbackHostAttempt.status).toBe(403);

    // Target mismatch -> 403
    const mismatchAttempt = await sendHttpRequest({
      port,
      path: `/media/other-art?ticket=${encodeURIComponent(vidTicketToken)}`,
    });
    expect(mismatchAttempt.status).toBe(403);

    // Full 200 OK without Range + all required security headers
    const fullRes = await sendHttpRequest({ port, path: vidPathWithQuery });
    expect(fullRes.status).toBe(200);
    expect(fullRes.body).toEqual(videoBytes);
    expect(fullRes.headers["content-type"]).toBe("video/mp4");
    expect(fullRes.headers["accept-ranges"]).toBe("bytes");
    expect(fullRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(fullRes.headers["content-security-policy"]).toBe(EXPECTED_CSP);
    expect(fullRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(fullRes.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(fullRes.headers["etag"]).toBe(`"${videoSha}"`);

    // Conditional If-None-Match -> 304 Not Modified for immutable CAS target
    const notModifiedRes = await sendHttpRequest({
      port,
      path: vidPathWithQuery,
      headers: { "If-None-Match": `"${videoSha}"` },
    });
    expect(notModifiedRes.status).toBe(304);
    expect(notModifiedRes.headers["etag"]).toBe(`"${videoSha}"`);
    expect(notModifiedRes.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(notModifiedRes.body.byteLength).toBe(0);

    // HEAD request -> 206 with empty body
    const headRangeRes = await sendHttpRequest({
      port,
      path: vidPathWithQuery,
      method: "HEAD",
      headers: { Range: "bytes=0-9" },
    });
    expect(headRangeRes.status).toBe(206);
    expect(headRangeRes.headers["content-range"]).toBe("bytes 0-9/36");
    expect(headRangeRes.headers["content-length"]).toBe("10");
    expect(headRangeRes.body.byteLength).toBe(0);

    // Single range GET -> 206 Partial Content
    const rangeRes = await sendHttpRequest({
      port,
      path: vidPathWithQuery,
      headers: { Range: "bytes=10-19" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers["content-range"]).toBe("bytes 10-19/36");
    expect(rangeRes.headers["accept-ranges"]).toBe("bytes");
    expect(rangeRes.body.toString("utf8")).toBe("ABCDEFGHIJ");

    // Suffix range GET -> 206
    const suffixRes = await sendHttpRequest({
      port,
      path: vidPathWithQuery,
      headers: { Range: "bytes=-4" },
    });
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers["content-range"]).toBe("bytes 32-35/36");
    expect(suffixRes.body.toString("utf8")).toBe("WXYZ");

    // Multi-range -> 416
    const multiRangeRes = await sendHttpRequest({
      port,
      path: vidPathWithQuery,
      headers: { Range: "bytes=0-1, 4-5" },
    });
    expect(multiRangeRes.status).toBe(416);
    expect(multiRangeRes.headers["content-range"]).toBe("bytes */36");

    // Out-of-bounds range -> 416
    const oobRangeRes = await sendHttpRequest({
      port,
      path: vidPathWithQuery,
      headers: { Range: "bytes=100-200" },
    });
    expect(oobRangeRes.status).toBe(416);
    expect(oobRangeRes.headers["content-range"]).toBe("bytes */36");

    // diff_blob ticket works over HTTP
    localClient.send({
      t: "media.issueTicket",
      requestId: "t-diff",
      target: {
        kind: "diff_blob",
        threadId: "coord-1",
        repoId: "repo-1",
        blobOid: diffOid,
        path: "logo.png",
      },
    });
    const diffTicketFrame = await localClient.waitFor(
      (f) => f.t === "mediaTicket" && f.requestId === "t-diff",
    );
    if (diffTicketFrame.t !== "mediaTicket") {
      throw new Error("Expected mediaTicket");
    }
    const diffUrl = new URL(diffTicketFrame.url);
    const diffRes = await sendHttpRequest({ port, path: diffUrl.pathname + diffUrl.search });
    expect(diffRes.status).toBe(200);
    expect(diffRes.body).toEqual(diffPngBytes);

    // Remote ticket revocation check
    const remoteIssued = harness.pairing.issueToken({ deviceName: "Remote", scope: "supervisor" });
    const remoteClient = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { Authorization: `Bearer ${remoteIssued.token}` },
    });
    cleanups.push(() => remoteClient.close());
    remoteClient.send({
      t: "media.issueTicket",
      requestId: "t-remote-vid",
      target: { kind: "artifact", artifactId: "art-video" },
    });
    const remoteTicketFrame = await remoteClient.waitFor(
      (f) => f.t === "mediaTicket" && f.requestId === "t-remote-vid",
    );
    if (remoteTicketFrame.t !== "mediaTicket") {
      throw new Error("Expected mediaTicket");
    }
    const remoteUrl = new URL(remoteTicketFrame.url);
    const remoteOkRes = await sendHttpRequest({
      port,
      path: remoteUrl.pathname + remoteUrl.search,
    });
    expect(remoteOkRes.status).toBe(200);

    // Revoke remote device -> subsequent HTTP fetch with same ticket fails with 401
    harness.pairing.revokeDevice(remoteIssued.device.id);
    const remoteRevokedRes = await sendHttpRequest({
      port,
      path: remoteUrl.pathname + remoteUrl.search,
    });
    expect(remoteRevokedRes.status).toBe(401);

    // Archive project -> subsequent local HTTP fetch with valid ticket fails with 403 HIDDEN
    await harness.commandQueue.enqueueClientCommand("cmd-archive-proj", {
      type: "ManageLibraryItem",
      projectId: "proj-1",
      target: { kind: "project" },
      action: { kind: "archive" },
      expectedVersion: 0,
    });
    const hiddenRes = await sendHttpRequest({ port, path: vidPathWithQuery });
    expect(hiddenRes.status).toBe(403);

    // Restore project and test ticket expiration
    await harness.commandQueue.enqueueClientCommand("cmd-restore-proj", {
      type: "ManageLibraryItem",
      projectId: "proj-1",
      target: { kind: "project" },
      action: { kind: "restore" },
      expectedVersion: 1,
    });
    nowMs += MEDIA_TICKET_TTL_MS + 1;
    const expiredRes = await sendHttpRequest({ port, path: vidPathWithQuery });
    expect(expiredRes.status).toBe(401);

    expect(activeRetainers).toBe(0);
  });

  it("destroys active HTTP media streams immediately on disconnectDevice, archive/trash, idle timeout, and WsGateway.close()", async () => {
    const activeStreams: PassThrough[] = [];
    let activeRetainers = 0;

    const backend: MediaGatewayBackend = {
      resolveTarget: () => {
        activeRetainers += 1;
        let released = false;
        return {
          ok: true,
          mimeType: "video/mp4",
          byteLength: 10 * 1024 * 1024,
          sha256: "e".repeat(64),
          projectId: "proj-1",
          threadId: "coord-1",
          openReadStream: () => {
            const pt = new PassThrough();
            pt.write(Buffer.from("ftypmp42"));
            activeStreams.push(pt);
            return pt;
          },
          retain: () => () => {
            if (!released) {
              released = true;
              activeRetainers -= 1;
            }
          },
        };
      },
    };

    const harness = await createFullHarness({
      mediaBackend: backend,
      mediaStreamIdleTimeoutMs: 120,
    });
    const port = harness.gateway.port;

    const openStalledHttpFetch = (path: string) =>
      new Promise<{ readonly status: number; readonly aborted: Promise<void> }>(
        (resolve, reject) => {
          const req = httpRequest({ hostname: "127.0.0.1", port, path, method: "GET" }, (res) => {
            let settled = false;
            const aborted = new Promise<void>((resolveAbort) => {
              const done = () => {
                if (!settled) {
                  settled = true;
                  resolveAbort();
                }
              };
              res.once("aborted", done);
              res.once("error", done);
              res.once("close", done);
              res.once("end", done);
            });
            res.once("data", () => {
              resolve({ status: res.statusCode ?? 0, aborted });
            });
          });
          req.on("error", reject);
          req.end();
        },
      );

    // 1. disconnectDevice aborts active remote HTTP stream
    const remoteIssued = harness.pairing.issueToken({
      deviceName: "StreamDev",
      scope: "supervisor",
    });
    const remoteClient = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { Authorization: `Bearer ${remoteIssued.token}` },
    });
    cleanups.push(() => remoteClient.close());
    remoteClient.send({
      t: "media.issueTicket",
      requestId: "s-1",
      target: { kind: "artifact", artifactId: "art-stream" },
    });
    const remoteTicket = await remoteClient.waitFor(
      (f) => f.t === "mediaTicket" && f.requestId === "s-1",
    );
    if (remoteTicket.t !== "mediaTicket") throw new Error("Expected mediaTicket");
    const remoteUrl = new URL(remoteTicket.url);
    const stalled1 = await openStalledHttpFetch(remoteUrl.pathname + remoteUrl.search);
    expect(stalled1.status).toBe(200);
    expect(harness.gateway.getActiveMediaStreamCount()).toBe(1);
    expect(activeRetainers).toBe(1);

    harness.gateway.disconnectDevice(remoteIssued.device.id);
    await stalled1.aborted;
    expect(harness.gateway.getActiveMediaStreamCount()).toBe(0);
    expect(activeRetainers).toBe(0);

    // 2. ManageLibraryItem (archive) aborts active local HTTP stream
    const localClient = await TestWsClient.connect(harness.gateway.baseWsUrl, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: harness.gateway.localWsToken },
    });
    cleanups.push(() => localClient.close());
    localClient.send({
      t: "media.issueTicket",
      requestId: "s-2",
      target: { kind: "artifact", artifactId: "art-stream" },
    });
    const localTicket = await localClient.waitFor(
      (f) => f.t === "mediaTicket" && f.requestId === "s-2",
    );
    if (localTicket.t !== "mediaTicket") throw new Error("Expected mediaTicket");
    const localUrl = new URL(localTicket.url);
    const stalled2 = await openStalledHttpFetch(localUrl.pathname + localUrl.search);
    expect(stalled2.status).toBe(200);
    expect(harness.gateway.getActiveMediaStreamCount()).toBe(1);

    await harness.commandQueue.enqueueClientCommand("cmd-arch-stream", {
      type: "ManageLibraryItem",
      projectId: "proj-1",
      target: { kind: "project" },
      action: { kind: "archive" },
      expectedVersion: 0,
    });
    await stalled2.aborted;
    expect(harness.gateway.getActiveMediaStreamCount()).toBe(0);
    expect(activeRetainers).toBe(0);

    // Restore project
    await harness.commandQueue.enqueueClientCommand("cmd-rest-stream", {
      type: "ManageLibraryItem",
      projectId: "proj-1",
      target: { kind: "project" },
      action: { kind: "restore" },
      expectedVersion: 1,
    });

    // 3. Idle timeout aborts stalled stream
    const stalled3 = await openStalledHttpFetch(localUrl.pathname + localUrl.search);
    expect(stalled3.status).toBe(200);
    await stalled3.aborted;
    expect(harness.gateway.getActiveMediaStreamCount()).toBe(0);
    expect(activeRetainers).toBe(0);

    // 4. WsGateway.close() destroys active stream and does NOT hang
    const harness2 = await createFullHarness({
      mediaBackend: backend,
      mediaStreamIdleTimeoutMs: 60_000,
    });
    const local2 = await TestWsClient.connect(harness2.gateway.baseWsUrl, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: harness2.gateway.localWsToken },
    });
    local2.send({
      t: "media.issueTicket",
      requestId: "s-close",
      target: { kind: "artifact", artifactId: "art-stream" },
    });
    const ticket2 = await local2.waitFor((f) => f.t === "mediaTicket" && f.requestId === "s-close");
    if (ticket2.t !== "mediaTicket") throw new Error("Expected mediaTicket");
    const u2 = new URL(ticket2.url);
    const stalled4 = await new Promise<{ readonly aborted: Promise<void> }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: harness2.gateway.port,
          path: u2.pathname + u2.search,
          method: "GET",
        },
        (res) => {
          const aborted = new Promise<void>((r) => {
            res.once("aborted", r);
            res.once("close", r);
            res.once("error", r);
          });
          res.once("data", () => resolve({ aborted }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    await harness2.gateway.close();
    await stalled4.aborted;
    expect(harness2.gateway.getActiveMediaStreamCount()).toBe(0);
    expect(activeRetainers).toBe(0);
  });

  it("streams 32KiB chunks over E2EE with max 4 open transfers, max 1 in-flight read, 64KiB backpressure deferral, and history pagination", async () => {
    const dir = makeTempDir("p9-e2ee-chunks-");
    const payload = randomBytes(MAX_E2EE_MEDIA_CHUNK_BYTES * 2 + 1234); // ~65.2 KiB
    const mediaPath = join(dir, "big.mp4");
    writeFileSync(mediaPath, payload);
    const mediaSha = sha256Hex(payload);

    let activeRetainers = 0;
    const delayedReadResolves: Array<(buf: Uint8Array) => void> = [];

    const backend: MediaGatewayBackend = {
      resolveTarget: (_auth, target, opts) => {
        if (target.kind !== "artifact") {
          return { ok: false, code: "INVALID_REQUEST", message: "Expected artifact" };
        }
        if (target.artifactId === "art-slow") {
          activeRetainers += 1;
          let released = false;
          return {
            ok: true,
            mimeType: "video/mp4",
            byteLength: 1024,
            sha256: "f".repeat(64),
            projectId: "proj-1",
            threadId: "coord-1",
            readRange: () =>
              new Promise<Uint8Array>((resolve) => {
                delayedReadResolves.push(resolve);
              }),
            retain: () => () => {
              if (!released) {
                released = true;
                activeRetainers -= 1;
              }
            },
          };
        }
        if (target.artifactId.startsWith("art-")) {
          activeRetainers += 1;
          let released = false;
          return {
            ok: true,
            filePath: mediaPath,
            mimeType: "video/mp4",
            byteLength: payload.byteLength,
            sha256: mediaSha,
            projectId: "proj-1",
            threadId: "coord-1",
            transcoded: Boolean(opts?.preferMp4),
            retain: () => () => {
              if (!released) {
                released = true;
                activeRetainers -= 1;
              }
            },
          };
        }
        return { ok: false, code: "NOT_FOUND", message: "Missing" };
      },
    };

    const harness = await createFullHarness({ mediaBackend: backend, mediaTransferTtlMs: 300 });
    const lanPort = harness.e2eeGateway.getLanPort();
    if (!lanPort) throw new Error("Expected LAN port");

    // Seed 3 MediaArtifacts in MainDb for media.listHistory test
    const artifacts: MediaArtifact[] = [1, 2, 3].map((idx) => ({
      id: `hist-${idx}`,
      projectId: "proj-1",
      repoId: null,
      threadId: "coord-1",
      source: { kind: "turn", turnId: "turn-1" },
      kind: "image",
      relativePath: `out/${idx}.png`,
      mimeType: "image/png",
      byteLength: 100,
      sha256: `${idx}`.repeat(64),
      trustLevel: "trusted",
      availability: "available",
      createdAt: 1000 + idx * 100,
    }));
    await harness.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "RecordMediaArtifacts",
        projectId: "proj-1",
        threadId: "coord-1",
        artifacts,
      },
    });

    const e2eeTicket = harness.pairing.issuePairingTicket({
      hostId: harness.hostIdentity.hostId,
      hostName: "Phase9 Mac",
      hostPubKey: harness.hostIdentity.hostPublicKeyBase64Url,
      routes: [],
      scope: "supervisor",
    });
    const e2ee = await connectE2eeClient({
      port: lanPort,
      hostId: harness.hostIdentity.hostId,
      ticket: e2eeTicket,
    });
    cleanups.push(() => e2ee.close());

    // 1. Open transfer with preferMp4 and read full file in 32 KiB clamped chunks
    e2ee.sendFrame({
      t: "media.open",
      requestId: "open-1",
      artifactId: "art-1",
      preferMp4: true,
    });
    const opened1 = await e2ee.waitForFrame(
      (f) => f.t === "mediaOpened" && f.requestId === "open-1",
    );
    if (opened1.t !== "mediaOpened") throw new Error("Expected mediaOpened");
    expect(opened1.transcodeStatus).toBe("transcoded");
    expect(opened1.totalBytes).toBe(payload.byteLength);
    expect(opened1.sha256).toBe(mediaSha);

    const chunks: Buffer[] = [];
    let offset = 0;
    let step = 0;
    while (offset < opened1.totalBytes) {
      step += 1;
      const reqId = `read-${step}`;
      // Request 128 KiB to verify server clamps strictly to 32 KiB
      e2ee.sendFrame({
        t: "media.readChunk",
        requestId: reqId,
        transferId: opened1.transferId,
        offset,
        length: 128 * 1024,
      });
      const chunkFrame = await e2ee.waitForFrame(
        (f) => f.t === "mediaChunk" && f.requestId === reqId,
      );
      if (chunkFrame.t !== "mediaChunk") throw new Error("Expected mediaChunk");
      const raw = Buffer.from(chunkFrame.dataBase64Url, "base64url");
      expect(raw.byteLength).toBeLessThanOrEqual(MAX_E2EE_MEDIA_CHUNK_BYTES);
      expect(chunkFrame.offset).toBe(offset);
      chunks.push(raw);
      offset += raw.byteLength;
      expect(chunkFrame.eof).toBe(offset >= opened1.totalBytes);
    }
    expect(sha256Hex(Buffer.concat(chunks))).toBe(mediaSha);

    // 2. Max 4 open transfers per client
    const openedIds: string[] = [opened1.transferId];
    for (let i = 2; i <= 4; i += 1) {
      e2ee.sendFrame({ t: "media.open", requestId: `open-${i}`, artifactId: `art-${i}` });
      const f = await e2ee.waitForFrame(
        (fr) => fr.t === "mediaOpened" && fr.requestId === `open-${i}`,
      );
      if (f.t !== "mediaOpened") throw new Error("Expected mediaOpened");
      openedIds.push(f.transferId);
    }
    expect(activeRetainers).toBe(4);

    e2ee.sendFrame({ t: "media.open", requestId: "open-5", artifactId: "art-5" });
    const busyOpen = await e2ee.waitForFrame(
      (f) => f.t === "mediaError" && f.requestId === "open-5",
    );
    expect(busyOpen).toMatchObject({ t: "mediaError", requestId: "open-5", code: "TRANSFER_BUSY" });

    // Close one transfer and open slow transfer for max-4-in-flight check
    const transferToClose = openedIds[0];
    if (!transferToClose) throw new Error("Expected openedIds[0]");
    e2ee.sendFrame({ t: "media.close", transferId: transferToClose });
    await new Promise((r) => setTimeout(r, 20));
    expect(activeRetainers).toBe(3);

    e2ee.sendFrame({ t: "media.open", requestId: "open-slow", artifactId: "art-slow" });
    const openedSlow = await e2ee.waitForFrame(
      (f) => f.t === "mediaOpened" && f.requestId === "open-slow",
    );
    if (openedSlow.t !== "mediaOpened") throw new Error("Expected mediaOpened");

    for (let i = 0; i < 4; i += 1) {
      e2ee.sendFrame({
        t: "media.readChunk",
        requestId: `slow-${i + 1}`,
        transferId: openedSlow.transferId,
        offset: i * 256,
        length: 256,
      });
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(delayedReadResolves).toHaveLength(4);
    // 5th concurrent read on same connection MUST be rejected with TRANSFER_BUSY
    e2ee.sendFrame({
      t: "media.readChunk",
      requestId: "slow-5",
      transferId: openedSlow.transferId,
      offset: 0,
      length: 256,
    });
    const busyRead = await e2ee.waitForFrame(
      (f) => f.t === "mediaError" && f.requestId === "slow-5",
    );
    expect(busyRead).toMatchObject({ t: "mediaError", requestId: "slow-5", code: "TRANSFER_BUSY" });

    // Unblock all 4 in-flight reads in parallel
    while (delayedReadResolves.length > 0) {
      delayedReadResolves.shift()?.(Buffer.alloc(256, 7));
    }
    for (let i = 1; i <= 4; i += 1) {
      await e2ee.waitForFrame((f) => f.t === "mediaChunk" && f.requestId === `slow-${i}`);
    }

    // 3. media.listHistory pagination
    e2ee.sendFrame({
      t: "media.listHistory",
      requestId: "hist-p1",
      threadId: "coord-1",
      limit: 2,
    });
    const hist1 = await e2ee.waitForFrame(
      (f) => f.t === "mediaHistory" && f.requestId === "hist-p1",
    );
    expect(hist1).toMatchObject({
      t: "mediaHistory",
      requestId: "hist-p1",
      threadId: "coord-1",
      hasMore: true,
    });
    if (hist1.t === "mediaHistory") {
      expect(hist1.artifacts.map((a) => a.id)).toEqual(["hist-3", "hist-2"]);
      const oldest = hist1.artifacts[1];
      if (!oldest) throw new Error("Expected second artifact in page 1");
      e2ee.sendFrame({
        t: "media.listHistory",
        requestId: "hist-p2",
        threadId: "coord-1",
        beforeCreatedAt: oldest.createdAt,
        limit: 2,
      });
      const hist2 = await e2ee.waitForFrame(
        (f) => f.t === "mediaHistory" && f.requestId === "hist-p2",
      );
      if (hist2.t === "mediaHistory") {
        expect(hist2.hasMore).toBe(false);
        expect(hist2.artifacts.map((a) => a.id)).toEqual(["hist-1"]);
      }
    }

    // 4. TTL cleanup releases idle open transfers
    await new Promise((r) => setTimeout(r, 400));
    expect(activeRetainers).toBe(0);
  });

  it("defers E2EE mediaChunk when ws.bufferedAmount > 32KiB so conversation stream deltas flush first", async () => {
    const chunkData = randomBytes(16 * 1024);
    let activeRetainers = 0;
    const backend: MediaGatewayBackend = {
      resolveTarget: () => {
        activeRetainers += 1;
        let released = false;
        return {
          ok: true,
          mimeType: "image/png",
          byteLength: chunkData.byteLength,
          sha256: sha256Hex(chunkData),
          projectId: "proj-1",
          threadId: "coord-1",
          readRange: async (offset, length) => chunkData.subarray(offset, offset + length),
          retain: () => () => {
            if (!released) {
              released = true;
              activeRetainers -= 1;
            }
          },
        };
      },
    };

    const harness = await createFullHarness({ mediaBackend: backend });

    // Create a mock external E2EE WebSocket with controllable bufferedAmount
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const sentFrames: ServerFrame[] = [];
    let mockBufferedAmount = 0;
    const mockWs = {
      readyState: WebSocket.OPEN,
      get bufferedAmount() {
        return mockBufferedAmount;
      },
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      send(data: string) {
        sentFrames.push(JSON.parse(data) as ServerFrame);
      },
      close() {
        for (const fn of listeners.get("close") ?? []) {
          fn();
        }
      },
      terminate() {
        for (const fn of listeners.get("close") ?? []) {
          fn();
        }
      },
    };
    const emitClient = (frame: ClientFrame) => {
      for (const fn of listeners.get("message") ?? []) {
        fn(Buffer.from(JSON.stringify(frame), "utf8"));
      }
    };

    const bpDevice = harness.pairing.issueToken({ deviceName: "BP Phone", scope: "supervisor" });
    const detach = harness.gateway.attachExternalAuthenticatedClient(
      mockWs as unknown as WebSocket,
      {
        mode: "remote",
        scope: "supervisor",
        deviceId: bpDevice.device.id,
        deviceName: bpDevice.device.deviceName,
      },
      { deliveryTransport: "e2ee" },
    );

    emitClient({ t: "subscribe", projectId: "proj-1", liveThreads: ["coord-1"] });
    expect(sentFrames.some((f) => f.t === "snapshot")).toBe(true);

    emitClient({ t: "media.open", requestId: "bp-open", artifactId: "art-bp" });
    await new Promise((r) => setTimeout(r, 15));
    const opened = sentFrames.find((f) => f.t === "mediaOpened");
    if (opened?.t !== "mediaOpened") throw new Error("Expected mediaOpened");

    // Register a live streaming message and set bufferedAmount to 40 KiB (> 32 KiB, <= 64 KiB)
    harness.gateway.registerLiveMessage("msg-bp", "proj-1", "coord-1", "turn-bp");
    mockBufferedAmount = 40 * 1024;
    emitClient({
      t: "media.readChunk",
      requestId: "bp-read",
      transferId: opened.transferId,
      offset: 0,
      length: 16 * 1024,
    });
    harness.gateway.appendStreamDelta("msg-bp", "proj-1", "coord-1", "hello stream delta");

    await new Promise((r) => setTimeout(r, 40));
    // Conversation delta (<= 64 KiB) MUST have flushed, while mediaChunk (> 32 KiB) MUST still be deferred!
    expect(sentFrames.some((f) => f.t === "stream" && f.mid === "msg-bp")).toBe(true);
    expect(sentFrames.some((f) => f.t === "mediaChunk")).toBe(false);

    // Drain bufferedAmount below 32 KiB -> 16ms timer flushes deferred mediaChunk
    mockBufferedAmount = 8 * 1024;
    await new Promise((r) => setTimeout(r, 40));
    const chunk = sentFrames.find((f) => f.t === "mediaChunk");
    expect(chunk).toMatchObject({
      t: "mediaChunk",
      requestId: "bp-read",
      transferId: opened.transferId,
      offset: 0,
      eof: true,
    });

    detach();
    expect(activeRetainers).toBe(0);
    expect(LOCAL_AUTH_CONTEXT.mode).toBe("local");

    // Verify E2EE media.open supports target: { kind: "diff_blob", ... }
    const diffBlobBytes = Buffer.from("diff-blob-e2ee-payload", "utf8");
    const diffBlobSha = sha256Hex(diffBlobBytes);
    let resolvedTargetKind: string | null = null;
    const diffHarness = await createFullHarness({
      mediaBackend: {
        resolveTarget: (_auth, target) => {
          resolvedTargetKind = target.kind;
          if (target.kind !== "diff_blob") {
            return { ok: false, code: "NOT_FOUND", message: "Expected diff_blob" };
          }
          return {
            ok: true,
            mimeType: "image/png",
            byteLength: diffBlobBytes.length,
            sha256: diffBlobSha,
            projectId: "proj-1",
            threadId: target.threadId,
            openReadStream: () => Readable.from([diffBlobBytes]),
            retain: () => () => undefined,
          };
        },
      },
    });
    const diffDevice = diffHarness.pairing.issueToken({
      deviceName: "E2EE Diff",
      scope: "supervisor",
    });
    const diffSent: ServerFrame[] = [];
    const diffListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const diffMockWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = diffListeners.get(event) ?? [];
        list.push(fn);
        diffListeners.set(event, list);
      },
      send(data: string) {
        diffSent.push(JSON.parse(data) as ServerFrame);
      },
      close() {},
      terminate() {},
    };
    const detachDiff = diffHarness.gateway.attachExternalAuthenticatedClient(
      diffMockWs as unknown as WebSocket,
      {
        mode: "remote",
        scope: "supervisor",
        deviceId: diffDevice.device.id,
        deviceName: diffDevice.device.deviceName,
      },
      { deliveryTransport: "e2ee" },
    );
    for (const fn of diffListeners.get("message") ?? []) {
      fn(
        Buffer.from(
          JSON.stringify({
            t: "media.open",
            requestId: "diff-open-1",
            target: {
              kind: "diff_blob",
              threadId: "coord-1",
              blobOid: "a".repeat(40),
              path: "a.png",
            },
          } satisfies ClientFrame),
          "utf8",
        ),
      );
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(resolvedTargetKind).toBe("diff_blob");
    const diffOpened = diffSent.find((f) => f.t === "mediaOpened");
    expect(diffOpened).toMatchObject({
      t: "mediaOpened",
      requestId: "diff-open-1",
      mimeType: "image/png",
      totalBytes: diffBlobBytes.length,
      sha256: diffBlobSha,
    });
    detachDiff();

    // Round 2 (#2): real createMediaGatewayBackend + DiffBlobRegistry MUST return content SHA-256
    // (64-char hex), NEVER Git's 40-char SHA-1 blobOid, over E2EE media.open + media.readChunk.
    const realRepoDir = makeTempDir("p9-real-diff-repo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: realRepoDir });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: realRepoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: realRepoDir });
    const pngBytes = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    writeFileSync(join(realRepoDir, "pixel.png"), pngBytes);
    execFileSync("git", ["add", "."], { cwd: realRepoDir });
    execFileSync("git", ["commit", "-m", "add png"], { cwd: realRepoDir });
    const gitBlobOid = execFileSync("git", ["rev-parse", "HEAD:pixel.png"], {
      cwd: realRepoDir,
      encoding: "utf8",
    }).trim();
    const expectedContentSha256 = sha256Hex(pngBytes);
    expect(gitBlobOid).toHaveLength(40);
    expect(expectedContentSha256).toHaveLength(64);
    expect(gitBlobOid).not.toBe(expectedContentSha256);

    const realDataDir = makeTempDir("p9-real-diff-data-");
    const realDb = new MainDb(join(realDataDir, "main.sqlite"));
    const realSink = new EventSink(realDb);
    const realQueue = new CommandQueue({
      mainDb: realDb,
      eventSink: realSink,
      now: () => Date.now(),
    });
    await realQueue.enqueueClientCommand("cmd-diff-real-proj", {
      type: "CreateProject",
      projectId: "proj-diff-real",
      name: "DiffReal",
      primaryThreadId: "th-diff-real",
    });

    const realCas = new MediaCasStore({ dataDir: realDataDir });
    const realTranscoder = new MediaTranscoder({
      dataDir: realDataDir,
      casStore: realCas,
    });
    const realDiffBlobs = new DiffBlobRegistry({ dataDir: realDataDir });
    realDiffBlobs.registerFromDiff({
      threadId: "th-diff-real",
      repoId: "repo-diff-real",
      repoPath: realRepoDir,
      files: [
        {
          path: "pixel.png",
          status: "added",
          additions: 0,
          deletions: 0,
          binary: true,
          oldBlobOid: null,
          newBlobOid: gitBlobOid,
          patch: "",
        },
      ],
    });
    const realBackend = createMediaGatewayBackend({
      mainDb: realDb,
      casStore: realCas,
      transcoder: realTranscoder,
      diffBlobRegistry: realDiffBlobs,
      getState: () => realQueue.getState(),
    });
    const realHarness = await createFullHarness({ mediaBackend: realBackend });
    const realDevice = realHarness.pairing.issueToken({
      deviceName: "E2EE Real Diff",
      scope: "supervisor",
    });
    const realSent: ServerFrame[] = [];
    const realListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const realWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = realListeners.get(event) ?? [];
        list.push(fn);
        realListeners.set(event, list);
      },
      send(data: string) {
        realSent.push(JSON.parse(data) as ServerFrame);
      },
      close() {},
      terminate() {},
    };
    const detachReal = realHarness.gateway.attachExternalAuthenticatedClient(
      realWs as unknown as WebSocket,
      {
        mode: "remote",
        scope: "supervisor",
        deviceId: realDevice.device.id,
        deviceName: realDevice.device.deviceName,
      },
      { deliveryTransport: "e2ee" },
    );
    const deliverClientFrame = (frame: ClientFrame) => {
      for (const fn of realListeners.get("message") ?? []) {
        fn(Buffer.from(JSON.stringify(frame), "utf8"));
      }
    };
    deliverClientFrame({
      t: "media.open",
      requestId: "real-diff-open",
      target: {
        kind: "diff_blob",
        threadId: "th-diff-real",
        repoId: "repo-diff-real",
        blobOid: gitBlobOid,
        path: "pixel.png",
      },
    });
    for (let i = 0; i < 40 && !realSent.some((f) => f.t === "mediaOpened"); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const realOpened = realSent.find((f) => f.t === "mediaOpened");
    expect(realOpened).toMatchObject({
      t: "mediaOpened",
      requestId: "real-diff-open",
      mimeType: "image/png",
      totalBytes: pngBytes.length,
      sha256: expectedContentSha256,
    });
    if (realOpened?.t === "mediaOpened") {
      deliverClientFrame({
        t: "media.readChunk",
        requestId: "real-diff-chunk",
        transferId: realOpened.transferId,
        offset: 0,
        length: 1024,
      });
      for (let i = 0; i < 40 && !realSent.some((f) => f.t === "mediaChunk"); i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const chunkFrame = realSent.find((f) => f.t === "mediaChunk");
      expect(chunkFrame?.t).toBe("mediaChunk");
      if (chunkFrame?.t === "mediaChunk") {
        const decoded = Buffer.from(chunkFrame.dataBase64Url, "base64url");
        expect(sha256Hex(decoded)).toBe(realOpened.sha256);
      }
      deliverClientFrame({
        t: "media.close",
        requestId: "real-diff-close",
        transferId: realOpened.transferId,
      });
    }
    detachReal();
    await realDiffBlobs.close();
    realDb.close();

    // Round 3 (#2): media.close during a deferred media.readChunk MUST send mediaError for the
    // deferred requestId and clear inFlightMediaRead so subsequent transfers are not deadlocked.
    const closeDir = makeTempDir("p9-r3-close-");
    const closeFile = join(closeDir, "payload.bin");
    writeFileSync(closeFile, randomBytes(1024));
    const closePngSha = sha256Hex(Buffer.from("payload"));
    const closeSent: ServerFrame[] = [];
    const closeListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let closeBufferedAmount = 40 * 1024;
    const closeWs = {
      readyState: WebSocket.OPEN,
      get bufferedAmount() {
        return closeBufferedAmount;
      },
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = closeListeners.get(event) ?? [];
        list.push(fn);
        closeListeners.set(event, list);
      },
      send(data: string) {
        closeSent.push(JSON.parse(data) as ServerFrame);
      },
      close() {},
      terminate() {},
    };
    const closeGatewayHarness = await createFullHarness({
      mediaBackend: {
        resolveTarget: () => ({
          ok: true,
          filePath: closeFile,
          mimeType: "image/png",
          byteLength: 1024,
          sha256: closePngSha,
          projectId: "proj-1",
          threadId: "coord-1",
          retain: () => () => undefined,
        }),
      },
    });
    const closeDevice = closeGatewayHarness.pairing.issueToken({
      deviceName: "E2EE Close Deferred",
      scope: "supervisor",
    });
    const detachClose = closeGatewayHarness.gateway.attachExternalAuthenticatedClient(
      closeWs as unknown as WebSocket,
      {
        mode: "remote",
        scope: "supervisor",
        deviceId: closeDevice.device.id,
        deviceName: closeDevice.device.deviceName,
      },
      { deliveryTransport: "e2ee" },
    );
    const emitCloseClient = (frame: ClientFrame) => {
      for (const fn of closeListeners.get("message") ?? []) {
        fn(Buffer.from(JSON.stringify(frame), "utf8"));
      }
    };
    emitCloseClient({
      t: "media.open",
      requestId: "r3-open-1",
      target: { kind: "artifact", artifactId: "art-1" },
    });
    for (let i = 0; i < 40 && !closeSent.some((f) => f.t === "mediaOpened"); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const openedClose = closeSent.find((f) => f.t === "mediaOpened");
    if (openedClose?.t !== "mediaOpened") throw new Error("Expected mediaOpened");

    // Issue readChunk while ws.bufferedAmount > 32 KiB so readChunk is deferred on server
    emitCloseClient({
      t: "media.readChunk",
      requestId: "r3-deferred-read",
      transferId: openedClose.transferId,
      offset: 0,
      length: 512,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(closeSent.some((f) => f.t === "mediaChunk")).toBe(false);

    // Send media.close while deferred read is still queued -> MUST send mediaError immediately!
    emitCloseClient({
      t: "media.close",
      requestId: "r3-close-1",
      transferId: openedClose.transferId,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(closeSent).toContainEqual({
      t: "mediaError",
      requestId: "r3-deferred-read",
      code: "INVALID_REQUEST",
      message: "Media transfer closed",
    });

    // Drop backpressure and verify a second transfer can still readChunk cleanly (no wedged slot/read)
    closeBufferedAmount = 0;
    emitCloseClient({
      t: "media.open",
      requestId: "r3-open-2",
      target: { kind: "artifact", artifactId: "art-2" },
    });
    for (
      let i = 0;
      i < 40 && !closeSent.some((f) => f.t === "mediaOpened" && f.requestId === "r3-open-2");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const openedClose2 = closeSent.find(
      (f) => f.t === "mediaOpened" && f.requestId === "r3-open-2",
    );
    if (openedClose2?.t !== "mediaOpened") throw new Error("Expected 2nd mediaOpened");
    emitCloseClient({
      t: "media.readChunk",
      requestId: "r3-read-2",
      transferId: openedClose2.transferId,
      offset: 0,
      length: 1024,
    });
    for (
      let i = 0;
      i < 40 && !closeSent.some((f) => f.t === "mediaChunk" && f.requestId === "r3-read-2");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(closeSent.some((f) => f.t === "mediaChunk" && f.requestId === "r3-read-2")).toBe(true);
    detachClose();
  });
});
