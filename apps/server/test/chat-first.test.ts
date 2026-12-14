import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  type ClientCommandPayload,
  chatTitle,
  type DomainEvent,
  isCommandAllowedForRemoteScope,
} from "@anyprojects/contracts";
import { getToolsForRole } from "@anyprojects/mcp-bridge";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink, MainDb } from "../src/db/index.js";
import { THREAD_COLUMNS_SQL } from "../src/db/schema.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import {
  applyEventToState,
  createEmptyOrchestratorState,
} from "../src/orchestrator/state-machine.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { ReminderScheduler } from "../src/runtime/reminder-scheduler.js";
import { ensureWorkspace } from "../src/runtime/session-manager.js";

const dirs: string[] = [];
const dbs: MainDb[] = [];
function open(path?: string, now = () => Date.now()) {
  const dir = path ?? mkdtempSync(join(tmpdir(), "anyp-chat-"));
  if (!path) dirs.push(dir);
  const db = new MainDb(join(dir, "main.db"));
  dbs.push(db);
  const queue = new CommandQueue({ mainDb: db, eventSink: new EventSink(db), now });
  const send = (payload: ClientCommandPayload, id: string = randomUUID()) =>
    queue.enqueueClientCommand(id, payload);
  const cancel = (projectId: string, threadId = "chat") =>
    send({ type: "CancelTurn", projectId, threadId });
  return { db, dir, queue, send, cancel };
}
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const begin = {
  type: "StartChat",
  threadId: "chat",
  turnId: "turn",
  userMessageId: "msg",
  text: "  日報の  下書き  \n2行目",
  engine: "codex",
} as const;
const create = {
  type: "CreateProject",
  projectId: "a",
  primaryThreadId: "main",
  name: "A",
} as const;
const move = {
  type: "MoveChat",
  threadId: "chat",
  projectId: CHAT_SCOPE,
  destination: { kind: "project", projectId: "a" },
} as const;
const promote = {
  ...move,
  destination: { kind: "new", projectId: "a", primaryThreadId: "main", name: "A" },
} as const;
const release = { ...move, projectId: "a", destination: { kind: "unfiled" } } as const;

