import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  type ClientFrame,
  DEFAULT_SNAPSHOT_TIMELINE_LIMIT,
  isPairedDeviceActive,
  LOCAL_WS_TOKEN_HEADER,
  MAX_TIMELINE_PAGE_LIMIT,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { EventSink, MainDb } from "../src/db/index.js";
import { DevicePairingService, toPairedDeviceRecord } from "../src/remote/pairing.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { WsGateway } from "../src/ws/gateway.js";
import type { RemoteAuthenticator } from "../src/ws/remote-auth.js";

class TestWsClient {
  readonly ws: WebSocket;
  readonly received: ServerFrame[] = [];
  private readonly waiters: Array<{
    readonly predicate: (frame: ServerFrame) => boolean;
    readonly resolve: (frame: ServerFrame) => void;
    readonly reject: (err: Error) => void;
    readonly timer: NodeJS.Timeout;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString("utf8")) as ServerFrame;
      this.received.push(frame);
      for (let i = 0; i < this.waiters.length; i += 1) {
        const w = this.waiters[i];
        if (w?.predicate(frame)) {
          this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(frame);
          i -= 1;
        }
      }
    });
  }

  static connect(url: string, options?: WebSocket.ClientOptions): Promise<TestWsClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, options);
      ws.once("open", () => resolve(new TestWsClient(ws)));
      ws.once("error", reject);
    });
  }

  send(frame: ClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  waitFor(predicate: (frame: ServerFrame) => boolean, timeoutMs = 4000): Promise<ServerFrame> {
    const existing = this.received.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("Timed out waiting for WS frame"));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

function seedTurnAndMessage(
  db: MainDb,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly msgId: string;
    readonly ordinal: number;
    readonly role?: "user" | "assistant" | "thought";
    readonly status?: "streaming" | "complete" | "interrupted";
    readonly turnStatus?:
      | "requested"
      | "dispatched"
      | "streaming"
      | "completed"
      | "failed"
      | "interrupted";
    readonly text?: string;
    readonly startedAt?: number;
  },
): void {
  const ts = input.startedAt ?? 10_000 + input.ordinal * 10;
  db.writer
    .prepare(
      `INSERT OR IGNORE INTO turns (
         id, thread_id, engine_session_id, trigger_kind, trust_level, status,
         ordinal, preamble_blob_sha256, start_checkpoint_ref, end_checkpoint_ref,
         error_kind, error_detail, started_at, ended_at
       ) VALUES (?, ?, NULL, 'user', 'trusted', ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
    )
    .run(
      input.turnId,
      input.threadId,
      input.turnStatus ?? "completed",
      input.ordinal,
      ts,
      (input.turnStatus ?? "completed") === "completed" ? ts + 5 : null,
    );
  db.writer
    .prepare(
      `INSERT INTO messages (id, thread_id, turn_id, role, status, text, ordinal, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.msgId,
      input.threadId,
      input.turnId,
      input.role ?? "assistant",
      input.status ?? "complete",
      input.text ?? `message-${input.ordinal}`,
      input.ordinal,
      ts,
    );
}

describe("Bounded workspace snapshots and cursor timeline pagination", () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces exact boundary counts (empty, below, exact, above limit) and accurate hasMore/oldestOrdinal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-bounded-snap-bounds-"));
    dirs.push(dir);
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    cleanups.push(() => db.close());

    await queue.enqueueClientCommand("cmd-proj", {
      type: "CreateProject",
      name: "Bounds Project",
      rootPath: dir,
    });
    const projId = Object.keys(queue.getState().projects)[0];
    if (!projId) throw new Error("Expected project");
    const coordId = Object.values(queue.getState().threads).find(
      (t) => t.role === "coordinator",
    )?.id;
    if (!coordId) throw new Error("Expected coordinator");

    const wEmpty = (
      await queue.enqueueClientCommand("cmd-w-empty", {
        type: "CreateThread",
        projectId: projId,
        role: "worker",
        title: "Empty",
      })
    ).events.find((e) => e.eventType === "ThreadCreated")?.aggregateId;
    if (!wEmpty) throw new Error("Expected wEmpty");
    const wExact = (
      await queue.enqueueClientCommand("cmd-w-exact", {
        type: "CreateThread",
        projectId: projId,
        role: "worker",
        title: "Exact Limit",
      })
    ).events.find((e) => e.eventType === "ThreadCreated")?.aggregateId;
    if (!wExact) throw new Error("Expected wExact");
    const wAbove = (
      await queue.enqueueClientCommand("cmd-w-above", {
        type: "CreateThread",
        projectId: projId,
        role: "worker",
        title: "Above Limit",
      })
    ).events.find((e) => e.eventType === "ThreadCreated")?.aggregateId;
    if (!wAbove) throw new Error("Expected wAbove");

    // Below limit on coordinator (5 items)
    for (let i = 0; i < 5; i += 1) {
      seedTurnAndMessage(db, {
        threadId: coordId,
        turnId: `turn-c-${i}`,
        msgId: `msg-c-${i}`,
        ordinal: i,
      });
    }
    // Exact limit (80 items)
    for (let i = 0; i < DEFAULT_SNAPSHOT_TIMELINE_LIMIT; i += 1) {
      seedTurnAndMessage(db, {
        threadId: wExact,
        turnId: `turn-e-${i}`,
        msgId: `msg-e-${i}`,
        ordinal: i,
      });
    }
    // Above limit (81 items)
    for (let i = 0; i < DEFAULT_SNAPSHOT_TIMELINE_LIMIT + 1; i += 1) {
      seedTurnAndMessage(db, {
        threadId: wAbove,
        turnId: `turn-a-${i}`,
        msgId: `msg-a-${i}`,
        ordinal: i,
      });
    }

    const snap = db.readWorkspaceSnapshot(projId).state;

    // Empty thread
    expect(snap.timeline[wEmpty]).toEqual([]);
    expect(snap.timelinePagination?.[wEmpty]).toEqual({ hasMore: false, oldestOrdinal: null });

    // Below limit
    expect(snap.timeline[coordId]).toHaveLength(5);
    expect(snap.timelinePagination?.[coordId]).toEqual({ hasMore: false, oldestOrdinal: 0 });

    // Exact limit (80 items -> all 80 included, hasMore === false)
    expect(snap.timeline[wExact]).toHaveLength(DEFAULT_SNAPSHOT_TIMELINE_LIMIT);
    expect(snap.timeline[wExact]?.[0]).toBe("msg-e-0");
    expect(snap.timeline[wExact]?.[DEFAULT_SNAPSHOT_TIMELINE_LIMIT - 1]).toBe(
      `msg-e-${DEFAULT_SNAPSHOT_TIMELINE_LIMIT - 1}`,
    );
    expect(snap.timelinePagination?.[wExact]).toEqual({ hasMore: false, oldestOrdinal: 0 });

    // Above limit (81 items -> trailing 80 included, ordinal 0 omitted, hasMore === true, oldestOrdinal === 1)
    expect(snap.timeline[wAbove]).toHaveLength(DEFAULT_SNAPSHOT_TIMELINE_LIMIT);
    expect(snap.timeline[wAbove]?.[0]).toBe("msg-a-1");
    expect(snap.timeline[wAbove]?.[DEFAULT_SNAPSHOT_TIMELINE_LIMIT - 1]).toBe(
      `msg-a-${DEFAULT_SNAPSHOT_TIMELINE_LIMIT}`,
    );
    expect(snap.items["msg-a-0"]).toBeUndefined();
    expect(snap.turns["turn-a-0"]).toBeUndefined();
    expect(snap.turns["turn-a-1"]).toBeDefined();
    expect(snap.timelinePagination?.[wAbove]).toEqual({ hasMore: true, oldestOrdinal: 1 });

    // Single page fetches the remaining ordinal 0 item and its turn
    const page = db.readThreadTimelinePage(projId, wAbove, 1, 20);
    expect(page).not.toBeNull();
    expect(page?.itemIds).toEqual(["msg-a-0"]);
    expect(page?.items["msg-a-0"]).toMatchObject({ id: "msg-a-0", ordinal: 0 });
    expect(page?.turns["turn-a-0"]).toMatchObject({ id: "turn-a-0" });
    expect(page?.hasMore).toBe(false);
    expect(page?.oldestOrdinal).toBe(0);

    // Asking beforeOrdinal: 0 yields empty page cleanly
    const emptyPage = db.readThreadTimelinePage(projId, wAbove, 0, 20);
    expect(emptyPage).toEqual({
      itemIds: [],
      items: {},
      turns: {},
      elicitations: {},
      permissions: {},
      hasMore: false,
      oldestOrdinal: null,
    });
  });

  it("paginates mixed messages, tool_calls, html_artifacts, and btw_chips continuously without gaps or duplicates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-bounded-snap-mixed-"));
    dirs.push(dir);
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    cleanups.push(() => db.close());

    await queue.enqueueClientCommand("cmd-proj", {
      type: "CreateProject",
      name: "Mixed Project",
      rootPath: dir,
    });
    const projId = Object.keys(queue.getState().projects)[0];
    if (!projId) throw new Error("Expected project");
    const coordId = Object.values(queue.getState().threads).find(
      (t) => t.role === "coordinator",
    )?.id;
    if (!coordId) throw new Error("Expected coordinator");
    const helperWorkerId = (
      await queue.enqueueClientCommand("cmd-helper", {
        type: "CreateThread",
        projectId: projId,
        role: "worker",
        title: "BTW Target",
      })
    ).events.find((e) => e.eventType === "ThreadCreated")?.aggregateId;
    if (!helperWorkerId) throw new Error("Expected helper worker");

    const totalItems = 115;
    const expectedIds: string[] = [];
    for (let ord = 0; ord < totalItems; ord += 1) {
      const turnId = `turn-${Math.floor(ord / 4)}`;
      const ts = 20_000 + ord * 10;
      db.writer
        .prepare(
          `INSERT OR IGNORE INTO turns (
             id, thread_id, engine_session_id, trigger_kind, trust_level, status,
             ordinal, preamble_blob_sha256, start_checkpoint_ref, end_checkpoint_ref,
             error_kind, error_detail, started_at, ended_at
           ) VALUES (?, ?, NULL, 'user', 'trusted', 'completed', ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(turnId, coordId, Math.floor(ord / 4), ts, ts + 5);

      const mod = ord % 4;
      if (mod === 0) {
        const id = `msg-${ord}`;
        expectedIds.push(id);
        db.writer
          .prepare(
            `INSERT INTO messages (id, thread_id, turn_id, role, status, text, ordinal, created_at)
             VALUES (?, ?, ?, 'user', 'complete', ?, ?, ?)`,
          )
          .run(id, coordId, turnId, `user-${ord}`, ord, ts);
      } else if (mod === 1) {
        const id = `tc-${ord}`;
        expectedIds.push(id);
        db.writer
          .prepare(
            `INSERT INTO tool_calls (
               id, thread_id, turn_id, acp_tool_call_id, tool_name, tool_kind,
               status, input_summary, output_summary, output_blob_sha256, ordinal, created_at
             ) VALUES (?, ?, ?, ?, 'read_file', 'read', 'completed', '{}', 'ok', NULL, ?, ?)`,
          )
          .run(id, coordId, turnId, `acp-${ord}`, ord, ts);
      } else if (mod === 2) {
        const id = `html-${ord}`;
        expectedIds.push(id);
        db.writer
          .prepare(
            `INSERT INTO html_artifacts (
               id, project_id, thread_id, turn_id, title, byte_length, sha256,
               untrusted, kind, ordinal, created_at
             ) VALUES (?, ?, ?, ?, ?, 128, ?, 0, 'html', ?, ?)`,
          )
          .run(id, projId, coordId, turnId, `Card ${ord}`, `sha-${ord}`, ord, ts);
      } else {
        const id = `btw-${ord}`;
        expectedIds.push(id);
        db.writer
          .prepare(
            `INSERT INTO btw_chips (
               id, project_id, thread_id, worker_thread_id, title, read_only,
               engine, status, ordinal, created_at
             ) VALUES (?, ?, ?, ?, ?, 1, 'claude', 'completed', ?, ?)`,
          )
          .run(id, projId, coordId, helperWorkerId, `Btw ${ord}`, ord, ts);
      }
    }

    const snap = db.readWorkspaceSnapshot(projId).state;
    expect(snap.timeline[coordId]).toEqual(
      expectedIds.slice(totalItems - DEFAULT_SNAPSHOT_TIMELINE_LIMIT),
    );
    expect(snap.timelinePagination?.[coordId]).toMatchObject({
      hasMore: true,
      oldestOrdinal: totalItems - DEFAULT_SNAPSHOT_TIMELINE_LIMIT,
    });
    expect(snap.timelinePagination?.[coordId]?.olderUserMessageIds).toEqual([
      "msg-32",
      "msg-28",
      "msg-24",
      "msg-20",
      "msg-16",
      "msg-12",
      "msg-8",
      "msg-4",
      "msg-0",
    ]);

    // Walk backward in pages of 15 until exhausted
    let accumulated = [...(snap.timeline[coordId] ?? [])];
    let cursor = snap.timelinePagination?.[coordId]?.oldestOrdinal ?? null;
    let hasMore = snap.timelinePagination?.[coordId]?.hasMore ?? false;
    let pageCalls = 0;

    while (hasMore && cursor !== null) {
      pageCalls += 1;
      const page = db.readThreadTimelinePage(projId, coordId, cursor, 15);
      if (!page) throw new Error("Expected timeline page");
      expect(page.itemIds.length).toBeGreaterThan(0);
      expect(page.itemIds.length).toBeLessThanOrEqual(15);
      // Every non-btw item in page has its turn included
      for (const id of page.itemIds) {
        const item = page.items[id];
        expect(item).toBeDefined();
        if (item && item.kind !== "btwChip") {
          expect(page.turns[item.turnId]).toBeDefined();
        }
      }
      accumulated = [...page.itemIds, ...accumulated];
      cursor = page.oldestOrdinal;
      hasMore = page.hasMore;
    }

    expect(pageCalls).toBe(3); // 35 remaining items -> 15 + 15 + 5
    expect(hasMore).toBe(false);
    expect(cursor).toBe(0);
    expect(accumulated).toEqual(expectedIds);
    expect(new Set(accumulated).size).toBe(totalItems);

    // Clamp excessive limit safely to MAX_TIMELINE_PAGE_LIMIT
    const hugeLimitPage = db.readThreadTimelinePage(
      projId,
      coordId,
      35,
      MAX_TIMELINE_PAGE_LIMIT + 500,
    );
    expect(hugeLimitPage?.itemIds).toEqual(expectedIds.slice(0, 35));
  });

  it("always preserves out-of-window streaming messages, running tool calls, pending permissions, liveInflightText, and sentOff seeding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-bounded-snap-must-keep-"));
    dirs.push(dir);
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "ep-must-keep",
      mainDb: db,
      commandQueue: queue,
      port: 0,
      localWsToken: "apl_test_must_keep_01",
    });
    cleanups.push(async () => {
      await gateway.close();
      db.close();
    });

    await queue.enqueueClientCommand("cmd-proj", {
      type: "CreateProject",
      name: "Live Preserve",
      rootPath: dir,
    });
    const projId = Object.keys(queue.getState().projects)[0];
    if (!projId) throw new Error("Expected project");
    const coordId = Object.values(queue.getState().threads).find(
      (t) => t.role === "coordinator",
    )?.id;
    if (!coordId) throw new Error("Expected coordinator");

    // Seed 100 items: ordinal 5 is a streaming message, ordinal 12 is a running tool_call
    for (let ord = 0; ord < 100; ord += 1) {
      const turnId = `turn-live-${ord}`;
      if (ord === 5) {
        seedTurnAndMessage(db, {
          threadId: coordId,
          turnId,
          msgId: "msg-old-streaming",
          ordinal: ord,
          status: "streaming",
          turnStatus: "streaming",
          text: "persisted-",
        });
      } else if (ord === 12) {
        seedTurnAndMessage(db, {
          threadId: coordId,
          turnId,
          msgId: "msg-dummy-12",
          ordinal: ord + 1000, // keep ordinal 12 exclusively for tool call
        });
        db.writer.prepare(`DELETE FROM messages WHERE id = 'msg-dummy-12'`).run();
        db.writer
          .prepare(
            `INSERT INTO tool_calls (
               id, thread_id, turn_id, acp_tool_call_id, tool_name, tool_kind,
               status, input_summary, output_summary, output_blob_sha256, ordinal, created_at
             ) VALUES ('tc-old-running', ?, ?, 'acp-run-12', 'bash', 'execute', 'running', 'ls', NULL, NULL, 12, 30000)`,
          )
          .run(coordId, turnId);
      } else {
        seedTurnAndMessage(db, {
          threadId: coordId,
          turnId,
          msgId: `msg-${ord}`,
          ordinal: ord,
        });
      }
    }

    // Add 60 resolved permissions AND 1 ancient pending permission on turn-live-3
    for (let i = 0; i < 60; i += 1) {
      db.writer
        .prepare(
          `INSERT INTO permissions (
             id, thread_id, turn_id, engine_generation, acp_request_id, tool_name,
             tool_kind, input_summary, privileged, status, created_at, resolved_at
           ) VALUES (?, ?, ?, 1, ?, 'bash', 'execute', 'cmd', 0, 'approved', ?, ?)`,
        )
        .run(`perm-res-${i}`, coordId, `turn-live-${i}`, `req-res-${i}`, 1000 + i, 2000 + i);
    }
    db.writer
      .prepare(
        `INSERT INTO permissions (
           id, thread_id, turn_id, engine_generation, acp_request_id, tool_name,
           tool_kind, input_summary, privileged, status, created_at, resolved_at
         ) VALUES ('perm-old-pending', ?, 'turn-live-3', 1, 'req-pend-3', 'bash', 'execute', 'sudo?', 0, 'pending', 500, NULL)`,
      )
      .run(coordId);

    const liveMap = new Map<string, string>([["msg-old-streaming", "persisted-live-delta"]]);
    const snap = db.readWorkspaceSnapshot(projId, liveMap).state;

    // Contiguous trailing window is 20..99 -> oldestOrdinal MUST stay 20 (NOT 5!)
    expect(snap.timelinePagination?.[coordId]).toEqual({ hasMore: true, oldestOrdinal: 20 });
    // Pinned streaming message & running tool call MUST be present with liveInflightText merged
    expect(snap.items["msg-old-streaming"]).toMatchObject({
      kind: "message",
      status: "streaming",
      text: "persisted-live-delta",
    });
    expect(snap.items["tc-old-running"]).toMatchObject({
      kind: "toolCall",
      status: "running",
    });
    expect(snap.timeline[coordId]?.[0]).toBe("msg-old-streaming");
    expect(snap.timeline[coordId]?.[1]).toBe("tc-old-running");
    expect(snap.timeline[coordId]?.[2]).toBe("msg-20");

    // Pending permission & its turn MUST be present, while resolved permissions are bounded
    expect(snap.permissions["perm-old-pending"]).toMatchObject({ status: "pending" });
    expect(Object.keys(snap.permissions).length).toBe(51); // 1 pending + 50 recent resolved
    expect(snap.turns["turn-live-3"]).toBeDefined();
    expect(snap.turns["turn-live-5"]).toBeDefined();
    expect(snap.turns["turn-live-12"]).toBeDefined();
    expect(snap.turns["turn-live-99"]).toBeDefined();

    // Verify next page beforeOrdinal: 20 still fetches ordinals 0..19 without skipping 6..19
    const pageBefore20 = db.readThreadTimelinePage(projId, coordId, 20, 80, liveMap);
    expect(pageBefore20?.itemIds).toHaveLength(20);
    expect(pageBefore20?.itemIds[0]).toBe("msg-0");
    expect(pageBefore20?.itemIds[5]).toBe("msg-old-streaming");
    expect(pageBefore20?.itemIds[12]).toBe("tc-old-running");
    expect(pageBefore20?.itemIds[19]).toBe("msg-19");
    expect(pageBefore20?.hasMore).toBe(false);
    expect(pageBefore20?.oldestOrdinal).toBe(0);

    // WS end-to-end check: live buffer merged in snapshot seeds sentOff so next stream appends only new suffix
    gateway.registerLiveMessage("msg-old-streaming", projId, coordId, "turn-live-5");
    gateway.appendStreamDelta("msg-old-streaming", projId, coordId, "persisted-live-delta");
    const { port } = await gateway.start();
    const client = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_test_must_keep_01" },
    });
    cleanups.push(() => client.close());

    client.send({ t: "subscribe", projectId: projId, liveThreads: [coordId] });
    const wsSnap = await client.waitFor((f) => f.t === "snapshot");
    if (wsSnap.t !== "snapshot") throw new Error("Expected snapshot");
    expect(wsSnap.state.items["msg-old-streaming"]).toMatchObject({
      text: "persisted-live-delta",
      status: "streaming",
    });

    gateway.appendStreamDelta("msg-old-streaming", projId, coordId, "-next");
    const streamFrame = await client.waitFor(
      (f) => f.t === "stream" && f.mid === "msg-old-streaming",
    );
    if (streamFrame.t !== "stream") throw new Error("Expected stream frame");
    expect(streamFrame.off).toBe("persisted-live-delta".length);
    expect(streamFrame.text).toBe("-next");
  });

  it("enforces strict security boundaries (IDOR, cross-project, archived/trashed/hidden NDA, @global, @chats, supervisor)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-bounded-snap-sec-"));
    dirs.push(dir);
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    const pairing = new DevicePairingService({ store: db, now: () => Date.now() });
    const supervisorIssued = pairing.issueToken({
      deviceName: "Supervisor Phone",
      scope: "supervisor",
    });
    const remoteAuth: RemoteAuthenticator = {
      authenticate: (token) => pairing.authenticateToken(token),
      isDeviceActive: (id) => {
        const row = db.getDeviceToken(id);
        return !!row && isPairedDeviceActive(toPairedDeviceRecord(row), Date.now());
      },
    };
    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "ep-sec",
      mainDb: db,
      commandQueue: queue,
      port: 0,
      localWsToken: "apl_test_security_token_01",
      remoteAuthenticator: remoteAuth,
    });
    cleanups.push(async () => {
      await gateway.close();
      db.close();
    });

    // Create Project A, Project B, and NDA Project (later archived)
    const dirA = mkdtempSync(join(tmpdir(), "ap-sec-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "ap-sec-b-"));
    const dirNda = mkdtempSync(join(tmpdir(), "ap-sec-nda-"));
    dirs.push(dirA, dirB, dirNda);

    await queue.enqueueClientCommand("cmd-pa", {
      type: "CreateProject",
      name: "Proj A",
      rootPath: dirA,
    });
    await queue.enqueueClientCommand("cmd-pb", {
      type: "CreateProject",
      name: "Proj B",
      rootPath: dirB,
    });
    await queue.enqueueClientCommand("cmd-pnda", {
      type: "CreateProject",
      name: "NDA Secret",
      rootPath: dirNda,
    });
    const projA = Object.values(queue.getState().projects).find((p) => p.name === "Proj A")?.id;
    const projB = Object.values(queue.getState().projects).find((p) => p.name === "Proj B")?.id;
    const projNda = Object.values(queue.getState().projects).find(
      (p) => p.name === "NDA Secret",
    )?.id;
    if (!projA || !projB || !projNda) throw new Error("Expected projects");

    const coordA = Object.values(queue.getState().threads).find(
      (t) => t.projectId === projA && t.role === "coordinator",
    )?.id;
    const coordB = Object.values(queue.getState().threads).find(
      (t) => t.projectId === projB && t.role === "coordinator",
    )?.id;
    const coordNda = Object.values(queue.getState().threads).find(
      (t) => t.projectId === projNda && t.role === "coordinator",
    )?.id;
    if (!coordA || !coordB || !coordNda) throw new Error("Expected coordinators");

    // Create two unfiled chats in @chats: one active, one archived, one trashed
    await queue.enqueueClientCommand("cmd-chat-active", {
      type: "StartChat",
      threadId: "chat-active",
      userMessageId: "chat-active-u0",
      text: "Active chat start",
      engine: "claude",
    });
    await queue.enqueueClientCommand("cmd-chat-arch", {
      type: "StartChat",
      threadId: "chat-archived",
      userMessageId: "chat-arch-u0",
      text: "Archived chat start",
      engine: "claude",
    });
    await queue.enqueueClientCommand("cmd-chat-trash", {
      type: "StartChat",
      threadId: "chat-trashed",
      userMessageId: "chat-trash-u0",
      text: "Trashed chat start",
      engine: "claude",
    });
    // Cancel active turns on archived/trashed chats so Library actions succeed
    for (const tid of ["chat-archived", "chat-trashed"]) {
      const turn = Object.values(queue.getState().turns).find((t) => t.threadId === tid);
      if (turn) {
        await queue.enqueueClientCommand(`cmd-cancel-${tid}`, {
          type: "CancelTurn",
          projectId: CHAT_SCOPE,
          threadId: tid,
          turnId: turn.id,
        });
      }
    }
    await queue.enqueueClientCommand("cmd-lib-arch-chat", {
      type: "ManageLibraryItem",
      projectId: CHAT_SCOPE,
      target: { kind: "chat", threadId: "chat-archived" },
      action: { kind: "archive" },
      expectedVersion: 0,
    });
    await queue.enqueueClientCommand("cmd-lib-trash-chat", {
      type: "ManageLibraryItem",
      projectId: CHAT_SCOPE,
      target: { kind: "chat", threadId: "chat-trashed" },
      action: { kind: "trash" },
      expectedVersion: 0,
    });
    await queue.enqueueClientCommand("cmd-lib-arch-nda", {
      type: "ManageLibraryItem",
      projectId: projNda,
      target: { kind: "project" },
      action: { kind: "archive" },
      expectedVersion: 0,
    });

    // Seed messages across all threads
    for (let i = 0; i < 5; i += 1) {
      seedTurnAndMessage(db, { threadId: coordA, turnId: `ta-${i}`, msgId: `ma-${i}`, ordinal: i });
      seedTurnAndMessage(db, { threadId: coordB, turnId: `tb-${i}`, msgId: `mb-${i}`, ordinal: i });
      seedTurnAndMessage(db, {
        threadId: coordNda,
        turnId: `tnda-${i}`,
        msgId: `mnda-${i}`,
        ordinal: i,
        text: "TOP SECRET NDA DATA",
      });
      seedTurnAndMessage(db, {
        threadId: "chat-active",
        turnId: `tca-${i}`,
        msgId: `mca-${i}`,
        ordinal: i + 10,
      });
      seedTurnAndMessage(db, {
        threadId: "chat-archived",
        turnId: `tcarch-${i}`,
        msgId: `mcarch-${i}`,
        ordinal: i + 10,
      });
      seedTurnAndMessage(db, {
        threadId: "chat-trashed",
        turnId: `tctr-${i}`,
        msgId: `mctr-${i}`,
        ordinal: i + 10,
      });
    }

    // Direct MainDb defense-in-depth checks
    expect(db.readThreadTimelinePage("@global", coordA, 5, 10)).toBeNull();
    expect(db.readThreadTimelinePage("", coordA, 5, 10)).toBeNull();
    expect(db.readThreadTimelinePage(projA, coordB, 5, 10)).toBeNull();
    expect(db.readThreadTimelinePage(projNda, coordNda, 5, 10)).toBeNull();
    expect(db.readThreadTimelinePage(CHAT_SCOPE, "chat-archived", 20, 10)).toBeNull();
    expect(db.readThreadTimelinePage(CHAT_SCOPE, "chat-trashed", 20, 10)).toBeNull();
    expect(
      db.readThreadTimelinePage(CHAT_SCOPE, "chat-active", 20, 10)?.itemIds.length,
    ).toBeGreaterThan(0);

    const { port } = await gateway.start();

    // 1. Unsubscribed local client -> rejected
    const unsubClient = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_test_security_token_01" },
    });
    cleanups.push(() => unsubClient.close());
    unsubClient.send({
      t: "requestTimelinePage",
      requestId: "req-unsub",
      threadId: coordA,
      beforeOrdinal: 5,
    });
    const unsubReply = await unsubClient.waitFor(
      (f) => f.t === "timelinePage" && f.requestId === "req-unsub",
    );
    expect(unsubReply).toMatchObject({ t: "timelinePage", itemIds: [], error: "NOT_FOUND" });

    // 2. Client subscribed to "@global" -> rejected
    unsubClient.send({ t: "subscribe", projectId: "@global", liveThreads: [] });
    await unsubClient.waitFor((f) => f.t === "snapshot");
    unsubClient.send({
      t: "requestTimelinePage",
      requestId: "req-global",
      threadId: coordA,
      beforeOrdinal: 5,
    });
    const globalReply = await unsubClient.waitFor(
      (f) => f.t === "timelinePage" && f.requestId === "req-global",
    );
    expect(globalReply).toMatchObject({ t: "timelinePage", itemIds: [], error: "NOT_FOUND" });

    // 3. Remote supervisor subscribed to Proj A: allowed for coordA, rejected for IDOR/ProjB/NDA/chats
    const supClient = await TestWsClient.connect(
      `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(supervisorIssued.token)}`,
    );
    cleanups.push(() => supClient.close());
    supClient.send({ t: "subscribe", projectId: projA, liveThreads: [coordA] });
    await supClient.waitFor((f) => f.t === "snapshot");

    supClient.send({
      t: "requestTimelinePage",
      requestId: "req-ok-a",
      threadId: coordA,
      beforeOrdinal: 4,
      limit: 2,
    });
    const okA = await supClient.waitFor(
      (f) => f.t === "timelinePage" && f.requestId === "req-ok-a",
    );
    expect(okA).toMatchObject({
      t: "timelinePage",
      threadId: coordA,
      itemIds: ["ma-2", "ma-3"],
      hasMore: true,
      oldestOrdinal: 2,
    });
    expect("error" in okA ? okA.error : undefined).toBeUndefined();

    // Cross-project, NDA hidden project, non-existent IDOR, unfiled chat from Proj A -> all NOT_FOUND
    for (const [reqId, tid] of [
      ["req-cross-b", coordB],
      ["req-nda", coordNda],
      ["req-missing", "non-existent-thread"],
      ["req-chat-from-a", "chat-active"],
    ] as const) {
      supClient.send({
        t: "requestTimelinePage",
        requestId: reqId,
        threadId: tid,
        beforeOrdinal: 20,
      });
      const reply = await supClient.waitFor((f) => f.t === "timelinePage" && f.requestId === reqId);
      expect(reply).toMatchObject({
        t: "timelinePage",
        threadId: tid,
        itemIds: [],
        items: {},
        turns: {},
        hasMore: false,
        oldestOrdinal: null,
        error: "NOT_FOUND",
      });
    }

    // 4. Client subscribed to @chats: allowed for chat-active, rejected for chat-archived & chat-trashed
    supClient.send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: ["chat-active"] });
    await supClient.waitFor((f) => f.t === "snapshot" && f.state.projectId === CHAT_SCOPE);

    supClient.send({
      t: "requestTimelinePage",
      requestId: "req-chat-ok",
      threadId: "chat-active",
      beforeOrdinal: 13,
      limit: 2,
    });
    const chatOk = await supClient.waitFor(
      (f) => f.t === "timelinePage" && f.requestId === "req-chat-ok",
    );
    expect(chatOk).toMatchObject({
      t: "timelinePage",
      threadId: "chat-active",
      itemIds: ["mca-1", "mca-2"],
      hasMore: true,
      oldestOrdinal: 11,
    });

    for (const [reqId, tid] of [
      ["req-chat-arch", "chat-archived"],
      ["req-chat-trash", "chat-trashed"],
    ] as const) {
      supClient.send({
        t: "requestTimelinePage",
        requestId: reqId,
        threadId: tid,
        beforeOrdinal: 20,
      });
      const reply = await supClient.waitFor((f) => f.t === "timelinePage" && f.requestId === reqId);
      expect(reply).toMatchObject({
        t: "timelinePage",
        itemIds: [],
        items: {},
        turns: {},
        error: "NOT_FOUND",
      });
    }
  });

  it("does not advance client.sentOff on requestTimelinePage, returns page elicitations/permissions, includes olderUserMessageIds, and preserves active Arena evidence/turns/checks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-bounded-review-fixes-"));
    dirs.push(dir);
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    const gateway = new WsGateway({
      dataDir: dir,
      epoch: "ep-review-fixes",
      mainDb: db,
      commandQueue: queue,
      port: 0,
      localWsToken: "apl_test_review_fixes_01",
    });
    cleanups.push(async () => {
      await gateway.close();
      db.close();
    });

    await queue.enqueueClientCommand("cmd-proj", {
      type: "CreateProject",
      name: "Review Fixes Project",
      rootPath: dir,
    });
    const projId = Object.keys(queue.getState().projects)[0];
    const repoId = Object.keys(queue.getState().repositories)[0];
    if (!projId || !repoId) throw new Error("Expected project and repo");
    const coordId = Object.values(queue.getState().threads).find(
      (t) => t.role === "coordinator",
    )?.id;
    if (!coordId) throw new Error("Expected coordinator");

    // 1. Seed 100 items on coordinator:
    // - ordinal 2: user message 'msg-user-delivered' (below 80-item window)
    // - ordinal 5: streaming message 'msg-stream-older' (to verify requestTimelinePage never advances sentOff)
    // - ordinal 8: older turn with settled elicitation & resolved permission (beyond 50-item cap)
    for (let ord = 0; ord < 100; ord += 1) {
      const turnId = `turn-c-${ord}`;
      if (ord === 2) {
        seedTurnAndMessage(db, {
          threadId: coordId,
          turnId,
          msgId: "msg-user-delivered",
          ordinal: ord,
          role: "user",
          text: "prompt sent right before disconnect",
        });
      } else if (ord === 5) {
        seedTurnAndMessage(db, {
          threadId: coordId,
          turnId,
          msgId: "msg-stream-older",
          ordinal: ord,
          status: "streaming",
          turnStatus: "streaming",
          text: "hello",
        });
      } else {
        seedTurnAndMessage(db, {
          threadId: coordId,
          turnId,
          msgId: `msg-c-${ord}`,
          ordinal: ord,
        });
      }
    }

    // Add 60 newer settled elicitations & permissions so turn-c-8's settled elicitation & permission fall outside the 50-item cap
    for (let i = 0; i < 60; i += 1) {
      const turnId = `turn-c-${30 + i}`;
      db.writer
        .prepare(
          `INSERT INTO elicitations (
             id, thread_id, turn_id, engine_generation, acp_request_id, tool_call_id,
             source_kind, delivery, trust_level, subscription_id, message, requested_schema_json,
             has_secret_field, has_freeform_field, auto_resolution_at, status, delivery_status,
             response_action, response_content_json, created_at, resolved_at
           ) VALUES (?, ?, ?, 1, ?, NULL, 'ask_user_question', 'sync', 'trusted', NULL, 'Q?', '{"type":"object","properties":{}}', 0, 0, NULL, 'accepted', 'delivered', 'accept', '{}', ?, ?)`,
        )
        .run(`elicit-new-${i}`, coordId, turnId, `req-en-${i}`, 50_000 + i, 51_000 + i);
      db.writer
        .prepare(
          `INSERT INTO permissions (
             id, thread_id, turn_id, engine_generation, acp_request_id, tool_name,
             tool_kind, input_summary, privileged, status, created_at, resolved_at
           ) VALUES (?, ?, ?, 1, ?, 'bash', 'execute', 'cmd', 0, 'approved', ?, ?)`,
        )
        .run(`perm-new-${i}`, coordId, turnId, `req-pn-${i}`, 50_000 + i, 51_000 + i);
    }
    db.writer
      .prepare(
        `INSERT INTO elicitations (
           id, thread_id, turn_id, engine_generation, acp_request_id, tool_call_id,
           source_kind, delivery, trust_level, subscription_id, message, requested_schema_json,
           has_secret_field, has_freeform_field, auto_resolution_at, status, delivery_status,
           response_action, response_content_json, created_at, resolved_at
         ) VALUES ('elicit-old-turn-8', ?, 'turn-c-8', 1, 'req-eo-8', NULL, 'ask_user_question', 'sync', 'trusted', NULL, 'Old Q?', '{"type":"object","properties":{}}', 0, 0, NULL, 'accepted', 'delivered', 'accept', '{"ans":"yes"}', 1000, 1005)`,
      )
      .run(coordId);
    db.writer
      .prepare(
        `INSERT INTO permissions (
           id, thread_id, turn_id, engine_generation, acp_request_id, tool_name,
           tool_kind, input_summary, privileged, status, created_at, resolved_at
         ) VALUES ('perm-old-turn-8', ?, 'turn-c-8', 1, 'req-po-8', 'bash', 'execute', 'old cmd', 0, 'approved', 1000, 1005)`,
      )
      .run(coordId);

    // 2. Create an active Arena worker with >80 items in its latest turn where a check tool_call
    //    is at ordinal 1 (outside 80-item window), plus an older turn referenced by a verification_run
    //    and review_verdict.
    const arenaWorkerId = (
      await queue.enqueueClientCommand("cmd-arena-w", {
        type: "CreateThread",
        projectId: projId,
        role: "worker",
        title: "Arena Candidate 1",
      })
    ).events.find((e) => e.eventType === "ThreadCreated")?.aggregateId;
    if (!arenaWorkerId) throw new Error("Expected arena worker");
    db.writer
      .prepare(
        `INSERT INTO arenas (
           id, project_id, repo_id, title, prompt, base_commit, context_version,
           source_thread_id, source_seq, engines_json, worker_thread_ids_json,
           status, winner_thread_id, created_at, updated_at
         ) VALUES ('arena-active-1', ?, ?, 'Compare 1', 'Implement X', 'abc123', 1, ?, 1, '["claude"]', ?, 'ready', NULL, 1000, 2000)`,
      )
      .run(projId, repoId, coordId, JSON.stringify([arenaWorkerId]));

    // Older turn on arena worker referenced by verification_run
    seedTurnAndMessage(db, {
      threadId: arenaWorkerId,
      turnId: "turn-aw-old",
      msgId: "msg-aw-old",
      ordinal: 0,
      startedAt: 1000,
    });
    // Latest turn on arena worker with check tool call at ordinal 1 followed by 90 messages
    seedTurnAndMessage(db, {
      threadId: arenaWorkerId,
      turnId: "turn-aw-latest",
      msgId: "msg-aw-latest-start",
      ordinal: 2,
      startedAt: 5000,
    });
    db.writer
      .prepare(
        `INSERT INTO tool_calls (
           id, thread_id, turn_id, acp_tool_call_id, tool_name, tool_kind,
           status, input_summary, output_summary, output_blob_sha256, ordinal, created_at
         ) VALUES ('tc-aw-check', ?, 'turn-aw-latest', 'acp-aw-check', 'bash', 'execute', 'completed', 'pnpm test', 'ok', NULL, 1, 5001)`,
      )
      .run(arenaWorkerId);
    for (let i = 3; i < 95; i += 1) {
      db.writer
        .prepare(
          `INSERT INTO messages (id, thread_id, turn_id, role, status, text, ordinal, created_at)
           VALUES (?, ?, 'turn-aw-latest', 'assistant', 'complete', ?, ?, ?)`,
        )
        .run(`msg-aw-${i}`, arenaWorkerId, `step-${i}`, i, 5000 + i);
    }
    db.writer
      .prepare(
        `INSERT INTO verification_runs (
           id, project_id, repo_id, thread_id, turn_id, checkpoint_ref, base_sha, head_tree_hash,
           merged_tree_hash, spec_hash, requested_scope, adoptable, status, started_at, ended_at
         ) VALUES ('vrun-aw-1', ?, ?, ?, 'turn-aw-old', 'refs/anyprojects/cp/1', 'base1', 'head1', 'merged1', 'spec1', 'full_adoptable', 1, 'passed', 2000, 2100)`,
      )
      .run(projId, repoId, arenaWorkerId);
    db.writer
      .prepare(
        `INSERT INTO review_verdicts (
           id, project_id, repo_id, reviewer_thread_id, target_thread_id, target_tree_hash,
           verdict, independence, reviewer_family, summary, findings_json, created_at
         ) VALUES ('verdict-aw-1', ?, ?, ?, ?, 'head1', 'approve', 'independent', 'openai', 'LGTM', '[]', 2200)`,
      )
      .run(projId, repoId, coordId, arenaWorkerId);

    const snap = db.readWorkspaceSnapshot(projId).state;

    // Error 3: olderUserMessageIds includes msg-user-delivered even though it is outside the 80-item window
    expect(snap.items["msg-user-delivered"]).toBeUndefined();
    expect(snap.timelinePagination?.[coordId]?.olderUserMessageIds).toContain("msg-user-delivered");
    expect(snap.timelinePagination?.[coordId]?.hasMoreUserMessages).toBeUndefined();

    // Warning 2: turn-c-8 settled elicitation/permission were capped out of snapshot,
    // and are returned when paginating beforeOrdinal: 20
    expect(snap.elicitations?.["elicit-old-turn-8"]).toBeUndefined();
    expect(snap.permissions["perm-old-turn-8"]).toBeUndefined();

    // Warning 4: active Arena worker retains verification_runs, review_verdicts, older/latest turns,
    // and out-of-window latest-turn check tool_call
    expect(snap.verificationRuns?.["vrun-aw-1"]).toBeDefined();
    expect(snap.reviewVerdicts?.["verdict-aw-1"]).toBeDefined();
    expect(snap.turns["turn-aw-old"]).toBeDefined();
    expect(snap.turns["turn-aw-latest"]).toBeDefined();
    expect(snap.items["tc-aw-check"]).toMatchObject({
      kind: "toolCall",
      toolName: "bash",
      inputSummary: "pnpm test",
    });

    // Warning 1 & 2 over WS: requestTimelinePage returns elicitations & permissions AND never advances client.sentOff
    gateway.registerLiveMessage("msg-stream-older", projId, coordId, "turn-c-5");
    gateway.appendStreamDelta("msg-stream-older", projId, coordId, "hello");
    const { port } = await gateway.start();
    const client = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_test_review_fixes_01" },
    });
    cleanups.push(() => client.close());

    client.send({ t: "subscribe", projectId: projId, liveThreads: [coordId] });
    await client.waitFor((f) => f.t === "snapshot");

    // Append new stream text AFTER snapshot without flushing yet, then request a historical page
    // that includes msg-stream-older. Because handleRequestTimelinePage must NOT advance sentOff,
    // the subsequent stream flush must still deliver " world" starting at off=5!
    gateway.appendStreamDelta("msg-stream-older", projId, coordId, " world");
    client.send({
      t: "requestTimelinePage",
      requestId: "req-page-elicit",
      threadId: coordId,
      beforeOrdinal: 20,
      limit: 20,
    });
    const pageFrame = await client.waitFor(
      (f) => f.t === "timelinePage" && f.requestId === "req-page-elicit",
    );
    if (pageFrame.t !== "timelinePage") throw new Error("Expected timelinePage");
    expect(pageFrame.elicitations?.["elicit-old-turn-8"]).toMatchObject({
      id: "elicit-old-turn-8",
      status: "accepted",
    });
    expect(pageFrame.permissions?.["perm-old-turn-8"]).toMatchObject({
      id: "perm-old-turn-8",
      status: "approved",
    });

    gateway.flushAllStreams(true);
    const streamFrame = await client.waitFor(
      (f) => f.t === "stream" && f.mid === "msg-stream-older",
    );
    if (streamFrame.t !== "stream") throw new Error("Expected stream frame");
    expect(streamFrame.off).toBe(5);
    expect(streamFrame.text).toBe(" world");

    // threadHistory also returns elicitations & permissions for hydrated turns on omitted-history archived workers
    const archivedWorkerId = (
      await queue.enqueueClientCommand("cmd-arch-worker", {
        type: "CreateThread",
        projectId: projId,
        role: "worker",
        title: "Archived Worker History",
      })
    ).events.find((e) => e.eventType === "ThreadCreated")?.aggregateId;
    if (!archivedWorkerId) throw new Error("Expected archived worker");
    seedTurnAndMessage(db, {
      threadId: archivedWorkerId,
      turnId: "turn-arch-w1",
      msgId: "msg-arch-w1",
      ordinal: 0,
    });
    db.writer
      .prepare(
        `INSERT INTO elicitations (
           id, thread_id, turn_id, engine_generation, acp_request_id, tool_call_id,
           source_kind, delivery, trust_level, subscription_id, message, requested_schema_json,
           has_secret_field, has_freeform_field, auto_resolution_at, status, delivery_status,
           response_action, response_content_json, created_at, resolved_at
         ) VALUES ('elicit-arch-w1', ?, 'turn-arch-w1', 1, 'req-eaw-1', NULL, 'ask_user_question', 'sync', 'trusted', NULL, 'Worker Q?', '{"type":"object","properties":{}}', 0, 0, NULL, 'accepted', 'delivered', 'accept', '{"ok":true}', 1000, 1005)`,
      )
      .run(archivedWorkerId);
    db.writer
      .prepare(
        `INSERT INTO permissions (
           id, thread_id, turn_id, engine_generation, acp_request_id, tool_name,
           tool_kind, input_summary, privileged, status, created_at, resolved_at
         ) VALUES ('perm-arch-w1', ?, 'turn-arch-w1', 1, 'req-paw-1', 'bash', 'execute', 'pnpm lint', 0, 'approved', 1000, 1005)`,
      )
      .run(archivedWorkerId);
    db.writer.prepare(`UPDATE threads SET status = 'archived' WHERE id = ?`).run(archivedWorkerId);

    const directHistory = db.readThreadHistory(archivedWorkerId);
    expect(directHistory?.elicitations["elicit-arch-w1"]).toMatchObject({
      id: "elicit-arch-w1",
      status: "accepted",
    });
    expect(directHistory?.permissions["perm-arch-w1"]).toMatchObject({
      id: "perm-arch-w1",
      status: "approved",
    });

    client.send({
      t: "requestThreadHistory",
      requestId: "req-arch-hist-1",
      threadId: archivedWorkerId,
    });
    const histFrame = await client.waitFor(
      (f) => f.t === "threadHistory" && f.requestId === "req-arch-hist-1",
    );
    if (histFrame.t !== "threadHistory") throw new Error("Expected threadHistory");
    expect(histFrame.elicitations?.["elicit-arch-w1"]).toMatchObject({
      id: "elicit-arch-w1",
      status: "accepted",
    });
    expect(histFrame.permissions?.["perm-arch-w1"]).toMatchObject({
      id: "perm-arch-w1",
      status: "approved",
    });

    // Critical #1 regression: unsubscribed client MUST NOT receive threadHistory or extra fields
    const unsubClient = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_test_review_fixes_01" },
    });
    cleanups.push(() => unsubClient.close());
    unsubClient.send({
      t: "requestThreadHistory",
      requestId: "req-unsub-hist",
      threadId: archivedWorkerId,
    });
    const unsubFrame = await unsubClient.waitFor(
      (f) => f.t === "threadHistory" && f.requestId === "req-unsub-hist",
    );
    if (unsubFrame.t !== "threadHistory") throw new Error("Expected threadHistory");
    expect(unsubFrame).toEqual({
      t: "threadHistory",
      requestId: "req-unsub-hist",
      threadId: archivedWorkerId,
      timeline: [],
      items: {},
    });
    expect("turns" in unsubFrame).toBe(false);
    expect("elicitations" in unsubFrame).toBe(false);
    expect("permissions" in unsubFrame).toBe(false);

    // @global subscribed client MUST NOT receive threadHistory or extra fields
    unsubClient.send({ t: "subscribe", projectId: "@global", liveThreads: [] });
    await unsubClient.waitFor((f) => f.t === "snapshot");
    unsubClient.send({
      t: "requestThreadHistory",
      requestId: "req-global-hist",
      threadId: archivedWorkerId,
    });
    const globalHistFrame = await unsubClient.waitFor(
      (f) => f.t === "threadHistory" && f.requestId === "req-global-hist",
    );
    if (globalHistFrame.t !== "threadHistory") throw new Error("Expected threadHistory");
    expect(globalHistFrame).toEqual({
      t: "threadHistory",
      requestId: "req-global-hist",
      threadId: archivedWorkerId,
      timeline: [],
      items: {},
    });

    // Cross-project subscribed client MUST NOT receive threadHistory or extra fields
    const dirOther = mkdtempSync(join(tmpdir(), "ap-bounded-other-proj-"));
    dirs.push(dirOther);
    await queue.enqueueClientCommand("cmd-create-proj-other", {
      type: "CreateProject",
      name: "Other Project",
      rootPath: dirOther,
    });
    const otherProjId = Object.values(queue.getState().projects).find(
      (p) => p.name === "Other Project",
    )?.id;
    if (!otherProjId) throw new Error("Expected other project");
    unsubClient.send({ t: "subscribe", projectId: otherProjId, liveThreads: [] });
    await unsubClient.waitFor((f) => f.t === "snapshot");
    unsubClient.send({
      t: "requestThreadHistory",
      requestId: "req-cross-proj-hist",
      threadId: archivedWorkerId,
    });
    const crossHistFrame = await unsubClient.waitFor(
      (f) => f.t === "threadHistory" && f.requestId === "req-cross-proj-hist",
    );
    if (crossHistFrame.t !== "threadHistory") throw new Error("Expected threadHistory");
    expect(crossHistFrame).toEqual({
      t: "threadHistory",
      requestId: "req-cross-proj-hist",
      threadId: archivedWorkerId,
      timeline: [],
      items: {},
    });
  });

  it("uses expression/partial indexes for latest turn and older user message hints on both fresh and migrated v24 databases", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-bounded-indexes-"));
    dirs.push(dir);
    const dbPath = join(dir, "main.db");
    const db = new MainDb(dbPath);
    const sink = new EventSink(db);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });

    await queue.enqueueClientCommand("cmd-idx-proj", {
      type: "CreateProject",
      name: "Index Query Plan Project",
      rootPath: dir,
    });
    const projId = Object.keys(queue.getState().projects)[0];
    if (!projId) throw new Error("Expected project");
    const coordId = Object.values(queue.getState().threads).find(
      (t) => t.role === "coordinator",
    )?.id;
    if (!coordId) throw new Error("Expected coordinator");

    // Seed 1 user message at ordinal 0 followed by 200 assistant/thought messages & turns
    // including two turns with identical (ordinal, started_at) to verify rowid DESC tie-breaking.
    seedTurnAndMessage(db, {
      threadId: coordId,
      turnId: "turn-idx-0",
      msgId: "msg-only-user",
      ordinal: 0,
      role: "user",
      text: "only user prompt",
      startedAt: 1000,
    });
    for (let i = 1; i <= 200; i += 1) {
      seedTurnAndMessage(db, {
        threadId: coordId,
        turnId: `turn-idx-${i}`,
        msgId: `msg-asst-${i}`,
        ordinal: i,
        role: i % 2 === 0 ? "assistant" : "thought",
        text: `autonomous step ${i}`,
        startedAt: 1000 + i,
      });
    }
    // Insert two tied latest turns with same ordinal (201) and started_at (5000)
    db.writer
      .prepare(
        `INSERT INTO turns (
           id, thread_id, engine_session_id, trigger_kind, trust_level, status,
           preamble_blob_sha256, start_checkpoint_ref, end_checkpoint_ref,
           error_kind, error_detail, ordinal, started_at, ended_at
         ) VALUES ('turn-tie-first', ?, NULL, 'user', 'trusted', 'completed', NULL, NULL, NULL, NULL, NULL, 201, 5000, 5001)`,
      )
      .run(coordId);
    db.writer
      .prepare(
        `INSERT INTO turns (
           id, thread_id, engine_session_id, trigger_kind, trust_level, status,
           preamble_blob_sha256, start_checkpoint_ref, end_checkpoint_ref,
           error_kind, error_detail, ordinal, started_at, ended_at
         ) VALUES ('turn-tie-second', ?, NULL, 'user', 'trusted', 'completed', NULL, NULL, NULL, NULL, NULL, 201, 5000, 5002)`,
      )
      .run(coordId);

    // Seed an archived worker whose history is omitted on excludeArchivedHistory: true
    const archivedWorkerId = (
      await queue.enqueueClientCommand("cmd-idx-arch-worker", {
        type: "CreateThread",
        projectId: projId,
        role: "worker",
        title: "Plain Archived Worker",
      })
    ).events.find((e) => e.eventType === "ThreadCreated")?.aggregateId;
    if (!archivedWorkerId) throw new Error("Expected archived worker");
    seedTurnAndMessage(db, {
      threadId: archivedWorkerId,
      turnId: "turn-plain-arch-older",
      msgId: "msg-plain-arch-older",
      ordinal: 0,
      startedAt: 1000,
    });
    seedTurnAndMessage(db, {
      threadId: archivedWorkerId,
      turnId: "turn-plain-arch",
      msgId: "msg-plain-arch",
      ordinal: 1,
      turnStatus: "failed",
      startedAt: 2000,
    });
    db.writer.prepare(`UPDATE threads SET status = 'archived' WHERE id = ?`).run(archivedWorkerId);

    const assertQueryPlans = (targetDb: MainDb) => {
      const latestTurnPlan = (
        targetDb.reader
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT * FROM turns
             WHERE thread_id = ?
             ORDER BY COALESCE(ordinal, -1) DESC, started_at DESC, rowid DESC
             LIMIT 1`,
          )
          .all(coordId) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(" | ");
      expect(latestTurnPlan).toContain("USING INDEX idx_turns_thread_latest");
      expect(latestTurnPlan).not.toContain("TEMP B-TREE");

      const olderUserPlan = (
        targetDb.reader
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT id FROM messages
             WHERE thread_id = ? AND role = 'user' AND ordinal < ?
             ORDER BY ordinal DESC
             LIMIT 21`,
          )
          .all(coordId, 121) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(" | ");
      expect(olderUserPlan).toContain("USING COVERING INDEX idx_messages_user_thread_ord");
      expect(olderUserPlan).not.toContain("TEMP B-TREE");
    };

    // 1. Fresh DB query plans & snapshot behavior
    assertQueryPlans(db);
    const compactSnap = db.readWorkspaceSnapshot(projId, undefined, undefined, {
      excludeArchivedHistory: true,
    }).state;
    // Tie-breaker picks the higher rowid ('turn-tie-second')
    expect(compactSnap.turns["turn-tie-second"]).toBeDefined();
    // Omitted archived worker retains its latest turn (e.g. failed/interrupted status) via index seek,
    // while its timeline/items and older turns stay omitted.
    expect(compactSnap.omittedHistoryThreadIds).toContain(archivedWorkerId);
    expect(compactSnap.timeline[archivedWorkerId]).toEqual([]);
    expect(compactSnap.items["msg-plain-arch"]).toBeUndefined();
    expect(compactSnap.turns["turn-plain-arch"]).toMatchObject({
      id: "turn-plain-arch",
      status: "failed",
    });
    expect(compactSnap.turns["turn-plain-arch-older"]).toBeUndefined();
    // Single older user message is found via covering partial index without hasMoreUserMessages
    expect(compactSnap.timelinePagination?.[coordId]?.olderUserMessageIds).toEqual([
      "msg-only-user",
    ]);
    expect(compactSnap.timelinePagination?.[coordId]?.hasMoreUserMessages).toBeUndefined();

    // 2. Existing v24 DB migration: drop both new indexes, reopen MainDb, verify idempotent creation & query plans
    db.writer.exec(`
      DROP INDEX IF EXISTS idx_turns_thread_latest;
      DROP INDEX IF EXISTS idx_messages_user_thread_ord;
    `);
    db.close();

    const reopened = new MainDb(dbPath);
    cleanups.push(() => reopened.close());
    assertQueryPlans(reopened);
    const snapAfterReopen = reopened.readWorkspaceSnapshot(projId).state;
    expect(snapAfterReopen.turns["turn-tie-second"]).toBeDefined();
    expect(snapAfterReopen.timelinePagination?.[coordId]?.olderUserMessageIds).toEqual([
      "msg-only-user",
    ]);
  });
});
