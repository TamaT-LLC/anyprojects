import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  type ClientFrame,
  LOCAL_WS_TOKEN_HEADER,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type ClientOptions, WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { WsGateway } from "../src/ws/gateway.js";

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

  sendRaw(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  send(frame: ClientFrame): void {
    this.sendRaw(frame);
  }

  async waitFor(
    predicate: (frame: ServerFrame) => boolean,
    timeoutMs = 5_000,
  ): Promise<ServerFrame> {
    for (const frame of this.frames) {
      if (predicate(frame)) return frame;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve, reject) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for WS frame")),
          remaining,
        );
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      for (const frame of this.frames) {
        if (predicate(frame)) return frame;
      }
    }
    throw new Error("Timed out waiting for WS frame");
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

describe("WsGateway subscribe requestId echo and broadcast cache isolation", () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("echoes valid subscribe.requestId, ignores invalid requestId, and never leaks requestId into shared snapshot cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-ws-sub-reqid-"));
    dirs.push(dir);
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "test-epoch",
      mainDb: db,
      commandQueue: queue,
      port: 0,
      localWsToken: "apl_test_subscribe_request_id_01",
    });
    cleanups.push(async () => {
      await gateway.close();
      db.close();
    });

    const { port } = await gateway.start();
    const client = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_test_subscribe_request_id_01" },
    });
    cleanups.push(() => client.close());

    // Invalid requestId (empty or >128 chars) must be rejected by isClientFrame
    client.sendRaw({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [], requestId: "" });
    client.sendRaw({
      t: "subscribe",
      projectId: CHAT_SCOPE,
      liveThreads: [],
      requestId: "x".repeat(129),
    });

    // Valid requestId is echoed on the full snapshot
    client.send({
      t: "subscribe",
      projectId: CHAT_SCOPE,
      liveThreads: [],
      requestId: "req-resume-01",
    });
    const echoed = await client.waitFor(
      (f): f is Extract<ServerFrame, { t: "snapshot" }> =>
        f.t === "snapshot" && f.requestId === "req-resume-01",
    );
    expect(echoed.t).toBe("snapshot");
    expect(client.frames.filter((f) => f.t === "snapshot")).toHaveLength(1);

    // Direct cache isolation check: calling buildSerializedSnapshotFrame with a shared cache
    // and requestId must neither read from nor write into cache.localDirectFrames.
    const cache = {
      dbSnapshots: new Map(),
      localDirectFrames: new Map<string, string>(),
    };
    const fakeClient = {
      ws: {} as WebSocket,
      subscribed: true,
      projectId: CHAT_SCOPE,
      liveThreads: new Set<string>(),
      lastSentSeq: 0,
      sentOff: new Map<string, number>(),
      authContext: { mode: "local" as const, scope: "local" as const },
      deliveryTransport: "local" as const,
    };
    const build = (
      gateway as unknown as {
        buildSerializedSnapshotFrame: (
          c: typeof fakeClient,
          projectId: string,
          redirectedFrom: string | undefined,
          snapshotCache?: typeof cache,
          requestId?: string,
        ) => { readonly json: string };
      }
    ).buildSerializedSnapshotFrame.bind(gateway);

    const withReq = JSON.parse(
      build(fakeClient, CHAT_SCOPE, undefined, cache, "req-cache-iso").json,
    ) as Extract<ServerFrame, { t: "snapshot" }>;
    expect(withReq.requestId).toBe("req-cache-iso");
    expect(cache.localDirectFrames.size).toBe(0);

    const withoutReq = JSON.parse(build(fakeClient, CHAT_SCOPE, undefined, cache).json) as Extract<
      ServerFrame,
      { t: "snapshot" }
    >;
    expect(withoutReq.requestId).toBeUndefined();
    expect(cache.localDirectFrames.size).toBe(1);

    const withReqAfterCache = JSON.parse(
      build(fakeClient, CHAT_SCOPE, undefined, cache, "req-after-cache").json,
    ) as Extract<ServerFrame, { t: "snapshot" }>;
    expect(withReqAfterCache.requestId).toBe("req-after-cache");
  });
});