describe("所属が任意のチャット", () => {
  it("初回送信を一度だけ確定し、Project や Worker を必要としない", async () => {
    const { db, send, queue } = open();
    await expect(send({ ...begin, text: "  " })).rejects.toThrow();
    await expect(send({ ...begin, threadId: "../x" })).rejects.toThrow();
    await expect(send({ ...create, projectId: CHAT_SCOPE })).rejects.toThrow();
    expect(queue.getState().threads).toEqual({});
    const first = await send(begin, "first");
    expect(first.state.projects).toEqual({});
    expect(first.state.threads.chat).toMatchObject({
      role: "chat",
      projectId: CHAT_SCOPE,
      repoId: null,
      title: "日報の 下書き",
    });
    expect(db.writer.prepare("SELECT project_id FROM threads").get()).toEqual({ project_id: null });
    expect(first.outboxEffects).toHaveLength(1);
    expect(first.outboxEffects[0]?.idempotencyClass).toBe("at-most-once");
    expect((await send(begin, "first")).duplicate).toBe(true);
    await expect(send({ ...begin, threadId: "second" })).rejects.toThrow();
    expect(db.listMessagesForThread("chat")).toHaveLength(1);
    expect(db.readWorkspaceSnapshot(CHAT_SCOPE).state.threads.chat?.title).toBe("日報の 下書き");
    expect(db.readWorkspaceSnapshot("a").state.threads).toEqual({});
    expect(Array.from(chatTitle("🧑".repeat(60)))).toHaveLength(56);
    expect(isCommandAllowedForRemoteScope("StartChat", "supervisor")).toBe(false);
    expect(isCommandAllowedForRemoteScope("MoveChat", "supervisor")).toBe(false);
    expect(
      getToolsForRole("chat")
        .map((t) => t.name)
        .sort(),
    ).toEqual(["git_summary", "list_workers", "read_shared_context"]);
  });

  it("未所属のみでもクールダウン後の試行と復帰でエンジンの状態を更新する", async () => {
    let time = 1000;
    const now = () => time;
    const { send, queue, cancel } = open(undefined, now);
    const scheduler = new ReminderScheduler({ commandQueue: queue, now });
    await send(begin);
    await cancel(CHAT_SCOPE);
    const failure = await queue.enqueue({
      source: "runtime",
      command: {
        type: "RecordQuotaFailure",
        projectId: CHAT_SCOPE,
        threadId: "chat",
        engine: "codex",
        errorDetail: "test quota",
        suggestionId: "suggest",
        cooldownMs: 1000,
      },
    });
    expect(failure.state.failoverSuggestions).toEqual({});
    expect(failure.state.engineCircuits.codex?.state).toBe("open");
    time += 1001;
    await scheduler.evaluateDueReminders();
    scheduler.close();
    expect(queue.getState().engineCircuits.codex?.state).toBe("half_open");
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "ResetCircuitBreaker",
        projectId: CHAT_SCOPE,
        engine: "codex",
        state: "closed",
        expectedOpenedAt: 1000,
        expectedConsecutiveQuotaErrors: 1,
      },
    });
    expect(queue.getState().engineCircuits.codex).toMatchObject({
      state: "closed",
      consecutiveQuotaErrors: 0,
    });
  });

  it("新規作成・既存への移動・取り外し・再起動で同じ履歴とファイルを開く", async () => {
    const { db, send, dir, queue, cancel } = open();
    const { state } = await send(begin);
    const chat = state.threads.chat;
    if (!chat) throw new Error("missing chat");
    const cwd = await ensureWorkspace(dir, chat);
    writeFileSync(join(cwd, "note.txt"), "keep");
    await expect(send(promote)).rejects.toMatchObject({ code: "THREAD_BUSY" });
    await expect(cancel("a")).rejects.toThrow();
    await cancel(CHAT_SCOPE);
    await expect(
      send({ ...promote, destination: { ...promote.destination, name: " " } }),
    ).rejects.toThrow();
    await expect(
      send({ ...move, destination: { kind: "project", projectId: "missing" } }),
    ).rejects.toThrow();
    expect(queue.getState().projects).toEqual({});
    await send(promote, "move");
    expect((await send(promote, "move")).duplicate).toBe(true);
    expect(db.readWorkspaceSnapshot(CHAT_SCOPE).state.threads).toEqual({});
    expect(db.readWorkspaceSnapshot("a").state.items.msg).toBeDefined();
    expect(queue.getState().threads.main?.role).toBe("coordinator");
    expect(queue.getState().threads.chat?.chatContextStart).toBe(0);
    await expect(send({ ...release, threadId: "main" })).rejects.toThrow();
    await expect(send(move)).rejects.toThrow();
    await expect(send({ ...release, expectedRevision: -1 })).rejects.toThrow();
    await send({
      ...begin,
      projectId: "a",
      threadId: "another",
      userMessageId: "another-message",
      turnId: "t2",
    });
    await send({
      type: "SendPrompt",
      projectId: "a",
      threadId: "chat",
      userMessageId: "a-msg",
      text: "secret A",
    });
    await cancel("a");
    await send(release);
    expect(queue.getState().threads.chat?.chatContextStart).toBeGreaterThan(1);
    expect(db.readWorkspaceSnapshot("a").state.items.msg).toBeUndefined();
    expect(db.readWorkspaceSnapshot("a").state.threads.another?.role).toBe("chat");
    await send({ ...create, projectId: "b", primaryThreadId: "mainB" });
    await send({ ...move, destination: { kind: "project", projectId: "b" } });
    db.close();
    const reopened = open(dir);
    const moved = reopened.queue.getState().threads.chat;
    if (!moved) throw new Error("missing moved chat");
    expect(moved).toMatchObject({
      projectId: "b",
      chatContextStart: queue.getState().threads.chat?.chatContextStart,
      repoId: null,
    });
    const replayed = new EventSink(reopened.db)
      .readUpcastedEvents(null)
      .reduce(
        (state, event) => applyEventToState(state, event as DomainEvent),
        createEmptyOrchestratorState(),
      );
    expect(replayed.threads.chat).toMatchObject({
      projectId: "b",
      role: "chat",
      chatContextStart: moved.chatContextStart,
    });
    expect(replayed.messages.msg?.threadId).toBe("chat");
    expect(replayed.messages["a-msg"]?.threadId).toBe("chat");
    expect(reopened.db.readAllThreadSummaries().chat?.projectId).toBe("b");
    expect(reopened.db.listMessagesForThread("chat").map((m) => m.id)).toEqual(["msg", "a-msg"]);
    expect(readFileSync(join(await ensureWorkspace(dir, moved), "note.txt"), "utf8")).toBe("keep");
    expect(reopened.db.writer.pragma("foreign_key_check")).toEqual([]);
  });

  it("所属中は参照だけを許可し、Worker の実行中は移動を拒否し、移動後は元の権限を拒否する", async () => {
    const { db, dir, queue, send, cancel } = open();
    await send(create);
    await send({ ...begin, projectId: "a" });
    const mcp = new UdsMcpServer({
      sockPath: join(dir, "mcp.sock"),
      mainDb: db,
      commandQueue: queue,
      gitWorktree: new GitWorktreeService(),
    });
    const { token } = mcp.issueCapabilityToken({
      projectId: "a",
      threadId: "chat",
      turnId: "turn",
      role: "chat",
      trustLevel: "trusted",
    });
    const call = (name: string) =>
      mcp.handleRequest({
        token,
        id: 1,
        method: "tools/call",
        params: { name, arguments: { docName: "goal" } },
      });
    expect((await call("read_shared_context")).result).toMatchObject({
      structuredContent: { docName: "goal", sections: [] },
    });
    expect((await call("spawn_worker")).error?.message).toMatch(/not allowed/);
    expect((await call("append_shared_context")).error?.message).toMatch(/not allowed/);
    await cancel("a");
    await expect(
      send({ type: "ForkThread", projectId: "a", sourceThreadId: "chat" }),
    ).rejects.toThrow();
    await expect(
      send({ type: "CreateThread", projectId: "a", role: "coordinator", title: "extra" }),
    ).rejects.toThrow();
    await send({ type: "CreateThread", projectId: "a", threadId: "w", title: "work" });
    await send({
      type: "SendPrompt",
      projectId: "a",
      threadId: "w",
      userMessageId: "worker-msg",
      text: "work",
    });
    await expect(send(release)).rejects.toMatchObject({ code: "THREAD_BUSY" });
    await cancel("a", "w");
    await send({ ...create, projectId: "b", primaryThreadId: "new-main" });
    await send({ ...move, projectId: "a", destination: { kind: "project", projectId: "b" } });
    expect((await call("read_shared_context")).error?.message).toMatch(/Unauthorized/);
    expect(queue.getState().threads.chat?.chatContextStart).toBeGreaterThan(0);
    await expect(
      send({
        type: "SendPrompt",
        projectId: "a",
        threadId: "chat",
        text: "old",
        userMessageId: "old",
      }),
    ).rejects.toThrow();
  });

  it("旧メインの履歴と ID を残し、管理用の Coordinator を一度だけ分離する", async () => {
    const { db, send, dir, cancel, queue } = open();
    await send(create);
    await send({ ...create, projectId: "empty", primaryThreadId: "unused" });
    await send({
      type: "SendPrompt",
      projectId: "a",
      threadId: "main",
      userMessageId: "u",
      text: "初めての会話",
    });
    await cancel("a", "main");
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        projectId: "a",
        threadId: "main",
        triggerKind: "inbox",
        turnId: "autonomous",
        userMessageId: "auto-msg",
        text: "autonomous",
      },
    });
    await cancel("a", "main");
    expect(db.readAutonomousStateMap("a").turnsByProject.a).toBe(1);
    const fork = await send({ type: "ForkThread", projectId: "a", sourceThreadId: "main" });
    const forkedId = Object.values(fork.state.threads).find((t) => t.origin === "fork")?.id;
    if (!forkedId) throw new Error("missing fork");
    const btw = await send({
      type: "BtwRequested",
      projectId: "a",
      coordinatorThreadId: "main",
      text: "side work",
    });
    const child = Object.values(btw.state.threads).find((t) => t.origin === "btw");
    if (!child) throw new Error("missing side thread");
    await cancel("a", child.id);
    db.writer
      .prepare(`INSERT INTO pending_worker_launches
      (worker_thread_id, project_id, task_id, prompt, reason, btw_meta_json, created_at)
      VALUES (?, 'a', 'task', 'pending', 'queued', ?, 123)`)
      .run(child.id, JSON.stringify({ coordinatorThreadId: "main", mentions: [] }));
    db.writer
      .prepare(
        "UPDATE threads SET latest_checkpoint_summary='old summary',finish_next_steps='old steps' WHERE id='main'",
      )
      .run();
    const old = THREAD_COLUMNS_SQL.replace(
      "project_id TEXT REFERENCES",
      "project_id TEXT NOT NULL REFERENCES",
    )
      .replace("  chat_context_start INTEGER NOT NULL DEFAULT 0,", "")
      .replace(", 'chat'", "")
      .split(",\n  CHECK (role")[0];
    db.writer.pragma("foreign_keys = OFF");
    db.writer.exec(`CREATE TABLE legacy (${old})`);
    const columns = (db.writer.pragma("table_info(legacy)") as { name: string }[])
      .map((c) => c.name)
      .join(",");
    db.writer.exec(
      `INSERT INTO legacy SELECT ${columns} FROM threads; DROP TABLE threads; ALTER TABLE legacy RENAME TO threads`,
    );
    db.close();
    const migrated = open(dir);
    const threads = migrated.queue.getState().threads;
    expect(migrated.queue.getState().autonomousTurnsSinceUserByProject.a).toBe(1);
    expect(threads.main).toMatchObject({ title: "初めての会話", role: "chat", projectId: "a" });
    expect(threads.unused?.role).toBe("coordinator");
    const coordinator = Object.values(threads).find(
      (t) => t.projectId === "a" && t.role === "coordinator",
    );
    if (!coordinator) throw new Error("missing coordinator");
    expect(threads.main?.latestCheckpointSummary).toBeNull();
    expect(threads.main?.finishNextSteps).toBeNull();
    expect(threads[child.id]?.parentThreadId).toBe(coordinator.id);
    expect(JSON.parse(migrated.db.listPendingWorkerLaunches()[0]?.btwMetaJson ?? "{}")).toEqual({
      coordinatorThreadId: coordinator.id,
      mentions: [],
    });
    expect(Object.values(migrated.queue.getState().btwChips)[0]?.threadId).toBe(coordinator.id);
    expect(threads[forkedId]?.parentThreadId).toBe("main");
    const cutoff = threads[forkedId]?.forkFromSeq;
    if (!cutoff) throw new Error("missing fork cutoff");
    await migrated.send({
      type: "SendPrompt",
      projectId: "a",
      threadId: "main",
      text: "after migration",
      userMessageId: "late",
    });
    await migrated.cancel("a", "main");
    expect(migrated.db.readAutonomousStateMap("a").turnsByProject.a).toBe(1);
    expect(
      migrated.db.reconstructThreadHistoryUpToSeq("a", "main", cutoff).messages.map((m) => m.id),
    ).toEqual(["u", "auto-msg"]);
    expect(migrated.db.readWorkspaceSnapshot("a").state.items.u).toMatchObject({
      threadId: "main",
    });
    expect(
      Object.values(threads).filter((t) => t.projectId === "a" && t.role === "coordinator"),
    ).toHaveLength(1);
    await migrated.send({ ...release, threadId: "main" });
    migrated.db.close();
    const reopened = open(dir);
    expect(reopened.queue.getState().threads.main?.projectId).toBe(CHAT_SCOPE);
    expect(Object.values(reopened.queue.getState().threads)).toHaveLength(5);
    expect(reopened.db.writer.pragma("foreign_key_check")).toEqual([]);
  });
});
