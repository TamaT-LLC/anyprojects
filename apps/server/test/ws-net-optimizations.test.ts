import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  type ClientFrame,
  COMPANION_E2EE_PROTOCOL,
  type E2eeBoxFrame,
  type E2eeServerHelloFrame,
  LOCAL_WS_TOKEN_HEADER,
  type ServerFrame,
  type SubscriptionRecord,
  type TailscaleStatus,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { AttachmentStore } from "../src/attachments.js";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import type { CommandRunner } from "../src/git/pr.js";
import { CloudflaredService } from "../src/remote/cloudflared.js";
import { CompanionTransportManager } from "../src/remote/companion-manager.js";
import {
  decodeBase64UrlStrict,
  deriveSessionKeys,
  E2EE_BOX_AAD,
  E2eeBoxChannel,
  encodeHandshakeTranscript,
  generateEphemeralEcdhKeyPair,
  generateHostIdentity,
  normalizeP256PublicKeyRaw,
} from "../src/remote/e2ee-crypto.js";
import { E2eeCompanionGateway } from "../src/remote/e2ee-gateway.js";
import { MdnsAdvertiser } from "../src/remote/mdns.js";
import { DevicePairingService } from "../src/remote/pairing.js";
import { COMPANION_TAILSCALE_HTTPS_PORT, TailscaleService } from "../src/remote/tailscale.js";
import { CaffeinateService } from "../src/runtime/caffeinate.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { fetchGithubPrStreams } from "../src/subscriptions/github.js";
import { SubscriptionRunner } from "../src/subscriptions/runner.js";
import { ArenaPreviewSession } from "../src/ws/arena-preview.js";
import { readProjectFile } from "../src/ws/direct-file-preview.js";
import { WsGateway } from "../src/ws/gateway.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sendHttp(opts: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        path: opts.path,
        method: opts.method ?? "GET",
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("close", () => {
          if (!res.complete) {
            reject(new Error("Response aborted before completion"));
          }
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Server WS/Net optimizations regressions", () => {
  it("streams /api/attachments with ETag, 304, Range 206/416, HEAD, CORS preflight, and preserves WS LRU across >4 files, disconnect, and GC", async () => {
    const dir = makeTempDir("ap-opt-attach-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "attach-opt-epoch",
      mainDb,
      commandQueue,
      port: 0,
      localWsToken: "apl_attach_opt_token_0001",
    });
    cleanups.push(async () => {
      await gateway.close();
      mainDb.close();
    });
    const { port } = await gateway.start();

    const baseQuery = new URLSearchParams({
      projectId: CHAT_SCOPE,
      threadId: "t-attach",
      filename: "sample.txt",
      mimeType: "text/plain",
    });
    const authHeaders = { [LOCAL_WS_TOKEN_HEADER]: gateway.localWsToken };

    // CORS preflight allowed for loopback / file://, rejected for null / evil
    const allowedPreflight = await sendHttp({
      port,
      path: `/api/attachments?${baseQuery.toString()}`,
      method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:5173" },
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:5173");
    expect(String(allowedPreflight.headers["access-control-allow-headers"])).toContain(
      "X-AnyProjects-Local-Token",
    );

    const filePreflight = await sendHttp({
      port,
      path: `/api/attachments?${baseQuery.toString()}`,
      method: "OPTIONS",
      headers: { Origin: "file://" },
    });
    expect(filePreflight.status).toBe(204);
    expect(filePreflight.headers["access-control-allow-origin"]).toBe("file://");

    for (const badOrigin of ["null", "https://evil.example"]) {
      const blocked = await sendHttp({
        port,
        path: `/api/attachments?${baseQuery.toString()}`,
        method: "OPTIONS",
        headers: { Origin: badOrigin },
      });
      expect(blocked.status).toBe(403);
      expect(blocked.headers["access-control-allow-origin"]).toBeUndefined();
    }

    // Upload via HTTP POST
    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz", "utf8");
    const uploadRes = await sendHttp({
      port,
      path: `/api/attachments?${baseQuery.toString()}`,
      method: "POST",
      headers: { ...authHeaders, Origin: "http://localhost:5173" },
      body: payload,
    });
    expect(uploadRes.status).toBe(201);
    expect(uploadRes.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    const uploaded = JSON.parse(uploadRes.body.toString("utf8")) as {
      id: string;
      sha256: string;
      byteLength: number;
    };
    const expectedEtag = `"${uploaded.sha256}"`;

    const dlQuery = new URLSearchParams({
      projectId: CHAT_SCOPE,
      threadId: "t-attach",
      id: uploaded.id,
    });
    const dlPath = `/api/attachments?${dlQuery.toString()}`;

    // Full GET with Content-Length, ETag, immutable Cache-Control
    const fullGet = await sendHttp({ port, path: dlPath, headers: authHeaders });
    expect(fullGet.status).toBe(200);
    expect(fullGet.body).toEqual(payload);
    expect(fullGet.headers["content-length"]).toBe(String(payload.byteLength));
    expect(fullGet.headers["accept-ranges"]).toBe("bytes");
    expect(fullGet.headers["etag"]).toBe(expectedEtag);
    expect(fullGet.headers["cache-control"]).toBe("private, max-age=31536000, immutable");

    // HEAD returns metadata with empty body
    const headRes = await sendHttp({ port, path: dlPath, method: "HEAD", headers: authHeaders });
    expect(headRes.status).toBe(200);
    expect(headRes.headers["content-length"]).toBe(String(payload.byteLength));
    expect(headRes.headers["etag"]).toBe(expectedEtag);
    expect(headRes.body.byteLength).toBe(0);

    // If-None-Match (strong & weak) -> 304 Not Modified
    for (const inm of [expectedEtag, `W/${expectedEtag}`]) {
      const notMod = await sendHttp({
        port,
        path: dlPath,
        headers: { ...authHeaders, "If-None-Match": inm },
      });
      expect(notMod.status).toBe(304);
      expect(notMod.headers["etag"]).toBe(expectedEtag);
      expect(notMod.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
      expect(notMod.body.byteLength).toBe(0);
    }

    // Range 206 & 416
    const rangeRes = await sendHttp({
      port,
      path: dlPath,
      headers: { ...authHeaders, Range: "bytes=10-19" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers["content-range"]).toBe(`bytes 10-19/${payload.byteLength}`);
    expect(rangeRes.headers["content-length"]).toBe("10");
    expect(rangeRes.body.toString("utf8")).toBe("abcdefghij");

    const suffixRes = await sendHttp({
      port,
      path: dlPath,
      headers: { ...authHeaders, Range: "bytes=-4" },
    });
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.body.toString("utf8")).toBe("wxyz");

    const invalidRange = await sendHttp({
      port,
      path: dlPath,
      headers: { ...authHeaders, Range: "bytes=999-1000" },
    });
    expect(invalidRange.status).toBe(416);
    expect(invalidRange.headers["content-range"]).toBe(`bytes */${payload.byteLength}`);

    // WS fallback LRU cache: survives >4 items, client disconnect, and async collect()
    const store = gateway.attachments as AttachmentStore;
    const items = [];
    for (let i = 0; i < 6; i += 1) {
      items.push(
        await store.save(
          CHAT_SCOPE,
          "t-lru",
          `f-${i}.txt`,
          "text/plain",
          Buffer.from(`payload-number-${i}`, "utf8"),
        ),
      );
    }
    const clientA = {};
    const clientB = {};
    for (const item of items) {
      const r = await store.request(clientA, {
        t: "attachment",
        op: "read",
        requestId: `r-${item.id}`,
        projectId: CHAT_SCOPE,
        threadId: "t-lru",
        id: item.id,
        offset: 0,
      });
      expect(r.error).toBeUndefined();
      expect(Buffer.from(r.data ?? "", "base64").toString("utf8")).toContain("payload-number-");
    }
    const downloadsMap = (store as unknown as { downloads: Map<string, Buffer> }).downloads;
    expect(downloadsMap.size).toBe(6);

    // Disconnecting another client must NOT wipe the download cache
    store.release(clientB);
    expect(downloadsMap.size).toBe(6);

    // Async GC must NOT wipe active download cache
    await store.collect();
    expect(downloadsMap.size).toBe(6);

    // Large file (> 4 MiB) uses async range read without inserting into download cache
    const largeBuf = Buffer.alloc(4 * 1024 * 1024 + 128, 0x61);
    const largeItem = await store.save(
      CHAT_SCOPE,
      "t-lru",
      "large.bin",
      "application/octet-stream",
      largeBuf,
    );
    const largeReply = await store.request(clientA, {
      t: "attachment",
      op: "read",
      requestId: "large-chunk",
      projectId: CHAT_SCOPE,
      threadId: "t-lru",
      id: largeItem.id,
      offset: 4 * 1024 * 1024,
    });
    expect(largeReply.error).toBeUndefined();
    expect(Buffer.from(largeReply.data ?? "", "base64").byteLength).toBe(128);
    expect(downloadsMap.has(largeItem.sha256)).toBe(false);
  });

  it("enables perMessageDeflate on WsGateway, skips sidebar on pure liveThreads switch, pushes same-project threadSummaries, bounds deltaHistory LRU, and guards hard backpressure", async () => {
    const dir = makeTempDir("ap-opt-ws-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    let nowMs = 1_000_000;
    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "ws-opt-epoch",
      mainDb,
      commandQueue,
      port: 0,
      localWsToken: "apl_ws_opt_token_000001",
      maxSocketBufferedBytes: 1024,
      backpressureStallGraceMs: 5_000,
      extremeSocketBufferedBytes: 8192,
      now: () => nowMs,
    });
    cleanups.push(async () => {
      await gateway.close();
      mainDb.close();
    });

    // Seed 15 projects to test deltaHistory LRU cap (<= 12)
    for (let i = 1; i <= 15; i += 1) {
      const repoPath = join(dir, `repo-${i}`);
      mkdirSync(repoPath, { recursive: true });
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: `proj-${i}`,
          repoId: `repo-${i}`,
          primaryThreadId: `coord-${i}`,
          name: `Project ${i}`,
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
    }
    const deltaHistory = (gateway as unknown as { deltaHistory: Map<string, unknown[]> })
      .deltaHistory;
    expect(deltaHistory.size).toBeLessThanOrEqual(12);
    expect(deltaHistory.has("proj-1")).toBe(false);
    expect(deltaHistory.has("proj-15")).toBe(true);

    const { wsUrl } = await gateway.start();

    // 1. perMessageDeflate negotiation on WsGateway
    const ws = new WebSocket(wsUrl, { perMessageDeflate: true });
    const frames: ServerFrame[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    cleanups.push(() => {
      ws.close();
    });
    ws.on("message", (raw) => {
      frames.push(JSON.parse(raw.toString("utf8")) as ServerFrame);
    });
    expect(ws.extensions).toContain("permessage-deflate");

    // Subscribe to proj-15
    ws.send(JSON.stringify({ t: "subscribe", projectId: "proj-15", liveThreads: ["coord-15"] }));
    await vi.waitFor(() => {
      expect(frames.some((f) => f.t === "snapshot")).toBe(true);
    });
    const snap = frames.find((f) => f.t === "snapshot");
    if (snap?.t !== "snapshot") throw new Error("Expected snapshot");
    frames.length = 0;

    // 非選択スレッドの変更も同じ購読範囲へ配信する。
    const summarySpy = vi.spyOn(mainDb, "readThreadSummariesByIds");
    await commandQueue.enqueueClientCommand("cmd-worker-15", {
      type: "CreateThread",
      projectId: "proj-15",
      threadId: "worker-15",
      title: "Same Project Worker",
      role: "worker",
      origin: "spawned",
      preferredEngine: "codex",
      createWorktree: false,
    });
    await vi.waitFor(() => {
      expect(frames.some((f) => f.t === "delta")).toBe(true);
    });
    await vi.waitFor(() =>
      expect(
        frames.some(
          (f) => f.t === "threadSummaries" && f.summaries.some((s) => s.id === "worker-15"),
        ),
      ).toBe(true),
    );
    expect(summarySpy).toHaveBeenCalledWith(["worker-15"]);
    summarySpy.mockClear();
    const seqAfterWorker = mainDb.readLatestSeq("proj-15");

    // 3. Pure liveThreads switch skips redundant sidebarFrame() & mainDb.readSidebar()
    frames.length = 0;
    const sidebarSpy = vi.spyOn(mainDb, "readSidebar");
    ws.send(
      JSON.stringify({
        t: "subscribe",
        projectId: "proj-15",
        liveThreads: ["worker-15"],
        epoch: snap.epoch,
        lastSeq: seqAfterWorker,
      } satisfies ClientFrame),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(sidebarSpy).not.toHaveBeenCalled();
    expect(frames.some((f) => f.t === "threadSummaries")).toBe(false);

    // 4. Other-project commit DOES deliver threadSummaries to proj-15 subscriber
    await commandQueue.enqueueClientCommand("cmd-worker-14", {
      type: "CreateThread",
      projectId: "proj-14",
      threadId: "worker-14",
      title: "Other Project Worker",
      role: "worker",
      origin: "spawned",
      preferredEngine: "codex",
      createWorktree: false,
    });
    await vi.waitFor(() => {
      expect(
        frames.some(
          (f) => f.t === "threadSummaries" && f.summaries.some((s) => s.id === "worker-14"),
        ),
      ).toBe(true);
    });
    expect(summarySpy).toHaveBeenCalledTimes(1);

    // 本文を購読していない同一スコープの返信も、完了直後にサマリーで届く。
    for (const projectId of ["proj-15", CHAT_SCOPE]) {
      const chat = projectId === CHAT_SCOPE;
      const threadId = chat ? "chat-b" : "worker-15";
      const turnId = `turn-${threadId}`;
      const target = { projectId, threadId, turnId };
      if (chat) {
        await commandQueue.enqueueClientCommand("start-a", {
          type: "StartChat",
          threadId: "chat-a",
          turnId: "turn-a",
          userMessageId: "user-a",
          text: "A",
          engine: "codex",
        });
        frames.length = 0;
        ws.send(JSON.stringify({ t: "subscribe", projectId, liveThreads: ["chat-a"] }));
        await vi.waitFor(() =>
          expect(frames.some((f) => f.t === "snapshot" && f.state.projectId === projectId)).toBe(
            true,
          ),
        );
      }
      const prompt = { threadId, turnId, userMessageId: `user-${threadId}`, text: "B" };
      await commandQueue.enqueueClientCommand(
        `send-${threadId}`,
        chat
          ? { type: "StartChat", ...prompt, engine: "codex" }
          : { type: "SendPrompt", projectId, ...prompt },
      );
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          ...target,
          engineSessionId: null,
          startCheckpointRef: null,
          preambleBlobSha256: null,
        },
      });
      const messageId = `assistant-${threadId}`;
      await commandQueue.enqueue({
        source: "runtime",
        command: { type: "StartMessage", ...target, messageId, role: "assistant" },
      });
      await commandQueue.enqueue({
        source: "runtime",
        command: { type: "CompleteMessage", ...target, messageId, text: "reply" },
      });
      await commandQueue.enqueue({
        source: "runtime",
        command: { type: "CompleteTurn", ...target, endCheckpointRef: null },
      });
      await vi.waitFor(() =>
        expect(
          frames.some(
            (f) =>
              f.t === "threadSummaries" &&
              f.summaries.some(
                (s) =>
                  s.id === threadId && s.latestReplyTurnId === turnId && s.latestReplyAt != null,
              ),
          ),
        ).toBe(true),
      );
    }
    // 5. Backpressure guard: tolerates transient/draining bursts above soft limit, closes sustained stalls after grace window, and enforces extreme OOM fuse immediately
    const emitEvent = () =>
      gateway.broadcastSystemEvent({
        type: "TailscaleStatusUpdated",
        status: {
          installed: false,
          running: false,
          dnsName: null,
          tailnetIp: null,
          serveUrl: null,
          serveActive: false,
        },
        at: nowMs,
      });

    let drainingClosedCode: number | undefined;
    let drainingSends = 0;
    const drainingWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 3_000, // exceeds soft limit (1024) but within extreme fuse (8192)
      on() {},
      send() {
        drainingSends += 1;
      },
      close(code?: number) {
        drainingClosedCode = code;
      },
      terminate() {},
    };
    const detachDraining = gateway.attachExternalAuthenticatedClient(
      drainingWs as unknown as WebSocket,
      { mode: "local", scope: "local" },
      { deliveryTransport: "local" },
    );

    // First frame above soft threshold starts grace window without disconnecting
    emitEvent();
    expect(drainingSends).toBe(1);
    expect(drainingClosedCode).toBeUndefined();

    // Active draining (bufferedAmount decreasing) resets stall clock even past total grace window
    nowMs += 4_000;
    drainingWs.bufferedAmount = 2_400;
    emitEvent();
    expect(drainingSends).toBe(2);
    expect(drainingClosedCode).toBeUndefined();

    nowMs += 4_000; // 8_000ms total > 5_000ms grace, but actively draining
    drainingWs.bufferedAmount = 1_800;
    emitEvent();
    expect(drainingSends).toBe(3);
    expect(drainingClosedCode).toBeUndefined();

    // Dropping back below soft limit clears stall state completely
    drainingWs.bufferedAmount = 512;
    nowMs += 10_000;
    emitEvent();
    expect(drainingSends).toBe(4);
    expect(drainingClosedCode).toBeUndefined();

    // Sustained stall (no drain) across full grace window closes with 1008
    drainingWs.bufferedAmount = 2_000;
    emitEvent();
    expect(drainingSends).toBe(5);
    expect(drainingClosedCode).toBeUndefined();

    nowMs += 3_000;
    drainingWs.bufferedAmount = 2_200; // growing, still within 5_000ms grace
    emitEvent();
    expect(drainingSends).toBe(6);
    expect(drainingClosedCode).toBeUndefined();

    nowMs += 2_000; // reached 5_000ms without draining -> close 1008
    emitEvent();
    expect(drainingSends).toBe(6);
    expect(drainingClosedCode).toBe(1008);
    detachDraining();

    // Post-send spike (e.g. single large snapshot pushing bufferedAmount from 0 -> 3000) starts tracking immediately
    let postSpikeClosedCode: number | undefined;
    let postSpikeSends = 0;
    const postSpikeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      on() {},
      send() {
        postSpikeSends += 1;
        this.bufferedAmount = 3_000;
      },
      close(code?: number) {
        postSpikeClosedCode = code;
      },
      terminate() {},
    };
    const detachPostSpike = gateway.attachExternalAuthenticatedClient(
      postSpikeWs as unknown as WebSocket,
      { mode: "local", scope: "local" },
      { deliveryTransport: "local" },
    );
    emitEvent();
    expect(postSpikeSends).toBe(1);
    expect(postSpikeClosedCode).toBeUndefined();
    nowMs += 5_000; // still stuck at 3_000 after grace window -> close on next send
    emitEvent();
    expect(postSpikeSends).toBe(1);
    expect(postSpikeClosedCode).toBe(1008);
    detachPostSpike();

    // Extreme OOM fuse closes immediately on first frame regardless of grace window
    let extremeClosedCode: number | undefined;
    let extremeSends = 0;
    const extremeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 9_000, // exceeds extremeSocketBufferedBytes (8192)
      on() {},
      send() {
        extremeSends += 1;
      },
      close(code?: number) {
        extremeClosedCode = code;
      },
      terminate() {},
    };
    const detachExtreme = gateway.attachExternalAuthenticatedClient(
      extremeWs as unknown as WebSocket,
      { mode: "local", scope: "local" },
      { deliveryTransport: "local" },
    );
    emitEvent();
    expect(extremeSends).toBe(0);
    expect(extremeClosedCode).toBe(1008);
    detachExtreme();
  });

  it("reads fh.stat once per readRange chunk in direct-file-preview and streams Arena preview with ETag/304 and header-only image discovery", async () => {
    const dir = makeTempDir("ap-opt-preview-");
    const repoDir = join(dir, "repo");
    const wtDir = join(dir, "proj", "worker-1");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(wtDir, { recursive: true });

    // direct-file-preview: single fh.stat() per readRange
    const clipPath = join(repoDir, "clip.mp4");
    const clipBytes = Buffer.alloc(128 * 1024, 0x2a);
    Buffer.from("000000106674797069736f6d00000000", "hex").copy(clipBytes);
    writeFileSync(clipPath, clipBytes);
    const state = {
      repositories: {
        r1: {
          id: "r1",
          projectId: "p1",
          rootPath: repoDir,
          isPrimary: true,
          defaultBaseBranch: "main",
        },
      },
      threads: {},
      turns: {},
      worktrees: {},
    };
    const delivery = await readProjectFile(
      state,
      { kind: "open", projectId: "p1", path: clipPath },
      undefined,
      "delivery",
    );
    if (delivery.kind !== "media" || !delivery.file) throw new Error("Expected media delivery");
    const probeFh = await open(clipPath, "r");
    const proto = Object.getPrototypeOf(probeFh) as FileHandle;
    await probeFh.close();
    const statSpy = vi.spyOn(proto, "stat");
    try {
      const slice = await delivery.file.readRange(0, 64 * 1024);
      expect(slice.byteLength).toBe(64 * 1024);
      expect(statSpy).toHaveBeenCalledTimes(1);
    } finally {
      statSpy.mockRestore();
      await delivery.file.close();
    }

    // arena-preview: large preview.png only reads <= 64 byte header during discover(), and respond() returns Content-Length + ETag + 304
    const bigPng = Buffer.alloc(256 * 1024, 0x55);
    Buffer.from("89504e470d0a1a0a", "hex").copy(bigPng);
    const pngPath = join(wtDir, "preview.png");
    writeFileSync(pngPath, bigPng);
    const readSpy = vi.spyOn(proto, "read");
    const session = new ArenaPreviewSession("req-opt", "arena-opt", [
      { threadId: "worker-1", worktreePath: wtDir },
    ]);
    cleanups.push(() => session.close());
    try {
      const results = await session.start();
      const first = results[0];
      expect(first?.kind).toBe("image");
      // Discover read at most 64 bytes (never full 256 KiB buffer)
      const totalDiscoverReadLen = (readSpy.mock.calls as unknown[][]).reduce(
        (sum, call) => sum + Number(call[2] ?? 0),
        0,
      );
      expect(totalDiscoverReadLen).toBe(64);
      if (first?.kind !== "image") throw new Error("Expected image");

      const parsedUrl = new URL(first.url);
      const getRes = await sendHttp({
        port: Number(parsedUrl.port),
        path: "/",
        headers: { Host: parsedUrl.host },
      });
      expect(getRes.status).toBe(200);
      expect(getRes.headers["content-length"]).toBe(String(bigPng.byteLength));
      expect(getRes.headers["cache-control"]).toBe("private, no-cache");
      expect(typeof getRes.headers["etag"]).toBe("string");
      expect(createHash("sha256").update(getRes.body).digest("hex")).toBe(
        createHash("sha256").update(bigPng).digest("hex"),
      );

      const etag = String(getRes.headers["etag"]);
      readSpy.mockClear();
      const notMod = await sendHttp({
        port: Number(parsedUrl.port),
        path: "/",
        headers: { Host: parsedUrl.host, "If-None-Match": etag },
      });
      expect(notMod.status).toBe(304);
      expect(notMod.body.byteLength).toBe(0);
      expect(readSpy).not.toHaveBeenCalled();

      // Mid-stream truncation must abort the HTTP response instead of ending short of Content-Length
      readSpy.mockRestore();
      const origRead = proto.read;
      let streamReads = 0;
      const truncSpy = vi.spyOn(proto, "read").mockImplementation(async function (
        this: FileHandle,
        ...args: unknown[]
      ) {
        streamReads += 1;
        if (streamReads === 2) {
          return { bytesRead: 0, buffer: args[0] as Buffer };
        }
        return (
          origRead as (...a: unknown[]) => Promise<{ bytesRead: number; buffer: Buffer }>
        ).apply(this, args);
      });
      try {
        await expect(
          sendHttp({
            port: Number(parsedUrl.port),
            path: "/",
            headers: { Host: parsedUrl.host },
          }),
        ).rejects.toThrow();
      } finally {
        truncSpy.mockRestore();
      }
    } finally {
      readSpy.mockRestore();
    }
  });

  it("deduplicates Tailscale startup CLI spawns, disarms idle SubscriptionRunner polling, and reduces multi-page GitHub PR comment gh api calls", async () => {
    // 1. Tailscale startup deduplication
    const tsCalls: string[] = [];
    const activePorts = new Map<number, string>([
      [COMPANION_TAILSCALE_HTTPS_PORT, "http://127.0.0.1:43250"],
    ]);
    const tsSvc = new TailscaleService({
      runner: async (_bin, args) => {
        const key = args.join(" ");
        tsCalls.push(key);
        if (key === "status --json") {
          return {
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: "opt.tail99.ts.net.", TailscaleIPs: ["100.64.0.5"] },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "serve status --json") {
          const tcp: Record<string, { HTTPS: boolean }> = {};
          const web: Record<string, { Handlers: Record<string, { Proxy: string }> }> = {};
          for (const [p, proxy] of activePorts) {
            tcp[String(p)] = { HTTPS: true };
            web[`opt.tail99.ts.net:${p}`] = { Handlers: { "/": { Proxy: proxy } } };
          }
          return { stdout: JSON.stringify({ TCP: tcp, Web: web }), stderr: "", exitCode: 0 };
        }
        if (key.endsWith(" off")) {
          activePorts.delete(COMPANION_TAILSCALE_HTTPS_PORT);
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const db = new MainDb(":memory:");
    const hostIdentity = generateHostIdentity();
    const pairing = new DevicePairingService({ store: db });
    const e2eeGw = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Opt Mac",
      getActiveRoutes: () => [],
      devicePairing: pairing,
      attachClient: () => () => undefined,
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
      tunnelPort: 0,
    });
    let cachedTs: TailscaleStatus | null = null;
    const manager = new CompanionTransportManager({
      mainDb: db,
      hostIdentity,
      hostName: "Opt Mac",
      e2eeGateway: e2eeGw,
      cloudflared: new CloudflaredService({
        spawner: () => {
          throw new Error("unused");
        },
      }),
      mdns: new MdnsAdvertiser({ platform: "linux" }),
      tailscale: tsSvc,
      caffeinate: new CaffeinateService({ platform: "linux" }),
      getCachedTailscaleStatus: () => cachedTs,
      setCachedTailscaleStatus: (s) => {
        cachedTs = s;
      },
      getActiveTurnCount: () => 0,
      lanPort: 0,
      tunnelPort: 43_250,
    });
    cleanups.push(async () => {
      await manager.close();
      db.close();
    });

    // Verify E2eeCompanionGateway keeps permessage-deflate disabled
    await e2eeGw.reconfigure({ lanEnabled: true, lanPort: 0 });
    const e2eeLanPort = e2eeGw.getLanPort();
    if (!e2eeLanPort) throw new Error("Expected E2EE LAN port");
    const e2eeWs = new WebSocket(`ws://127.0.0.1:${e2eeLanPort}/ws`, { perMessageDeflate: true });
    await new Promise<void>((resolve, reject) => {
      e2eeWs.once("open", () => resolve());
      e2eeWs.once("error", reject);
    });
    expect(e2eeWs.extensions).not.toContain("permessage-deflate");
    e2eeWs.close();

    // initialize() with stale 8443 serve probes ONCE (not twice), turns off 8443, and immediate getStatus() reuses cached snapshot
    await manager.initialize();
    const afterInitCount = tsCalls.length;
    const status = await tsSvc.getStatus();
    expect(status.running).toBe(true);
    expect(tsCalls.length).toBe(afterInitCount); // 0 extra spawns!
    // Total spawns: status+serve status (1 probe) + serve off + status+serve status (post-off) = 5 (was 9 before!)
    expect(afterInitCount).toBe(5);

    // 2. SubscriptionRunner disarms periodic timer when 0 active subscriptions and re-arms on refresh()
    let listCalls = 0;
    const subStore = new Map<string, SubscriptionRecord>();
    const runner = new SubscriptionRunner({
      listSubscriptions: () => {
        listCalls += 1;
        return [...subStore.values()];
      },
      getSubscription: (id) => subStore.get(id) ?? null,
      recordTrigger: async () => undefined,
      recordPollState: async () => undefined,
      isSafeMode: () => false,
      getDaemonPhase: () => "running",
      tickIntervalMs: 25,
    });
    cleanups.push(() => runner.stop());
    runner.start();
    await new Promise((r) => setTimeout(r, 120));
    // Only the initial tick ran; periodic timer was disarmed while idle
    expect(listCalls).toBe(1);

    // Adding an enabled subscription + calling refresh() re-arms the timer
    subStore.set("sub-cron", {
      id: "sub-cron",
      projectId: "p1",
      name: "Cron",
      source: "cron",
      config: { source: "cron", schedule: "0 0 1 1 *", prompt: "hi" },
      enabled: true,
      trustLevel: "trusted",
      cursorStateJson: null,
      lastTriggeredAt: null,
      lastError: null,
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    runner.refresh();
    await vi.waitFor(
      () => {
        expect(listCalls).toBeGreaterThanOrEqual(4);
      },
      { timeout: 1_000 },
    );

    // 3. GitHub PR comments: 10 pages (500 comments) uses paired per_page=100 verification (fewer calls than 2N-1) and catches page-2 deletions
    const comments = Array.from({ length: 500 }, (_, i) => ({
      id: 500 - i,
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + (500 - i) * 1_000).toISOString(),
      html_url: `https://github.com/acme/repo/pull/1#discussion_r${500 - i}`,
      pull_request_url: "https://api.github.com/repos/acme/repo/pulls/1",
      user: { login: "alice" },
      body: `comment ${500 - i}`,
    }));
    const ghCalls: string[] = [];
    const runnerFn: CommandRunner = async (_bin, args) => {
      const endpoint = String(args[1] ?? "");
      ghCalls.push(endpoint);
      const u = new URL(`https://api.github.com/${endpoint}`);
      const perPage = Number(u.searchParams.get("per_page") ?? 50);
      const page = Number(u.searchParams.get("page") ?? 1);
      const start = (page - 1) * perPage;
      return {
        stdout: JSON.stringify(comments.slice(start, start + perPage)),
        stderr: "",
        exitCode: 0,
      };
    };
    const streamRes = await fetchGithubPrStreams(
      { runner: runnerFn, cwd: process.cwd(), env: process.env },
      { source: "github_pr", repo: "acme/repo", events: ["review_comment"] },
    );
    expect(streamRes).toHaveLength(1);
    const firstStream = streamRes[0];
    if (!firstStream || "error" in firstStream) {
      throw new Error("Expected successful stream result");
    }
    expect(firstStream.events).toHaveLength(500);
    // 11 forward pages (1..10 + empty 11) + 5 paired per_page=100 verify calls = 16 (vs 21 serial before)
    expect(ghCalls.length).toBe(16);
    expect(ghCalls.filter((u) => u.includes("per_page=100")).length).toBe(5);

    // Deletion on page 2 during a 3-page scan is still detected via paired verification
    let threePageComments = comments.slice(0, 150);
    let deletedMidScan = false;
    const shiftRunner: CommandRunner = async (_bin, args) => {
      const endpoint = String(args[1] ?? "");
      if (!deletedMidScan && endpoint.includes("page=3")) {
        deletedMidScan = true;
        // Delete item at index 75 (middle of page 2) before page 3 is read
        threePageComments = [...threePageComments.slice(0, 75), ...threePageComments.slice(76)];
      }
      const u = new URL(`https://api.github.com/${endpoint}`);
      const perPage = Number(u.searchParams.get("per_page") ?? 50);
      const page = Number(u.searchParams.get("page") ?? 1);
      const start = (page - 1) * perPage;
      return {
        stdout: JSON.stringify(threePageComments.slice(start, start + perPage)),
        stderr: "",
        exitCode: 0,
      };
    };
    const shiftRes = await fetchGithubPrStreams(
      { runner: shiftRunner, cwd: process.cwd(), env: process.env },
      { source: "github_pr", repo: "acme/repo", events: ["review_comment"] },
    );
    expect(shiftRes[0]).toMatchObject({
      stream: "review_comment",
      error: expect.stringContaining("shifted between pages"),
    });
  });

  it("cleans up inFlight and FileHandles when clients disconnect before response in arena-preview and attachments HTTP streaming", async () => {
    const dir = makeTempDir("ap-opt-abort-");
    const wtDir = join(dir, "proj", "worker-abort");
    mkdirSync(wtDir, { recursive: true });
    const bigPng = Buffer.alloc(128 * 1024, 0x42);
    Buffer.from("89504e470d0a1a0a", "hex").copy(bigPng);
    const pngPath = join(wtDir, "preview.png");
    writeFileSync(pngPath, bigPng);

    // Grab FileHandle prototype once before installing spies
    const probeFh = await open(pngPath, "r");
    const fhProto = Object.getPrototypeOf(probeFh) as FileHandle;
    await probeFh.close();

    // 1. arena-preview: 12 concurrent requests aborted during openVerifiedArtifact must release inFlight and close every FileHandle
    const session = new ArenaPreviewSession("req-abort", "arena-abort", [
      { threadId: "worker-abort", worktreePath: wtDir },
    ]);
    cleanups.push(() => session.close());
    const results = await session.start();
    const first = results[0];
    if (first?.kind !== "image") throw new Error("Expected image preview");
    const parsedUrl = new URL(first.url);

    const origStat = fhProto.stat;
    const releaseGates: Array<() => void> = [];
    const openedHandles = new Set<FileHandle>();
    const statSpy = vi.spyOn(fhProto, "stat").mockImplementation(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      if (!openedHandles.has(this)) {
        openedHandles.add(this);
        await new Promise<void>((resolve) => {
          releaseGates.push(resolve);
        });
      }
      return (
        origStat as (...a: unknown[]) => Promise<Awaited<ReturnType<FileHandle["stat"]>>>
      ).apply(this, args);
    });

    try {
      // Saturate the 12-request inFlight cap and abort every client while openVerifiedArtifact is suspended
      const abortReqs = Array.from({ length: 12 }, () => {
        const req = httpRequest({
          hostname: "127.0.0.1",
          port: Number(parsedUrl.port),
          path: "/",
          method: "GET",
          headers: { Host: parsedUrl.host },
          agent: false,
        });
        req.on("error", () => undefined);
        req.end();
        return req;
      });

      await vi.waitFor(() => {
        expect(releaseGates.length).toBe(12);
      });
      for (const req of abortReqs) {
        req.destroy();
      }
      // Give loopback TCP FIN/RST a tick to reach the server before releasing openVerifiedArtifact
      await new Promise((r) => setTimeout(r, 40));
      while (releaseGates.length > 0) {
        releaseGates.shift()?.();
      }

      await vi.waitFor(() => {
        expect(openedHandles.size).toBe(12);
        expect([...openedHandles].every((handle) => handle.fd === -1)).toBe(true);
      });

      // Restore stat spy and confirm inFlight returned to 0 (a fresh GET returns 200, never 503)
      statSpy.mockRestore();
      const afterAbort = await sendHttp({
        port: Number(parsedUrl.port),
        path: "/",
        headers: { Host: parsedUrl.host },
      });
      expect(afterAbort.status).toBe(200);
      expect(afterAbort.body.byteLength).toBe(bigPng.byteLength);

      // Also verify mid-stream disconnect during pipeline(stream, res) closes FileHandle and frees inFlight
      const midStreamHandles = new Set<FileHandle>();
      const origReadPreview = fhProto.read;
      let midReadCount = 0;
      const midReadGate: { release: (() => void) | null } = { release: null };
      const previewReadSpy = vi.spyOn(fhProto, "read").mockImplementation(async function (
        this: FileHandle,
        ...args: unknown[]
      ) {
        midStreamHandles.add(this);
        midReadCount += 1;
        if (midReadCount === 2) {
          await new Promise<void>((resolve) => {
            midReadGate.release = resolve;
          });
        }
        return (
          origReadPreview as (...a: unknown[]) => Promise<{ bytesRead: number; buffer: Buffer }>
        ).apply(this, args);
      });
      try {
        const midAbortReq = httpRequest({
          hostname: "127.0.0.1",
          port: Number(parsedUrl.port),
          path: "/",
          method: "GET",
          headers: { Host: parsedUrl.host },
          agent: false,
        });
        midAbortReq.on("error", () => undefined);
        midAbortReq.end();
        await vi.waitFor(() => {
          expect(midReadGate.release).not.toBeNull();
        });
        midAbortReq.destroy();
        await new Promise((r) => setTimeout(r, 30));
        midReadGate.release?.();
        await vi.waitFor(() => {
          expect(midStreamHandles.size).toBe(1);
          expect([...midStreamHandles].every((handle) => handle.fd === -1)).toBe(true);
        });
      } finally {
        previewReadSpy.mockRestore();
      }
    } finally {
      statSpy.mockRestore();
    }

    // 2. attachments HTTP GET: aborting client during verifyAndOpenAsync hash verification must close FileHandle cleanly
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "attach-abort-epoch",
      mainDb,
      commandQueue,
      port: 0,
      localWsToken: "apl_attach_abort_00001",
    });
    cleanups.push(async () => {
      await gateway.close();
      mainDb.close();
    });
    const { port } = await gateway.start();
    const store = gateway.attachments as AttachmentStore;
    const attachBytes = Buffer.alloc(128 * 1024, 0x33);
    const item = await store.save(
      CHAT_SCOPE,
      "t-abort",
      "blob.bin",
      "application/octet-stream",
      attachBytes,
    );
    // Clear verified cache so GET must stream-read through FileHandle.read inside verifyAndOpenAsync
    (store as unknown as { verified: Map<string, string> }).verified.clear();

    const origRead = fhProto.read;
    let enteredRead = false;
    const readGate: { release: (() => void) | null } = { release: null };
    const attachHandles: FileHandle[] = [];
    const readSpy = vi.spyOn(fhProto, "read").mockImplementation(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      if (!enteredRead) {
        enteredRead = true;
        attachHandles.push(this);
        await new Promise<void>((resolve) => {
          readGate.release = resolve;
        });
      }
      return (
        origRead as (...a: unknown[]) => Promise<{ bytesRead: number; buffer: Buffer }>
      ).apply(this, args);
    });

    try {
      const dlPath = `/api/attachments?${new URLSearchParams({
        projectId: CHAT_SCOPE,
        threadId: "t-abort",
        id: item.id,
      }).toString()}`;
      const abortReq = httpRequest({
        hostname: "127.0.0.1",
        port,
        path: dlPath,
        method: "GET",
        headers: { [LOCAL_WS_TOKEN_HEADER]: gateway.localWsToken },
        agent: false,
      });
      abortReq.on("error", () => undefined);
      abortReq.end();

      await vi.waitFor(() => {
        expect(enteredRead).toBe(true);
      });
      abortReq.destroy();
      await new Promise((r) => setTimeout(r, 40));
      readGate.release?.();

      await vi.waitFor(() => {
        expect(attachHandles).toHaveLength(1);
        expect(attachHandles[0]?.fd).toBe(-1);
      });

      // Restore spy and confirm subsequent normal GET returns full payload
      readSpy.mockRestore();
      const healthyGet = await sendHttp({
        port,
        path: dlPath,
        headers: { [LOCAL_WS_TOKEN_HEADER]: gateway.localWsToken },
      });
      expect(healthyGet.status).toBe(200);
      expect(healthyGet.body).toEqual(attachBytes);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("serializes concurrent AttachmentStore.collect() and save() per sha256 hash so GC cannot delete a freshly saved blob", async () => {
    const dir = makeTempDir("ap-opt-gc-race-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const store = new AttachmentStore(dir, mainDb);
    cleanups.push(() => {
      mainDb.close();
    });

    const payload = Buffer.from("same-hash-concurrent-save-vs-collect-payload", "utf8");
    const makeExpiredOrphan = async () => {
      const initial = await store.save(CHAT_SCOPE, "t-race", "race.txt", "text/plain", payload);
      mainDb.writer.prepare("DELETE FROM prompt_attachments WHERE id=?").run(initial.id);
      const blobPath = join(store.root, "blobs", initial.sha256.slice(0, 2), initial.sha256);
      const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
      utimesSync(blobPath, oldTime, oldTime);
      return initial.sha256;
    };

    // Case 1: save() holds the hash lock before atomicAsync/INSERT while collect() starts concurrently
    await makeExpiredOrphan();
    let collectDuringSave: Promise<void> | null = null;
    const origPrepare = mainDb.writer.prepare.bind(mainDb.writer);
    const prepareSpy1 = vi.spyOn(mainDb.writer, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes("SELECT COUNT(*) FROM prompt_attachments") && !collectDuringSave) {
        // Trigger collect() while save() is inside withBlobLock right before awaiting atomicAsync + INSERT
        collectDuringSave = store.collect();
      }
      return stmt;
    });
    let saved1: Awaited<ReturnType<AttachmentStore["save"]>>;
    try {
      saved1 = await store.save(CHAT_SCOPE, "t-race", "race-1.txt", "text/plain", payload);
      await collectDuringSave;
    } finally {
      prepareSpy1.mockRestore();
    }
    expect(store.lookup(CHAT_SCOPE, "t-race", saved1.id).sha256).toBe(saved1.sha256);
    expect(store.read(saved1)).toEqual(payload);

    // Case 2: collect() enters the hash lock first and is about to rm() the expired orphan when save() starts concurrently
    mainDb.writer.prepare("DELETE FROM prompt_attachments WHERE id=?").run(saved1.id);
    const blobPath = join(store.root, "blobs", saved1.sha256.slice(0, 2), saved1.sha256);
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(blobPath, oldTime, oldTime);

    const concurrentSave: {
      promise: Promise<Awaited<ReturnType<AttachmentStore["save"]>>> | null;
    } = { promise: null };
    const prepareSpy2 = vi.spyOn(mainDb.writer, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql === "SELECT 1 FROM prompt_attachments WHERE hash=? LIMIT 1") {
        const origGet = stmt.get.bind(stmt);
        stmt.get = (...args: unknown[]) => {
          const res = origGet(...args);
          if (!concurrentSave.promise && args[0] === saved1.sha256) {
            // Trigger save() right after !exists.get(hash) succeeds and right before collect() awaits rm()
            concurrentSave.promise = store.save(
              CHAT_SCOPE,
              "t-race",
              "race-2.txt",
              "text/plain",
              payload,
            );
          }
          return res;
        };
      }
      return stmt;
    });
    try {
      await store.collect();
      if (!concurrentSave.promise) throw new Error("Expected concurrent save() to be triggered");
      const saved2 = await concurrentSave.promise;
      expect(store.lookup(CHAT_SCOPE, "t-race", saved2.id).sha256).toBe(saved2.sha256);
      expect(store.read(saved2)).toEqual(payload);
    } finally {
      prepareSpy2.mockRestore();
    }

    // Verify per-hash lock map cleaned up completely when idle
    const blobLocks = (store as unknown as { blobLocks: Map<string, Promise<void>> }).blobLocks;
    expect(blobLocks.size).toBe(0);
  });

  it("delivers single >8 MiB frames over slow real TCP sockets (direct WS + E2EE with heartbeat) while closing genuinely frozen real sockets with 1008", async () => {
    const dir = makeTempDir("ap-opt-real-ws-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const devicePairing = new DevicePairingService({ store: mainDb });
    const hostIdentity = generateHostIdentity();

    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "real-ws-epoch",
      mainDb,
      commandQueue,
      port: 0,
      localWsToken: "apl_real_ws_token_0001",
      maxSocketBufferedBytes: 8 * 1024 * 1024, // real production 8 MiB soft threshold
      backpressureStallGraceMs: 400,
      authSweepIntervalMs: 50,
    });
    cleanups.push(async () => {
      await gateway.close();
      mainDb.close();
    });
    const { wsUrl } = await gateway.start();

    const throttleWsReads = (
      ws: WebSocket,
      chunkWindowBytes = 128 * 1024,
      pauseMs = 10,
      maxPauseMs = 25,
    ) => {
      const socket = (ws as unknown as { _socket: Socket })._socket;
      let stopped = false;
      let acc = 0;
      let resumeTimer: ReturnType<typeof setTimeout> | null = null;
      const onData = (chunk: Buffer) => {
        if (stopped) return;
        acc += chunk.byteLength;
        if (acc >= chunkWindowBytes && !resumeTimer) {
          const delayMs = Math.min(
            maxPauseMs,
            Math.max(pauseMs, Math.round((acc / chunkWindowBytes) * pauseMs)),
          );
          acc = 0;
          ws.pause();
          resumeTimer = setTimeout(() => {
            resumeTimer = null;
            if (!stopped && !socket.destroyed) ws.resume();
          }, delayMs);
        }
      };
      socket.prependListener("data", onData);
      return () => {
        stopped = true;
        socket.off("data", onData);
        if (resumeTimer) clearTimeout(resumeTimer);
        if (!socket.destroyed) ws.resume();
      };
    };

    // 1. Direct WsGateway (perMessageDeflate enabled): single >10.6 MiB incompressible frame + UTF-8 multibyte over slow real TCP socket
    const directWs = new WebSocket(wsUrl, { perMessageDeflate: true });
    await new Promise<void>((resolve, reject) => {
      directWs.once("open", () => resolve());
      directWs.once("error", reject);
    });
    cleanups.push(() => {
      directWs.close();
    });
    let directClosedCode: number | undefined;
    directWs.on("close", (code) => {
      directClosedCode = code;
    });

    const incompressibleDirect = `${randomBytes(8 * 1024 * 1024).toString("base64")}日本語😀tail`;
    const directExpectedSha = createHash("sha256").update(incompressibleDirect).digest("hex");
    const stopDirectThrottle = throttleWsReads(directWs, 128 * 1024, 10, 25);

    const directReceivedPromise = new Promise<string>((resolve, reject) => {
      directWs.once("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf8")) as ServerFrame;
        if (
          parsed.t === "system" &&
          parsed.event.type === "TailscaleStatusUpdated" &&
          typeof parsed.event.status.dnsName === "string"
        ) {
          resolve(parsed.event.status.dnsName);
        } else {
          reject(new Error(`Unexpected frame: ${parsed.t}`));
        }
      });
      directWs.once("close", (code) => reject(new Error(`Closed early with code ${code}`)));
    });

    const directStart = Date.now();
    gateway.broadcastSystemEvent({
      type: "TailscaleStatusUpdated",
      status: {
        installed: true,
        running: true,
        dnsName: incompressibleDirect,
        tailnetIp: null,
        serveUrl: null,
        serveActive: false,
      },
      at: directStart,
    });
    const directReceived = await directReceivedPromise;
    const directElapsedMs = Date.now() - directStart;
    stopDirectThrottle();

    expect(directElapsedMs).toBeGreaterThanOrEqual(600); // exceeds backpressureStallGraceMs (400ms)
    expect(directReceived.length).toBe(incompressibleDirect.length);
    expect(createHash("sha256").update(directReceived).digest("hex")).toBe(directExpectedSha);
    expect(directClosedCode).toBeUndefined();
    expect(directWs.readyState).toBe(WebSocket.OPEN);
    directWs.close();
    await vi.waitFor(() => {
      expect(gateway.clientCount).toBe(0);
    });

    // 2. E2eeCompanionGateway (dedicated WsGateway with clean heartbeat phase, VirtualE2eeWebSocket, AES-256-GCM):
    // single ~10 MiB plaintext (~13.3 MiB sealed e2ee.box) completes over slow real TCP socket with heartbeat active
    const e2eeWsGateway = new WsGateway({
      dataDir: dir,
      epoch: "real-e2ee-epoch",
      mainDb,
      commandQueue,
      port: 0,
      localWsToken: "apl_real_e2ee_tok_001",
      maxSocketBufferedBytes: 8 * 1024 * 1024, // real production 8 MiB soft threshold
      backpressureStallGraceMs: 400,
      authSweepIntervalMs: 50,
      remoteHeartbeatIntervalMs: 1_000,
      remoteAuthenticator: {
        authenticate: (token) => devicePairing.authenticateToken(token),
        isDeviceActive: (deviceId) => mainDb.isDeviceTokenActive(deviceId),
      },
    });
    const e2eeGateway = new E2eeCompanionGateway({
      hostIdentity,
      getHostName: () => "Slow Link Mac",
      getActiveRoutes: () => [],
      devicePairing,
      attachClient: (ws, ctx, opts) =>
        e2eeWsGateway.attachExternalAuthenticatedClient(ws, ctx, opts),
      lanHost: "127.0.0.1",
      defaultLanPort: 0,
    });
    cleanups.push(async () => {
      await e2eeGateway.close();
      await e2eeWsGateway.close();
    });
    await e2eeWsGateway.start();
    await e2eeGateway.reconfigure({ lanEnabled: true, tunnelListenerEnabled: false, lanPort: 0 });
    const e2eePort = e2eeGateway.getLanPort();
    if (!e2eePort) throw new Error("Expected E2EE LAN port");

    const ticket = devicePairing.issuePairingTicket({
      hostId: hostIdentity.hostId,
      hostName: "Slow Link Mac",
      hostPubKey: hostIdentity.hostPublicKeyBase64Url,
      routes: [],
      scope: "supervisor",
    });
    const deviceKeyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const devicePubKeySpkiB64Url = (
      deviceKeyPair.publicKey.export({ type: "spki", format: "der" }) as Buffer
    ).toString("base64url");

    const e2eeWs = new WebSocket(`ws://127.0.0.1:${e2eePort}/ws`, { perMessageDeflate: false });
    await new Promise<void>((resolve, reject) => {
      e2eeWs.once("open", () => resolve());
      e2eeWs.once("error", reject);
    });
    cleanups.push(() => {
      e2eeWs.close();
    });

    const nextRawMsg = () =>
      new Promise<string>((resolve, reject) => {
        e2eeWs.once("message", (raw) => resolve(raw.toString("utf8")));
        e2eeWs.once("error", reject);
      });

    const clientNonceBytes = randomBytes(32);
    const clientEcdh = generateEphemeralEcdhKeyPair();
    const serverHelloPromise = nextRawMsg();
    e2eeWs.send(
      JSON.stringify({
        t: "e2ee.clientHello",
        protocol: COMPANION_E2EE_PROTOCOL,
        clientNonce: clientNonceBytes.toString("base64url"),
        clientEphPubKey: clientEcdh.publicKeyBase64Url,
      }),
    );
    const serverHello = JSON.parse(await serverHelloPromise) as E2eeServerHelloFrame;
    const serverEphRaw = normalizeP256PublicKeyRaw(
      decodeBase64UrlStrict(serverHello.serverEphPubKey, "serverEphPubKey"),
    );
    const sharedSecret = clientEcdh.computeSharedSecretFromRaw
      ? clientEcdh.computeSharedSecretFromRaw(serverEphRaw)
      : clientEcdh.computeSharedSecret(serverEphRaw);
    const transcript = encodeHandshakeTranscript({
      protocol: COMPANION_E2EE_PROTOCOL,
      clientNonce: clientNonceBytes,
      serverNonce: decodeBase64UrlStrict(serverHello.serverNonce, "serverNonce"),
      clientEphPubKey: clientEcdh.publicKeyRaw,
      serverEphPubKey: decodeBase64UrlStrict(serverHello.serverEphPubKey, "serverEphPubKey"),
    });
    const keys = deriveSessionKeys(sharedSecret, transcript);
    const clientChannel = new E2eeBoxChannel({
      sendKey: keys.c2sKey,
      recvKey: keys.s2cKey,
      requireExactSeq: true,
    });

    const authOkPromise = nextRawMsg();
    const pairBox = clientChannel.seal(
      JSON.stringify({
        t: "e2ee.auth.pair",
        ticketId: ticket.ticketId,
        ticketSecret: ticket.ticketSecret,
        deviceName: "Slow Mobile",
        devicePubKey: devicePubKeySpkiB64Url,
        platform: "ios",
      }),
      E2EE_BOX_AAD,
    );
    e2eeWs.send(
      JSON.stringify({ t: "e2ee.box", seq: pairBox.seq, iv: pairBox.iv, ct: pairBox.ct }),
    );
    const authOkBox = JSON.parse(await authOkPromise) as E2eeBoxFrame;
    const authOk = JSON.parse(
      clientChannel
        .open({ seq: authOkBox.seq, iv: authOkBox.iv, ct: authOkBox.ct }, E2EE_BOX_AAD)
        .toString("utf8"),
    ) as { t: string };
    expect(authOk.t).toBe("e2ee.auth.ok");
    await vi.waitFor(() => {
      expect(e2eeWsGateway.clientCount).toBe(1);
    });

    let e2eeClosedCode: number | undefined;
    let e2eePingsReceived = 0;
    e2eeWs.on("close", (code) => {
      e2eeClosedCode = code;
    });
    e2eeWs.on("ping", () => {
      e2eePingsReceived += 1;
    });

    // ~10 MiB plaintext -> ~13.3 MiB sealed e2ee.box (> 8 MiB soft threshold even with Linux loopback autotuning)
    const bigE2eePayload = `${randomBytes(7_500_000).toString("base64")}日本語😀e2ee`;
    const e2eeExpectedSha = createHash("sha256").update(bigE2eePayload).digest("hex");
    const stopE2eeThrottle = throttleWsReads(e2eeWs, 128 * 1024, 10, 25);

    const e2eeBoxPromise = new Promise<string>((resolve, reject) => {
      e2eeWs.once("message", (raw) => {
        try {
          const box = JSON.parse(raw.toString("utf8")) as E2eeBoxFrame;
          const plain = JSON.parse(
            clientChannel
              .open({ seq: box.seq, iv: box.iv, ct: box.ct }, E2EE_BOX_AAD)
              .toString("utf8"),
          ) as ServerFrame;
          if (
            plain.t === "system" &&
            plain.event.type === "TailscaleStatusUpdated" &&
            typeof plain.event.status.dnsName === "string"
          ) {
            resolve(plain.event.status.dnsName);
          } else {
            reject(new Error(`Unexpected E2EE frame: ${plain.t}`));
          }
        } catch (err) {
          reject(err);
        }
      });
      e2eeWs.once("close", (code) => reject(new Error(`E2EE closed early with code ${code}`)));
    });

    const e2eeStart = Date.now();
    e2eeWsGateway.broadcastSystemEvent({
      type: "TailscaleStatusUpdated",
      status: {
        installed: true,
        running: true,
        dnsName: bigE2eePayload,
        tailnetIp: null,
        serveUrl: null,
        serveActive: false,
      },
      at: e2eeStart,
    });
    const e2eeReceived = await e2eeBoxPromise;
    const e2eeElapsedMs = Date.now() - e2eeStart;
    stopE2eeThrottle();

    expect(e2eeElapsedMs).toBeGreaterThanOrEqual(600); // exceeds backpressureStallGraceMs (400ms)
    expect(e2eeReceived.length).toBe(bigE2eePayload.length);
    expect(createHash("sha256").update(e2eeReceived).digest("hex")).toBe(e2eeExpectedSha);
    await vi.waitFor(
      () => {
        expect(e2eePingsReceived).toBeGreaterThanOrEqual(1);
      },
      { timeout: 2_000 },
    );
    expect(e2eeClosedCode).toBeUndefined();
    expect(e2eeWsGateway.clientCount).toBe(1);

    // Let any in-flight pong settle, then freeze the same real E2EE socket and push ~26.6 MiB
    // (exceeds any macOS/Linux loopback kernel buffers + 8 MiB soft threshold, well below 64 MiB extreme fuse)
    await new Promise((r) => setTimeout(r, 40));
    const e2eeFrozenClosePromise = new Promise<number>((resolve) => {
      e2eeWs.once("close", (code) => resolve(code));
    });
    e2eeWs.pause();
    for (let i = 0; i < 2; i += 1) {
      e2eeWsGateway.broadcastSystemEvent({
        type: "TailscaleStatusUpdated",
        status: {
          installed: true,
          running: true,
          dnsName: bigE2eePayload,
          tailnetIp: null,
          serveUrl: null,
          serveActive: false,
        },
        at: Date.now(),
      });
    }
    await vi.waitFor(
      () => {
        expect(e2eeWsGateway.clientCount).toBe(0);
      },
      { timeout: 3_000 },
    );
    e2eeWs.resume();
    expect(await e2eeFrozenClosePromise).toBe(1008);

    // 3. Genuinely frozen real TCP socket (reads paused completely) IS closed with 1008 past grace window
    const frozenGateway = new WsGateway({
      dataDir: dir,
      epoch: "frozen-ws-epoch",
      mainDb,
      commandQueue,
      port: 0,
      localWsToken: "apl_frozen_ws_tok_0001",
      maxSocketBufferedBytes: 512 * 1024,
      backpressureStallGraceMs: 400,
      extremeSocketBufferedBytes: 64 * 1024 * 1024,
      authSweepIntervalMs: 50,
    });
    cleanups.push(async () => {
      await frozenGateway.close();
    });
    const { wsUrl: frozenWsUrl } = await frozenGateway.start();
    const frozenWs = new WebSocket(frozenWsUrl, { perMessageDeflate: false });
    await new Promise<void>((resolve, reject) => {
      frozenWs.once("open", () => resolve());
      frozenWs.once("error", reject);
    });
    cleanups.push(() => {
      frozenWs.terminate();
    });
    await vi.waitFor(() => {
      expect(frozenGateway.clientCount).toBe(1);
    });

    const frozenClosePromise = new Promise<number>((resolve) => {
      frozenWs.once("close", (code) => resolve(code));
    });
    frozenWs.pause(); // Completely freeze peer TCP reads

    // Send 12 MiB incompressible payload (exceeds OS loopback buffers on both macOS and Linux + 512 KiB soft limit)
    const frozenPayload = randomBytes(3 * 1024 * 1024).toString("base64");
    for (let i = 0; i < 3; i += 1) {
      frozenGateway.broadcastSystemEvent({
        type: "TailscaleStatusUpdated",
        status: {
          installed: false,
          running: false,
          dnsName: frozenPayload,
          tailnetIp: null,
          serveUrl: null,
          serveActive: false,
        },
        at: Date.now(),
      });
    }

    // Server must detect zero forward progress and evict stalled client while socket is still frozen
    await vi.waitFor(
      () => {
        expect(frozenGateway.clientCount).toBe(0);
      },
      { timeout: 3_000 },
    );

    // Resume reads so the client drains the kernel buffer and observes the 1008 Close frame
    frozenWs.resume();
    expect(await frozenClosePromise).toBe(1008);
  });
});
