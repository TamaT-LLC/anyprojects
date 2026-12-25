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

  it("omits archived thread history on excludeArchivedHistory subscribe and serves it on demand via requestThreadHistory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-ws-arch-hist-"));
    dirs.push(dir);
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "test-epoch-arch",
      mainDb: db,
      commandQueue: queue,
      port: 0,
      localWsToken: "apl_test_archived_history_01",
    });
    cleanups.push(async () => {
      await gateway.close();
      db.close();
    });

    await queue.enqueueClientCommand("cmd-create-proj", {
      type: "CreateProject",
      name: "Arch Test",
      rootPath: dir,
    });
    const projId = Object.keys(queue.getState().projects)[0];
    if (!projId) throw new Error("Expected created project");
    const coord = Object.values(queue.getState().threads).find((t) => t.role === "coordinator");
    if (!coord) throw new Error("Expected coordinator thread");

    const workerRes = await queue.enqueueClientCommand("cmd-create-worker", {
      type: "CreateThread",
      projectId: projId,
      role: "worker",
      title: "Archived Worker",
    });
    const worker = Object.values(workerRes.state.threads).find((t) => t.role === "worker");
    if (!worker) throw new Error("Expected worker thread");

    await queue.enqueueClientCommand("cmd-send-coord", {
      type: "SendPrompt",
      projectId: projId,
      threadId: coord.id,
      userMessageId: "msg-coord-1",
      text: "Hello coordinator",
    });
    await queue.enqueueClientCommand("cmd-send-worker", {
      type: "SendPrompt",
      projectId: projId,
      threadId: worker.id,
      userMessageId: "msg-worker-1",
      text: "Hello archived worker",
    });
    const workerTurn = Object.values(queue.getState().turns).find(
      (tu) => tu.threadId === worker.id,
    );
    if (!workerTurn) throw new Error("Expected worker turn");
    await queue.enqueueClientCommand("cmd-cancel-worker", {
      type: "CancelTurn",
      projectId: projId,
      threadId: worker.id,
      turnId: workerTurn.id,
    });
    await queue.enqueueClientCommand("cmd-archive-worker", {
      type: "ArchiveWorkers",
      projectId: projId,
      threadIds: [worker.id],
    });

    // Direct MainDb check: legacy snapshot keeps archived history; compact omits it unless included
    const fullSnap = db.readWorkspaceSnapshot(projId);
    expect(fullSnap.state.timeline[worker.id]).toContain("msg-worker-1");
    expect(fullSnap.state.omittedHistoryThreadIds).toBeUndefined();

    const compactSnap = db.readWorkspaceSnapshot(projId, undefined, undefined, {
      excludeArchivedHistory: true,
    });
    expect(compactSnap.state.timeline[coord.id]).toContain("msg-coord-1");
    expect(compactSnap.state.timeline[worker.id]).toEqual([]);
    expect(compactSnap.state.items["msg-worker-1"]).toBeUndefined();
    expect(compactSnap.state.omittedHistoryThreadIds).toEqual([worker.id]);

    const compactWithLive = db.readWorkspaceSnapshot(projId, undefined, undefined, {
      excludeArchivedHistory: true,
      includeThreadIds: new Set([worker.id]),
    });
    expect(compactWithLive.state.timeline[worker.id]).toContain("msg-worker-1");
    expect(compactWithLive.state.omittedHistoryThreadIds).toBeUndefined();

    // End-to-end WS check: compact subscribe omits archived worker, requestThreadHistory hydrates it
    const { port } = await gateway.start();
    const client = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_test_archived_history_01" },
    });
    cleanups.push(() => client.close());

    client.send({
      t: "subscribe",
      projectId: projId,
      liveThreads: [coord.id],
      excludeArchivedHistory: true,
    });
    const wsSnap = await client.waitFor((f) => f.t === "snapshot");
    if (wsSnap.t !== "snapshot") throw new Error("Expected snapshot frame");
    expect(wsSnap.state.omittedHistoryThreadIds).toEqual([worker.id]);
    expect(wsSnap.state.items["msg-worker-1"]).toBeUndefined();
    expect(wsSnap.state.items["msg-coord-1"]).toBeDefined();

    client.send({
      t: "requestThreadHistory",
      requestId: "req-arch-1",
      threadId: worker.id,
    });
    const histFrame = await client.waitFor(
      (f) => f.t === "threadHistory" && f.requestId === "req-arch-1",
    );
    if (histFrame.t !== "threadHistory") throw new Error("Expected threadHistory frame");
    expect(histFrame.threadId).toBe(worker.id);
    expect(histFrame.timeline).toContain("msg-worker-1");
    expect(histFrame.items["msg-worker-1"]).toMatchObject({ text: "Hello archived worker" });

    // Broadcast frame cache isolation: compact local frames are cached separately from full frames,
    // and never cached when includeThreadIds contains an archived thread.
    const broadcastCache = {
      dbSnapshots: new Map(),
      compactDbSnapshots: new Map(),
      localDirectFrames: new Map<string, string>(),
      compactLocalDirectFrames: new Map<string, string>(),
    };
    const localClient = {
      ws: {} as WebSocket,
      subscribed: true,
      excludeArchivedHistory: true,
      projectId: projId,
      liveThreads: new Set<string>([coord.id]),
      lastSentSeq: 0,
      sentOff: new Map<string, number>(),
      authContext: { mode: "local" as const, scope: "local" as const },
      deliveryTransport: "local" as const,
    };
    const buildFrame = (
      gateway as unknown as {
        buildSerializedSnapshotFrame: (
          c: typeof localClient,
          projectId: string,
          redirectedFrom: string | undefined,
          snapshotCache?: typeof broadcastCache,
          requestId?: string,
          excludeArchivedHistory?: boolean,
          includeThreadIds?: ReadonlySet<string>,
        ) => { readonly json: string };
      }
    ).buildSerializedSnapshotFrame.bind(gateway);

    const compactRes1 = buildFrame(
      localClient,
      projId,
      undefined,
      broadcastCache,
      undefined,
      true,
      new Set([coord.id]),
    );
    expect(broadcastCache.compactLocalDirectFrames.size).toBe(1);
    expect(broadcastCache.localDirectFrames.size).toBe(0);
    const compactRes2 = buildFrame(
      localClient,
      projId,
      undefined,
      broadcastCache,
      undefined,
      true,
      new Set([coord.id]),
    );
    expect(compactRes2.json).toBe(compactRes1.json);

    // Requesting an archived thread in includeThreadIds bypasses compactLocalDirectFrames
    const withArchivedRes = JSON.parse(
      buildFrame(
        localClient,
        projId,
        undefined,
        broadcastCache,
        undefined,
        true,
        new Set([worker.id]),
      ).json,
    ) as Extract<ServerFrame, { t: "snapshot" }>;
    expect(withArchivedRes.state.items["msg-worker-1"]).toBeDefined();
    expect(
      (
        JSON.parse(broadcastCache.compactLocalDirectFrames.get(projId) ?? "{}") as Extract<
          ServerFrame,
          { t: "snapshot" }
        >
      ).state.items["msg-worker-1"],
    ).toBeUndefined();

    // Gap-recovery snapshot in handleCommittedCommand must preserve excludeArchivedHistory
    // while hydrating archived threads present in client.liveThreads.
    const clientWithArchivedLive = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_test_archived_history_01" },
    });
    cleanups.push(() => clientWithArchivedLive.close());
    clientWithArchivedLive.send({
      t: "subscribe",
      projectId: projId,
      liveThreads: [worker.id],
      excludeArchivedHistory: true,
    });
    const initArchLiveSnap = await clientWithArchivedLive.waitFor((f) => f.t === "snapshot");
    if (initArchLiveSnap.t !== "snapshot") throw new Error("Expected initial snapshot");
    expect(initArchLiveSnap.state.items["msg-worker-1"]).toBeDefined();

    const coordTurn = Object.values(queue.getState().turns).find((tu) => tu.threadId === coord.id);
    if (coordTurn) {
      await queue.enqueueClientCommand("cmd-cancel-coord-gap", {
        type: "CancelTurn",
        projectId: projId,
        threadId: coord.id,
        turnId: coordTurn.id,
      });
    }

    gateway.broadcastMcpReadiness(projId, {
      t: "mcpReadiness",
      attempt: 2,
      threadId: worker.id,
      turnId: "waiting",
      phase: "timed_out",
      servers: [],
      startedAt: 1,
      timeoutMs: 5000,
      canContinue: true,
      canRetry: true,
    });
    await clientWithArchivedLive.waitFor((f) => f.t === "mcpReadiness");
    // Rewind lastSentSeq on both subscribed clients so the next commit triggers gap recovery.
    const subscribedClients = (
      gateway as unknown as { readonly subscribedClients: Set<{ lastSentSeq: number }> }
    ).subscribedClients;
    expect(subscribedClients.size).toBe(2);
    for (const sub of subscribedClients) {
      sub.lastSentSeq = 0;
    }

    await queue.enqueueClientCommand("cmd-send-coord-gap", {
      type: "SendPrompt",
      projectId: projId,
      threadId: coord.id,
      userMessageId: "msg-coord-gap",
      text: "Trigger gap recovery",
    });

    const gapSnapCompact = await client.waitFor(
      (f) => f.t === "snapshot" && f.state.items["msg-coord-gap"] !== undefined,
    );
    if (gapSnapCompact.t !== "snapshot") throw new Error("Expected compact gap snapshot");
    expect(gapSnapCompact.state.omittedHistoryThreadIds).toEqual([worker.id]);
    expect(gapSnapCompact.state.items["msg-worker-1"]).toBeUndefined();

    const gapSnapWithLive = await clientWithArchivedLive.waitFor(
      (f) => f.t === "snapshot" && f.state.items["msg-coord-gap"] !== undefined,
    );
    if (gapSnapWithLive.t !== "snapshot") throw new Error("Expected live-archived gap snapshot");
    await clientWithArchivedLive.waitFor(
      (f) =>
        f.t === "mcpReadiness" &&
        f.attempt === 2 &&
        clientWithArchivedLive.frames.indexOf(f) >
          clientWithArchivedLive.frames.indexOf(gapSnapWithLive),
    );
    expect(gapSnapWithLive.state.omittedHistoryThreadIds).toBeUndefined();
    expect(gapSnapWithLive.state.items["msg-worker-1"]).toBeDefined();
  });
});
