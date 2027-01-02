import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveEngineCaps } from "@anyprojects/acp-adapters";
import {
  type ArenaGroup,
  CHAT_SCOPE,
  type ClientCommandPayload,
  chatHandoffPrompt,
  chatTitle,
  type DomainEvent,
  isClientFrameAllowedForAuthContext,
  isCommandAllowedForRemoteScope,
  type LibraryAction,
  LOCAL_AUTH_CONTEXT,
  type RemoteScope,
  type ServerFrame,
  sha256Hex,
  TRASH_RETENTION_MS,
} from "@anyprojects/contracts";
import { getToolsForRole } from "@anyprojects/mcp-bridge";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { AttachmentStore } from "../src/attachments.js";
import { EventSink, MainDb } from "../src/db/index.js";
import { Phase10MigrationError } from "../src/db/main-db/connection.js";
import { REQUIRED_SCHEMA_COUNT_SQL, THREAD_COLUMNS_SQL } from "../src/db/schema.js";
import {
  createIsolatedGitEnv,
  GitCheckpointService,
  GitWorktreeService,
} from "../src/git/index.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import {
  applyEventToState,
  createEmptyOrchestratorState,
  decide,
  OrchestratorError,
} from "../src/orchestrator/state-machine.js";
import { composeTurnPrompt } from "../src/prompt/composer.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { InboxScheduler, RESPOND_TO_USER_FIRST_DIRECTIVE } from "../src/runtime/inbox-scheduler.js";
import { ReminderScheduler } from "../src/runtime/reminder-scheduler.js";
import { evaluatePermissionPolicyDetailed } from "../src/runtime/session-manager/permission-policy.js";
import {
  composePromptForTurn,
  learningGuidance,
} from "../src/runtime/session-manager/turn-prompt.js";
import { removeManagedWorkspaces } from "../src/runtime/session-manager/workspace.js";
import { ensureWorkspace } from "../src/runtime/session-manager.js";
import {
  changedIntakeCards,
  groupDetails,
  groupProjection,
  scopedOps,
} from "../src/ws/gateway/subscriptions.js";
import { WsGateway } from "../src/ws/gateway.js";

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

it("図解解説は信頼済み Chat の当該ターンだけに注入し、予約・履歴の本文を保つ", async () => {
  const { db, queue, send, cancel } = open();
  const projectId = CHAT_SCOPE;
  const text = "図で教えて";
  await send({ ...begin, text, learnMode: true });
  const prompt = {
    type: "SendPrompt",
    projectId,
    threadId: "chat",
    text: "次の質問",
    userMessageId: "next",
    turnId: "t2",
  } as const;
  await send({ ...prompt, learnMode: true });
  const reservation = queue.getState().threads.chat?.queuedPrompt;
  expect(reservation?.learnMode).toBe(true);
  if (!reservation) throw new Error("予約がありません");
  await cancel(projectId);
  await send({ ...prompt, consumeQueuedPromptId: reservation.id, learnMode: false, text: "変更" });
  await cancel(projectId);
  await send({ ...prompt, turnId: "t3", userMessageId: "other", text: "通常" });
  await cancel(projectId);
  await send({ ...prompt, turnId: "agy", userMessageId: "cmd", learnMode: true, text: "/learn" });
  const state = queue.getState();
  const chat = state.threads.chat;
  if (!chat) throw new Error("Chat がありません");
  for (const [id, message] of [
    ["turn", text],
    ["t2", prompt.text],
    ["t3", "通常"],
    ["agy", "/learn"],
  ] as const) {
    const composed = await composePromptForTurn(
      {
        commandQueue: queue,
        mainDb: db,
        contractVersion: 2,
        contractReinjectInterval: 10,
      } as Parameters<typeof composePromptForTurn>[0],
      chat,
      {
        engine: id === "agy" ? "antigravity" : "codex",
        client: { getCancelSemantics: () => "unknown", getModelSwitchMode: () => "unknown" },
        contractVersionInjected: null,
      } as unknown as Parameters<typeof composePromptForTurn>[2],
      id,
      message,
      ".",
      null,
    );
    const guided = id === "turn" || id === "t2";
    expect(composed.body.includes("[Learning Mode]")).toBe(guided);
    if (id === "agy") expect(composed.promptBlocks?.[0]).toEqual({ type: "text", text: "/learn" });
    if (guided) expect(composed.body).toContain("present_html");
    expect(composed.body.endsWith(message)).toBe(true);
  }
  const replay = new EventSink(db)
    .readUpcastedEvents(null)
    .reduce(
      (prev, event) => applyEventToState(prev, event as DomainEvent),
      createEmptyOrchestratorState(),
    );
  expect(replay.messages.msg?.text).toBe(text);
  expect(replay.messages.next?.text).toBe(prompt.text);
  expect(replay.messages.other?.text).toBe("通常");
  for (const role of ["coordinator", "worker"] as const)
    expect(learningGuidance(role, state.turns.turn)).toBeNull();
  expect(learningGuidance("chat", { trustLevel: "untrusted", learnMode: true })).toBeNull();
  await send(create);
  await send({
    ...prompt,
    turnId: "t4",
    userMessageId: "coord",
    projectId: "a",
    threadId: "main",
    learnMode: true,
  });
  expect(queue.getState().turns.t4?.learnMode).toBeUndefined();
});

function organize(
  projectId: string,
  threadId: string | null,
  action: LibraryAction,
  expectedVersion = 0,
): ClientCommandPayload {
  return {
    type: "ManageLibraryItem",
    projectId,
    target: threadId ? { kind: "chat", threadId } : { kind: "project" },
    action,
    expectedVersion,
  };
}

it("正常完了後に Worker 枠が空くまで予約を保持し、解放時に一度だけ起動する", async () => {
  const { db, queue, send, cancel } = open();
  const scheduler = new InboxScheduler({ mainDb: db, commandQueue: queue });
  const projectId = "a";
  try {
    await send(create);
    const settings = { type: "UpdateProjectSettings", projectId, maxConcurrentWorkers: 2 } as const;
    await send(settings);
    for (const threadId of ["first", "second"]) {
      await send({
        type: "CreateThread",
        projectId,
        threadId,
        role: "worker",
        title: threadId,
        preferredEngine: "codex",
      });
      await send({
        type: "SendPrompt",
        projectId,
        threadId,
        turnId: threadId,
        userMessageId: randomUUID(),
        text: "初回",
      });
    }
    const ids = { projectId, threadId: "first", turnId: "first" };
    await send({
      type: "SendPrompt",
      ...ids,
      turnId: "next",
      userMessageId: randomUUID(),
      text: "次回",
    });
    await send({ ...settings, maxConcurrentWorkers: 1 });
    await queue.enqueue({
      source: "runtime",
      command: { type: "DispatchTurn", ...ids, engineSessionId: null },
    });
    await queue.enqueue({ source: "runtime", command: { type: "StartTurnStreaming", ...ids } });
    await queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...ids } });
    expect(queue.getState().threads.first?.queuedPrompt?.phase).toBe("ready");
    expect(queue.getActiveTurnForThread("first")).toBeUndefined();
    await cancel(projectId, "second");
    await vi.waitFor(() => expect(queue.getActiveTurnForThread("first")?.id).toBe("next"));
    expect(queue.getState().threads.first?.queuedPrompt).toBeNull();
    expect(Object.keys(queue.getState().turns)).toHaveLength(3);
  } finally {
    scheduler.close();
  }
});

describe.each(["worker", "chat", "coordinator"] as const)("%s の次回送信", (role) => {
  const projectId = role === "chat" ? CHAT_SCOPE : "a";
  const threadId = role === "coordinator" ? "main" : role;
  const prompt = {
    type: "SendPrompt",
    threadId,
    projectId,
    userMessageId: "next-message",
    turnId: "next",
    text: "次の質問",
  } as const;
  const start = async () => {
    const h = open();
    if (role === "chat") await h.send(begin);
    else {
      await h.send(create);
      if (role === "worker")
        await h.send({
          type: "CreateThread",
          threadId,
          projectId,
          role,
          title: "worker",
          preferredEngine: "codex",
        });
      await h.send({ ...prompt, turnId: "turn", userMessageId: "msg", text: "初回" });
    }
    const scheduler = new InboxScheduler({ mainDb: h.db, commandQueue: h.queue });
    const result =
      role === "coordinator"
        ? await scheduler.handleCoordinatorUserPrompt(randomUUID(), prompt)
        : await h.send(prompt);
    expect(result.events.map((e) => e.eventType)).toEqual(["ThreadNextPromptChanged"]);
    expect(result.outboxEffects).toHaveLength(0);
    expect(h.queue.getState().messages["next-message"]).toBeUndefined();
    expect(h.db.readWorkspaceSnapshot(projectId).state.threads[threadId]?.queuedPrompt?.text).toBe(
      prompt.text,
    );
    return { ...h, scheduler };
  };
  if (role === "coordinator") {
    it("自動送信の失敗で予約を保留し、待機中の Inbox を起床して今すぐ送信で割り込める", async () => {
      const { queue, db, scheduler } = await start();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const enqueue = queue.enqueue.bind(queue);
      const spy = vi.spyOn(queue, "enqueue").mockImplementation((input) => {
        if (input.command.type === "SendPrompt" && input.command.autoConsume)
          return Promise.reject(new OrchestratorError("INVALID_STATE", "送信不可"));
        return enqueue(input);
      });
      try {
        const ids = { projectId, threadId, turnId: "turn" };
        await enqueue({
          source: "runtime",
          command: {
            type: "EnqueueInboxItem",
            projectId,
            threadId,
            itemId: "wake",
            kind: "worker_question",
            refId: "worker",
            refRev: 1,
            wakes: true,
          },
        });
        await enqueue({
          source: "runtime",
          command: { type: "DispatchTurn", ...ids, engineSessionId: null },
        });
        await enqueue({ source: "runtime", command: { type: "StartTurnStreaming", ...ids } });
        await enqueue({ source: "runtime", command: { type: "CompleteTurn", ...ids } });
        await vi.waitFor(
          () => expect(queue.getActiveTurnForThread(threadId)?.triggerKind).toBe("inbox"),
          { timeout: 3000 },
        );
        const held = db.readOrchestratorState().threads[threadId]?.queuedPrompt;
        if (!held) throw new Error("予約が消えました");
        expect(held.phase).toBe("held");
        expect(warn).toHaveBeenCalledWith("予約プロンプトの自動送信に失敗しました", {
          threadId,
          reason: "INVALID_STATE",
        });
        const system = queue.getActiveTurnForThread(threadId);
        if (!system) throw new Error("自律ターンがありません");
        await expect(
          scheduler.handleCoordinatorUserPrompt("stale", {
            ...prompt,
            consumeQueuedPromptId: "old",
          }),
        ).rejects.toMatchObject({ code: "INVALID_STATE" });
        expect(queue.getActiveTurnForThread(threadId)?.id).toBe(system.id);
        await scheduler.handleCoordinatorUserPrompt("now", {
          ...prompt,
          text: "差し替え不可",
          consumeQueuedPromptId: held.id,
        });
        expect(queue.getState().turns[system.id]?.status).toBe("interrupted");
        expect(queue.getState().inboxItems.wake?.deliveredTurnId).toBe("next");
        expect(queue.getActiveTurnForThread(threadId)?.triggerKind).toBe("user");
        expect(scheduler.consumePriorityDirective("next")).toBe(RESPOND_TO_USER_FIRST_DIRECTIVE);
        expect(queue.getState().messages["next-message"]?.text).toBe(prompt.text);
        expect(queue.getState().threads[threadId]?.queuedPrompt).toBeNull();
      } finally {
        spy.mockRestore();
        warn.mockRestore();
        scheduler.close();
      }
    });
  }
  it("THREAD_BUSY のときは自動送信を保留にせず次の解放時に一度だけ送る", async () => {
    const { queue, scheduler } = await start();
    const enqueue = queue.enqueue.bind(queue);
    let busy = true;
    const spy = vi.spyOn(queue, "enqueue").mockImplementation((input) => {
      if (busy && input.command.type === "SendPrompt" && input.command.autoConsume) {
        busy = false;
        return Promise.reject(new OrchestratorError("THREAD_BUSY", "ロック待ち"));
      }
      return enqueue(input);
    });
    try {
      const ids = { projectId, threadId, turnId: "turn" };
      await enqueue({
        source: "runtime",
        command: { type: "DispatchTurn", ...ids, engineSessionId: null },
      });
      await enqueue({ source: "runtime", command: { type: "StartTurnStreaming", ...ids } });
      await enqueue({ source: "runtime", command: { type: "CompleteTurn", ...ids } });
      expect(busy).toBe(false);
      expect(queue.getState().threads[threadId]?.queuedPrompt?.phase).toBe("ready");
      await vi.waitFor(() => {
        scheduler.resumePendingInboxes();
        expect(queue.getActiveTurnForThread(threadId)?.id).toBe("next");
      });
      expect(queue.getState().threads[threadId]?.queuedPrompt).toBeNull();
    } finally {
      spy.mockRestore();
      scheduler.close();
    }
  });
  it("予約を保持したスレッドをアーカイブすると予約を消去する", async () => {
    const { cancel, send, queue, scheduler } = await start();
    try {
      await cancel(projectId, threadId);
      if (role === "coordinator") await send(organize(projectId, null, { kind: "archive" }));
      else if (role === "chat") await send(organize(projectId, threadId, { kind: "archive" }));
      else await send({ type: "ArchiveWorkers", projectId, threadIds: [threadId] });
      expect(queue.getState().threads[threadId]?.queuedPrompt).toBeNull();
    } finally {
      scheduler.close();
    }
  });
  it("1 件だけを受け付け、正常完了時に一度だけ起動する", async () => {
    const { queue, db, send, scheduler } = await start();
    try {
      await expect(send({ ...prompt, text: "上書き" })).rejects.toMatchObject({
        code: "ALREADY_EXISTS",
      });
      if (role === "coordinator") {
        for (const trustLevel of ["trusted", "untrusted"] as const)
          await queue.enqueue({
            source: "runtime",
            command: {
              type: "EnqueueInboxItem",
              projectId,
              threadId,
              itemId: trustLevel,
              kind: "worker_finished",
              refId: trustLevel,
              refRev: 1,
              wakes: false,
              trustLevel,
            },
          });
      }
      const ids = { projectId, threadId, turnId: "turn" };
      await queue.enqueue({
        source: "runtime",
        command: { type: "DispatchTurn", ...ids, engineSessionId: null },
      });
      await queue.enqueue({ source: "runtime", command: { type: "StartTurnStreaming", ...ids } });
      await queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...ids } });
      await vi.waitFor(() => expect(queue.getActiveTurnForThread(threadId)?.id).toBe("next"));
      expect(db.readOrchestratorState().threads[threadId]?.queuedPrompt).toBeNull();
      expect(Object.keys(queue.getState().turns)).toHaveLength(2);
      if (role === "coordinator") {
        expect(queue.getState().inboxItems.trusted?.deliveredTurnId).toBe("next");
        expect(queue.getState().inboxItems.untrusted?.deliveredTurnId).toBeNull();
      }
    } finally {
      scheduler.close();
    }
  });
  it.each(["CancelTurn", "FailTurn", "InterruptTurn"] as const)(
    "%s 後は再起動をまたいで保持し、手動で取消・送信できる",
    async (type) => {
      const { queue, dir, db, scheduler } = await start();
      const ids = { projectId, threadId, turnId: "turn" };
      await queue.enqueue({
        source: "runtime",
        command: { type: "DispatchTurn", ...ids, engineSessionId: null },
      });
      await queue.enqueue({
        source: "runtime",
        command:
          type === "FailTurn"
            ? { type, ...ids, errorKind: "UnknownEngineError", errorDetail: "test" }
            : { type, ...ids, reason: "stop" },
      });
      scheduler.close();
      db.close();
      const h = open(dir);
      const restored = new InboxScheduler({ mainDb: h.db, commandQueue: h.queue });
      try {
        restored.resumeSubscriptionWindows();
        expect(h.queue.getActiveTurnForThread(threadId)).toBeUndefined();
        const queued = h.queue.getState().threads[threadId]?.queuedPrompt;
        if (!queued) throw new Error("予約が消えています");
        expect(queued.phase).toBe("held");
        const clear = {
          type: "ClearQueuedThreadPrompt",
          threadId,
          projectId,
          queuedPromptId: queued.id,
        } as const;
        await expect(h.send({ ...clear, queuedPromptId: "stale" })).rejects.toMatchObject({
          code: "INVALID_STATE",
        });
        if (type === "CancelTurn") {
          await h.send(clear);
          await h.send({ ...prompt, text: "編集後" });
          expect(h.queue.getState().messages["next-message"]?.text).toBe("編集後");
        } else {
          await h.send({ ...prompt, text: "改変", consumeQueuedPromptId: queued.id });
          expect(h.queue.getState().messages["next-message"]?.text).toBe(prompt.text);
          await expect(h.send(clear)).rejects.toMatchObject({ code: "INVALID_STATE" });
        }
        expect(h.queue.getState().threads[threadId]?.queuedPrompt).toBeNull();
      } finally {
        restored.close();
      }
    },
  );
});
describe("チャットとプロジェクトの整理", () => {
  it("過去の比較の旧テーブル移行・一括移動・復元・期限切れ・完全削除と再生を検証する", async () => {
    const base = open();
    await base.send(create);
    const update = (db: MainDb, arena: ArenaGroup) => {
      const commandId = randomUUID();
      new EventSink(db).commit({
        commandId,
        commandType: "ArenaUpdated",
        projectId: "a",
        outboxEffects: [],
        events: [
          {
            eventId: randomUUID(),
            projectId: "a",
            repoId: null,
            aggregateKind: "arena",
            aggregateId: arena.id,
            eventType: "ArenaUpdated",
            eventVersion: 1,
            commandId,
            createdAt: arena.updatedAt,
            payload: { arena },
          },
        ],
      });
    };
    for (const status of ["running", "ready", "adopted", "discarded"] as const)
      update(base.db, {
        id: status,
        title: status,
        projectId: "a",
        status,
        prompt: "test",
        baseCommit: "abc",
        contextVersion: 1,
        sourceThreadId: "main",
        sourceSeq: 1,
        engines: ["codex", "claude"],
        workerThreadIds: [],
        winnerThreadId: null,
        createdAt: 1,
        updatedAt: 1,
      });
    base.db.writer.exec("DROP INDEX idx_arenas_trash_age");
    for (const column of ["library_status", "library_changed_at", "library_version"])
      base.db.writer.exec(`ALTER TABLE arenas DROP COLUMN ${column}`);
    base.db.close();
    let now = Date.now();
    const { db, send } = open(base.dir, () => now);
    const visible = () => Object.keys(db.readWorkspaceSnapshot("a").state.arenas ?? {}).sort();
    expect(visible()).toHaveLength(4);
    const manage = (arenaGroupId: string, action: LibraryAction, expectedVersion = 0) =>
      send({
        type: "ManageLibraryItem",
        target: { kind: "arena", arenaGroupId },
        projectId: "a",
        action,
        expectedVersion,
      });
    const batch = { type: "TrashPastArenas", projectId: "a" } as const;
    for (const id of ["ready", "running"]) {
      await expect(manage(id, { kind: "trash" })).rejects.toMatchObject({ code: "INVALID_STATE" });
      await expect(send({ ...batch, arenaGroupIds: ["adopted", id] })).rejects.toMatchObject({
        code: "INVALID_STATE",
      });
    }
    for (const action of [
      { kind: "rename", name: "other" },
      { kind: "archive" },
      { kind: "restore" },
      { kind: "delete" },
    ] as const)
      await expect(manage("adopted", action)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(send({ ...batch, arenaGroupIds: ["unknown"] })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await manage("adopted", { kind: "trash" });
    await expect(manage("adopted", { kind: "restore" })).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
    });
    expect(visible()).not.toContain("adopted");
    expect(db.readSidebar(now).libraryItems).toMatchObject([
      { target: { kind: "arena", arenaGroupId: "adopted" } },
    ]);
    const item = db.readOrchestratorState().arenas.adopted;
    if (!item) throw new Error("比較がありません");
    update(db, item);
    expect(db.readOrchestratorState().arenas.adopted?.library?.version).toBe(1);
    await manage("adopted", { kind: "restore" }, 1);
    expect(visible()).toContain("adopted");
    expect((await send({ ...batch, arenaGroupIds: ["adopted", "adopted"] })).events).toHaveLength(
      1,
    );
    expect((await send(batch)).events).toHaveLength(1);
    expect(visible()).toEqual(["ready", "running"]);
    await manage("adopted", { kind: "delete" }, 3);
    await expect(manage("adopted", { kind: "restore" }, 4)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(db.readSidebar(now + TRASH_RETENTION_MS - 1).libraryItems).toHaveLength(1);
    now += TRASH_RETENTION_MS;
    expect(db.readSidebar(now).libraryItems).toHaveLength(0);
    await expect(manage("discarded", { kind: "restore" }, 1)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const replay = new EventSink(db)
      .readUpcastedEvents(null)
      .reduce(
        (state, event) => applyEventToState(state, event as DomainEvent),
        createEmptyOrchestratorState(),
      );
    expect(db.readOrchestratorState().arenas).toEqual(replay.arenas);
    await send(organize("a", null, { kind: "archive" }));
    await expect(send(batch)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(manage("ready", { kind: "trash" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("作業場所の削除は稼働中・パス逸脱・親や対象のシンボリックリンクを拒否する", async () => {
    const { dir } = open();
    const thread = { projectId: "p", role: "worker", id: "one" } as const;
    const path = await ensureWorkspace(dir, thread);
    const coordinator = await ensureWorkspace(dir, { ...thread, role: "coordinator" });
    const idle = () => true;
    await expect(removeManagedWorkspaces(dir, thread, () => false)).rejects.toThrow(/active/);
    expect(existsSync(path)).toBe(true);
    await expect(
      removeManagedWorkspaces(dir, { ...thread, projectId: "../p" }, idle),
    ).rejects.toThrow(/safe segment/);
    await expect(
      removeManagedWorkspaces(dir, { ...thread, id: "../workspace" }, idle),
    ).rejects.toThrow(/safe segment/);
    symlinkSync(coordinator, join(path, "..", "link"), "dir");
    await expect(removeManagedWorkspaces(dir, { ...thread, id: "link" }, idle)).rejects.toThrow(
      /symbolic link/,
    );
    mkdirSync(join(dir, "workspaces"));
    symlinkSync(join(dir, "projects", "p"), join(dir, "workspaces", "p"), "dir");
    await expect(
      removeManagedWorkspaces(dir, { ...thread, id: "workspace" }, idle),
    ).rejects.toThrow(/symbolic link/);
    expect(existsSync(coordinator)).toBe(true);
  });

  it("アーカイブ済み Worker の一括移動・復元・完全削除を再生できる", async () => {
    const { db, send } = open(undefined, () => 1000);
    await send(create);
    for (const threadId of ["w", "x"])
      await send({
        type: "CreateThread",
        projectId: "a",
        threadId,
        role: "worker",
        title: threadId,
        preferredEngine: "codex",
      });
    const manage = (kind: "trash" | "restore" | "delete" | "archive", expectedVersion = 0) =>
      send({
        type: "ManageLibraryItem",
        projectId: "a",
        target: { kind: "worker", threadId: "w" },
        action: { kind },
        expectedVersion,
      });
    for (const kind of ["trash", "archive", "delete"] as const)
      await expect(manage(kind)).rejects.toMatchObject({ code: "INVALID_STATE" });
    await send({ type: "ArchiveWorkers", projectId: "a", threadIds: ["w", "x"] });
    await expect(
      send({
        type: "ManageLibraryItem",
        projectId: "a",
        target: { kind: "worker", threadId: "w" },
        action: { kind: "rename", name: "別名" },
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    await manage("trash");
    expect(db.readSidebar(1000).libraryItems).toMatchObject([
      { target: { kind: "worker", threadId: "w" } },
    ]);
    await manage("restore", 1);
    expect(db.readOrchestratorState().threads.w?.status).toBe("archived");
    const batch = { type: "TrashArchivedWorkers", projectId: "a" } as const;
    await expect(send({ ...batch, workerThreadIds: ["w", "main"] })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(db.readSidebar(1000).libraryItems).toHaveLength(0);
    expect((await send({ ...batch, workerThreadIds: ["w", "w", "x"] })).events).toHaveLength(2);
    expect(db.readSidebar(1000).libraryItems).toHaveLength(2);
    const deleted = await manage("delete", 3);
    expect(deleted.outboxEffects).toMatchObject([
      { effectType: "REMOVE_WORKTREE", payload: { threadId: "w", repoId: null } },
    ]);
    expect(db.readSidebar(1000).libraryItems).toMatchObject([{ name: "x" }]);
    await expect(manage("restore", 4)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const replay = new EventSink(db)
      .readUpcastedEvents(null)
      .reduce(
        (state, event) => applyEventToState(state, event as DomainEvent),
        createEmptyOrchestratorState(),
      );
    expect(replay.threads.w?.library).toEqual({
      status: "trashed",
      version: 4,
      changedAt: 1000 - TRASH_RETENTION_MS,
    });
    expect(db.readOrchestratorState().threads.w?.library).toEqual(replay.threads.w?.library);
    expect(isCommandAllowedForRemoteScope(batch.type, "supervisor")).toBe(false);
    expect(isCommandAllowedForRemoteScope(batch.type, "full")).toBe(true);
    // このテストは SessionManager を起動しないため、削除完了の記録だけを再現する。
    const pending = db.listResumableIdempotentOutbox();
    expect(pending.map((row) => JSON.parse(row.payloadJson).threadId).sort()).toEqual([
      "w",
      "w",
      "x",
    ]);
    for (const row of pending) db.updateOutboxStatus(row.id, "done");
    await send(organize("a", null, { kind: "archive" }));
    await expect(send(batch)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await send(organize("a", null, { kind: "trash", chats: "trash" }, 1));
    await expect(send(batch)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("整理機能のない既存 DB を開いても所属・未所属の本文とプロジェクトを維持する", async () => {
    const { send, db, dir, cancel } = open();
    await send(create);
    await send(begin);
    await cancel(CHAT_SCOPE);
    await send({
      ...begin,
      projectId: "a",
      threadId: "project-chat",
      turnId: "other",
      userMessageId: "project-message",
    });
    await cancel("a", "project-chat");
    const seq = db.readLatestSeq();
    for (const table of ["threads", "projects"]) {
      for (const idx of db.writer
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        )
        .all(table) as Array<{ name: string }>) {
        db.writer.exec(`DROP INDEX IF EXISTS "${idx.name}"`);
      }
      for (const column of ["library_status", "library_version", "library_changed_at"])
        db.writer.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    db.close();
    const migrated = open(dir);
    expect(migrated.db.readLatestSeq()).toBe(seq);
    expect(migrated.db.readWorkspaceSnapshot(CHAT_SCOPE).state.items.msg).toBeDefined();
    expect(migrated.db.readWorkspaceSnapshot("a").state.items["project-message"]).toBeDefined();
    expect(migrated.db.readSidebar().libraryItems).toEqual([]);
    await migrated.send(organize("a", null, { kind: "archive" }));
    migrated.db.close();
    const again = open(dir);
    expect(again.db.readSidebar().libraryItems).toHaveLength(1);
    expect(again.db.reader.pragma("foreign_key_check")).toEqual([]);
    await again.send(organize("a", null, { kind: "restore" }, 1));
    expect(again.db.readWorkspaceSnapshot("a").state.items["project-message"]).toBeDefined();
  });

  it("外部処理を記録するまでプロジェクトを隠さず、非表示中は新しい操作とリマインダーを止める", async () => {
    const { send, queue, db } = open();
    await send(create);
    const archive = organize("a", null, { kind: "archive" });
    await queue.withProjectOperation("a", async () => {
      await queue.withProjectOperation("a", async () => {
        await expect(send(archive)).rejects.toMatchObject({ code: "THREAD_BUSY" });
      });
      await expect(send(archive)).rejects.toMatchObject({ code: "THREAD_BUSY" });
    });
    await send({
      type: "CreateThread",
      projectId: "a",
      threadId: "worker",
      role: "worker",
      title: "作業",
      preferredEngine: "codex",
    });
    await send({
      type: "ScheduleReminder",
      projectId: "a",
      threadId: "worker",
      remindAt: Date.now(),
    });
    await send(archive);
    const scheduler = new ReminderScheduler({ commandQueue: queue });
    try {
      await expect(queue.withProjectOperation("a", async () => true)).rejects.toMatchObject({
        code: "INVALID_STATE",
      });
      const seq = db.readLatestSeq();
      expect(await scheduler.evaluateDueReminders()).toEqual([]);
      expect(db.readLatestSeq()).toBe(seq);
      await send(organize("a", null, { kind: "restore" }, 1));
      expect(await scheduler.evaluateDueReminders()).toEqual(["worker"]);
    } finally {
      scheduler.close();
    }
  });

  it("チャットの移動後に書き込みが失敗しても、所属、セッション、イベントを部分的に確定しない", async () => {
    const { send, db, cancel, queue } = open();
    await send(create);
    for (const id of ["chat", "other"]) {
      await send({
        ...begin,
        projectId: "a",
        threadId: id,
        turnId: `t-${id}`,
        userMessageId: `m-${id}`,
      });
      await cancel("a", id);
    }
    db.createEngineSession({
      id: "active-session",
      threadId: "chat",
      engine: begin.engine,
      acpSessionId: "before-move",
      generation: 1,
      syncedThroughSeq: db.readLatestSeq(),
      contractVersionInjected: null,
      contextVersionInjected: null,
      cliVersion: "test",
      status: "active",
      createdAt: Date.now(),
    });
    const seq = db.readLatestSeq();
    const before = queue.getState();
    const trash = organize("a", null, { kind: "trash", chats: "keep" });
    db.writer.exec(`CREATE TEMP TRIGGER abort_trash BEFORE UPDATE OF library_status ON projects
      WHEN NEW.library_status = 'trashed' BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    await expect(send(trash, "trash")).rejects.toThrow("test failure");
    expect(db.readLatestSeq()).toBe(seq);
    expect(db.getCommandReceipt("trash")).toBeNull();
    expect(queue.getState()).toBe(before);
    expect(db.readWorkspaceSnapshot(CHAT_SCOPE).state.threads).toEqual({});
    expect(Object.keys(db.readWorkspaceSnapshot("a").state.items)).toEqual(
      expect.arrayContaining(["m-chat", "m-other"]),
    );
    expect(db.getActiveEngineSession("chat")?.acpSessionId).toBe("before-move");
    db.writer.exec("DROP TRIGGER abort_trash");
    await send(trash, "trash");
    expect(db.getLatestEngineSession("chat")?.status).toBe("superseded");
    expect(Object.keys(db.readWorkspaceSnapshot(CHAT_SCOPE).state.threads)).toHaveLength(2);
  });

  it("同時の操作は最初の1件だけ確定し、プロジェクトの復元期限が過ぎたら所属チャットも開けない", async () => {
    let now = Date.now();
    const { send, db, cancel } = open(undefined, () => now);
    await send(create);
    await send({ ...begin, projectId: "a" });
    await cancel("a");
    const conflict = await Promise.allSettled([
      send(organize("a", null, { kind: "trash", chats: "trash" })),
      send(organize("a", null, { kind: "rename", name: "競合" })),
    ]);
    expect(conflict).toMatchObject([
      { status: "fulfilled" },
      { status: "rejected", reason: { code: "VERSION_CONFLICT" } },
    ]);
    now += TRASH_RETENTION_MS;
    expect(db.readSidebar(now).libraryItems).toEqual([]);
    expect(db.readAllThreadSummaries()).toEqual({});
    await expect(send(organize("a", null, { kind: "restore" }, 1))).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(send(release)).rejects.toThrow();
    expect(db.readWorkspaceSnapshot("a").state.items.msg).toBeUndefined();
  });

  it("名前の変更、非表示、復元で履歴を保持し、古い操作や実行中の削除を拒否する", async () => {
    const { send, cancel, db, queue, dir } = open();
    expect(isCommandAllowedForRemoteScope("ManageLibraryItem", "supervisor")).toBe(false);
    expect(isCommandAllowedForRemoteScope("ManageLibraryItem", "full")).toBe(true);
    await send(begin);
    const rename = (name: string) => organize(CHAT_SCOPE, "chat", { kind: "rename", name });
    await expect(send(rename(" "))).rejects.toThrow();
    await expect(send(rename("a\nb"))).rejects.toThrow();
    await expect(send(rename("x".repeat(161)))).rejects.toThrow();
    await send(rename("  旅の準備  "));
    const archive = organize(CHAT_SCOPE, "chat", { kind: "archive" }, 1);
    await expect(send(archive)).rejects.toMatchObject({ code: "THREAD_BUSY" });
    await cancel(CHAT_SCOPE);
    await expect(send(rename("stale"))).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const archived = await send(archive, "archive");
    expect(archived.outboxEffects).toEqual([]);
    expect((await send(archive, "archive")).duplicate).toBe(true);
    expect(queue.getState().threads.chat?.status).not.toBe("archived");
    const snap = db.readWorkspaceSnapshot(CHAT_SCOPE).state;
    expect(snap.threads).toEqual({});
    expect(snap.items).toEqual({});
    expect(snap.threadSummaries).toEqual({});
    expect(snap.libraryItems).toMatchObject([
      { name: "旅の準備", library: { version: 2, status: "archived" } },
    ]);
    expect(db.readThreadSummariesByIds(["chat"])).toEqual([]);
    await expect(send(promote)).rejects.toThrow();
    await expect(
      send({
        type: "SendPrompt",
        projectId: CHAT_SCOPE,
        threadId: "chat",
        text: "hidden",
        userMessageId: "hidden",
      }),
    ).rejects.toThrow();
    db.close();
    const reopened = open(dir);
    await reopened.send(organize(CHAT_SCOPE, "chat", { kind: "restore" }, 2));
    const restored = reopened.db.readWorkspaceSnapshot(CHAT_SCOPE).state;
    expect(restored.threads.chat?.title).toBe("旅の準備");
    expect(restored.items.msg).toBeDefined();
    expect(restored.libraryItems).toEqual([]);
  });

  it("ゴミ箱の期限はサーバー時刻で30日、直前まで復元でき、期限後は再起動しても表示しない", async () => {
    let now = Date.now();
    const { send, cancel, db, dir } = open(undefined, () => now);
    await send(begin);
    await cancel(CHAT_SCOPE);
    await send(organize(CHAT_SCOPE, "chat", { kind: "trash" }));
    now += TRASH_RETENTION_MS - 1;
    expect(db.readSidebar(now).libraryItems).toHaveLength(1);
    await send(organize(CHAT_SCOPE, "chat", { kind: "restore" }, 1));
    await send(organize(CHAT_SCOPE, "chat", { kind: "trash" }, 2));
    now += TRASH_RETENTION_MS;
    db.close();
    const after = open(dir, () => now);
    expect(after.db.readSidebar(now).libraryItems).toEqual([]);
    expect(after.db.readAllThreadSummaries()).toEqual({});
    await expect(
      after.send(organize(CHAT_SCOPE, "chat", { kind: "restore" }, 3)),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(after.db.listMessagesForThread("chat")).toHaveLength(1);
  });

  it("残す選択では通常の移動と同じセッション境界を使い、個別のアーカイブ状態とファイルを保つ", async () => {
    const { send, cancel, db, queue, dir } = open();
    await send(create);
    await send({ ...begin, projectId: "a" });
    await cancel("a");
    await send({ ...begin, projectId: "a", threadId: "second", userMessageId: "m2", turnId: "t2" });
    const keep = organize("a", null, { kind: "trash", chats: "keep" });
    await expect(send(keep)).rejects.toMatchObject({ code: "THREAD_BUSY" });
    expect(queue.getState().threads.chat?.projectId).toBe("a");
    await cancel("a", "second");
    await send(organize("a", "second", { kind: "archive" }));
    await expect(send(organize("a", null, { kind: "trash" }))).rejects.toThrow();
    await expect(send(organize("a", "main", { kind: "trash" }))).rejects.toThrow();
    const chat = queue.getState().threads.chat;
    if (!chat) throw new Error("missing chat");
    const path = join(await ensureWorkspace(dir, chat), "keep.txt");
    writeFileSync(path, "keep");
    const trashed = await send(keep);
    expect(trashed.outboxEffects).toEqual([]);
    expect(trashed.events.map((event) => event.eventType)).toEqual([
      "ChatLeft",
      "ChatMoved",
      "ChatLeft",
      "ChatMoved",
      "LibraryItemChanged",
    ]);
    expect(trashed.state.threads.chat?.chatContextStart).toBeGreaterThan(0);
    expect(trashed.state.threads.second?.projectId).toBe(CHAT_SCOPE);
    const snap = db.readWorkspaceSnapshot(CHAT_SCOPE).state;
    expect(snap.items.msg).toBeDefined();
    expect(snap.items.m2).toBeUndefined();
    expect(snap.libraryItems).toHaveLength(2);
    expect(snap.projects).toEqual({});
    expect(snap.threadSummaries?.main).toBeUndefined();
    await expect(send(move)).rejects.toThrow();
    await expect(send({ ...begin, projectId: "a", threadId: "hidden" })).rejects.toThrow();
    await send(organize("a", null, { kind: "restore" }, 1));
    expect(db.readAllThreadSummaries().chat?.projectId).toBe(CHAT_SCOPE);
    await send(organize(CHAT_SCOPE, "second", { kind: "restore" }, 1));
    expect(db.readWorkspaceSnapshot(CHAT_SCOPE).state.items.m2).toBeDefined();
    expect(readFileSync(path, "utf8")).toBe("keep");
  });

  it("プロジェクトごと隠すとチャットの所属を変えず、復元後もイベント再生とDBの内容が一致する", async () => {
    const { send, db, cancel } = open();
    await send(create);
    await send({ ...begin, projectId: "a" });
    await cancel("a");
    await send(organize("a", null, { kind: "rename", name: "新しい名前" }));
    await send(organize("a", "chat", { kind: "rename", name: "会話" }));
    await send(organize("a", null, { kind: "archive" }, 1));
    expect(db.readWorkspaceSnapshot("a").state).toMatchObject({
      projectId: CHAT_SCOPE,
      projects: {},
      threads: {},
      items: {},
    });
    expect(db.readWorkspaceSnapshot("a").state.items.msg).toBeUndefined();
    const result = await send(organize("a", null, { kind: "trash", chats: "trash" }, 2));
    expect(result.events.map((event) => event.eventType)).toEqual(["LibraryItemChanged"]);
    expect(result.outboxEffects).toEqual([]);
    expect(db.readSidebar().libraryItems).toMatchObject([
      { name: "新しい名前", library: { status: "trashed" } },
    ]);
    await expect(send(organize("a", "chat", { kind: "archive" }, 1))).rejects.toThrow();
    await send(organize("a", null, { kind: "restore" }, 3));
    expect(db.readWorkspaceSnapshot("a").state.items.msg).toBeDefined();
    const replay = new EventSink(db)
      .readUpcastedEvents(null)
      .reduce(
        (state, event) => applyEventToState(state, event as DomainEvent),
        createEmptyOrchestratorState(),
      );
    const stored = db.readOrchestratorState();
    expect(stored.threads.chat).toMatchObject({
      title: "会話",
      projectId: "a",
      library: replay.threads.chat?.library,
    });
    expect(stored.projects.a).toMatchObject({
      name: "新しい名前",
      library: replay.projects.a?.library,
    });
    expect(stored.threads.chat?.revision).toBe(replay.threads.chat?.revision);
  });
});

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
    for (const type of ["SendPrompt", "ClearQueuedThreadPrompt"] as const) {
      expect(isCommandAllowedForRemoteScope(type, "supervisor")).toBe(false);
      expect(isCommandAllowedForRemoteScope(type, "full")).toBe(true);
    }
    for (const projectId of [CHAT_SCOPE, "a"]) {
      for (const payload of [
        { type: "SendPrompt", projectId, threadId: "chat", userMessageId: "msg", text: "次回" },
        {
          type: "SendPrompt",
          projectId,
          threadId: "chat",
          userMessageId: "msg",
          text: "次回",
          consumeQueuedPromptId: "q",
        },
        { type: "ClearQueuedThreadPrompt", projectId, threadId: "chat", queuedPromptId: "q" },
      ] as const) {
        const frame = { t: "command", commandId: "cmd", payload } as const;
        expect(isClientFrameAllowedForAuthContext(frame, LOCAL_AUTH_CONTEXT)).toBe(true);
        for (const scope of ["full", "supervisor"] as const) {
          expect(
            isClientFrameAllowedForAuthContext(frame, {
              mode: "remote",
              scope,
              deviceId: "d",
              deviceName: "test",
            }),
          ).toBe(scope === "full");
        }
      }
    }
    expect(isCommandAllowedForRemoteScope("MoveChat", "supervisor")).toBe(false);
    expect(
      getToolsForRole("chat")
        .map((t) => t.name)
        .sort(),
    ).toEqual([
      "get_privileged_command_result",
      "git_summary",
      "list_workers",
      "present_html",
      "present_interactive",
      "read_shared_context",
      "request_privileged_command",
    ]);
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

it.each([13, 14])("v%i から添付列を冪等に移行する", (version) => {
  const { db, dir } = open();
  db.writer.exec(
    "ALTER TABLE messages DROP COLUMN attachments_json; DROP TABLE prompt_attachments",
  );
  db.writer.pragma(`user_version = ${version}`);
  db.close();
  for (let i = 0; i < 2; i++) {
    const next = open(dir).db;
    expect(next.writer.pragma("user_version", { simple: true })).toBe(31);
    expect(next.writer.prepare("SELECT attachments_json FROM messages").all()).toEqual([]);
    next.close();
  }
});

it("添付のみの発話を投影し、履歴と再起動で保持して未参照分だけ回収する", async () => {
  const { db, dir, send } = open();
  const store = new AttachmentStore(dir, db);
  const file = await store.save(
    CHAT_SCOPE,
    "chat",
    "../file.txt",
    "text/plain",
    Buffer.from("hello"),
  );
  const orphan = await store.save(
    CHAT_SCOPE,
    "chat",
    "unused",
    "text/plain",
    Buffer.from("unused"),
  );
  expect(() => store.verify("other", "chat", [file])).toThrow();
  expect(() => store.verify(CHAT_SCOPE, "wrong", [file])).toThrow();
  expect(() => store.verify(CHAT_SCOPE, "chat", [{ ...file, sha256: "wrong" }])).toThrow();
  expect(store.verify(CHAT_SCOPE, "chat", [{ ...file, name: "../x" }])).toEqual([file]);
  await expect(
    send({ ...begin, text: "", attachments: [{ ...file, id: "missing" }] }),
  ).rejects.toThrow();
  await send({ ...begin, text: "", attachments: [file] });
  const reserved = await store.save(
    CHAT_SCOPE,
    "chat",
    "next.txt",
    "text/plain",
    Buffer.from("next"),
  );
  await send({
    type: "SendPrompt",
    threadId: "chat",
    projectId: CHAT_SCOPE,
    text: "",
    userMessageId: "m-next",
    attachments: [reserved],
  });
  expect(db.listMessagesForThread("chat")[0]?.attachments).toEqual([file]);
  expect(
    db.reconstructThreadHistoryUpToSeq(CHAT_SCOPE, "chat", db.readLatestSeq()).messages[0]
      ?.attachments,
  ).toEqual([file]);
  await send({ type: "CancelTurn", projectId: CHAT_SCOPE, threadId: "chat" });
  await send(create);
  await send(move);
  expect(store.lookup("a", "chat", file.id)).toEqual(file);
  expect(() => store.lookup(CHAT_SCOPE, "chat", file.id)).toThrow();
  store.blocks([file, orphan], undefined);
  const staged = store.stagePath(file);
  expect(existsSync(staged)).toBe(true);
  utimesSync(join(staged, ".."), new Date(0), new Date(0));
  await store.collect();
  expect(existsSync(staged)).toBe(false);
  expect(existsSync(store.stagePath(orphan))).toBe(true);
  await store.collect(Date.now() + 90000000);
  expect(existsSync(store.stagePath(orphan))).toBe(false);
  expect(() => store.lookup(CHAT_SCOPE, "chat", orphan.id)).toThrow();
  expect(store.lookup("a", "chat", reserved.id)).toEqual(reserved);
  expect(db.readWorkspaceSnapshot("a").state.threads.chat?.queuedPrompt).toMatchObject({
    projectId: "a",
    attachments: [reserved],
  });
  expect(store.read(file).toString()).toBe("hello");
  db.close();
  expect(open(dir).queue.getState().messages["msg"]?.attachments).toEqual([file]);
});
it("画像を検証し、非対応なら読み取り専用コピーを渡す", async () => {
  const { db, dir } = open();
  const store = new AttachmentStore(dir, db);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGP4z8DwnwGMERQARNAF+7BYSawAAAAASUVORK5CYII=",
    "base64",
  );
  await expect(store.save("p", "t", "x", "image/jpeg", png)).rejects.toThrow();
  await expect(store.save("p", "t", "x", "image/png", Buffer.from("<svg/>"))).rejects.toThrow();
  const item = await store.save("p", "t", "x.png", "image/png", png);
  expect(item).toMatchObject({ width: 2, height: 3 });
  expect(store.blocks([item], { image: true, audio: false, embeddedContext: false })[1]).toEqual({
    type: "image",
    data: png.toString("base64"),
    mimeType: "image/png",
  });
  store.blocks([item], undefined);
  expect(statSync(store.stagePath(item)).mode & 0o777).toBe(0o444);
  expect(readFileSync(store.stagePath(item))).toEqual(png);
  const path = join(store.root, "blobs", item.sha256.slice(0, 2), item.sha256);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  writeFileSync(path, Buffer.alloc(png.length));
  expect(() => store.read(item)).toThrow();
});

describe("Chat から Coordinator への引き継ぎ", () => {
  const handoff = { ...move, type: "HandoffChatToCoordinator", turnId: "takeover" } as const;
  function setup(scope: "local" | RemoteScope = "local", fallback = false, dataDir?: string) {
    const ctx = open();
    const { db, dir, queue } = ctx;
    const scheduler = new InboxScheduler({ mainDb: db, commandQueue: queue });
    const handler = vi.fn(scheduler.handleCoordinatorUserPrompt.bind(scheduler));
    const gateway = new WsGateway({
      epoch: "handoff",
      port: 0,
      mainDb: db,
      commandQueue: queue,
      dataDir: dataDir ?? dir,
      remoteAuthenticator: { authenticate: () => null, isDeviceActive: () => true },
      ...(fallback ? {} : { coordinatorPrompt: handler }),
    });
    const frames: ServerFrame[] = [];
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      send: (s: string) => frames.push(JSON.parse(s)),
      close: vi.fn(),
    });
    const detach = gateway.attachExternalAuthenticatedClient(
      socket as unknown as WebSocket,
      scope === "local"
        ? LOCAL_AUTH_CONTEXT
        : { mode: "remote", scope, deviceId: "d", deviceName: "d" },
      { deliveryTransport: scope === "local" ? "local" : "direct_remote" },
    );
    const request = async (payload: object, commandId: string = randomUUID()) => {
      const start = frames.length;
      socket.emit("message", Buffer.from(JSON.stringify({ t: "command", commandId, payload })));
      return vi.waitFor(
        () => {
          const response = frames
            .slice(start)
            .find(
              (f) =>
                (f.t === "command.ack" || f.t === "command.error") && f.commandId === commandId,
            );
          if (!response) throw new Error("応答なし");
          return response;
        },
        { interval: 5 },
      );
    };
    return {
      ...ctx,
      scheduler,
      handler,
      request,
      frames,
      gateway,
      frame: (data: object) => socket.emit("message", Buffer.from(JSON.stringify(data))),
      close: () => {
        detach();
        scheduler.close();
        return gateway.close();
      },
    };
  }

  it("Group Coordinator の受付後に full から supervisor に変わったら確定を拒否する", async () => {
    const h = setup("full");
    try {
      const group = { projectId: "@global", repoGroupId: "g" };
      await h.send({ type: "CreateRepoGroup", ...group, name: "G" });
      const token = {
        id: "d",
        deviceName: "d",
        scope: "full" as const,
        tokenHash: "hash",
        tokenPrefix: "prefix",
        createdAt: Date.now(),
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
      };
      const auth = vi
        .spyOn(h.db, "getDeviceToken")
        .mockReturnValueOnce(token)
        .mockReturnValue({ ...token, scope: "supervisor" });
      const prompt = { ...group, type: "SendGroupPrompt", text: "相談" };
      expect(await h.request(prompt)).toMatchObject({
        t: "command.error",
        code: "REMOTE_SCOPE_FORBIDDEN",
      });
      expect(auth.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(h.queue.getState().repoGroups.g?.coordinatorThreadId).toBeNull();
      auth.mockReturnValue(token);
      expect(await h.request(prompt)).toMatchObject({ t: "command.ack", ok: true });
      const threadId = h.queue.getState().repoGroups.g?.coordinatorThreadId;
      if (!threadId) throw new Error("グループの会話がありません");
      const turnId = h.queue.getActiveTurnForThread(threadId)?.id;
      if (!turnId) throw new Error("ターンがありません");
      const cancel = { ...group, type: "CancelGroupCoordinatorTurn", turnId };
      auth
        .mockClear()
        .mockReturnValueOnce(token)
        .mockReturnValue({ ...token, scope: "supervisor" });
      expect(await h.request(cancel)).toMatchObject({
        t: "command.error",
        code: "REMOTE_SCOPE_FORBIDDEN",
      });
      expect(auth.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(h.queue.getActiveTurnForThread(threadId)?.id).toBe(turnId);
      auth.mockReturnValue(token);
      expect(await h.request(cancel)).toMatchObject({ t: "command.ack", ok: true });
      expect(h.queue.getState().turns[turnId]?.status).toBe("interrupted");
      expect(await h.request(prompt)).toMatchObject({ t: "command.ack", ok: true });
      const next = h.queue.getActiveTurnForThread(threadId)?.id;
      expect(next).toBeTruthy();
      expect(next).not.toBe(turnId);
      expect(await h.request(cancel)).toMatchObject({ t: "command.error" });
      expect(h.queue.getActiveTurnForThread(threadId)?.id).toBe(next);
    } finally {
      await h.close();
    }
  });

  it.each([
    ["QuotaExceededError", "quota"],
    ["private-kind", "unknown"],
  ])(
    "Group Coordinator は応答前の失敗 %s を再表示で安全に通知する",
    async (errorKind, safeKind) => {
      const h = setup();
      try {
        const group = { projectId: "@global", repoGroupId: "g" };
        await h.send({ type: "CreateRepoGroup", ...group, name: "G" });
        h.frame({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [] });
        await vi.waitFor(() => expect(h.frames.some((f) => f.t === "snapshot")).toBe(true));
        const view = {
          t: "requestGroupDetails",
          requestId: "root",
          id: "g",
          view: "group",
          discoveries: false,
          coordinator: true,
        } as const;
        h.frame(view);
        const prompt = { ...group, type: "SendGroupPrompt", text: "個別の相談" } as const;
        await h.send(prompt);
        const threadId = h.queue.getState().repoGroups.g?.coordinatorThreadId ?? "";
        const turnId = h.queue.getActiveTurnForThread(threadId)?.id ?? "";
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId: CHAT_SCOPE,
            threadId,
            turnId,
            errorKind,
            errorDetail: "private-detail",
          },
        });
        const failed = {
          activeTurnId: null,
          busy: false,
          latestTurn: { status: "failed", errorKind: safeKind },
          messages: [{ role: "user", text: prompt.text }],
        };
        const latest = (id: string) =>
          h.frames
            .flatMap((f) =>
              f.t === "groupDetails" && f.requestId === id ? [f.details.coordinator] : [],
            )
            .at(-1);
        await vi.waitFor(() => expect(latest("root")).toMatchObject(failed));
        h.frame({ ...view, id: null });
        h.frame({ ...view, requestId: "reopen" });
        await vi.waitFor(() => expect(latest("reopen")).toMatchObject(failed));
        expect(groupDetails(h.db.readOrchestratorState(), view).coordinator).toMatchObject(failed);
        expect(JSON.stringify(h.frames)).not.toMatch(/private-|QuotaExceededError/);
        await h.send(prompt);
        await vi.waitFor(() =>
          expect(latest("reopen")?.latestTurn).toEqual({ status: "requested", errorKind: null }),
        );
      } finally {
        await h.close();
      }
    },
  );

  it("Group Coordinator のストリームは指定した会話の表示中に限り、Handoff と @chats から隠す", async () => {
    const h = setup();
    try {
      const group = { projectId: "@global", repoGroupId: "g" };
      await h.send({ type: "CreateRepoGroup", ...group, name: "G" });
      h.frame({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [] });
      await vi.waitFor(() => expect(h.frames.some((f) => f.t === "snapshot")).toBe(true));
      const view = {
        t: "requestGroupDetails",
        requestId: "root",
        id: "g",
        view: "group",
        discoveries: false,
        coordinator: true,
      };
      h.frame(view);
      await vi.waitFor(() => expect(h.frames.some((f) => f.t === "groupDetails")).toBe(true));
      expect(h.queue.getState().repoGroups.g?.coordinatorThreadId).toBeNull();
      expect(
        await h.request({ ...group, type: "SendGroupPrompt", text: "個別の相談" }),
      ).toMatchObject({ t: "command.ack" });
      const threadId = h.queue.getState().repoGroups.g?.coordinatorThreadId ?? "";
      const ids = {
        threadId,
        projectId: CHAT_SCOPE,
        turnId: h.queue.getActiveTurnForThread(threadId)?.id ?? "",
      };
      await h.queue.enqueue({
        source: "runtime",
        command: { type: "DispatchTurn", ...ids, engineSessionId: null },
      });
      await h.queue.enqueue({ source: "runtime", command: { type: "StartTurnStreaming", ...ids } });
      await h.queue.enqueue({
        source: "runtime",
        command: { type: "StartMessage", ...ids, messageId: "answer", role: "assistant" },
      });
      h.gateway.appendStreamDelta("answer", CHAT_SCOPE, threadId, "専用😀");
      h.gateway.flushAllStreams();
      expect(h.frames).toContainEqual({
        t: "groupDetails",
        requestId: "root",
        details: { coordinatorChunk: { id: "answer", off: 0, text: "専用😀" } },
      });
      expect(JSON.stringify(h.frames.filter((f) => f.t !== "groupDetails"))).not.toMatch(
        /個別の相談|専用😀|answer/,
      );
      h.frame({ ...view, id: null });
      h.frame({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [threadId] });
      h.frames.length = 0;
      h.gateway.appendStreamDelta("answer", CHAT_SCOPE, threadId, "非公開");
      h.gateway.flushAllStreams();
      await h.queue.enqueue({
        source: "runtime",
        command: { type: "CompleteMessage", ...ids, messageId: "answer", text: "専用😀非公開" },
      });
      await h.queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...ids } });
      expect(JSON.stringify(h.frames)).not.toMatch(/非公開|個別の相談/);
      expect(await h.request({ ...handoff, threadId })).toMatchObject({
        t: "command.error",
        code: "NOT_FOUND",
      });
      expect(h.handler).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it("RepoGroup の WS 受付で supervisor を拒否し、一文起票の再送結果を返す", async () => {
    const createGroup = {
      type: "CreateRepoGroup",
      projectId: "@global",
      repoGroupId: "g",
      name: "案件",
    };
    const cmd = {
      type: "CreateProject",
      repoGroupId: "g",
      expectedGroupVersion: 1,
      initialIntake: { dispatchId: "once", text: "実装を調査する" },
    };
    const limited = setup("supervisor");
    try {
      for (const payload of [
        createGroup,
        { type: "SendGroupPrompt", repoGroupId: "g", projectId: "@global", text: "起動" },
        { type: "CancelGroupCoordinatorTurn", repoGroupId: "g", projectId: "@global", turnId: "t" },
        cmd,
        {
          type: "ManageLibraryItem",
          projectId: "@global",
          target: { kind: "repo_group", repoGroupId: "g" },
          action: { kind: "archive" },
          expectedVersion: 0,
        },
      ]) {
        expect(await limited.request(payload)).toMatchObject({
          t: "command.error",
          code: "REMOTE_SCOPE_FORBIDDEN",
        });
      }
      expect(limited.queue.getState().repoGroups).toEqual({});
    } finally {
      await limited.close();
    }
    const local = setup();
    try {
      expect(await local.request(createGroup)).toMatchObject({ t: "command.ack", ok: true });
      const ack = await local.request(cmd, "create");
      expect(ack).toMatchObject({
        t: "command.ack",
        deliveries: [
          {
            projectId: expect.any(String),
            coordinatorThreadId: expect.any(String),
            intakeId: expect.any(String),
          },
        ],
      });
      expect(await local.request(cmd, "create")).toEqual(ack);
      expect(
        await local.request(
          { ...cmd, initialIntake: { ...cmd.initialIntake, text: "変更" } },
          "create",
        ),
      ).toMatchObject({
        t: "command.error",
        code: "INVALID_STATE",
        details: { reason: "DISPATCH_ID_CONFLICT" },
      });
      expect(Object.keys(local.queue.getState().projects)).toHaveLength(1);
    } finally {
      await local.close();
    }
  });

  it("所属後の発話と相対ファイル名だけを送り、同じ ID の再送でターンを重複させない", async () => {
    const { db, dir, send, cancel, request, queue, handler, close } = setup("full");
    try {
      await send(create);
      await send({ ...begin, projectId: "a", text: "共通のタイトル\n旧プロジェクトの発話" });
      await cancel("a");
      await send(release);
      await send({
        type: "SendPrompt",
        projectId: CHAT_SCOPE,
        threadId: "chat",
        text: "最新の依頼",
        userMessageId: "latest",
      });
      await cancel(CHAT_SCOPE);
      await send(move);
      const path = join(dir, "chats", "chat", "workspace");
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "summary.md"), "内容は渡さない");
      writeFileSync(join(path, ".private"), "secret");
      symlinkSync(dir, join(path, "link"));
      const payload = {
        type: handoff.type,
        projectId: "a",
        threadId: "chat",
        userMessageId: "handoff",
      };
      const ack = await request(payload, "replay");
      expect(ack).toMatchObject({ t: "command.ack", ok: true });
      expect(await request(payload, "replay")).toEqual(ack);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(queue.getActiveTurnForThread("main")?.triggerKind).toBe("user");
      const messages = db.listMessagesForThread("main");
      expect(messages).toHaveLength(1);
      const text = messages[0]?.text;
      expect(text).toContain("[Chat Handoff]");
      expect(text).toContain("Chat workspace files (chats/chat/workspace): summary.md");
      expect(text).toContain("User: 最新の依頼");
      for (const value of [dir, "旧プロジェクトの発話", ".private", "link", "内容は渡さない"])
        expect(text).not.toContain(value);
    } finally {
      await close();
    }
  });

  it("管理ディレクトリの別名と実体を伏せ、発話内のリポジトリパスを残す", async () => {
    const root = mkdtempSync(join(tmpdir(), "anyp-handoff-"));
    dirs.push(root);
    const alias = join(root, "alias");
    const data = join(root, "data");
    mkdirSync(data);
    symlinkSync(data, alias, "junction");
    const { db, send, cancel, request, close } = setup("full", false, `${alias}/`);
    try {
      await send(create);
      const repo = "/Users/example/project/src/index.ts";
      await send({
        ...begin,
        text: `確認依頼\n${repo} [index.ts](file://${repo})\n${alias} ${alias}/chats ${realpathSync(data)}/projects`,
      });
      await cancel(CHAT_SCOPE);
      expect(await request(handoff)).toMatchObject({ t: "command.ack" });
      const text = db.listMessagesForThread("main")[0]?.text;
      expect(text).toContain(`${repo} [index.ts](file://${repo})`);
      expect(text).toContain("[data] [data]/chats [data]/projects");
    } finally {
      await close();
    }
  });

  it("受付時と作業フォルダ確認中に別コマンドが使った ID を拒否する", async () => {
    const { send, cancel, request, handler, queue, close } = setup();
    try {
      await send(create, "used");
      await send(begin);
      await cancel(CHAT_SCOPE);
      const conflict = {
        t: "command.error",
        code: "ALREADY_EXISTS",
        message: "Command ID already used",
      };
      expect(await request(handoff, "used")).toMatchObject(conflict);
      const pending = request(handoff, "race");
      await send({ ...create, projectId: "b", primaryThreadId: "other" }, "race");
      expect(await pending).toMatchObject(conflict);
      expect(handler).not.toHaveBeenCalled();
      expect(queue.getState().threads.chat?.projectId).toBe(CHAT_SCOPE);
    } finally {
      await close();
    }
  });

  it.each([true, false])(
    "未所属から新規プロジェクトに移し primaryThreadId に送る（直接キュー %s）",
    async (fallback) => {
      const { db, queue, send, cancel, request, close } = setup("local", fallback);
      try {
        await send(begin);
        await cancel(CHAT_SCOPE);
        const payload = { ...handoff, destination: promote.destination };
        const ack = await request(payload, "new");
        expect(ack).toMatchObject({ t: "command.ack" });
        expect(await request(payload, "new")).toEqual(ack);
        expect(db.getCommandReceipt("new:move")?.commandType).toBe("MoveChat");
        expect(queue.getState().threads.chat?.projectId).toBe("a");
        expect(queue.getActiveTurnForThread("main")?.id).toBe("takeover");
        expect(db.listMessagesForThread("main")).toHaveLength(1);
      } finally {
        await close();
      }
    },
  );

  it.each([false, true])("自律ターン中断後に再検証する（待機中の予約競合 %s）", async (race) => {
    const { queue, send, cancel, request, close, scheduler, db } = setup();
    try {
      await send(create);
      await send(begin);
      await cancel(CHAT_SCOPE);
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "SendPrompt",
          projectId: "a",
          threadId: "main",
          triggerKind: "inbox",
          turnId: "auto",
          userMessageId: "auto-msg",
          text: "autonomous",
        },
      });
      if (race)
        scheduler.setWaitForTurnSettled(async () => {
          for (const userMessageId of ["other", "next"])
            await send({
              type: "SendPrompt",
              projectId: "a",
              threadId: "main",
              userMessageId,
              text: userMessageId,
            });
        });
      const result = await request(handoff, "preempt");
      expect(queue.getState().turns.auto?.status).toBe("interrupted");
      if (race) {
        expect(result).toMatchObject({ code: "ALREADY_EXISTS" });
        expect(queue.getState().threads.chat?.projectId).toBe(CHAT_SCOPE);
        expect(db.getCommandReceipt("preempt:move")).toBeNull();
        expect(queue.getState().threads.main?.queuedPrompt?.text).toBe("next");
      } else {
        expect(result).toMatchObject({ t: "command.ack" });
        expect(queue.getActiveTurnForThread("main")?.id).toBe("takeover");
        expect(scheduler.consumePriorityDirective("takeover")).toBe(
          RESPOND_TO_USER_FIRST_DIRECTIVE,
        );
      }
    } finally {
      await close();
    }
  });

  it("作業場所の親がシンボリックリンクならリンク先を一覧しない", async () => {
    const { db, dir, send, cancel, request, close } = setup();
    try {
      await send(create);
      await send(begin);
      await cancel(CHAT_SCOPE);
      mkdirSync(join(dir, "other", "chat", "workspace"), { recursive: true });
      writeFileSync(join(dir, "other", "chat", "workspace", "private.txt"), "");
      symlinkSync(join(dir, "other"), join(dir, "chats"));
      expect(await request(handoff)).toMatchObject({ t: "command.ack" });
      expect(db.listMessagesForThread("main")[0]?.text).not.toContain("private.txt");
    } finally {
      await close();
    }
  });

  it("ユーザーターン中は予約し、満杯なら他の未所属 Chat を移動しない", async () => {
    const { queue, send, cancel, request, close } = setup();
    try {
      await send(create);
      await send({
        type: "SendPrompt",
        projectId: "a",
        threadId: "main",
        userMessageId: "busy",
        text: "進行中",
      });
      await send(begin);
      await cancel(CHAT_SCOPE);
      expect(await request(handoff)).toMatchObject({ t: "command.ack" });
      expect(queue.getState().threads.chat?.projectId).toBe("a");
      expect(queue.getState().threads.main?.queuedPrompt?.text).toContain("日報");
      await send({ ...begin, threadId: "other", turnId: "second", userMessageId: "second-msg" });
      await cancel(CHAT_SCOPE, "other");
      expect(await request({ ...handoff, threadId: "other", turnId: "other-turn" })).toMatchObject({
        code: "ALREADY_EXISTS",
      });
      expect(queue.getState().threads.other?.projectId).toBe(CHAT_SCOPE);
    } finally {
      await close();
    }
  });

  it("実行中、版競合、応答待ち、空の履歴を移動前に拒否する", async () => {
    const { db, queue, send, cancel, request, close } = setup();
    try {
      await send(create);
      await send(begin);
      expect(await request(handoff)).toMatchObject({ code: "THREAD_BUSY" });
      await cancel(CHAT_SCOPE);
      expect(await request({ ...handoff, expectedRevision: 500 })).toMatchObject({
        code: "VERSION_CONFLICT",
      });
      expect(await request({ ...handoff, destination: { kind: "unfiled" } })).toMatchObject({
        code: "INVALID_COMMAND",
      });
      const sync = vi
        .spyOn(queue, "hasPendingSyncElicitationForThread")
        .mockImplementation((id) => id === "main");
      expect(await request(handoff)).toMatchObject({ code: "THREAD_BUSY" });
      sync.mockRestore();
      db.writer.exec("UPDATE messages SET text='' WHERE thread_id='chat'");
      expect(await request(handoff)).toMatchObject({ code: "INVALID_STATE" });
      expect(queue.getState().threads.chat?.projectId).toBe(CHAT_SCOPE);
    } finally {
      await close();
    }
  });

  it("送信保存の失敗なら新規作成・所属変更・副受付もロールバックする", async () => {
    const { db, queue, send, cancel, request, close } = setup();
    try {
      await send(begin);
      await cancel(CHAT_SCOPE);
      db.writer.exec(
        "CREATE TRIGGER fail_handoff BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'handoff failed'); END",
      );
      expect(
        await request({ ...handoff, destination: promote.destination }, "rollback"),
      ).toMatchObject({ t: "command.error" });
      expect(db.getCommandReceipt("rollback:move")).toBeNull();
      expect(queue.getState().projects.a).toBeUndefined();
      expect(db.readOrchestratorState().threads.chat?.projectId).toBe(CHAT_SCOPE);
    } finally {
      await close();
    }
  });

  it.each(["supervisor", "view"])("%s からのコマンドを拒否する", async (scope) => {
    const { request, close } = setup(scope as RemoteScope);
    try {
      expect(await request(handoff)).toMatchObject({ code: "REMOTE_SCOPE_FORBIDDEN" });
    } finally {
      await close();
    }
  });

  it("長い会話は最初の依頼、添付名、末尾を UTF-16 境界で残す", async () => {
    const { queue, db, send } = open();
    await send(begin);
    const chat = queue.getState().threads.chat;
    const first = db.listMessagesForThread("chat")[0];
    if (!chat || !first) throw new Error("Chat がありません");
    const text = chatHandoffPrompt(chat, [
      {
        ...first,
        attachments: [
          {
            name: "note.md",
            id: "n",
            kind: "file",
            byteLength: 1,
            sha256: "x",
            mimeType: "text/plain",
          },
        ],
      },
      { ...first, role: "assistant", text: "🙂".repeat(15000) },
      { ...first, role: "assistant", text: "最後の応答" },
    ]);
    expect(text).toContain("Attachments: note.md");
    expect(text).toContain("conversation omitted");
    expect(text).toContain("Assistant: 最後の応答");
    expect(text?.length).toBeLessThan(20500);
    expect(text).not.toMatch(/[\uD800-\uDFFF]/u);
  });
});

describe("RepoGroup の保存と配送", () => {
  const group = {
    type: "CreateRepoGroup",
    projectId: "@global",
    repoGroupId: "g",
    name: "案件",
    maxConcurrentWorkers: 1,
  } as const;
  const child = {
    type: "CreateProject",
    repoGroupId: "g",
    expectedGroupVersion: 1,
    projectId: "a",
    primaryThreadId: "main",
    name: "A",
  } as const;
  const intake = (dispatchId: string, text: string) =>
    ({
      type: "EnqueueProjectIntake",
      projectId: "@global",
      repoGroupId: "g",
      dispatchId,
      targets: [{ projectId: "a", text }],
    }) as const;
  const prompt = {
    type: "SendGroupPrompt",
    projectId: "@global",
    repoGroupId: "g",
    text: "共通：今週\n😀請求を直す\n検索を速く",
  } as const;
  async function groupSession(commandId: string = randomUUID()) {
    const h = open();
    await h.send(group);
    await h.send(child);
    await h.send({
      ...child,
      projectId: "b",
      primaryThreadId: "b-main",
      name: "/private/secret 質問ログ",
    });
    await h.send({ ...create, projectId: "other", primaryThreadId: "other-main" });
    await h.send({
      type: "ManageLibraryItem",
      projectId: "a",
      target: { kind: "project" },
      action: { kind: "rename", name: "請求" },
      expectedVersion: 0,
    });
    const res = await h.send({ ...prompt, draftId: commandId }, commandId);
    const threadId = res.state.repoGroups.g?.coordinatorThreadId;
    const msg = Object.values(res.state.messages).find((m) => m.threadId === threadId);
    if (!threadId || !msg) throw Error("発話がありません");
    const ids = { projectId: CHAT_SCOPE, threadId, turnId: msg.turnId };
    await h.queue.enqueue({
      source: "runtime",
      command: { type: "DispatchTurn", ...ids, engineSessionId: null },
    });
    await h.queue.enqueue({ source: "runtime", command: { type: "StartTurnStreaming", ...ids } });
    const mcp = new UdsMcpServer({
      mainDb: h.db,
      commandQueue: h.queue,
      sockPath: join(h.dir, "mcp.sock"),
      gitWorktree: new GitWorktreeService(),
    });
    const grant = mcp.issueCapabilityToken({ ...ids, role: "chat", trustLevel: "trusted" });
    const call = (name: string, args: Record<string, unknown> = {}) =>
      mcp.handleRequest({
        id: 1,
        token: grant.token,
        method: "tools/call",
        params: { name, arguments: args },
      });
    const start = prompt.text.indexOf("😀"),
      end = prompt.text.indexOf("検索");
    const targets = [
      { projectId: "a", startOffset: start, endOffset: end - 1 },
      { projectId: "b", startOffset: end, endOffset: prompt.text.length },
    ];
    const args = { originMessageId: msg.id, dispatchId: "split", targets, sharePreamble: true };
    return { ...h, mcp, grant, ids, call, args };
  }

  it("Group Coordinator は ACK 消失後の未編集の再送を再起動後も一度だけ受理する", async () => {
    const draftId = randomUUID();
    const h = await groupSession(draftId);
    await h.call("list_group_projects");
    const created = await h.call("create_project_and_dispatch", {
      originMessageId: h.args.originMessageId,
      dispatchId: "once",
      startOffset: 0,
      endOffset: prompt.text.length,
    });
    expect(created.result).toMatchObject({ structuredContent: { dispatchId: "once" } });
    await h.queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...h.ids } });
    const restarted = open(h.dir);
    const retry = await restarted.send({ ...prompt, draftId }, draftId);
    expect(retry).toMatchObject({ duplicate: true, events: [], outboxEffects: [], ops: [] });
    expect(restarted.queue.getActiveTurnForThread(h.ids.threadId)).toBeUndefined();
    expect(Object.keys(retry.state.projects)).toHaveLength(4);
    expect(Object.keys(retry.state.projectIntakeReceipts)).toHaveLength(1);
    expect(restarted.db.listMessagesForThread(h.ids.threadId).map((m) => m.id)).toEqual([
      h.args.originMessageId,
    ]);
    const nextId = randomUUID();
    const next = await restarted.send({ ...prompt, draftId: nextId }, nextId);
    expect(next.duplicate).toBe(false);
    const messages = restarted.db.listMessagesForThread(h.ids.threadId);
    expect(messages.map((m) => m.text)).toEqual([prompt.text, prompt.text]);
    expect(messages[1]?.id).not.toBe(h.args.originMessageId);
  });

  it("Group Coordinator の停止は対象ターンの途中の本文を保ち、他の操作と再発話を妨げない", async () => {
    const h = await groupSession();
    const { ids } = h;
    await h.call("list_group_projects");
    const cancel = {
      type: "CancelGroupCoordinatorTurn",
      projectId: "@global",
      repoGroupId: "g",
      turnId: ids.turnId,
    } as const;
    await h.send({ ...group, repoGroupId: "g2" });
    const other = await h.send({ ...prompt, repoGroupId: "g2" });
    const otherRoot = other.state.repoGroups.g2?.coordinatorThreadId ?? "";
    await expect(h.send({ ...cancel, repoGroupId: "g2" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(h.send({ ...cancel, projectId: "a" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(h.cancel(CHAT_SCOPE, ids.threadId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await h.queue.enqueue({
      source: "runtime",
      command: { type: "StartMessage", ...ids, messageId: "answer", role: "assistant" },
    });
    h.queue.setInflightMessagesProvider((turnId) =>
      turnId === ids.turnId ? [{ messageId: "answer", text: "途中😀" }] : [],
    );
    const view = {
      t: "requestGroupDetails",
      requestId: "r",
      view: "group",
      id: "g",
      coordinator: true,
      discoveries: false,
    } as const;
    expect(groupDetails(h.queue.getState(), view).coordinator).toMatchObject({
      busy: true,
      activeTurnId: ids.turnId,
    });
    const result = await h.send(cancel, "stop");
    // SessionManager はこの内部コマンドと TurnInterrupted を照合して ACP を止める。
    expect(result.command).toMatchObject({ ...ids, type: "CancelTurn" });
    expect(result.events.map((e) => e.eventType)).toContain("TurnInterrupted");
    for (const state of [result.state, h.db.readOrchestratorState()]) {
      expect(state.turns[ids.turnId]?.status).toBe("interrupted");
      expect(state.threads[ids.threadId]?.status).toBe("idle");
      expect(state.messages.answer).toMatchObject({ text: "途中😀", status: "interrupted" });
      expect(groupDetails(state, view).coordinator).toMatchObject({
        busy: false,
        activeTurnId: null,
      });
    }
    expect(h.queue.getActiveTurnForThread(otherRoot)).toBeDefined();
    expect((await h.call("send_to_project", h.args)).error?.code).toBe(-32004);
    await h.send(intake("after", "次の指示"));
    await h.send({ ...prompt, text: "再発話" });
    const next = h.queue.getActiveTurnForThread(ids.threadId);
    expect(next?.status).toBe("requested");
    expect((await h.send(cancel, "stop")).duplicate).toBe(true);
    expect(h.queue.getActiveTurnForThread(ids.threadId)?.id).toBe(next?.id);
  });

  it("Group Coordinator は初回発話だけで作成し @chats と汎用の操作から隔離する", async () => {
    const h = open();
    await h.send(group);
    await h.send(child);
    const details = {
      t: "requestGroupDetails",
      requestId: "r",
      view: "group",
      id: "g",
      discoveries: false,
    } as const;
    expect(
      groupDetails(h.queue.getState(), { ...details, coordinator: true }).coordinator?.messages,
    ).toEqual([]);
    await h.send({
      ...child,
      projectId: "new",
      primaryThreadId: "n",
      initialIntake: { dispatchId: "new", text: "起票" },
    });
    await h.send(intake("reply", "直接返信"));
    await h.send({
      type: "EnqueueProjectIntake",
      projectId: "@global",
      dispatchId: "global",
      targets: [{ projectId: "a", text: "グローバル" }],
    });
    expect(h.queue.getState().repoGroups.g?.coordinatorThreadId).toBeNull();
    const first = await h.send(prompt);
    const root = first.state.repoGroups.g?.coordinatorThreadId ?? "";
    expect(first.outboxEffects.map((e) => e.effectType)).toEqual(["START_TURN"]);
    expect(
      h.db.writer.prepare("SELECT role,project_id,read_only FROM threads WHERE id=?").get(root),
    ).toEqual({ role: "chat", project_id: null, read_only: 1 });
    for (const scope of [CHAT_SCOPE, "", "a"]) {
      const snapshot = h.db.readWorkspaceSnapshot(scope).state;
      expect(snapshot.threads[root]).toBeUndefined();
      expect(snapshot.threadSummaries?.[root]).toBeUndefined();
      expect(JSON.stringify(snapshot)).not.toContain("請求を直す");
    }
    expect(h.db.readThreadSummariesByIds([root])).toEqual([]);
    expect(groupDetails(first.state, details).coordinator).toBeUndefined();
    await expect(h.send({ ...move, threadId: root })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      h.send({
        type: "SendPrompt",
        projectId: CHAT_SCOPE,
        threadId: root,
        text: "x",
        userMessageId: "x",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      h.send({
        type: "ManageLibraryItem",
        projectId: CHAT_SCOPE,
        target: { kind: "chat", threadId: root },
        expectedVersion: 0,
        action: { kind: "archive" },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const id = h.queue.getActiveTurnForThread(root)?.id ?? "";
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "InterruptTurn",
        projectId: CHAT_SCOPE,
        threadId: root,
        turnId: id,
        reason: "cancelled",
        inflightMessages: [],
      },
    });
    await h.send({
      type: "UpdateRepoGroup",
      projectId: "@global",
      repoGroupId: "g",
      expectedVersion: 2,
      name: "更新",
    });
    h.db.close();
    const reopened = open(h.dir);
    const second = await reopened.send(prompt);
    expect(second.state.repoGroups.g?.coordinatorThreadId).toBe(root);
    expect(second.events.some((e) => e.eventType === "ThreadCreated")).toBe(false);
  });
  async function composeGroupPrompt(
    h: ReturnType<typeof open>,
    threadId: string,
    turnId: string,
    needsRehydration: boolean,
  ) {
    const root = h.queue.getState().threads[threadId];
    if (!root) throw Error("会話がありません");
    return composePromptForTurn(
      { commandQueue: h.queue, mainDb: h.db, contractVersion: 2 } as Parameters<
        typeof composePromptForTurn
      >[0],
      root,
      {
        catalogRole: "group_coordinator",
        needsRehydration,
        engine: "codex",
        client: { getCancelSemantics: () => "unknown", getModelSwitchMode: () => "unknown" },
      } as unknown as Parameters<typeof composePromptForTurn>[2],
      turnId,
      "/btw 置換しない",
      ".",
      null,
    );
  }

  it("Group Coordinator は再作成時だけ同じ会話の履歴を今回の配送原文から分離して復元する", async () => {
    const h = await groupSession();
    const { threadId } = h.ids;
    await h.send({
      type: "SendPrompt",
      projectId: "a",
      threadId: "main",
      turnId: "private-turn",
      userMessageId: "private-user",
      text: "子案件の秘密",
    });
    for (const role of ["thought", "assistant"] as const) {
      await h.queue.enqueue({
        source: "runtime",
        command: { type: "StartMessage", ...h.ids, messageId: role, role },
      });
      await h.queue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteMessage",
          ...h.ids,
          messageId: role,
          text: role === "thought" ? "内部の思考" : "請求と検索のどちらですか？",
        },
      });
    }
    await h.queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...h.ids } });
    const restarted = open(h.dir);
    const text = " 前者です😀\n  ";
    await restarted.send({ ...prompt, text });
    const current = restarted.db.listMessagesForThread(threadId).at(-1);
    if (!current) throw Error("発話がありません");
    const live = await composeGroupPrompt(restarted, threadId, current.turnId, false);
    expect(live.body).not.toContain("どちらですか");
    const restored = await composeGroupPrompt(restarted, threadId, current.turnId, true);
    expect(restored.body).toContain(JSON.stringify({ role: "user", text: prompt.text }));
    expect(restored.body).toContain(
      JSON.stringify({ role: "assistant", text: "請求と検索のどちらですか？" }),
    );
    expect(restored.body).not.toMatch(/子案件の秘密|内部の思考|spawn_worker|Shared Context/);
    expect(restored.body).not.toContain(h.args.originMessageId);
    expect(restored.body.match(/前者です/g)).toHaveLength(1);
    expect(restored.body.endsWith(`originMessageId=${current.id}\n${text}`)).toBe(true);
    expect(restored.body.endsWith(live.body)).toBe(true);
    expect(restored.promptBlocks).toEqual([{ type: "text", text: restored.body }]);
  });

  it("Group Coordinator の復元は長い履歴でも最新の確認を残し、原文を削らない", async () => {
    const h = await groupSession();
    for (let i = 0; i < 10; i++) {
      const messageId = `long-${i}`;
      await h.queue.enqueue({
        source: "runtime",
        command: { type: "StartMessage", ...h.ids, messageId, role: "assistant" },
      });
      await h.queue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteMessage",
          ...h.ids,
          messageId,
          text: `${"😀".repeat(1800)}確認 ${i}?`,
        },
      });
    }
    await h.queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...h.ids } });
    const text = "今回の発話".repeat(1000);
    await h.send({ ...prompt, text });
    const { threadId } = h.ids;
    const turnId = h.queue.getActiveTurnForThread(threadId)?.id ?? "";
    const live = await composeGroupPrompt(h, threadId, turnId, false);
    const restored = await composeGroupPrompt(h, threadId, turnId, true);
    expect(restored.body.length - live.body.length).toBeLessThanOrEqual(24_000);
    expect(restored.body).not.toMatch(/確認 0\?|[\uD800-\uDFFF]|\\u[dD][89a-fA-F][a-fA-F0-9]{2}/u);
    expect(restored.body).toContain("確認 9?");
    expect(restored.body.endsWith(text)).toBe(true);
  });

  it("Group Coordinator は現在の人間発話だけを取り次ぎ、ホスト操作と誤ったロールの権限を拒否する", async () => {
    const h = await groupSession();
    const composed = await composeGroupPrompt(h, h.ids.threadId, h.ids.turnId, false);
    expect(composed.body).toContain("list_group_projects");
    expect(
      composed.body.endsWith(`originMessageId=${h.args.originMessageId}\n${prompt.text}`),
    ).toBe(true);
    expect(composed.body).not.toMatch(/secret|置換しない|spawn_worker/);
    for (const toolKind of ["read", "write", "execute", "delete", "move"]) {
      expect(
        evaluatePermissionPolicyDetailed({
          catalogRole: "group_coordinator",
          role: "chat",
          readOnly: true,
          toolName: toolKind,
          toolKind,
          worktreePath: h.dir,
          permissionMode: "auto_trusted",
          trustLevel: "trusted",
        }).outcome,
      ).toBe("deny_coordinator");
    }
    const wrong = h.mcp.issueCapabilityToken({
      ...h.ids,
      projectId: "a",
      role: "coordinator",
      trustLevel: "trusted",
    });
    expect(
      (await h.mcp.handleRequest({ id: 2, method: "tools/list", token: wrong.token })).error?.code,
    ).toBe(-32004);
    const missing = h.mcp.issueCapabilityToken({ ...h.ids, role: "chat" });
    expect(missing.trustLevel).toBe("untrusted");
    await h.send({
      type: "ManageLibraryItem",
      projectId: "@global",
      target: { kind: "repo_group", repoGroupId: "g" },
      action: { kind: "archive" },
      expectedVersion: 0,
    });
    expect((await h.call("list_group_projects")).error?.code).toBe(-32004);
  });

  it("Group Coordinator の専用許可リストと台帳はツール・タイトル・出所を隔離する", async () => {
    const h = await groupSession();
    const { call, args, grant, ids } = h;
    const list = await h.mcp.handleRequest({ id: 1, method: "tools/list", token: grant.token });
    expect(list.result).toMatchObject({
      tools: [
        "list_group_projects",
        "create_project_and_dispatch",
        "send_to_project",
        "propose_project_close",
      ].map((name) => ({ name })),
    });
    for (const tool of [
      "spawn_worker",
      "fork_arena",
      "steer_worker",
      "run_integration_train",
      "propose_goal",
      "propose_subscription",
      "present_html",
      "request_privileged_command",
      "read_repo_file",
    ])
      expect((await call(tool)).error?.code).toBe(-32004);
    expect((await call("send_to_project", args)).error?.code).toBe(-32004);
    grant.trustLevel = "untrusted";
    const projects = await call("list_group_projects");
    expect(projects.result).toMatchObject({
      structuredContent: {
        projects: [
          { projectId: "a", title: "請求", workers: 0 },
          { projectId: "b", title: "untrusted" },
        ],
      },
    });
    expect(JSON.stringify(projects)).not.toMatch(/other|private|secret|質問|ログ|請求を直す/);
    expect((await call("send_to_project", args)).error?.code).toBe(-32004);
    grant.trustLevel = "trusted";
    expect((await call("send_to_project", args)).error?.code).toBe(-32004);
    await call("list_group_projects");
    for (const tool of ["send_to_project", "create_project_and_dispatch"]) {
      for (const originMessageId of [null, "bogus", undefined])
        expect((await call(tool, { ...args, originMessageId })).error?.code).toBe(-32004);
    }
    expect(
      (
        await call("propose_project_close", {
          originMessageId: args.originMessageId,
          projectId: "other",
        })
      ).error?.code,
    ).toBe(-32004);
    const state = h.queue.getState();
    const turn = state.turns[ids.turnId];
    if (!turn) throw new Error("ターンがありません");
    const action = {
      type: "GroupCoordinatorAction",
      ...ids,
      projectId: "@global",
      repoGroupId: "g",
      originMessageId: args.originMessageId,
      trustLevel: "trusted",
      ledgerTrust: "trusted",
      tool: "send_to_project",
      args,
    } as const;
    const ctx = { now: Date.now(), nextId: randomUUID, commandId: "verify" };
    expect(() =>
      decide(
        { ...state, turns: { ...state.turns, [ids.turnId]: { ...turn, trustLevel: "untrusted" } } },
        action,
        ctx,
      ),
    ).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
    expect(() => decide(state, { ...action, ledgerTrust: "untrusted" }, ctx)).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
    const close = await call("propose_project_close", {
      originMessageId: args.originMessageId,
      projectId: "a",
    });
    expect(close.result).toMatchObject({ structuredContent: { proposed: true } });
    for (const state of [h.queue.getState(), h.db.readOrchestratorState()]) {
      expect(state.projects.a?.library?.status).not.toBe("archived");
      expect(
        groupDetails(state, {
          t: "requestGroupDetails",
          id: "g",
          requestId: "test",
          view: "group",
          discoveries: false,
        }).closeProposals,
      ).toEqual(["a"]);
      expect(state.groupLedger?.a?.confirmedTitle).toBe("請求");
    }
    await h.queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...ids } });
    expect((await call("send_to_project", args)).error?.code).toBe(-32004);
    await h.send({ type: "CloseProject", projectId: "a" });
    for (const restored of [h.queue.getState(), h.db.readOrchestratorState()]) {
      expect(restored.groupLedger?.a?.closeGroupId).toBeUndefined();
      expect(restored.groupLedger?.a?.confirmedTitle).toBe("請求");
    }
  });
  it("Group Coordinator の原文分割は UTF-16 と全宛先を検査し、非割り込みで一度だけ補充する", async () => {
    const h = await groupSession();
    const { call, args } = h;
    await call("list_group_projects");
    const [a, b] = args.targets;
    if (!a || !b) throw Error("宛先なし");
    for (const patch of [
      { projectId: "a" },
      { projectId: "other" },
      { startOffset: a.startOffset + 1 },
      { startOffset: -1 },
      { startOffset: 0.5 },
      { startOffset: a.endOffset - 1 },
      { startOffset: b.endOffset },
      { endOffset: b.endOffset + 1 },
    ]) {
      expect(
        (await call("send_to_project", { ...args, targets: [a, { ...b, ...patch }] })).error,
      ).toBeDefined();
      expect(h.db.writer.prepare("SELECT COUNT(*) AS n FROM project_intakes").get()).toEqual({
        n: 0,
      });
    }
    const ids = { projectId: "a", threadId: "main" };
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        ...ids,
        turnId: "auto",
        userMessageId: "external",
        triggerKind: "inbox",
        trustLevel: "untrusted",
        text: "外部通知",
      },
    });
    const sent = await call("send_to_project", args);
    expect(sent.result).toMatchObject({ structuredContent: { dispatchId: "split" } });
    expect(h.queue.getActiveTurnForThread("main")?.id).toBe("auto");
    expect((await call("send_to_project", { ...args, targets: [b, a] })).result).toEqual(
      sent.result,
    );
    expect((await call("send_to_project", { ...args, targets: [a] })).error?.message).toBe(
      "DISPATCH_ID_CONFLICT",
    );
    const rows = h.db.writer
      .prepare(
        "SELECT body_text,origin_kind,origin_message_id FROM project_intakes ORDER BY project_id",
      )
      .all() as { body_text: string }[];
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(row).toMatchObject({
        origin_kind: "group_coordinator",
        origin_message_id: args.originMessageId,
      });
    expect(rows[0]?.body_text).toMatch(
      /^共通：今週\n担当は「請求」。Project .*配送済み。\n😀請求を直す$/,
    );
    expect(rows[1]?.body_text).toMatch(/請求 は別の Project に配送済み。\n検索を速く$/);
    expect(rows[1]?.body_text).not.toContain("😀請求を直す");
    expect(rows[0]?.body_text).not.toMatch(/検索|secret/);
    await h.cancel("a", "main");
    const delivered = await h.queue.enqueue({
      source: "runtime",
      command: { type: "StartIntakeTurn", ...ids },
    });
    expect(h.queue.getActiveTurnForThread("main")?.trustLevel).toBe("untrusted");
    expect(delivered.events.some((e) => e.eventType === "AutonomousLoopResumed")).toBe(false);
    expect(
      h.db.readEventsSince("a", 0).filter((e) => e.eventType === "AutonomousLoopResumed"),
    ).toHaveLength(1);
  });
  it.each(["send_to_project", "create_project_and_dispatch"])(
    "Group Coordinator は %s の後に別の配送 ID やツールでも同じ発話を再分割できない",
    async (first) => {
      const h = await groupSession();
      await h.call("list_group_projects");
      const [a, b] = h.args.targets;
      if (!a || !b) throw Error("宛先なし");
      const original = { originMessageId: h.args.originMessageId, dispatchId: "first" };
      const firstArgs =
        first === "send_to_project"
          ? { ...original, targets: [a] }
          : { ...original, startOffset: a.startOffset, endOffset: a.endOffset };
      const sent = await h.call(first, firstArgs);
      expect(sent.result).toBeDefined();
      const before = h.queue.getState();
      const overlap = { startOffset: a.endOffset - 1, endOffset: b.endOffset };
      const retry = { originMessageId: original.originMessageId, dispatchId: "retry" };
      for (const [tool, args] of [
        ["send_to_project", { ...retry, targets: [{ ...b, ...overlap }] }],
        ["create_project_and_dispatch", { ...retry, ...overlap }],
      ] as const) {
        expect((await h.call(tool, args)).error?.message).toBe("OVERLAPPING_INTAKE_RANGES");
        const restored = h.db.readOrchestratorState();
        expect(() =>
          decide(
            restored,
            {
              ...h.ids,
              projectId: "@global",
              type: "GroupCoordinatorAction",
              tool,
              repoGroupId: "g",
              originMessageId: original.originMessageId,
              trustLevel: "trusted",
              ledgerTrust: "trusted",
              args,
            },
            { now: Date.now(), nextId: randomUUID, commandId: "restored" },
          ),
        ).toThrow("OVERLAPPING_INTAKE_RANGES");
      }
      expect((await h.call("send_to_project", { ...retry, targets: [b] })).error?.message).toBe(
        "ORIGIN_ALREADY_DISPATCHED",
      );
      if (first === "send_to_project")
        expect(
          (await h.call("send_to_project", { ...retry, targets: [{ ...b, projectId: "a" }] })).error
            ?.message,
        ).toBe("DUPLICATE_INTAKE_TARGET");
      expect((await h.call(first, firstArgs)).result).toEqual(sent.result);
      const after = h.db.readOrchestratorState();
      expect(after.groupDispatchReceipts).toEqual(before.groupDispatchReceipts);
      expect(Object.keys(after.projects)).toEqual(Object.keys(before.projects));
      expect(Object.keys(after.projectIntakeReceipts)).toHaveLength(1);
      expect(Object.keys(after.inboxItems)).toHaveLength(1);
    },
  );

  it("Group Coordinator は既存と新規の担当範囲を一括確定し、取り消し時はどちらも残さない", async () => {
    const h = await groupSession();
    await h.call("list_group_projects");
    const [a, b] = h.args.targets;
    if (!a || !b) throw Error("宛先なし");
    const fresh = { createProject: true, startOffset: b.startOffset, endOffset: b.endOffset };
    const batch = { ...h.args, targets: [a, fresh] };
    for (const bad of [
      { ...fresh, startOffset: a.endOffset - 1 },
      { ...fresh, projectId: "b" },
      { ...fresh, createProject: false },
    ]) {
      expect(
        (await h.call("send_to_project", { ...batch, targets: [a, bad] })).error,
      ).toBeDefined();
    }
    const enqueue = h.queue.enqueue.bind(h.queue);
    const spy = vi.spyOn(h.queue, "enqueue").mockImplementationOnce((input) =>
      enqueue({
        ...input,
        beforeCommitHook: (state, events) => {
          h.grant.trustLevel = "untrusted";
          input.beforeCommitHook?.(state, events);
        },
      }),
    );
    expect((await h.call("send_to_project", batch)).error?.code).toBe(-32004);
    spy.mockRestore();
    h.grant.trustLevel = "trusted";
    const rolledBack = h.db.readOrchestratorState();
    expect(Object.keys(rolledBack.projects)).toHaveLength(3);
    expect(rolledBack.projectIntakeReceipts).toEqual({});
    expect(rolledBack.inboxItems).toEqual({});
    expect(rolledBack.groupDispatchReceipts).toEqual({});
    await h.call("list_group_projects");
    const sent = await h.call("send_to_project", batch);
    expect(sent.result).toBeDefined();
    expect((await h.call("send_to_project", { ...batch, targets: [fresh, a] })).result).toEqual(
      sent.result,
    );
    expect(
      (
        await h.call("send_to_project", {
          ...batch,
          targets: [a, { ...fresh, startOffset: b.startOffset + 1 }],
        })
      ).error?.message,
    ).toBe("DISPATCH_ID_CONFLICT");
    const state = h.db.readOrchestratorState();
    const receipt = state.groupDispatchReceipts.split;
    const newId = receipt?.deliveries[1]?.projectId;
    if (!newId) throw Error("新しい宛先がありません");
    expect(receipt?.allocation).toEqual({
      sharedEndOffset: a.startOffset,
      spans: [
        {
          ...a,
          createProject: false,
          after: [],
          releaseGate: "landed",
          wireBodySha256: sha256Hex("共通：今週\n😀請求を直す"),
        },
        {
          ...fresh,
          projectId: newId,
          after: [],
          releaseGate: "landed",
          wireBodySha256: sha256Hex("共通：今週\n検索を速く"),
        },
      ],
    });
    expect(Object.keys(state.projects)).toHaveLength(4);
    expect(state.projects[newId]).toMatchObject({
      repoGroupId: "g",
      name: "検索を速く",
      maxConcurrentWorkers: 1,
    });
    expect(Object.keys(state.inboxItems)).toHaveLength(2);
    const rows = h.db.writer.prepare("SELECT project_id,body_text FROM project_intakes").all() as {
      project_id: string;
      body_text: string;
    }[];
    expect(rows).toHaveLength(2);
    const body = (id: string) => rows.find((r) => r.project_id === id)?.body_text;
    const label = body(newId)?.match(
      /^共通：今週\n担当は「(Project [a-f0-9]+)」。請求 は別の Project に配送済み。\n検索を速く$/u,
    )?.[1];
    expect(label).toBeTruthy();
    expect(body("a")).toBe(
      `共通：今週\n担当は「請求」。${label} は別の Project に配送済み。\n😀請求を直す`,
    );
  });

  it("配送ターンで別件も閉じたとき、その失敗やマージ済み PR を配送結果に含めない", async () => {
    const h = await groupSession();
    const run = (command: import("@anyprojects/contracts").Command) =>
      h.queue.enqueue({ source: "runtime", command });
    const child = { projectId: "a", threadId: "main" };
    const update = (
      coordinatorTurnId: string,
      ...updates: import("@anyprojects/contracts").WorkRequestUpdate[]
    ) =>
      run({
        type: "UpdateWorkRequests",
        projectId: child.projectId,
        coordinatorThreadId: child.threadId,
        coordinatorTurnId,
        trustLevel: "trusted",
        updates,
      });
    const old = { ...child, turnId: "old" };
    await h.send({ type: "SendPrompt", ...old, userMessageId: "prior", text: "別件" });
    await run({ type: "DispatchTurn", ...old, engineSessionId: null });
    await update(old.turnId, { action: "create", title: "別件", userMessageId: "prior" });
    const other = h.queue.getState().promptIntakes.prior?.workRequestId;
    if (!other) throw Error("別件なし");
    await run({ type: "CompleteTurn", ...old });
    await h.send({ type: "CreateThread", projectId: "a", threadId: "worker", title: "別件の担当" });
    await h.call("list_group_projects");
    expect((await h.call("send_to_project", h.args)).error).toBeUndefined();
    await run({ type: "CompleteTurn", ...h.ids });
    await run({ type: "StartIntakeTurn", ...child });
    const turnId = h.queue.getActiveTurnForThread(child.threadId)?.id;
    const userMessageId = h.db
      .listMessagesForThread(child.threadId)
      .find((m) => m.turnId === turnId)?.id;
    if (!turnId || !userMessageId) throw Error("配達なし");
    await run({ type: "DispatchTurn", ...child, turnId, engineSessionId: null });
    await update(
      turnId,
      { action: "create", title: "配送分", userMessageId },
      { action: "close", workRequestId: other, summary: "別件失敗", outcome: "failed" },
    );
    const workRequestId = h.queue.getState().promptIntakes[userMessageId]?.workRequestId;
    if (!workRequestId) throw Error("配送分なし");
    await update(turnId, { action: "close", workRequestId, summary: "配送分完了" });
    const completed = await run({ type: "CompleteTurn", ...child, turnId });
    const state = h.db.readOrchestratorState();
    const unrelated = state.workRequests[other];
    if (!unrelated) throw Error("別件なし");
    expect(unrelated.latestCoordinatorTurnId).toBe(turnId);
    const projection = groupProjection(
      {
        ...state,
        workRequests: { ...state.workRequests, [other]: { ...unrelated, threadIds: ["worker"] } },
        prs: {
          worker: [
            {
              threadId: "worker",
              repoId: "r",
              prUrl: "https://github.com/acme/repo/pull/91",
              branchName: "other",
              title: "別件",
              createdAt: 1,
              mergedAt: 2,
            },
          ],
        },
      },
      false,
      "@global",
    );
    for (const cards of [
      projection.projectIntakes,
      changedIntakeCards(completed).get("a")?.projectIntakes,
    ]) {
      expect(Object.values(cards ?? {}).find((c) => c.projectId === "a")).toMatchObject({
        status: "completed",
        result: { mergedPrNumbers: [], landedShas: [] },
      });
    }
  });

  it.each(["completed", "cancelled", "failed"] as const)(
    "配達先の %s を元発話に投影し、再起動と旧版のイベント再生でも結果を取り違えない",
    async (outcome) => {
      const h = await groupSession();
      await h.call("list_group_projects");
      expect((await h.call("send_to_project", h.args)).error).toBeUndefined();
      await h.queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...h.ids } });
      const projectId = outcome === "cancelled" ? "b" : "a";
      const threadId = projectId === "b" ? "b-main" : "main";
      const run = (command: import("@anyprojects/contracts").Command) =>
        h.queue.enqueue({ source: "runtime", command });
      await run({ type: "StartIntakeTurn", projectId, threadId });
      const turnId = h.queue.getActiveTurnForThread(threadId)?.id;
      const userMessageId = h.db.listMessagesForThread(threadId)[0]?.id;
      if (!turnId || !userMessageId) throw Error("配達なし");
      const ids = { projectId, threadId, turnId };
      await run({ type: "DispatchTurn", ...ids, engineSessionId: null });
      await run({
        type: "UpdateWorkRequests",
        projectId,
        coordinatorThreadId: threadId,
        coordinatorTurnId: turnId,
        trustLevel: "trusted",
        updates: [{ action: "create", title: "子の非公開作業", userMessageId }],
      });
      const workRequestId = h.queue.getState().promptIntakes[userMessageId]?.workRequestId;
      if (!workRequestId) throw Error("作業なし");
      await run({ type: "CompleteTurn", ...ids });
      const before = h.queue.getState();
      const close = await h.send({
        type: "CloseWorkRequest",
        projectId,
        workRequestId,
        ...(outcome === "completed" ? {} : { outcome }),
      });
      const event = close.events.find((e) => e.eventType === "WorkRequestUpserted");
      if (!event?.payload.workRequest.closure) throw Error("クローズなし");
      const wr = event.payload.workRequest;
      expect(event.projectId).toBe(projectId);
      expect(wr.closure?.outcome).toBe(outcome);
      const cards = (state: typeof before) =>
        Object.values(groupProjection(state, false, "@global").projectIntakes ?? {}).filter(
          (c) => c.projectId === projectId,
        );
      expect(cards(before)).toMatchObject([
        { status: "running", originMessageId: h.args.originMessageId },
      ]);
      const expected = {
        originMessageId: h.args.originMessageId,
        status: outcome,
        result: {
          projectName: projectId === "a" ? "請求" : null,
          mergedPrNumbers: [],
          landedShas: [],
        },
      };
      for (const state of [
        applyEventToState(before, event),
        close.state,
        h.db.readOrchestratorState(),
      ]) {
        expect(cards(state)).toMatchObject([expected]);
        expect(groupProjection(state, true, "a").projectIntakes).toBeUndefined();
        expect(
          Object.values(state.turns).filter((t) => t.threadId === h.ids.threadId),
        ).toHaveLength(1);
      }
      expect(
        Object.values(changedIntakeCards(close).get(projectId)?.projectIntakes ?? {}),
      ).toMatchObject([expected]);
      const patch = changedIntakeCards(close).get(projectId);
      expect(
        scopedOps(close.state, true, projectId, [{ op: "repoGroups.changed", ...patch }]),
      ).toEqual([]);
      const renamed = await h.send({
        type: "ManageLibraryItem",
        projectId,
        target: { kind: "project" },
        action: { kind: "rename", name: "確認済み" },
        expectedVersion: projectId === "a" ? 1 : 0,
      });
      expect(
        Object.values(changedIntakeCards(renamed).get(projectId)?.projectIntakes ?? {}),
      ).toMatchObject([{ status: outcome, result: { projectName: "確認済み" } }]);
      const { outcome: stored, ...legacy } = event.payload.workRequest.closure;
      expect(stored).toBe(outcome);
      const old = { ...wr, closure: legacy };
      h.db.writer
        .prepare("UPDATE work_requests SET data_json = ? WHERE id = ?")
        .run(JSON.stringify(old), wr.id);
      for (const state of [
        applyEventToState(before, { ...event, payload: { workRequest: old } }),
        h.db.readOrchestratorState(),
      ]) {
        expect(state.workRequests[wr.id]?.closure).not.toHaveProperty("outcome");
        expect(cards(state)).toMatchObject([{ status: "outcome_unknown" }]);
      }
      const text = `${JSON.stringify({ project: "確認済み", outcome })}\n結果を確認したい`;
      await h.send({ ...prompt, text });
      const next = h.queue.getActiveTurnForThread(h.ids.threadId);
      expect(next?.triggerKind).toBe("user");
      if (!next) throw Error("相談なし");
      const restored = await composeGroupPrompt(h, h.ids.threadId, next.id, true);
      expect(restored.body.endsWith(text)).toBe(true);
      expect(restored.body).not.toMatch(
        /子の非公開作業|private\/secret|mergedPrNumbers|landedShas|split/,
      );
    },
  );

  it("元発話が直近 40 件から外れても配送の投影は残り、会話の履歴にカードを加えない", async () => {
    const h = await groupSession();
    await h.call("list_group_projects");
    expect((await h.call("send_to_project", h.args)).error).toBeUndefined();
    const state = h.db.readOrchestratorState();
    const original = state.messages[h.args.originMessageId];
    if (!original) throw Error("元発話なし");
    const messages = { ...state.messages };
    const read = () =>
      groupDetails(
        { ...state, messages },
        {
          t: "requestGroupDetails",
          view: "group",
          id: "g",
          requestId: "root",
          coordinator: true,
          discoveries: false,
        },
      ).coordinator?.messages;
    expect(read()?.[0]?.id).toBe(original.id);
    for (let n = 1; n <= 40; n++) {
      const id = `later-${n}`;
      messages[id] = { ...original, id, ordinal: (original.ordinal ?? 0) + n, text: id };
    }
    expect(read()).toHaveLength(40);
    expect(read()?.[0]?.id).toBe("later-1");
    const projection = groupProjection({ ...state, messages }, false, "@global");
    expect(Object.values(projection.projectIntakes ?? {}).map((c) => c.originMessageId)).toEqual([
      original.id,
      original.id,
    ]);
    expect(JSON.stringify(read())).not.toMatch(/dispatchId|originMessageId|excerpt/);
  });

  it("Group Coordinator は子の完了、質問、権限、判断、購読、クローズで再起動しない", async () => {
    const h = await groupSession();
    await h.queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...h.ids } });
    const scheduler = new InboxScheduler({ mainDb: h.db, commandQueue: h.queue });
    const started: string[] = [];
    const stop = h.queue.onCommitted((r) => {
      for (const e of r.events)
        if (e.eventType === "TurnRequested") started.push(e.payload.turn.threadId);
    });
    try {
      await h.send({ type: "CreateThread", projectId: "a", threadId: "worker", title: "担当" });
      const ids = { projectId: "a", threadId: "main", turnId: "child" };
      await h.send({ ...ids, type: "SendPrompt", userMessageId: "user", text: "依頼" });
      await h.queue.enqueue({
        source: "runtime",
        command: { type: "DispatchTurn", ...ids, engineSessionId: null },
      });
      await h.queue.enqueue({ source: "runtime", command: { type: "StartTurnStreaming", ...ids } });
      await h.queue.enqueue({
        source: "runtime",
        command: {
          type: "RequestPermission",
          ...ids,
          permissionId: "perm",
          engineGeneration: 1,
          acpRequestId: "acp",
          toolName: "read",
          toolKind: "read",
          inputSummary: "許可",
        },
      });
      await h.send({
        type: "ResolvePermission",
        projectId: "a",
        permissionId: "perm",
        decision: "denied",
      });
      await h.queue.enqueue({
        source: "runtime",
        command: {
          type: "EscalateDecision",
          projectId: "a",
          decisionId: "question",
          question: "確認",
          options: [{ id: "done", label: "済", action: "dismiss", riskLevel: "low" }],
          blockedThreadIds: ["worker"],
        },
      });
      for (const kind of ["worker_question", "worker_finished", "subscription"] as const)
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "EnqueueInboxItem",
            projectId: "a",
            threadId: "main",
            itemId: kind,
            kind,
            refId: kind,
            refRev: 1,
            wakes: true,
            summary: "内容",
          },
        });
      await h.queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...ids } });
      await h.send({ type: "CloseProject", projectId: "b" });
      await scheduler.flushInboxNow("a", "main");
      expect(started).toContain("main");
      expect(started).not.toContain(h.ids.threadId);
      expect(
        Object.values(h.queue.getState().turns).filter((t) => t.threadId === h.ids.threadId),
      ).toHaveLength(1);
      expect(h.queue.getPendingInboxItemsForThread(h.ids.threadId)).toEqual([]);
    } finally {
      stop();
      scheduler.close();
    }
  });

  it("Group Coordinator の継承起票は初回配送と同時に確定し、同一配送の再送で増えない", async () => {
    const h = await groupSession();
    await h.call("list_group_projects");
    const args = {
      originMessageId: h.args.originMessageId,
      dispatchId: "once",
      startOffset: 0,
      endOffset: prompt.text.length,
    };
    // 確定の直前で capability を失効させ、起票と初回配送の両方がロールバックされることを検査する。
    const enqueue = h.queue.enqueue.bind(h.queue);
    const spy = vi.spyOn(h.queue, "enqueue").mockImplementationOnce((input) =>
      enqueue({
        ...input,
        beforeCommitHook: (state, events) => {
          h.grant.trustLevel = "untrusted";
          input.beforeCommitHook?.(state, events);
        },
      }),
    );
    expect((await h.call("create_project_and_dispatch", args)).error?.code).toBe(-32004);
    spy.mockRestore();
    h.grant.trustLevel = "trusted";
    const rolledBack = h.db.readOrchestratorState();
    expect(Object.keys(rolledBack.projects)).toHaveLength(3);
    expect(Object.keys(rolledBack.projectIntakeReceipts)).toHaveLength(0);
    expect(rolledBack.groupDispatchReceipts.once).toBeUndefined();
    await h.call("list_group_projects");
    const result = await h.call("create_project_and_dispatch", args);
    expect(result.result).toMatchObject({ structuredContent: { dispatchId: "once" } });
    expect((await h.call("create_project_and_dispatch", args)).result).toEqual(result.result);
    const state = h.db.readOrchestratorState();
    const receipt = state.groupDispatchReceipts.once;
    expect(receipt).toMatchObject({
      originKind: "group_coordinator",
      originMessageId: args.originMessageId,
    });
    expect(state.projects[receipt?.deliveries[0]?.projectId ?? ""]).toMatchObject({
      repoGroupId: "g",
      maxConcurrentWorkers: 1,
    });
    expect(Object.keys(state.projects)).toHaveLength(4);
    expect(Object.keys(state.projectIntakeReceipts)).toHaveLength(1);
    expect(Object.keys(state.inboxItems)).toHaveLength(1);
  });

  it("一文での起票を再起動後に再送しても ID と複製済みの設定を保つ", async () => {
    const h = open();
    await h.send({
      ...group,
      worktreeSetupScript: "echo test",
      repositories: [
        {
          id: "r",
          kind: "git",
          rootPath: "/src",
          defaultBaseBranch: "main",
          isPrimary: true,
          verificationSpec: {
            commands: [{ id: "test", label: "test", executable: "pnpm", args: ["test"] }],
            surfaceGlobs: ["**"],
            testGlobs: ["*.test.ts"],
          },
        },
      ],
    });
    const cmd = {
      type: "CreateProject",
      repoGroupId: "g",
      expectedGroupVersion: 1,
      initialIntake: { dispatchId: "once", text: "\n  調査する\n詳細" },
    } as const;
    const first = await h.send(cmd);
    const receipt = first.state.groupDispatchReceipts.once;
    const dst = receipt?.deliveries[0];
    if (!dst) throw new Error("配送先なし");
    expect(first.state.projects[dst.projectId]).toMatchObject({
      repoGroupId: "g",
      name: "調査する",
      worktreeSetupScript: "echo test",
    });
    const copy = Object.values(first.state.repositories)[0];
    expect(copy?.groupRepoId).toBe("r");
    expect(h.db.readSidebar().projects[dst.projectId]?.repoGroupId).toBe("g");
    expect(h.db.listRepositories(dst.projectId)[0]?.groupRepoId).toBe("r");
    expect(h.db.listActiveProjectRepositories()[0]?.groupRepoId).toBe("r");
    const snapshot = h.db.readWorkspaceSnapshot(dst.projectId).state;
    expect(snapshot.projects[dst.projectId]?.repoGroupId).toBe("g");
    expect(snapshot.repositories[copy?.id ?? ""]?.groupRepoId).toBe("r");
    expect(first.state.verificationSpecs[copy?.id ?? ""]?.specHash).toHaveLength(64);
    h.db.close();
    const restart = open(h.dir);
    const again = await restart.send(cmd);
    expect(again.events).toHaveLength(0);
    expect(again.state.groupDispatchReceipts.once).toEqual(receipt);
    expect(again.state.repositories[copy?.id ?? ""]?.groupRepoId).toBe("r");
    for (const table of ["projects", "threads", "project_intakes", "coordinator_inbox"])
      expect(restart.db.writer.prepare(`SELECT COUNT(*) n FROM ${table}`).get()).toEqual({ n: 1 });
    await expect(
      restart.send({ ...cmd, initialIntake: { dispatchId: "once", text: "変更" } }),
    ).rejects.toMatchObject({ details: { reason: "DISPATCH_ID_CONFLICT" } });
  });
  it("所属は明示的に変更し、設定は CAS で同時に更新する", async () => {
    const h = open();
    await h.send(create);
    expect(h.db.writer.prepare("SELECT repo_group_id FROM projects").get()).toEqual({
      repo_group_id: null,
    });
    await h.send({ ...group, type: "CreateRepoGroupFromProject", projectId: "a" });
    const settings = {
      type: "UpdateProjectSettings",
      projectId: "a",
      worktreeCopyPaths: ["a.txt"],
      alsoUpdateGroupDefault: true,
      expectedRepoGroupId: "g",
      expectedGroupVersion: 1,
    } as const;
    await h.send(settings);
    await expect(h.send(settings)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(h.db.readOrchestratorState().repoGroups.g?.worktreeCopyPaths).toEqual(["a.txt"]);
    await h.send({ type: "AssignProjectRepoGroup", projectId: "a", repoGroupId: null });
    expect(h.db.readOrchestratorState().projects.a?.repoGroupId).toBeFalsy();
  });
  it("同じ版の別グループに移動した後は設定と検証仕様の反映を両方拒否する", async () => {
    const h = open();
    const repository = {
      kind: "git",
      rootPath: "/src",
      defaultBaseBranch: "main",
      isPrimary: true,
    } as const;
    await h.send({ ...group, repositories: [{ ...repository, id: "r1" }] });
    await h.send({ ...group, repoGroupId: "other", repositories: [{ ...repository, id: "r2" }] });
    const created = await h.send(child);
    const repoId = Object.values(created.state.repositories)[0]?.id;
    if (!repoId) throw new Error("複製先なし");
    const checked = {
      projectId: "a",
      alsoUpdateGroupDefault: true,
      expectedRepoGroupId: "g",
      expectedGroupVersion: 1,
    } as const;
    const settings = {
      ...checked,
      type: "UpdateProjectSettings",
      worktreeSetupScript: "echo original",
    } as const;
    const spec = {
      ...checked,
      type: "UpdateRepositoryVerificationSpec",
      repoId,
      commands: [{ id: "test", label: "test", executable: "pnpm", args: ["test"] }],
      surfaceGlobs: ["**"],
      testGlobs: ["*.test.ts"],
    } as const;
    await h.send({
      type: "AssignProjectRepoGroup",
      projectId: "a",
      repoGroupId: "other",
      expectedGroupVersion: 1,
      repositoryLinks: { [repoId]: "r2" },
    });
    for (const cmd of [settings, spec])
      await expect(h.send(cmd)).rejects.toMatchObject({ details: { reason: "GROUP_CHANGED" } });
    const unchanged = h.db.readOrchestratorState();
    expect(unchanged.repoGroups.other?.version).toBe(1);
    expect(unchanged.projects.a?.worktreeSetupScript).not.toBe(settings.worktreeSetupScript);
    expect(unchanged.verificationSpecs[repoId]).toBeUndefined();
    expect(unchanged.repoGroupRepositories.r2?.verificationSpec).toBeUndefined();
    await h.send({ ...spec, expectedRepoGroupId: "other" });
    expect(
      h.db.readOrchestratorState().repoGroupRepositories.r2?.verificationSpec?.commands,
    ).toEqual(spec.commands);
  });
  it("文書更新にグループ設定が混在したら全体を拒否する", async () => {
    const h = open();
    await h.send(group);
    const edit = {
      type: "UpdateRepoGroup",
      projectId: "@global",
      repoGroupId: "g",
      expectedVersion: 1,
      contextEdit: {
        docName: "architecture",
        expectedDocVersion: 1,
        sections: [{ sectionId: "one", heading: "方針", body: "本文" }],
      },
    } as const;
    for (const settings of [{ name: "別名" }, { maxConcurrentWorkers: 3 }, { repositories: [] }]) {
      const malformed: unknown = { ...edit, ...settings };
      await expect(h.send(malformed as ClientCommandPayload)).rejects.toMatchObject({
        details: { reason: "MIXED_GROUP_UPDATE" },
      });
    }
    const state = h.db.readOrchestratorState();
    expect(state.repoGroups.g).toMatchObject({ name: group.name, version: 1 });
    expect(state.repoGroupContextDocs["g:architecture"]).toMatchObject({
      version: 1,
      sections: [],
    });
    await h.send(edit);
  });
  it("宛先順は無視し、宛先増減・経路変更・重複・単体の上限超過を一括拒否する", async () => {
    const h = open();
    await h.send(group);
    await h.send(child);
    await h.send({ ...child, projectId: "b", primaryThreadId: "second" });
    const a = intake("one", "本文");
    const both = { ...a, targets: [...a.targets, { projectId: "b", text: "別の本文" }] };
    await h.send(a);
    await expect(h.send(both)).rejects.toMatchObject({
      details: { reason: "DISPATCH_ID_CONFLICT" },
    });
    await h.send({ ...both, dispatchId: "two" });
    expect(
      (await h.send({ ...both, dispatchId: "two", targets: [...both.targets].reverse() })).events,
    ).toHaveLength(0);
    await expect(h.send({ ...a, dispatchId: "two" })).rejects.toMatchObject({
      details: { reason: "DISPATCH_ID_CONFLICT" },
    });
    await expect(h.send({ ...a, targets: [...a.targets, ...a.targets] })).rejects.toMatchObject({
      details: { reason: "DUPLICATE_INTAKE_TARGET" },
    });
    await expect(
      h.send({
        type: a.type,
        projectId: a.projectId,
        dispatchId: a.dispatchId,
        targets: a.targets,
      }),
    ).rejects.toMatchObject({ details: { reason: "DISPATCH_ID_CONFLICT" } });
    await expect(h.send(intake("big", "🙂".repeat(16385)))).rejects.toThrow();
    expect(Object.keys(h.queue.getState().projectIntakeReceipts)).toHaveLength(3);
  });
  it("一括配送の宛先は8件まで。上限超過は一件も受理しない", async () => {
    const h = open();
    const targets = Array.from({ length: 9 }, (_, i) => ({ projectId: String(i), text: "作業" }));
    for (const { projectId } of targets)
      await h.send({ ...create, projectId, primaryThreadId: `main-${projectId}` });
    const cmd = {
      type: "EnqueueProjectIntake",
      projectId: "@global",
      dispatchId: "batch",
      targets,
    } as const;
    await expect(h.send(cmd)).rejects.toMatchObject({
      details: { reason: "TOO_MANY_INTAKE_TARGETS" },
    });
    expect(Object.keys(h.queue.getState().projectIntakeReceipts)).toHaveLength(0);
    await h.send({ ...cmd, targets: targets.slice(0, 8) });
    expect(Object.keys(h.queue.getState().projectIntakeReceipts)).toHaveLength(8);
  });

  it("受理後に消費した自律ターンと停止を配達時も保持し、トリアージの回答は本文だけを渡す", async () => {
    const h = open();
    await h.send(create);
    const projectId = "a",
      threadId = "main",
      subscriptionId = "sub",
      turnId = "triage";
    await h.send({ type: "UpdateProjectSettings", projectId, maxAutonomousTurns: 1 });
    await h.send({
      type: "EnqueueProjectIntake",
      projectId: "@global",
      dispatchId: "first",
      targets: [{ projectId, text: "先の依頼" }],
    });
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "CreateSubscription",
        projectId,
        subscriptionId,
        name: "監視",
        enabled: true,
        config: { source: "github_pr", repo: "org/app", events: ["opened"] },
      },
    });
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "RecordSubscriptionTrigger",
        projectId,
        coordinatorThreadId: threadId,
        inboxItemId: "notice",
        cursorStateJson: null,
        trigger: {
          subscriptionId,
          source: "github_pr",
          dedupeKey: "one",
          causeKey: "pr:org/app#1",
          summary: "外部",
          body: "外部本文",
          trustLevel: "untrusted",
        },
      },
    });
    await h.queue.enqueue({
      source: "runtime",
      command: { type: "StartTriage", projectId, threadId, turnId, itemIds: ["notice"] },
    });
    await h.queue.enqueue({
      source: "runtime",
      command: { type: "FinishTriage", projectId, turnId, output: "" },
    });
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "PauseAutonomousLoop",
        projectId,
        threadId,
        consecutiveTurns: 1,
        reason: "上限",
      },
    });
    const deliver = () =>
      h.queue.enqueue({
        source: "runtime",
        command: { type: "StartIntakeTurn", projectId, threadId },
      });
    const result = await deliver();
    expect(result.events.some((e) => e.eventType === "AutonomousLoopResumed")).toBe(false);
    const raw = h.db
      .readEventsSince(projectId, 0)
      .find((row) => row.eventType === "TurnRequested" && row.commandId === result.commandId);
    expect(JSON.parse(raw?.payloadJson ?? "null")).toMatchObject({
      intakeDelivery: true,
      turn: { threadId, triggerKind: "user" },
    });
    for (const state of [result.state, h.db.readOrchestratorState()]) {
      expect(state.autonomousTurnsSinceUserByProject.a).toBe(1);
      expect(state.autonomousPausedByProject.a).toBe(true);
    }
    await h.cancel(projectId, threadId);
    expect(h.db.readAutonomousStateMap(projectId)).toMatchObject({
      turnsByProject: { a: 1 },
      pausedByProject: { a: true },
    });
    expect(h.db.readWorkspaceSnapshot(projectId).state).toMatchObject({
      autonomousTurnsSinceUser: 1,
      autonomousPaused: true,
    });
    const events = new EventSink(h.db).readUpcastedEvents(null).map((row) => row as DomainEvent);
    const replay = events.reduce(applyEventToState, createEmptyOrchestratorState());
    expect(replay.autonomousTurnsSinceUserByProject.a).toBe(1);
    expect(replay.autonomousPausedByProject.a).toBe(true);
    expect(Object.values(replay.turns).find((t) => t.threadId === threadId)?.triggerKind).toBe(
      "user",
    );
    const d = Object.values(result.state.decisions).find((d) => d.reason === "untrusted_triage");
    if (!d) throw new Error("トリアージなし");
    await h.send({
      type: "ResolveDecision",
      projectId,
      decisionId: d.id,
      optionId: "act",
      responseNote: "対応してください",
    });
    await deliver();
    expect(h.db.listMessagesForThread(threadId).at(-1)?.text).toBe("対応してください");
  });

  it("自律処理を中断せず、同じ時刻の全文を FIFO で 2 回に分けて配達する", async () => {
    const h = open(undefined, () => 1000);
    await h.send(group);
    await h.send(child);
    const scheduler = new InboxScheduler({ mainDb: h.db, commandQueue: h.queue });
    try {
      const ids = { projectId: "a", threadId: "main", turnId: "auto" };
      await h.queue.enqueue({
        source: "runtime",
        command: {
          ...ids,
          type: "SendPrompt",
          text: "通知",
          triggerKind: "inbox",
          userMessageId: "msg",
          trustLevel: "trusted",
        },
      });
      const first = "一".repeat(20000);
      const second = "二".repeat(18000);
      expect(
        (await h.send(intake("one", first))).events.filter(
          (e) => e.eventType === "AutonomousLoopResumed",
        ),
      ).toHaveLength(1);
      await h.send(intake("two", second));
      expect(h.queue.getActiveTurnForThread("main")?.id).toBe("auto");
      expect(scheduler.getPendingNotificationPointers("main")).toEqual([]);
      expect(scheduler.getInboxLinesForTurn("main", "auto")).toEqual([]);
      for (const [index, text] of [first, second].entries()) {
        const turnId = h.queue.getActiveTurnForThread("main")?.id ?? "";
        await h.queue.enqueue({
          source: "runtime",
          command: { type: "DispatchTurn", ...ids, turnId, engineSessionId: null },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: { type: "StartTurnStreaming", ...ids, turnId },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: { type: "CompleteTurn", ...ids, turnId },
        });
        await vi.waitFor(() =>
          expect(h.queue.getActiveTurnForThread("main")?.triggerKind).toBe("user"),
        );
        const next = h.queue.getActiveTurnForThread("main")?.id ?? "";
        expect(scheduler.getInboxLinesForTurn("main", next)).toEqual([]);
        expect(
          Object.values(h.db.readOrchestratorState().messages).find((m) => m.turnId === next)?.text,
        ).toBe(text);
        expect(
          Object.values(h.db.readOrchestratorState().projectIntakeReceipts).filter(
            (i) => i.deliveredTurnId,
          ),
        ).toHaveLength(index + 1);
      }
    } finally {
      scheduler.close();
    }
  });
  it("本文の確定に失敗したターンを一括撤回し、再試行で区切りを含む上限ぴったりの入力を保存する", async () => {
    const h = open();
    await h.send(group);
    await h.send(child);
    const first = "😀".repeat(16382);
    await h.send(intake("first", first));
    await h.send(intake("second", "完了"));
    const deliver = () =>
      h.queue.enqueue({
        source: "runtime",
        command: { type: "StartIntakeTurn", projectId: "a", threadId: "main" },
      });
    h.db.writer.exec(
      "CREATE TRIGGER reject_delivery BEFORE UPDATE OF delivered_turn_id ON project_intakes BEGIN SELECT RAISE(ABORT,'delivery failed'); END",
    );
    await expect(deliver()).rejects.toThrow("delivery failed");
    h.db.writer.exec("DROP TRIGGER reject_delivery");
    for (const state of [h.queue.getState(), h.db.readOrchestratorState()]) {
      expect(Object.keys(state.turns)).toHaveLength(0);
      expect(Object.keys(state.messages)).toHaveLength(0);
      expect(Object.values(state.inboxItems).map((i) => i.status)).toEqual(["pending", "pending"]);
    }
    const result = await deliver();
    expect(Object.values(result.state.messages).map((m) => m.text)).toEqual([`${first}\n\n完了`]);
    expect(
      Object.values(groupProjection(result.state, false, "a").projectIntakes ?? {}).map(
        (c) => c.status,
      ),
    ).toEqual(["running", "running"]);
    await h.cancel("a", "main");
    expect(
      Object.values(
        groupProjection(h.db.readOrchestratorState(), false, "a").projectIntakes ?? {},
      ).map((c) => c.status),
    ).toEqual(["interrupted", "interrupted"]);
  });
  it("承認したフォルダだけに共有書き込みを付け、既存 Project の設定は親の更新後も保つ", async () => {
    const h = open();
    await h.send({
      ...group,
      permissionMode: "auto_worktree",
      repositories: ["r", "other"].map((id) => ({
        id,
        kind: "folder" as const,
        rootPath: `/src/${id}`,
        defaultBaseBranch: "",
        isPrimary: id === "r",
        sharedWrite: true,
      })),
    });
    await h.send({ ...child, permissionMode: "auto_trusted", sharedWriteGroupRepoIds: ["r"] });
    await h.send({
      type: "UpdateRepoGroup",
      projectId: "@global",
      repoGroupId: "g",
      expectedVersion: 1,
      permissionMode: "standard",
      repositories: [],
    });
    const state = h.db.readOrchestratorState();
    expect(state.projects.a?.permissionMode).toBe("auto_worktree");
    expect(state.repoGroups.g?.permissionMode).toBe("standard");
    const copies = Object.values(state.repositories);
    expect(copies).toHaveLength(2);
    expect(copies.filter((r) => r.sharedWrite).map((r) => r.rootPath)).toEqual(["/src/r"]);
    expect(copies.every((r) => !r.groupRepoId)).toBe(true);
    await expect(
      h.send({ ...child, projectId: "b", primaryThreadId: "other" }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  });
  it("MCP 準備中の中断は配送済み Intake を再キューせず、次回起動でも再送しない", async () => {
    const h = open();
    await h.send(group);
    await h.send(child);
    await h.send(intake("once", "依頼"));
    const target = { projectId: "a", threadId: "main" };
    await h.queue.enqueue({ source: "runtime", command: { type: "StartIntakeTurn", ...target } });
    const turnId = h.queue.getActiveTurnForThread("main")?.id;
    if (!turnId) throw new Error("ターンなし");
    const deferred = await h.queue.enqueue({
      source: "runtime",
      command: { type: "RequeueInboxBatch", ...target, deliveredTurnId: turnId },
    });
    expect(deferred.events).toEqual([]);
    await h.queue.enqueue({
      source: "runtime",
      command: { type: "InterruptTurn", ...target, turnId, reason: "process_exited" },
    });
    expect(h.db.readOrchestratorState().turns[turnId]?.status).toBe("interrupted");
    expect(Object.values(h.db.readOrchestratorState().inboxItems)[0]).toMatchObject({
      status: "delivered",
      deliveredTurnId: turnId,
    });
    expect(
      (
        await h.queue.enqueue({
          source: "runtime",
          command: { type: "StartIntakeTurn", ...target },
        })
      ).events,
    ).toEqual([]);
  });
  it("混在する配達済み通知から worker_finished だけを再キューする", async () => {
    const h = open();
    await h.send(group);
    await h.send(child);
    await h.send(intake("mixed", "人間の依頼"));
    const target = { projectId: "a", threadId: "main" };
    const started = await h.queue.enqueue({
      source: "runtime",
      command: { type: "StartIntakeTurn", ...target },
    });
    const receipt = Object.values(started.state.projectIntakeReceipts)[0];
    const turnId = receipt?.deliveredTurnId;
    if (!receipt || !turnId) throw new Error("未配達");
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "EnqueueInboxItem",
        ...target,
        itemId: "done",
        kind: "worker_finished",
        refId: "worker",
        refRev: 1,
        wakes: true,
      },
    });
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "DeliverInboxBatch",
        ...target,
        turnId,
        itemIds: ["done"],
      },
    });
    const retry = () =>
      h.queue.enqueue({
        source: "runtime",
        command: {
          type: "RequeueInboxBatch",
          ...target,
          deliveredTurnId: turnId,
          itemIds: [receipt.id, "done"],
        },
      });
    const requeued = await retry();
    expect(requeued.events).toMatchObject([
      { eventType: "InboxBatchRequeued", payload: { itemIds: ["done"] } },
    ]);
    expect((await retry()).events).toEqual([]);
    for (const state of [h.queue.getState(), h.db.readOrchestratorState()]) {
      expect(state.inboxItems[receipt.id]).toMatchObject({
        status: "delivered",
        deliveredTurnId: turnId,
      });
      expect(state.inboxItems.done).toMatchObject({ status: "pending", deliveredTurnId: null });
      expect(Object.values(state.projectIntakeReceipts)[0]?.deliveredTurnId).toBe(turnId);
    }
  });
  it("未配達のみ再開し中断後は再送しない", async () => {
    const h = open();
    await h.send(group);
    await h.send(child);
    await h.send(intake("first", "未配達"));
    h.db.close();
    const r = open(h.dir);
    const scheduler = new InboxScheduler({ mainDb: r.db, commandQueue: r.queue });
    try {
      scheduler.resumeMigratedInboxes([]);
      await vi.waitFor(() => expect(r.queue.getActiveTurnForThread("main")).toBeDefined());
      await r.cancel("a", "main");
      scheduler.resumePendingIntakeInboxes();
      await scheduler.flushInboxNow("a", "main");
      expect(Object.values(r.db.readOrchestratorState().turns).map((t) => t.status)).toEqual([
        "interrupted",
      ]);
    } finally {
      scheduler.close();
    }
  });
  it("昇格先の ID と版を必須にし、同版の別グループへ移った後は昇格も完了も行わない", async () => {
    const h = open();
    await h.send(group);
    await h.send({ ...group, repoGroupId: "other" });
    await h.send(child);
    const promotion = {
      expectedDocVersion: 1,
      sections: [{ sectionId: "rule", heading: "規約", body: "元のグループ限定" }],
    };
    const close = { type: "CloseProject", projectId: "a", promotion } as const;
    await h.send({ type: "AssignProjectRepoGroup", projectId: "a", repoGroupId: "other" });
    const before = h.db.readOrchestratorState();
    for (const target of [
      {},
      { repoGroupId: "other" },
      { expectedGroupVersion: 1 },
      { repoGroupId: "g", expectedGroupVersion: 1 },
      { repoGroupId: "other", expectedGroupVersion: 2 },
    ]) {
      await expect(h.send({ ...close, ...target } as ClientCommandPayload)).rejects.toThrow();
    }
    const after = h.db.readOrchestratorState();
    expect(after.repoGroupContextDocs).toEqual(before.repoGroupContextDocs);
    expect(after.projects.a).toEqual(before.projects.a);
    expect(h.queue.getState().projects.a?.library?.status ?? "active").toBe("active");
  });

  it("兄弟の昇格は全置換し、固有の決定は差分で同期する。離脱後は親の文書を参照しない", async () => {
    const h = open();
    await h.send(group);
    await h.send(child);
    await h.send({ ...child, projectId: "b", primaryThreadId: "second" });
    const section = { sectionId: "rule", heading: "規約", body: "共有の規約" };
    await h.send({
      type: "ReplaceContextSection",
      projectId: "b",
      docName: "architecture",
      ...section,
      body: "固有の規約",
      expectedVersion: 0,
    });
    const append = (body: string) =>
      h.send({
        type: "AppendContextEntry",
        projectId: "b",
        docName: "decisions",
        title: "方針",
        body,
      });
    await append("先の決定");
    const prompt = (since: number) => {
      const ctx = h.db.readSharedContextState("b");
      return composeTurnPrompt({
        role: "worker",
        caps: deriveEngineCaps("claude", { protocolVersion: 1 }),
        contractVersion: 1,
        contextVersion: ctx.version,
        lastRewriteVersion: ctx.lastRewriteVersion,
        injected: { contract: 1, context: since },
        contextSnapshotText: ctx.snapshotText,
        contextDeltaText: h.db.readSharedContextDelta("b", since, ctx.version),
        inboxSummaryLines: [],
        userText: "次へ",
      });
    };
    const before = h.db.readSharedContextState("b").version;
    await h.send({
      type: "CloseProject",
      projectId: "a",
      repoGroupId: "g",
      expectedGroupVersion: 1,
      promotion: { expectedDocVersion: 1, sections: [section] },
    });
    const full = prompt(before);
    expect(full.contextInjectedMode).toBe("full");
    expect(full.preamble).toContain("共有の規約");
    expect(full.preamble).toContain("固有の規約");
    expect(full.preamble).toContain("先の決定");
    const next = h.db.readSharedContextState("b").version;
    expect(prompt(next).contextInjectedMode).toBe("none");
    await append("次の決定");
    const delta = prompt(next);
    expect(delta.contextInjectedMode).toBe("delta");
    expect(delta.preamble).toContain("次の決定");
    expect(delta.preamble).not.toContain("先の決定");
    const last = h.db.readSharedContextState("b").version;
    await h.send({ type: "AssignProjectRepoGroup", projectId: "b", repoGroupId: null });
    const detached = prompt(last);
    expect(detached.contextInjectedMode).toBe("full");
    expect(detached.preamble).toContain("固有の規約");
    expect(detached.preamble).not.toContain("共有の規約");
  });

  it("read_shared_context は現在の所属先の版を読み、discoveries は要求された時にだけ返す", async () => {
    const h = open();
    await h.send(group);
    await h.send(child);
    await h.send({ ...child, projectId: "b", primaryThreadId: "second" });
    const section = { sectionId: "rule", heading: "規約", body: "兄弟共通" };
    await h.send({
      type: "CloseProject",
      projectId: "a",
      repoGroupId: "g",
      expectedGroupVersion: 1,
      promotion: { expectedDocVersion: 1, sections: [section] },
    });
    h.db.writer
      .prepare(`INSERT INTO repo_group_context_entries
      (id,repo_group_id,doc_name,author_role,title,body,version_added,created_at)
      VALUES ('e','g','discoveries','user','罠','要求時のみ',1,1)`)
      .run();
    h.db.close();
    const { db, dir, queue, send, cancel } = open(h.dir);
    const mcp = new UdsMcpServer({
      sockPath: join(dir, "mcp.sock"),
      mainDb: db,
      commandQueue: queue,
      gitWorktree: new GitWorktreeService(),
    });
    const read = async (id: string) => {
      await send({ ...begin, projectId: "b", threadId: id, turnId: id, userMessageId: id });
      const { token } = mcp.issueCapabilityToken({
        projectId: "b",
        threadId: id,
        turnId: id,
        role: "chat",
        trustLevel: "trusted",
      });
      const doc = async (docName: string) =>
        (
          await mcp.handleRequest({
            token,
            id: 1,
            method: "tools/call",
            params: { name: "read_shared_context", arguments: { docName } },
          })
        ).result;
      const result = [await doc("architecture"), await doc("discoveries")];
      await cancel("b", id);
      return result;
    };
    expect(db.readSharedContextState("b").snapshotText).not.toContain("要求時のみ");
    expect(await read("one")).toMatchObject([
      {
        structuredContent: {
          version: 0,
          sections: [],
          group: { repoGroupId: "g", version: 2, sections: [section] },
        },
      },
      {
        structuredContent: {
          entries: [],
          group: { repoGroupId: "g", entries: [{ body: "要求時のみ" }] },
        },
      },
    ]);
    await send({ type: "AssignProjectRepoGroup", projectId: "b", repoGroupId: null });
    const detached = await read("two");
    for (const result of detached) expect(result).not.toHaveProperty("structuredContent.group");
    expect(detached).toMatchObject([
      { structuredContent: { sections: [] } },
      { structuredContent: { entries: [] } },
    ]);
    expect(db.readSharedContextState("b").snapshotText).toBeNull();
  });
  it("完了時に明示した Subscription 停止と昇格を一括確定する", async () => {
    let now = 1000;
    const h = open(undefined, () => now);
    await h.send(group);
    await h.send(child);
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "CreateSubscription",
        projectId: "a",
        subscriptionId: "s",
        name: "監視",
        enabled: true,
        config: { source: "github_pr", repo: "acme/app", events: ["opened"] },
      },
    });
    const close = {
      type: "CloseProject",
      projectId: "a",
      repoGroupId: "g",
      expectedGroupVersion: 1,
      promotion: {
        expectedDocVersion: 1,
        sections: [{ sectionId: "rule", heading: "規約", body: "固定" }],
      },
    } as const;
    await expect(h.send(close)).rejects.toMatchObject({
      details: { blockers: { subscriptions: 1 } },
    });
    const selected = { ...close, disableSubscriptionIds: ["s"] };
    await expect(h.send(selected)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const consent = { ...selected, expectedSubscriptionUpdatedAt: { s: now } };
    now++;
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "UpdateSubscription",
        projectId: "a",
        subscriptionId: "s",
        name: "別の監視",
      },
    });
    await expect(h.send(consent)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const unchanged = h.db.readOrchestratorState();
    expect(unchanged.projects.a?.library?.status).not.toBe("archived");
    expect(unchanged.subscriptions.s).toMatchObject({ enabled: true, name: "別の監視" });
    expect(unchanged.repoGroupContextDocs["g:architecture"]?.version).toBe(1);
    const confirmed = { ...selected, expectedSubscriptionUpdatedAt: { s: now } };
    await expect(
      h.send({
        ...confirmed,
        promotion: { ...close.promotion, expectedDocVersion: 2 },
      }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(h.db.readOrchestratorState().subscriptions.s?.enabled).toBe(true);
    await h.send(confirmed);
    const state = h.db.readOrchestratorState();
    expect(state.subscriptions.s?.enabled).toBe(false);
    expect(state.projects.a?.library?.status).toBe("archived");
    expect(state.repoGroupContextDocs["g:architecture"]?.sections).toEqual(
      close.promotion.sections,
    );
    await expect(h.send(intake("late", "遅延"))).rejects.toThrow();
    const undo = {
      type: "UpdateRepoGroup",
      projectId: "@global",
      repoGroupId: "g",
      expectedVersion: 1,
      contextEdit: { docName: "architecture", expectedDocVersion: 2, sections: [] },
    } as const;
    await h.send(undo);
    await expect(h.send(undo)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(h.db.readOrchestratorState().repoGroupContextDocs["g:architecture"]).toMatchObject({
      version: 3,
      sections: [],
    });
    expect(h.db.readOrchestratorState().projects.a?.library?.status).toBe("archived");
  });
  it("グループの discoveries を要求時のみ返し、編集を版で照合する", async () => {
    const h = open();
    await h.send(group);
    const edit = {
      type: "UpdateRepoGroup",
      projectId: "@global",
      repoGroupId: "g",
      expectedVersion: 1,
      contextEdit: {
        docName: "discoveries",
        expectedDocVersion: 1,
        sections: [{ sectionId: "temp", heading: "記録", body: "発見" }],
      },
    } as const;
    await h.send(edit);
    const read = (discoveries: boolean) =>
      groupDetails(h.db.readOrchestratorState(), {
        t: "requestGroupDetails",
        requestId: "r",
        id: "g",
        view: "group",
        discoveries,
      });
    expect(read(false)).not.toHaveProperty("discoveries");
    expect(read(true).discoveries).toMatchObject({
      version: 2,
      sections: [{ heading: "記録", body: "発見" }],
    });
    await expect(h.send(edit)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await h.send({
      ...edit,
      contextEdit: { ...edit.contextEdit, expectedDocVersion: 2, sections: [] },
    });
    expect(read(true).discoveries?.sections).toEqual([]);
  });
});

describe("RepoGroup v30 移行", () => {
  function schema(db: MainDb) {
    const w = db.writer;
    expect(w.prepare(REQUIRED_SCHEMA_COUNT_SQL).get()).toEqual({ cnt: 123 });
    expect(w.pragma("user_version", { simple: true })).toBe(31);
    expect(w.pragma("foreign_key_check")).toEqual([]);
    return [
      w.pragma("table_info(project_intakes)"),
      w.pragma("foreign_key_list(project_intakes)"),
      w
        .prepare(
          "SELECT name,sql FROM sqlite_master WHERE tbl_name='project_intakes' AND type IN ('index','trigger') ORDER BY name",
        )
        .all(),
    ];
  }
  const dropReservationColumns = `ALTER TABLE project_intakes DROP COLUMN settled_at;
    ALTER TABLE project_intakes DROP COLUMN settled_outcome;
    ALTER TABLE project_intakes DROP COLUMN release_gate;
    ALTER TABLE project_intakes DROP COLUMN after_intake_ids_json;
    ALTER TABLE project_intakes DROP COLUMN hold_status;`;
  it("v30 の NULL 行と配達済み記録を保持し、再移行でも列・Inbox・配達を重複させない", async () => {
    const h = open();
    await h.send(create);
    const queue = (dispatchId: string) =>
      h.send({
        type: "EnqueueProjectIntake",
        projectId: "@global",
        dispatchId,
        targets: [{ projectId: "a", text: dispatchId }],
      });
    await queue("old");
    const start = { type: "StartIntakeTurn", projectId: "a", threadId: "main" } as const;
    await h.queue.enqueue({ source: "runtime", command: start });
    const turnId = h.queue.getActiveTurnForThread("main")?.id;
    if (!turnId) throw Error("配達なし");
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "DispatchTurn",
        projectId: "a",
        threadId: "main",
        turnId,
        engineSessionId: null,
      },
    });
    await h.queue.enqueue({
      source: "runtime",
      command: { type: "CompleteTurn", projectId: "a", threadId: "main", turnId },
    });
    await queue("next");
    h.db.writer.exec(
      "CREATE TRIGGER no_rewrite BEFORE UPDATE ON project_intakes BEGIN SELECT RAISE(ABORT,'rewrite'); END;",
    );
    const expected = schema(h.db);
    const root = (db: MainDb) =>
      db.writer.prepare("SELECT rootpage FROM sqlite_master WHERE name='project_intakes'").get();
    const page = root(h.db);
    h.db.writer.exec(`${dropReservationColumns} PRAGMA user_version=30;`);
    h.db.close();
    for (const v of [30, 31]) {
      const r = open(h.dir);
      expect(schema(r.db)).toEqual(expected);
      expect(root(r.db)).toEqual(page);
      expect(r.db.writer.prepare("SELECT hold_status FROM project_intakes").all()).toEqual([
        { hold_status: null },
        { hold_status: null },
      ]);
      expect(
        Object.values(r.queue.getState().projectIntakeReceipts).map((i) => i.holdStatus),
      ).toEqual(["ready", "ready"]);
      expect(Object.keys(r.queue.getState().inboxItems)).toHaveLength(2);
      r.db.writer.pragma(`user_version=${v}`);
      r.db.close();
    }
    const r = open(h.dir);
    r.db.writer.exec("DROP TRIGGER no_rewrite");
    await r.queue.enqueue({ source: "runtime", command: start });
    expect(r.db.listMessagesForThread("main").map((m) => m.text)).toEqual(["old", "next"]);
    expect(
      r.db.writer
        .prepare("SELECT delivered_turn_id FROM project_intakes WHERE dispatch_id='old'")
        .get(),
    ).toEqual({ delivered_turn_id: turnId });
  });
  it("v31 の列不一致で追加分も版もロールバックする", () => {
    const h = open();
    h.db.writer.exec(
      dropReservationColumns +
        "ALTER TABLE project_intakes ADD COLUMN settled_at TEXT;PRAGMA user_version=30",
    );
    expect(() => new MainDb(join(h.dir, "main.db"))).toThrow("列定義");
    expect(h.db.writer.pragma("user_version", { simple: true })).toBe(30);
    expect(
      h.db.writer
        .prepare("SELECT 1 FROM pragma_table_info('project_intakes') WHERE name='hold_status'")
        .get(),
    ).toBeUndefined();
  });
  const removeGroups = `${dropReservationColumns} DROP INDEX idx_projects_group; DROP INDEX idx_project_repositories_group_repo;
 ALTER TABLE projects DROP COLUMN repo_group_id;
 ALTER TABLE project_repositories DROP COLUMN group_repo_id;
 DROP TABLE repo_group_context_entries;DROP TABLE repo_group_context_docs;
 DROP TABLE repo_group_repositories;DROP TABLE repo_groups;
 PRAGMA user_version=29;`;
  it.each(["v29", "06"])(
    "%s の既存行を保持し新規 DB と同じ列、索引、外部キー、トリガーに収束する",
    async (version) => {
      const h = open();
      await h.send(create);
      const original = schema(h.db);
      const old = h.db.writer;
      const root = old.prepare("SELECT rootpage FROM sqlite_master WHERE name='projects'").get();
      old.exec(removeGroups);
      if (version === "v29")
        old.exec(
          "DROP TABLE project_intakes; DROP INDEX idx_projects_active_alias;ALTER TABLE projects DROP COLUMN alias",
        );
      else
        old.exec(
          "DROP TRIGGER project_intakes_require_id_insert; DROP TRIGGER project_intakes_require_id_update; DROP INDEX idx_project_intakes_fifo; ALTER TABLE project_intakes DROP COLUMN origin_message_id;ALTER TABLE project_intakes DROP COLUMN origin_kind",
        );
      h.db.close();
      const next = open(h.dir);
      expect(schema(next.db)).toEqual(original);
      expect(
        next.db.writer.prepare("SELECT rootpage FROM sqlite_master WHERE name='projects'").get(),
      ).toEqual(root);
      expect(next.db.writer.prepare("SELECT id,repo_group_id FROM projects").get()).toEqual({
        id: "a",
        repo_group_id: null,
      });
      const insert = next.db.writer.prepare(
        "INSERT INTO project_intakes(id,dispatch_id,project_id,coordinator_thread_id,wire_body_sha256,body_text,created_at) VALUES(?,'d','a','main','hash','text',1)",
      );
      expect(() => insert.run(null)).toThrow("MISSING_INTAKE_ID");
      insert.run("i");
      expect(() => next.db.writer.exec("UPDATE project_intakes SET id=NULL")).toThrow(
        "MISSING_INTAKE_ID",
      );
      next.db.close();
      expect(schema(open(h.dir).db)).toEqual(original);
    },
  );
  it.each(["@global", "NULL"])("不正な既存 ID %s は DDL 実行前に拒否する", async (value) => {
    const h = open();
    await h.send(create);
    const w = h.db.writer;
    w.exec(removeGroups);
    if (value === "@global") {
      w.exec("PRAGMA foreign_keys=OFF; UPDATE projects SET id='@global',library_status='trashed'");
    } else
      w.exec(
        "DROP TRIGGER project_intakes_require_id_insert; INSERT INTO project_intakes(dispatch_id,project_id,coordinator_thread_id,wire_body_sha256,body_text,created_at) VALUES('d','a','main','hash','text',1)",
      );
    h.db.close();
    const path = join(h.dir, "main.db");
    expect(() => new MainDb(path)).toThrow(Phase10MigrationError);
    const db = new Database(path, { readonly: true });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(29);
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='repo_groups'").get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
describe("RepoGroup の直列化と権限", () => {
  const group = {
    type: "CreateRepoGroup",
    projectId: "@global",
    repoGroupId: "g",
    name: "案件",
    maxConcurrentWorkers: 1,
  } as const;
  const intake = {
    type: "EnqueueProjectIntake",
    projectId: "@global",
    repoGroupId: "g",
    dispatchId: "dispatch",
    targets: [{ projectId: "a", text: "配送" }],
  } as const;
  async function setup(maxConcurrentWorkers = 1, projects = ["a", "b"], rootPath = "/src") {
    const h = open();
    await h.send({
      ...group,
      maxConcurrentWorkers,
      repositories: [
        {
          id: "repo",
          kind: "git",
          rootPath,
          defaultBaseBranch: "main",
          checkoutIdentity: "same",
          isPrimary: true,
        },
      ],
    });
    for (const id of projects)
      await h.send({
        ...create,
        projectId: id,
        primaryThreadId: `${id}-main`,
        repoGroupId: "g",
        expectedGroupVersion: 1,
      });
    return h;
  }
  function clients(h: ReturnType<typeof open>) {
    const gateway = new WsGateway({
      epoch: "group",
      port: 0,
      mainDb: h.db,
      commandQueue: h.queue,
      dataDir: h.dir,
      remoteAuthenticator: { authenticate: () => null, isDeviceActive: () => true },
    });
    const detach: Array<() => void> = [];
    const subscribe = async (supervisor: boolean, lastSeq?: number, details = false) => {
      const frames: ServerFrame[] = [];
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        send: (s: string) => frames.push(JSON.parse(s)),
        close: vi.fn(),
      });
      detach.push(
        gateway.attachExternalAuthenticatedClient(
          socket as unknown as WebSocket,
          supervisor
            ? { mode: "remote", scope: "supervisor", deviceId: "device", deviceName: "device" }
            : LOCAL_AUTH_CONTEXT,
          { deliveryTransport: supervisor ? "direct_remote" : "local" },
        ),
      );
      socket.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            t: "subscribe",
            projectId: "a",
            liveThreads: [],
            ...(lastSeq !== undefined ? { epoch: "group", lastSeq } : {}),
          }),
        ),
      );
      await vi.waitFor(() =>
        expect(frames.some((f) => f.t === "snapshot" || f.t === "delta")).toBe(true),
      );
      if (details)
        socket.emit(
          "message",
          Buffer.from(
            JSON.stringify({
              t: "requestGroupDetails",
              requestId: "p",
              view: "project",
              id: "b",
              discoveries: false,
            }),
          ),
        );
      return frames;
    };
    return {
      subscribe,
      close: async () => {
        for (const d of detach) d();
        await gateway.close();
      },
    };
  }

  it("購読先を変えずに別の Project の阻害条件を更新し、supervisor には配信しない", async () => {
    const h = await setup();
    const ws = clients(h);
    try {
      const full = await ws.subscribe(false, undefined, true);
      const limited = await ws.subscribe(true, undefined, true);
      const counts = () =>
        full.flatMap((f) => (f.t === "groupDetails" ? [f.details.project?.blockers.intakes] : []));
      expect(counts()).toEqual([0]);
      await h.send({ ...intake, targets: [{ projectId: "b", text: "確認" }] });
      expect(counts()).toEqual([0, 1]);
      expect(full.filter((f) => f.t === "snapshot").map((f) => f.state.projectId)).toEqual(["a"]);
      expect(limited.some((f) => f.t === "groupDetails")).toBe(false);
    } finally {
      await ws.close();
    }
  });

  it("supervisor のサイドバー再配信から非表示グループの参照を除く", async () => {
    const h = await setup();
    const ws = clients(h);
    try {
      const full = await ws.subscribe(false);
      const limited = await ws.subscribe(true);
      await h.send({
        type: "ManageLibraryItem",
        projectId: "@global",
        target: { kind: "repo_group", repoGroupId: "g" },
        action: { kind: "archive" },
        expectedVersion: 0,
      });
      expect(
        limited.some(
          (f) =>
            f.t === "threadSummaries" && f.repoGroups && Object.keys(f.repoGroups).length === 0,
        ),
      ).toBe(true);
      full.length = limited.length = 0;
      await h.send({
        type: "AttachRepository",
        projectId: "a",
        repoId: "added",
        rootPath: "/added",
        defaultBaseBranch: "main",
      });
      const projects = (frames: ServerFrame[]) =>
        frames.flatMap((f) => (f.t === "threadSummaries" ? (f.projects ?? []) : []));
      expect(projects(full).some((p) => p.repoGroupId === "g")).toBe(true);
      expect(projects(limited).length).toBeGreaterThan(0);
      expect(projects(limited).every((p) => !p.repoGroupId)).toBe(true);
      expect(JSON.stringify(limited)).not.toContain('"repoGroupId":"g"');
    } finally {
      await ws.close();
    }
  });

  it("購読差分は変化したカードに絞り、別の会話への応答で再送せず再接続でも追従する", async () => {
    const h = await setup();
    const ws = clients(h);
    try {
      await h.send({
        ...intake,
        dispatchId: "other",
        targets: [{ projectId: "b", text: "他の案件" }],
      });
      const frames = await ws.subscribe(false);
      const snap = frames.find((f) => f.t === "snapshot");
      if (!snap) throw new Error("スナップショットなし");
      const ops = (frames: ServerFrame[]) =>
        frames
          .flatMap((f) => (f.t === "delta" ? f.ops : []))
          .filter((o) => o.op === "repoGroups.changed");
      await h.send(intake);
      expect(ops(frames)).toHaveLength(1);
      expect(ops(frames)[0]?.repoGroups).toBeUndefined();
      expect(Object.values(ops(frames)[0]?.projectIntakes ?? {}).map((c) => c.dispatchId)).toEqual([
        "dispatch",
      ]);
      const replay = await ws.subscribe(false, snap.seq);
      expect(replay.some((f) => f.t === "snapshot")).toBe(false);
      expect(ops(replay)).toEqual(ops(frames));
      const limited = await ws.subscribe(true, snap.seq);
      expect(limited.some((f) => f.t === "snapshot")).toBe(false);
      expect(JSON.stringify(limited)).not.toContain('"projectIntakes"');
      frames.length = 0;
      const projectId = "a",
        threadId = "a-main";
      const reply = async (turnId: string) => {
        const ids = { projectId, threadId, turnId };
        const messageId = `answer-${turnId}`;
        await h.queue.enqueue({
          source: "runtime",
          command: { type: "DispatchTurn", ...ids, engineSessionId: null },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: { type: "StartTurnStreaming", ...ids },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: { type: "StartMessage", ...ids, messageId, role: "assistant" },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: { type: "CompleteMessage", ...ids, messageId, text: "応答" },
        });
        await h.queue.enqueue({ source: "runtime", command: { type: "CompleteTurn", ...ids } });
      };
      await h.send({
        type: "SendPrompt",
        projectId,
        threadId,
        turnId: "regular",
        userMessageId: "message",
        text: "通常の発話",
      });
      await reply("regular");
      expect(ops(frames)).toEqual([]);
      expect(frames.some((f) => f.t === "threadSummaries" && f.projectIntakes)).toBe(false);
      await h.queue.enqueue({
        source: "runtime",
        command: { type: "StartIntakeTurn", projectId, threadId },
      });
      const turn = h.queue.getActiveTurnForThread(threadId);
      if (!turn) throw new Error("配達なし");
      await reply(turn.id);
      const cards = ops(frames).flatMap((op) => Object.values(op.projectIntakes ?? {}));
      expect(cards.map((c) => [c.projectId, c.status, c.excerpt])).toEqual([
        ["a", "running", undefined],
        ["a", "running", "応答"],
        ["a", "completed", "応答"],
      ]);
      expect(cards.map((c) => c.excerptTurnId)).toEqual([undefined, turn.id, turn.id]);
      const globalCards = groupProjection(h.queue.getState(), false, "@global").projectIntakes;
      expect(Object.values(globalCards ?? {}).some((c) => c.excerpt || c.excerptTurnId)).toBe(
        false,
      );
      frames.length = 0;
      limited.length = 0;
      await h.send({ ...group, repoGroupId: "otherGroup", name: "別グループ" });
      expect(limited.some((f) => f.t === "threadSummaries" && f.repoGroups)).toBe(false);
      expect(frames.some((f) => f.t === "snapshot")).toBe(false);
      expect(
        frames.flatMap((f) => (f.t === "threadSummaries" ? Object.keys(f.repoGroups ?? {}) : [])),
      ).toEqual(["otherGroup"]);
      await h.send({
        type: "ManageLibraryItem",
        projectId: "@global",
        target: { kind: "repo_group", repoGroupId: "g" },
        action: { kind: "rename", name: "変更後" },
        expectedVersion: 0,
      });
      expect(
        limited.flatMap((f) => (f.t === "threadSummaries" && f.repoGroups ? [f.repoGroups] : [])),
      ).toEqual([{ g: { id: "g", name: "変更後" } }]);
    } finally {
      await ws.close();
    }
  });
  it("supervisor には使用中の最小メタデータだけを返す", async () => {
    const h = await setup();
    for (const type of [
      "ManageLibraryItem",
      "CreateRepoGroup",
      "CreateRepoGroupFromProject",
      "UpdateRepoGroup",
      "AssignProjectRepoGroup",
      "EnqueueProjectIntake",
      "SendGroupPrompt",
      "CloseProject",
    ] as const) {
      expect(isCommandAllowedForRemoteScope(type, "supervisor")).toBe(false);
      expect(isCommandAllowedForRemoteScope(type, "full")).toBe(true);
    }
    for (const id of ["@global", "@chats"])
      await expect(h.send({ ...create, projectId: id })).rejects.toMatchObject({
        code: "INVALID_STATE",
      });
    await h.send({ ...group, repoGroupId: "empty" });
    await h.send(intake);
    const s = h.queue.getState();
    const visible = { repoGroups: { g: { id: "g", name: "案件" } } };
    expect(groupProjection(s, true, "a")).toEqual(visible);
    const full = groupProjection(s, false, "a");
    expect(Object.values(full.projectIntakes ?? {})[0]?.status).toBe("pending");
    expect(scopedOps(s, true, "a", [{ op: "repoGroups.changed", ...full }])).toEqual([
      { op: "repoGroups.changed", ...visible },
    ]);
    await h.send({
      type: "ManageLibraryItem",
      projectId: "@global",
      target: { kind: "repo_group", repoGroupId: "g" },
      action: { kind: "archive" },
      expectedVersion: 0,
    });
    expect(groupProjection(h.queue.getState(), true, "a")).toEqual({ repoGroups: {} });
  });
  it("CancelTurn から送信までの予約区間に配送が割り込まない", async () => {
    const h = await setup();
    const ids = { projectId: "a", threadId: "a-main" };
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        ...ids,
        turnId: "auto",
        triggerKind: "inbox",
        trustLevel: "trusted",
        userMessageId: "first",
        text: "自律",
      },
    });
    const scheduler = new InboxScheduler({
      mainDb: h.db,
      commandQueue: h.queue,
      waitForTurnSettled: async () => {
        expect(await scheduler.flushInboxNow("a", "a-main")).toBeNull();
        expect(h.queue.getActiveTurnForThread("a-main")).toBeUndefined();
      },
    });
    try {
      await h.send(intake);
      await scheduler.handleCoordinatorUserPrompt("local", {
        type: "SendPrompt",
        ...ids,
        userMessageId: "second",
        turnId: "direct",
        text: "直接",
      });
      expect(h.queue.getActiveTurnForThread("a-main")?.id).toBe("direct");
      expect(h.queue.getPendingInboxItemsForThread("a-main").map((i) => i.kind)).toEqual([
        "user_message",
      ]);
      await h.cancel("a", "a-main");
      await vi.waitFor(() => expect(h.queue.getActiveTurnForThread("a-main")).toBeDefined());
      expect(h.queue.getPendingInboxItemsForThread("a-main")).toHaveLength(0);
    } finally {
      scheduler.close();
    }
  });
  it("クローズと配送を直列化し、先に届いた未配達の指示を保護する", async () => {
    const h = await setup();
    const results = await Promise.allSettled([
      h.send(intake),
      h.send({ type: "CloseProject", projectId: "a" }),
    ]);
    expect(results[1]).toMatchObject({
      status: "rejected",
      reason: { details: { blockers: { intakes: 1 } } },
    });
    await expect(
      h.send({ type: "AssignProjectRepoGroup", projectId: "a", repoGroupId: null }),
    ).rejects.toThrow();
    await h.send({ type: "CloseProject", projectId: "b" });
    expect(h.queue.getState().projects.a?.library?.status ?? "active").toBe("active");
  });
  it("クローズで未統合ブランチを保護し、Task と双方の競合も片付ける", async () => {
    const h = await setup();
    const repoId = Object.values(h.queue.getState().repositories).find(
      (r) => r.projectId === "a",
    )?.id;
    if (!repoId) throw new Error("接続先なし");
    const projectId = "a",
      threadId = "worker";
    await h.send({
      type: "CreateThread",
      projectId,
      threadId,
      role: "worker",
      title: "作業",
      repoId,
    });
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorktreeCreated",
        projectId,
        worktree: {
          repoId,
          threadId,
          worktreePath: "/tmp/worker",
          branchName: "feature",
          baseBranch: "main",
          baseCommit: "base",
        },
      },
    });
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "UpsertTask",
        projectId,
        task: {
          id: "linked",
          projectId,
          title: "作業",
          assignedThreadId: threadId,
          arenaGroupId: null,
          status: "review",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    });
    for (const [id, peer] of [
      ["worker", "a-main"],
      ["a-main", "worker"],
    ] as const)
      await h.queue.enqueue({
        source: "runtime",
        command: {
          type: "UpdateConflicts",
          threadId: id,
          projectId,
          conflicts: [{ threadId: id, conflictingThreadId: peer, conflictingFiles: ["a.ts"] }],
        },
      });
    const closed = await h.send({ type: "CloseProject", projectId });
    expect(closed.outboxEffects).toMatchObject([
      { effectType: "REMOVE_WORKTREE", payload: { threadId, repoId, preserveBranch: true } },
    ]);
    for (const s of [closed.state, h.db.readOrchestratorState()]) {
      expect(s.tasks.linked?.status).toBe("cancelled");
      expect(s.threads.worker?.status).toBe("archived");
      for (const id of ["worker", "a-main"]) expect(s.conflicts[id] ?? []).toEqual([]);
    }
    expect(closed.events.filter((e) => e.eventType === "ConflictsUpdated")).toHaveLength(2);
  });
  type Harness = ReturnType<typeof open>;
  function groupRepo(h: Harness, projectId: string) {
    const repo = Object.values(h.queue.getState().repositories).find(
      (r) => r.projectId === projectId,
    );
    if (!repo) throw new Error("接続先なし");
    return repo.id;
  }
  async function createWorker(h: Harness, projectId: string) {
    const threadId = `${projectId}-worker`;
    await h.send({
      type: "CreateThread",
      projectId,
      threadId,
      role: "worker",
      title: threadId,
      repoId: groupRepo(h, projectId),
    });
  }
  const prompt = (projectId: string, turnId = `turn-${projectId}`) =>
    ({
      type: "SendPrompt",
      projectId,
      threadId: `${projectId}-worker`,
      turnId,
      userMessageId: `msg-${turnId}`,
      text: "変更",
    }) as const;

  async function checkpoint(
    h: Harness,
    projectId: string,
    name: string,
    threadId = `${projectId}-worker`,
    endCheckpointRef = `refs/anyprojects/checkpoints/${threadId}/${name}`,
  ) {
    const q = h.queue;
    if (!q.getState().worktrees[threadId])
      await q.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorktreeCreated",
          projectId,
          worktree: {
            threadId,
            repoId: groupRepo(h, projectId),
            worktreePath: `/tmp/${threadId}`,
            branchName: threadId,
            baseBranch: "main",
            baseCommit: "base",
          },
        },
      });
    const active = q.getActiveTurnForThread(threadId);
    const turnId = active?.id ?? `turn-${name}`;
    if (!active) await h.send({ ...prompt(projectId, turnId), threadId });
    const ids = { projectId, threadId, turnId };
    await q.enqueue({
      source: "runtime",
      command: { type: "DispatchTurn", ...ids, engineSessionId: null },
    });
    await q.enqueue({ source: "runtime", command: { type: "StartTurnStreaming", ...ids } });
    return q.enqueue({
      source: "runtime",
      command: { type: "CompleteTurn", ...ids, endCheckpointRef },
    });
  }
  const conflicts = (h: Harness) =>
    Object.values(h.db.readOrchestratorState().decisions).filter(
      (d) => d.reason === "group_checkpoint_conflict" && d.status === "pending",
    );
  const baseCommit = "a".repeat(40);
  async function compare(
    h: Harness,
    sourceThreadId = "a-main",
    fromCommit = baseCommit,
    workerThreadIds = ["candidate"],
  ) {
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "StartArena",
        projectId: "a",
        repoId: groupRepo(h, "a"),
        arenaGroupId: "arena",
        sourceThreadId,
        sourceSeq: h.db.readLatestSeq("a"),
        title: "比較",
        prompt: "実装",
        baseCommit: fromCommit,
        contextVersion: 1,
        engines: workerThreadIds.map((_, i) => (i === 0 ? "codex" : "claude")),
        workerThreadIds,
        initialTurnIds: workerThreadIds.map((id) => `${id}-turn`),
        initialUserMessageIds: workerThreadIds.map((id) => `${id}-msg`),
      },
    });
  }
  it("読取専用の /btw と Fork・Compare の初期 OID は兄弟の変更と競合しない", async () => {
    const h = await setup(6);
    const q = h.queue;
    const read = vi.fn(async () => ["same.ts"]);
    q.setCheckpointReader(read);
    await q.enqueue({
      source: "runtime",
      command: {
        type: "BtwRequested",
        projectId: "a",
        repoId: groupRepo(h, "a"),
        coordinatorThreadId: "a-main",
        workerThreadId: "review",
        chipId: "chip",
        initialTurnId: "review-turn",
        initialUserMessageId: "review-msg",
        text: "レビュー",
        readOnly: true,
        fromCommit: baseCommit,
      },
    });
    await q.enqueue({
      source: "runtime",
      command: {
        type: "ForkThread",
        projectId: "a",
        sourceThreadId: "a-main",
        newThreadId: "fork",
        fromCommit: baseCommit,
      },
    });
    await compare(h);
    for (const id of ["review", "candidate", "fork"]) {
      expect(q.getState().threads[id]?.latestCheckpointRef).toBe(baseCommit);
    }
    expect(q.getState().checkpointPathsByRef[baseCommit]).toBeUndefined();
    expect(q.getState().threads.review?.readOnly).toBe(true);
    await createWorker(h, "b");
    await checkpoint(h, "b", "ref-b");
    expect(conflicts(h)).toEqual([]);
    await checkpoint(h, "a", "review-ref", "review");
    expect(read).toHaveBeenCalledTimes(1);
    expect(conflicts(h)).toEqual([]);
    await checkpoint(h, "a", "candidate-ref", "candidate");
    expect(
      conflicts(h)
        .map((d) => d.threadId)
        .sort(),
    ).toEqual(["b-worker", "candidate"]);
    await q.enqueue({
      source: "runtime",
      command: { type: "DiscardArena", projectId: "a", arenaGroupId: "arena" },
    });
    expect(conflicts(h)).toEqual([]);
  });

  it("Compare で参照が消失したときは基点の SHA を確認し、別ブランチからの開始には競合を引き継がない", async () => {
    const h = await setup(4);
    const q = h.queue;
    q.setCheckpointReader(
      async () => ["shared.ts"],
      async (_path, ref) => (ref === "main" ? baseCommit : null),
    );
    for (const id of ["a", "b"]) await createWorker(h, id);
    await checkpoint(h, "a", "parent");
    await expect(compare(h, "a-worker", "f".repeat(40))).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    await compare(h, "a-worker", baseCommit);
    expect(q.getState().threads.candidate?.latestCheckpointRef).toBe(baseCommit);
    await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: ["a-worker"] });
    await checkpoint(h, "b", "sibling");
    expect(conflicts(h)).toEqual([]);
  });

  it("通常の Worker はリモート基準を優先し、解決できない場合だけ作成時の SHA を使う", async () => {
    const h = await setup();
    await createWorker(h, "a");
    const q = h.queue;
    const remote = "refs/remotes/origin/main";
    await q.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorktreeCreated",
        projectId: "a",
        worktree: {
          threadId: "a-worker",
          repoId: groupRepo(h, "a"),
          worktreePath: "/tmp/a-worker",
          branchName: "a-worker",
          baseBranch: "main",
          baseRemoteRef: remote,
          baseCommit,
        },
      },
    });
    const resolve = vi
      .fn(async (_path: string, _ref: string): Promise<string | null> => null)
      .mockResolvedValueOnce("b".repeat(40));
    const read = vi.fn(async (_path: string, _base: string) => ["shared.ts"]);
    q.setCheckpointReader(read, resolve);
    await checkpoint(h, "a", "remote");
    await checkpoint(h, "a", "missing");
    expect(resolve.mock.calls.map(([, ref]) => ref)).toEqual([remote, remote]);
    expect(read.mock.calls.map(([, base]) => base)).toEqual(["b".repeat(40), baseCommit]);
  });

  const branches = ["ForkThread", "BtwRequested", "StartArena"] as const;
  async function branchFromThread(
    h: Harness,
    type: (typeof branches)[number],
    sourceThreadId = "a-worker",
    resolvedCommit?: string,
    childId = type === "StartArena" ? "candidate" : "a-work",
  ) {
    const q = h.queue;
    const parentRef = q.getState().threads[sourceThreadId]?.latestCheckpointRef;
    if (!parentRef) throw new Error("親のチェックポイントなし");
    if (type === "ForkThread") {
      await q.enqueue({
        source: "runtime",
        command: { type, projectId: "a", sourceThreadId, newThreadId: childId },
      });
    } else if (type === "BtwRequested") {
      await q.enqueue({
        source: "runtime",
        command: {
          type,
          projectId: "a",
          coordinatorThreadId: "a-main",
          fromThreadId: sourceThreadId,
          workerThreadId: childId,
          chipId: "chip",
          initialTurnId: "side-turn",
          initialUserMessageId: "side-msg",
          text: "追加作業",
          readOnly: false,
        },
      });
    } else {
      await compare(h, sourceThreadId, resolvedCommit ?? parentRef);
      expect(q.getState().arenas.arena?.baseCommit).toBe(resolvedCommit ?? parentRef);
    }
    const child = q.getState().threads[childId];
    expect(child?.latestCheckpointRef).toBe(parentRef);
    expect(child?.readOnly).not.toBe(true);
    return { sourceThreadId, childId, parentRef };
  }

  describe.each(["a-main", "read-only"])("変更を行わない参照元 %s", (sourceId) => {
    it.each(branches)("%s は継承時に競合せず、子自身の最初の変更から照合する", async (type) => {
      const h = await setup(5);
      const q = h.queue;
      const read = vi.fn(async () => ["shared.ts"]);
      q.setCheckpointReader(read);
      await createWorker(h, "b");
      await checkpoint(h, "b", "first");
      if (sourceId === "read-only") {
        await q.enqueue({
          source: "runtime",
          command: {
            type: "BtwRequested",
            projectId: "a",
            coordinatorThreadId: "a-main",
            workerThreadId: sourceId,
            chipId: "review-chip",
            initialTurnId: "review-turn",
            initialUserMessageId: "review-msg",
            text: "調査",
            readOnly: true,
            fromCommit: baseCommit,
          },
        });
        expect(q.getState().threads[sourceId]?.readOnly).toBe(true);
        expect(q.getState().threads[sourceId]?.requiresDetachedWorktree).not.toBe(true);
      }
      await checkpoint(h, "a", "source", sourceId);
      const { childId, parentRef } = await branchFromThread(h, type, sourceId);
      expect(parentRef).toBe(`refs/anyprojects/checkpoints/${sourceId}/source`);
      expect(read).toHaveBeenCalledTimes(1);
      expect(conflicts(h)).toEqual([]);
      q.reloadStateFromDb();
      await checkpoint(h, "b", "second");
      expect(conflicts(h)).toEqual([]);
      await checkpoint(h, "a", "own", childId);
      expect(
        conflicts(h)
          .map((d) => d.threadId)
          .sort(),
      ).toEqual([childId, "b-worker"].sort());
    });
  });

  it("解放した過去のターンから再び分岐するときだけ、その差分を再取得する", async () => {
    const h = await setup(4);
    const q = h.queue;
    q.setCheckpointReader(async (_path, _base, ref) =>
      ref.endsWith("/sibling") ? ["sibling.ts"] : ["parent.ts"],
    );
    for (const id of ["a", "b"]) await createWorker(h, id);
    const ref = "refs/anyprojects/checkpoints/a-worker/past";
    await checkpoint(h, "a", "past");
    await checkpoint(h, "a", "current");
    await checkpoint(h, "b", "sibling");
    q.reloadStateFromDb();
    expect(q.getState().checkpointPathsByRef[ref]).toBeUndefined();
    await h.send({
      type: "ForkThread",
      projectId: "a",
      sourceThreadId: "a-worker",
      fromTurnId: "turn-past",
    });
    expect(conflicts(h)).toEqual([]);
    expect(q.getState().checkpointPathsByRef[ref]?.paths).toEqual(["parent.ts"]);
    expect(q.getState().checkpointPathsByRef).toEqual(
      h.db.readOrchestratorState().checkpointPathsByRef,
    );
  });

  it("所属変更の確定時に移動先と照合し、移動元の両側の競合を失効させる", async () => {
    const h = await setup(4, ["a", "b", "c"]);
    await h.send({ ...group, repoGroupId: "other" });
    const move = (projectId: string, repoGroupId: string | null) =>
      h.send({ type: "AssignProjectRepoGroup", projectId, repoGroupId });
    await move("a", "other");
    h.queue.setCheckpointReader(async (_root, _base, ref) =>
      ref.endsWith("/a") ? ["one.ts", "two.ts"] : [ref.endsWith("/b") ? "one.ts" : "two.ts"],
    );
    for (const id of ["a", "b", "c"]) {
      await createWorker(h, id);
      await checkpoint(h, id, id);
    }
    expect(conflicts(h)).toEqual([]);
    await move("b", "other");
    const first = conflicts(h);
    expect(first.map((d) => d.projectId).sort()).toEqual(["a", "b"]);
    await expectAdoptionBlocked(h);
    await move("a", "g");
    expect(
      conflicts(h)
        .map((d) => d.projectId)
        .sort(),
    ).toEqual(["a", "c"]);
    for (const d of first) expect(h.queue.getState().decisions[d.id]?.status).toBe("superseded");
    await move("a", null);
    expect(conflicts(h)).toEqual([]);
    await move("a", "other");
    await expectAdoptionBlocked(h);
  });

  it("非表示中の兄弟の変更を Project 復元時に照合し、再度非表示にしたら両側の競合を失効させる", async () => {
    const h = await setup(4);
    h.queue.setCheckpointReader(async () => ["shared.ts"]);
    for (const id of ["a", "b"]) await createWorker(h, id);
    await checkpoint(h, "a", "prior");
    const target = {
      type: "ManageLibraryItem",
      projectId: "a",
      target: { kind: "project" },
    } as const;
    await h.send({ ...target, expectedVersion: 0, action: { kind: "archive" } });
    await checkpoint(h, "b", "sibling");
    expect(conflicts(h)).toEqual([]);
    h.queue.reloadStateFromDb();
    await h.send({ ...target, expectedVersion: 1, action: { kind: "restore" } });
    expect(conflicts(h)).toHaveLength(2);
    for (const d of conflicts(h)) expect(d.evidence?.summary).toContain("shared.ts");
    await expectAdoptionBlocked(h);
    await h.send({ ...target, expectedVersion: 2, action: { kind: "archive" } });
    expect(conflicts(h)).toEqual([]);
  });

  it("Project を非表示にすると差分を解放し、復元時に使用中の参照だけを取り戻す", async () => {
    const h = await setup(4);
    h.queue.setCheckpointReader(async () => ["shared.ts"]);
    await createWorker(h, "a");
    await checkpoint(h, "a", "old");
    await checkpoint(h, "a", "latest");
    const target = {
      type: "ManageLibraryItem",
      projectId: "a",
      target: { kind: "project" },
    } as const;
    await h.send({ ...target, expectedVersion: 0, action: { kind: "archive" } });
    expect(h.queue.getState().checkpointPathsByRef).toEqual({});
    expect(h.queue.reloadStateFromDb().checkpointPathsByRef).toEqual({});
    await h.send({ ...target, expectedVersion: 1, action: { kind: "restore" } });
    expect(Object.keys(h.queue.getState().checkpointPathsByRef)).toEqual([
      "refs/anyprojects/checkpoints/a-worker/latest",
    ]);
  });

  it("参照元が不明なチェックポイントでは子と兄弟の採用を保留する", async () => {
    const h = await setup(4);
    h.queue.setCheckpointReader(async () => []);
    await createWorker(h, "b");
    await checkpoint(h, "b", "sibling");
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "ForkThread",
        projectId: "a",
        sourceThreadId: "a-main",
        newThreadId: "child",
        fromCommit: "refs/anyprojects/checkpoints/missing/turn",
      },
    });
    await expectAdoptionBlocked(h, "child");
  });

  it.each(branches)(
    "%s の基準を解決できなければ親の SHA に戻さず、次のターンも差分不明として扱う",
    async (type) => {
      const h = await setup(4);
      const q = h.queue;
      q.setCheckpointReader(async () => ["shared.ts"]);
      for (const id of ["a", "b"]) {
        await createWorker(h, id);
        await checkpoint(h, id, id);
      }
      const { childId, sourceThreadId } = await branchFromThread(h, type);
      await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: [sourceThreadId] });
      const read = vi.fn(async () => ["other.ts"]);
      q.setCheckpointReader(read, async () => null);
      for (const name of ["one", "two"]) {
        await checkpoint(h, "a", name, childId);
        q.reloadStateFromDb();
        const ref = `refs/anyprojects/checkpoints/${childId}/${name}`;
        expect(q.getState().checkpointPathsByRef[ref]).toEqual({ paths: [], unreadable: true });
        await expectAdoptionBlocked(h, childId);
      }
      expect(read).not.toHaveBeenCalled();
    },
  );

  it("親のアーカイブ後も Compare の両候補で採用を拒否し、最後の参照が移るまで差分を保持する", async () => {
    const h = await setup(5);
    const q = h.queue;
    q.setCheckpointReader(async (_path, _base, ref) =>
      ref.endsWith("/parent") || ref.endsWith("/sibling") ? ["shared.ts"] : [],
    );
    for (const id of ["a", "b"]) await createWorker(h, id);
    await checkpoint(h, "a", "parent");
    const parentRef = "refs/anyprojects/checkpoints/a-worker/parent";
    const candidates = ["first", "second"];
    await compare(h, "a-worker", parentRef, candidates);
    await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: ["a-worker"] });
    await checkpoint(h, "b", "sibling");
    q.reloadStateFromDb();
    expect(
      conflicts(h)
        .map((d) => d.threadId)
        .sort(),
    ).toEqual(["b-worker", ...candidates]);
    for (const id of candidates) {
      await expectAdoptionBlocked(h, id);
      expect(q.getState().checkpointPathsByRef[parentRef]?.paths).toEqual(["shared.ts"]);
      await checkpoint(h, "a", id, id);
      const inUse = id === "first";
      for (const state of [q.getState(), h.db.readOrchestratorState()]) {
        expect(Object.hasOwn(state.checkpointPathsByRef, parentRef)).toBe(inUse);
        expect(Object.keys(state.checkpointPathsByRef)).toHaveLength(3);
      }
    }
    expect(conflicts(h)).toEqual([]);
  });

  it.each(branches)(
    "%s が継承した親の変更が兄弟と重複しない場合、子の初回変更から独立して照合する",
    async (type) => {
      const h = await setup(4);
      const q = h.queue;
      q.setCheckpointReader(async (_root, _base, ref) =>
        ref.endsWith("/parent") || ref.endsWith("/overlap") ? ["parent.ts"] : ["other.ts"],
      );
      for (const id of ["a", "b"]) await createWorker(h, id);
      await checkpoint(h, "a", "parent");
      const { sourceThreadId, childId, parentRef } = await branchFromThread(h, type);
      expect(q.getState().checkpointPathsByRef[parentRef]?.paths).toEqual(["parent.ts"]);
      await checkpoint(h, "b", "disjoint");
      expect(conflicts(h)).toEqual([]);

      q.reloadStateFromDb();
      await checkpoint(h, "a", "child", childId);
      expect(
        conflicts(h)
          .map((d) => d.threadId)
          .sort(),
      ).toEqual([childId, "b-worker"].sort());
      await checkpoint(h, "b", "overlap");
      expect(
        conflicts(h)
          .map((d) => d.threadId)
          .sort(),
      ).toEqual([sourceThreadId, "b-worker"]);
    },
  );

  it.each(branches)(
    "%s の作成時に兄弟との競合を引き継ぎ、親が先に進んでアーカイブされても失わない",
    async (type) => {
      const h = await setup(4);
      const q = h.queue;
      q.setCheckpointReader(async (_path, _base, ref) =>
        ref.endsWith("/other") ? ["other.ts"] : ["shared.ts"],
      );
      for (const id of ["a", "b"]) {
        await createWorker(h, id);
        await checkpoint(h, id, id);
      }
      const { sourceThreadId, childId, parentRef } = await branchFromThread(h, type);
      const pending = () =>
        conflicts(h)
          .map((d) => d.threadId)
          .sort();
      expect(pending()).toEqual([sourceThreadId, childId, "b-worker"].sort());
      await expectAdoptionBlocked(h, childId);
      await checkpoint(h, "a", "other");
      await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: [sourceThreadId] });
      q.reloadStateFromDb();
      await checkpoint(h, "b", "again");
      expect(pending()).toEqual([childId, "b-worker"].sort());
      for (const d of conflicts(h)) {
        expect(d.evidence?.summary).toContain(parentRef);
        expect(d.evidence?.summary).toContain("shared.ts");
      }
      await expectAdoptionBlocked(h, childId);
    },
  );

  it.each(["未記録", "読取失敗"])(
    "継承した参照の差分が%sなら親のアーカイブ後も両側で採用を保留する",
    async (mode) => {
      const h = await setup(4);
      for (const id of ["a", "b"]) await createWorker(h, id);
      if (mode === "読取失敗")
        h.queue.setCheckpointReader(async () => {
          throw new Error("diff failed");
        });
      await checkpoint(h, "a", "parent");
      const { childId, sourceThreadId } = await branchFromThread(h, "ForkThread");
      await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: [sourceThreadId] });
      h.queue.reloadStateFromDb();
      h.queue.setCheckpointReader(async () => []);
      await checkpoint(h, "b", "clean");
      expect(conflicts(h)).toHaveLength(2);
      for (const d of conflicts(h))
        expect(JSON.parse(d.evidence?.summary ?? "null").matches[0].unreadable).toBe(true);
      await expectAdoptionBlocked(h, childId);
    },
  );

  async function detachedBtw(h: Harness) {
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "BtwRequested",
        projectId: "a",
        coordinatorThreadId: "a-main",
        fromThreadId: "a-worker",
        workerThreadId: "snapshot",
        chipId: "snapshot-chip",
        initialTurnId: "snapshot-turn",
        initialUserMessageId: "snapshot-msg",
        text: "変更を調査",
        readOnly: true,
      },
    });
    expect(h.queue.getState().threads.snapshot).toMatchObject({
      readOnly: true,
      requiresDetachedWorktree: true,
      latestCheckpointRef: h.queue.getState().threads["a-worker"]?.latestCheckpointRef,
    });
  }

  it.each(["shared.ts", "a.ts"])(
    "実 Worktree で %s の変更を読取専用 /btw 経由で継承し、親と /btw のアーカイブ後も正味の差分で判定する",
    async (path) => {
      const { h, q, checkout, capture } = await gitCheckpointHarness(path);
      const parent = await capture("a", "a-worker", "parent");
      await detachedBtw(h);
      const detached = await checkout("a", "snapshot", parent.refName);
      expect(detached.branchName).toBeNull();
      expect(detached.baseCommit).toBe(parent.commitSha);
      const snapshot = await capture("a", "snapshot", "snapshot");
      await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: ["a-worker"] });
      await capture("b", "b-worker", "sibling");
      expect(conflicts(h)).toEqual([]);
      for (const state of [q.getState(), q.reloadStateFromDb()]) {
        expect(state.checkpointPathsByRef[parent.refName]).toBeUndefined();
        expect(state.checkpointPathsByRef[snapshot.refName]).toEqual({ paths: [path] });
      }
      const { childId, parentRef } = await branchFromThread(h, "ForkThread", "snapshot");
      expect(parentRef).toBe(snapshot.refName);
      const child = await checkout("a", childId, parentRef);
      expect(readFileSync(join(child.worktreePath, path), "utf8")).toBe("a");
      await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: ["snapshot"] });
      expect(q.reloadStateFromDb().checkpointPathsByRef[parentRef]).toEqual({ paths: [path] });
      if (path === "shared.ts") {
        expect(
          conflicts(h)
            .map((d) => d.threadId)
            .sort(),
        ).toEqual([childId, "b-worker"]);
        for (const d of conflicts(h)) expect(d.evidence?.summary).toContain(path);
        await expectAdoptionBlocked(h, childId);
      } else {
        expect(conflicts(h)).toEqual([]);
      }
      await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: [childId] });
      expect(q.getState().checkpointPathsByRef[parentRef]).toBeUndefined();
      expect(conflicts(h)).toEqual([]);
    },
  );

  it.each(branches)(
    "%s は解放済みの読取専用スナップショットの差分を分岐元の参照から復元する",
    async (type) => {
      const h = await setup(4);
      const q = h.queue;
      q.setCheckpointReader(async (_root, _base, ref) =>
        ref.endsWith("/sibling") ? ["b.ts"] : ["a.ts"],
      );
      for (const id of ["a", "b"]) await createWorker(h, id);
      await checkpoint(h, "a", "parent");
      await detachedBtw(h);
      await checkpoint(h, "a", "review", "snapshot");
      await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: ["a-worker", "snapshot"] });
      expect(q.reloadStateFromDb().checkpointPathsByRef).toEqual({});
      await checkpoint(h, "b", "sibling");
      const { childId, parentRef } = await branchFromThread(h, type, "snapshot");
      expect(q.getState().checkpointPathsByRef[parentRef]).toEqual({ paths: ["a.ts"] });
      expect(conflicts(h)).toEqual([]);
      await checkpoint(h, "b", "overlap");
      await expectAdoptionBlocked(h, childId);
    },
  );

  it("差分未記録の読取専用スナップショットからの分岐は保留し、同じ参照を繰り返し検索しない", async () => {
    const h = await setup(5);
    const q = h.queue;
    for (const id of ["a", "b"]) await createWorker(h, id);
    await checkpoint(h, "a", "parent");
    await detachedBtw(h);
    await checkpoint(h, "a", "unrecorded", "snapshot");
    await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: ["a-worker"] });
    q.setCheckpointReader(async () => ["other.ts"]);
    await checkpoint(h, "b", "sibling");
    expect(conflicts(h)).toEqual([]);
    const prepare = vi.spyOn(h.db.reader, "prepare");
    try {
      for (const type of ["ForkThread", "BtwRequested"] as const) {
        const { childId } = await branchFromThread(h, type, "snapshot", undefined, type);
        await expectAdoptionBlocked(h, childId);
      }
      expect(
        prepare.mock.calls.filter(([sql]) => sql.includes("t.end_checkpoint_ref IN")),
      ).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }
  });

  async function gitCheckpointHarness(parentPath = "shared.ts") {
    const rootPath = realpathSync(mkdtempSync(join(tmpdir(), "anyp-checkpoint-")));
    dirs.push(rootPath);
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: rootPath,
        env: createIsolatedGitEnv(),
        encoding: "utf8",
      }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(rootPath, "shared.ts"), "base");
    git("add", "shared.ts");
    git("commit", "-m", "base");
    const h = await setup(4, ["a", "b"], rootPath);
    const q = h.queue;
    const worktrees = new GitWorktreeService();
    const captures = new GitCheckpointService(worktrees.semaphores);
    q.setCheckpointServices(captures, worktrees);
    async function checkout(projectId: string, threadId: string, fromCommit?: string) {
      const options = {
        repoPath: rootPath,
        repoId: groupRepo(h, projectId),
        worktreesRoot: join(h.dir, "worktrees"),
        projectId,
        threadId,
        baseBranch: "main",
        ...(fromCommit ? { fromCommit } : {}),
      };
      const worktree = q.getState().threads[threadId]?.requiresDetachedWorktree
        ? await worktrees.createDetachedReadOnlyWorktree(options)
        : await worktrees.createWorktree({ ...options, slug: threadId });
      await q.enqueue({
        source: "runtime",
        command: { type: "RecordWorktreeCreated", projectId, worktree },
      });
      return worktree;
    }
    async function capture(projectId: string, threadId: string, name: string) {
      const wt = q.getState().worktrees[threadId];
      if (!wt) throw new Error("Worktree なし");
      const cp = await captures.createCheckpoint({
        repoId: wt.repoId,
        worktreePath: wt.worktreePath,
        threadId,
        turnId: q.getActiveTurnForThread(threadId)?.id ?? `turn-${name}`,
      });
      await checkpoint(h, projectId, name, threadId, cp.refName);
      return cp;
    }
    for (const id of ["a", "b"]) {
      await createWorker(h, id);
      const wt = await checkout(id, `${id}-worker`);
      writeFileSync(join(wt.worktreePath, id === "a" ? parentPath : "shared.ts"), id);
    }
    return { h, q, rootPath, git, checkout, capture };
  }

  it("実 Git の rename/modify で旧名への変更も競合とする", async () => {
    const { h, q, capture } = await gitCheckpointHarness();
    const wt = q.getState().worktrees["a-worker"];
    if (!wt) throw new Error("Worktree なし");
    writeFileSync(join(wt.worktreePath, "shared.ts"), "base");
    renameSync(join(wt.worktreePath, "shared.ts"), join(wt.worktreePath, "new.ts"));
    const cp = await capture("a", "a-worker", "rename");
    await capture("b", "b-worker", "modify");
    expect(q.reloadStateFromDb().checkpointPathsByRef[cp.refName]?.paths).toEqual([
      "new.ts",
      "shared.ts",
    ]);
    expect(conflicts(h)).toHaveLength(2);
    await expectAdoptionBlocked(h);
  });

  it.each(["ForkThread", "StartArena"] as const)(
    "%s の実 Worktree で親の変更を基準ブランチから追跡し、子が取り消すと競合が解消する",
    async (type) => {
      const { h, q, rootPath, git, checkout, capture } = await gitCheckpointHarness();
      const parent = await capture("a", "a-worker", "parent");
      // 実際の Compare は Git で解決済みの SHA を渡す。Worktree の固定値と元の参照を両方確認する。
      const { sourceThreadId, childId, parentRef } = await branchFromThread(
        h,
        type,
        "a-worker",
        parent.commitSha,
      );
      const child = await checkout(
        "a",
        childId,
        type === "StartArena" ? parent.commitSha : parentRef,
      );
      expect(child.baseCommit).toBe(parent.commitSha);
      await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: [sourceThreadId] });
      q.reloadStateFromDb();
      await capture("b", "b-worker", "sibling");
      const checkBlocked = async () => {
        expect(
          conflicts(h)
            .map((d) => d.threadId)
            .sort(),
        ).toEqual([childId, "b-worker"].sort());
        for (const d of conflicts(h)) expect(d.evidence?.summary).toContain("shared.ts");
        await expectAdoptionBlocked(h, childId);
        if (type === "StartArena")
          await expect(q.reserveArenaWinner("a", "arena", childId)).rejects.toMatchObject({
            details: { reason: "GROUP_CONFLICT_PENDING" },
          });
      };
      await checkBlocked();
      // 分岐後に基準ブランチだけで追加されたパスは、子の変更に含めない。
      writeFileSync(join(rootPath, "main-only.ts"), "main");
      git("add", "main-only.ts");
      git("commit", "-m", "advance main");
      writeFileSync(join(child.worktreePath, "child-only.ts"), "child");
      const own = await capture("a", childId, "child");
      q.reloadStateFromDb();
      expect(q.getState().checkpointPathsByRef[own.refName]?.paths).toEqual([
        "child-only.ts",
        "shared.ts",
      ]);
      await checkBlocked();
      writeFileSync(join(child.worktreePath, "shared.ts"), "base");
      const reverted = await capture("a", childId, "revert");
      expect(q.getState().checkpointPathsByRef[reverted.refName]?.paths).toEqual(["child-only.ts"]);
      expect(conflicts(h)).toEqual([]);
    },
  );

  it("review の基点 OID を除外し、切り離した Worktree の差分は書き込み可能な子でのみ照合する", async () => {
    const h = await setup(3);
    const read = vi.fn(async () => ["same.ts"]);
    h.queue.setCheckpointReader(read);
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "SpawnWorkerFromMcp",
        projectId: "a",
        coordinatorThreadId: "a-main",
        coordinatorTurnId: "origin",
        callerRole: "coordinator",
        trustLevel: "trusted",
        workerThreadId: "audit",
        taskId: "audit-task",
        initialTurnId: "audit-turn",
        initialUserMessageId: "audit-message",
        taskTitle: "レビュー",
        prompt: "確認",
        promptHash: "audit",
        repoId: groupRepo(h, "a"),
        requiresDetachedWorktree: true,
        routing: {
          slot: "review",
          slotReason: "review",
          preset: "balanced",
          policyHash: "test",
          profileId: "review",
          engine: "claude",
          model: null,
          effort: null,
          family: "anthropic",
          independence: "independent",
          skipped: [],
        },
      },
    });
    await checkpoint(h, "a", "audit-turn", "audit", baseCommit);
    expect(read).not.toHaveBeenCalled();
    h.queue.reloadStateFromDb();
    expect(h.queue.getState().threads.audit).toMatchObject({
      readOnly: true,
      requiresDetachedWorktree: true,
      latestCheckpointRef: baseCommit,
    });
    await createWorker(h, "b");
    await checkpoint(h, "b", "ref-b");
    expect(conflicts(h)).toEqual([]);
    await checkpoint(h, "a", "review", "audit");
    expect(conflicts(h)).toEqual([]);
    const { childId, parentRef } = await branchFromThread(h, "StartArena", "audit");
    expect(h.queue.reloadStateFromDb().checkpointPathsByRef[parentRef]?.paths).toEqual(["same.ts"]);
    await expectAdoptionBlocked(h, childId);
  });

  it("三つの兄弟の重複を双方から再計算し、一部の解消後も残る相手を保持する", async () => {
    const projects = ["a", "b", "c"];
    const h = await setup(3, projects);
    h.queue.setCheckpointReader(async (_root, _base, ref) =>
      ref.endsWith("/clear") ? ["unrelated.ts"] : ["shared.ts"],
    );
    const peers = (id: string) => {
      const summary = conflicts(h).find((d) => d.projectId === id)?.evidence?.summary;
      if (!summary) return [];
      return JSON.parse(summary).matches.map((m: { peer: string }) => m.peer);
    };
    for (const id of projects) {
      await createWorker(h, id);
      await checkpoint(h, id, id);
    }
    expect(conflicts(h)).toHaveLength(3);
    for (const id of projects)
      expect(peers(id)).toEqual(projects.filter((p) => p !== id).map((p) => `${p}-worker`));
    h.queue.reloadStateFromDb();
    await checkpoint(h, "b", "b-again");
    expect(peers("a")).toEqual(["b-worker", "c-worker"]);
    expect(peers("c")).toEqual(["a-worker", "b-worker"]);
    const prior = conflicts(h);
    await checkpoint(h, "c", "clear");
    const state = h.db.readOrchestratorState();
    for (const d of prior) expect(state.decisions[d.id]?.status).toBe("superseded");
    expect(conflicts(h)).toHaveLength(2);
    expect(peers("a")).toEqual(["b-worker"]);
    expect(peers("b")).toEqual(["a-worker"]);
    expect(peers("c")).toEqual([]);
  });

  it.each(["差分の解消", "Worker のアーカイブ", "Project のクローズ"])(
    "%s で兄弟の未決競合も失効する",
    async (action) => {
      const h = await setup();
      h.queue.setCheckpointReader(async (_root, _base, ref) =>
        ref.endsWith("/clear") ? [] : ["shared.ts"],
      );
      for (const id of ["a", "b"]) {
        await createWorker(h, id);
        await checkpoint(h, id, id);
      }
      const original = conflicts(h);
      expect(original).toHaveLength(2);
      if (action === "差分の解消") await checkpoint(h, "a", "clear");
      else if (action === "Worker のアーカイブ")
        await h.send({ type: "ArchiveWorkers", projectId: "a", threadIds: ["a-worker"] });
      else {
        const own = original.find((d) => d.projectId === "a");
        if (!own) throw new Error("競合なし");
        await expect(h.send({ type: "CloseProject", projectId: "a" })).rejects.toMatchObject({
          details: { reason: "PROJECT_CLOSE_BLOCKED" },
        });
        await h.send({
          type: "ResolveDecision",
          projectId: "a",
          decisionId: own.id,
          optionId: "reviewed",
        });
        expect(conflicts(h)).toHaveLength(1);
        await h.send({ type: "CloseProject", projectId: "a" });
      }
      expect(conflicts(h)).toEqual([]);
      for (const state of [h.queue.getState(), h.db.readOrchestratorState()])
        expect(
          state.checkpointPathsByRef["refs/anyprojects/checkpoints/a-worker/a"],
        ).toBeUndefined();
      for (const d of original)
        expect(h.queue.getState().decisions[d.id]?.status).toBe(
          action === "Project のクローズ" && d.projectId === "a" ? "resolved" : "superseded",
        );
    },
  );

  async function expectAdoptionBlocked(h: Harness, worker = "a-worker") {
    for (const id of ["a", "b"]) {
      await expect(
        h.queue.enqueue({
          source: "runtime",
          command: {
            type: "AdoptArenaWinner",
            projectId: id,
            arenaGroupId: "arena",
            winnerThreadId: id === "a" ? worker : "b-worker",
            strategy: "merge",
          },
        }),
      ).rejects.toMatchObject({ details: { reason: "GROUP_CONFLICT_PENDING" } });
    }
  }

  function configureVerification(h: Harness, repoId: string) {
    return h.send({
      type: "UpdateRepositoryVerificationSpec",
      projectId: "a",
      repoId,
      commands: [{ id: "tests", label: "tests", executable: "pnpm", args: ["test"] }],
      surfaceGlobs: ["**"],
      testGlobs: ["*.test.ts"],
    });
  }

  it.each(["quota", "manual"])(
    "%s で差分未記録の参照に進んでも、再計算と DB 再読込を通じて両案件の採用を保留する",
    async (mode) => {
      const h = await setup(4);
      const q = h.queue;
      q.setCheckpointReader(async () => ["shared.ts"]);
      await compare(h);
      for (const id of ["a", "b"]) {
        await createWorker(h, id);
        await checkpoint(h, id, id);
      }
      const initial = conflicts(h);
      expect(initial).toHaveLength(2);
      for (const d of initial) expect(d.evidence?.summary).toContain("shared.ts");

      const projectId = "a";
      const threadId = "a-worker";
      const ref = `refs/anyprojects/checkpoints/${threadId}/${mode === "quota" ? "next-quota" : "manual-run"}`;
      if (mode === "quota") {
        const ids = { projectId, threadId, turnId: "next" };
        await h.send(prompt(projectId, ids.turnId));
        await q.enqueue({
          source: "runtime",
          command: { type: "DispatchTurn", ...ids, engineSessionId: null },
        });
        await q.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            ...ids,
            errorKind: "QuotaExceededError",
            errorDetail: "quota",
            endCheckpointRef: ref,
          },
        });
      } else {
        const repoId = groupRepo(h, projectId);
        const ids = { projectId, threadId, repoId, runId: "run" };
        await configureVerification(h, repoId);
        await q.enqueue({ source: "runtime", command: { type: "RunVerification", ...ids } });
        await q.enqueue({
          source: "runtime",
          command: {
            type: "RecordVerificationStarted",
            ...ids,
            manualCheckpointCaptured: true,
            checkpointRef: ref,
            baseRef: "refs/heads/main",
            baseSha: baseCommit,
            headTreeHash: "b".repeat(40),
          },
        });
      }
      expect(q.getState().threads[threadId]?.latestCheckpointRef).toBe(ref);
      const previousRef = "refs/anyprojects/checkpoints/a-worker/a";
      expect(q.getState().checkpointPathsByRef[previousRef]).toBeUndefined();
      expect(q.getState().checkpointPathsByRef[ref]).toBeUndefined();
      for (const stage of ["captured", "live", "reload"]) {
        if (stage === "reload") {
          q.reloadStateFromDb();
          expect(q.getState().checkpointPathsByRef[previousRef]).toBeUndefined();
          expect(q.getState().checkpointPathsByRef[ref]).toBeUndefined();
        }
        if (stage !== "captured") await checkpoint(h, "b", stage);
        const pending = conflicts(h);
        expect(pending.map((d) => d.threadId).sort()).toEqual(["a-worker", "b-worker"]);
        for (const d of pending) {
          expect(JSON.parse(d.evidence?.summary ?? "null")).toMatchObject({
            matches: [
              {
                checkpoints: expect.arrayContaining([ref]),
                unreadable: true,
                count: null,
                paths: [],
              },
            ],
          });
        }
        await expectAdoptionBlocked(h);
      }
      const blocked = conflicts(h);
      q.setCheckpointReader(async () => ["disjoint.ts"]);
      await checkpoint(h, projectId, "disjoint");
      expect(conflicts(h)).toEqual([]);
      const restored = h.db.readOrchestratorState();
      for (const decision of blocked)
        expect(restored.decisions[decision.id]?.status).toBe("superseded");
    },
  );

  it("基点 OID には差分の記録があっても競合判定を適用しない", async () => {
    const h = await setup();
    h.queue.setCheckpointReader(async () => ["shared.ts"]);
    for (const id of ["a", "b"]) await createWorker(h, id);
    await checkpoint(h, "a", "base", "a-worker", baseCommit);
    await checkpoint(h, "b", "actual");
    expect(conflicts(h)).toEqual([]);
  });

  it("CompleteTurn に差分がなくても実チェックポイントなら新規競合を保留し、差分判明後に解消する", async () => {
    const h = await setup();
    for (const id of ["a", "b"]) await createWorker(h, id);
    await checkpoint(h, "a", "no-reader");
    expect(
      h.queue.getState().checkpointPathsByRef["refs/anyprojects/checkpoints/a-worker/no-reader"],
    ).toBeUndefined();
    h.queue.setCheckpointReader(async () => []);
    await checkpoint(h, "b", "known");
    expect(conflicts(h)).toHaveLength(2);
    await expectAdoptionBlocked(h);
    await checkpoint(h, "a", "known-again");
    expect(conflicts(h)).toEqual([]);
  });

  it.each(["通常", "先発で読取失敗", "後発で読取失敗"])(
    "兄弟のチェックポイントを照合し、読めない場合も双方の採用を止める（%s）",
    async (mode) => {
      const h = await setup();
      const q = h.queue;
      q.setCheckpointReader((_root, _base, ref) => {
        if (mode === "先発で読取失敗" && ref.endsWith("/ref-a"))
          throw new Error("rev-parse failed");
        if (mode === "後発で読取失敗" && ref.endsWith("/ref-b"))
          return Promise.reject(new Error("diff failed"));
        return Promise.resolve(
          ref.endsWith("/ref-a") ? ["./src/file.ts", "unique.ts"] : ["src/file.ts"],
        );
      });
      for (const id of ["a", "b"]) await createWorker(h, id);
      await h.send(prompt("a"));
      await expect(h.send(prompt("b"))).rejects.toMatchObject({ code: "THREAD_BUSY" });
      for (const id of ["a", "b"]) await checkpoint(h, id, `ref-${id}`);
      const state = h.db.readOrchestratorState();
      const decisions = Object.values(state.decisions).filter(
        (d) => d.reason === "group_checkpoint_conflict",
      );
      expect(decisions.map((d) => d.projectId).sort()).toEqual(["a", "b"]);
      expect(state.turns["turn-ref-b"]?.status).toBe("completed");
      if (mode === "通常") expect(decisions[0]?.evidence?.summary).toContain("src/file.ts");
      else {
        const failed = mode === "先発で読取失敗" ? "a-worker" : "b-worker";
        const failedRef = state.threads[failed]?.latestCheckpointRef;
        if (!failedRef) throw new Error("チェックポイントなし");
        expect(state.checkpointPathsByRef[failedRef]).toMatchObject({ unreadable: true });
        expect(decisions[0]?.evidence?.summary).toContain("unreadable");
        await expectAdoptionBlocked(h);
      }
      expect(decisions[0]?.evidence?.summary).not.toContain("unique.ts");
      expect(Object.keys(state.checkpointPathsByRef)).toHaveLength(2);
      await checkpoint(h, "b", "new-ref");
      const refreshed = h.db.readOrchestratorState();
      expect(decisions.map((d) => refreshed.decisions[d.id]?.status)).toEqual([
        "superseded",
        "superseded",
      ]);
      const pending = Object.values(refreshed.decisions).filter(
        (d) => d.status === "pending" && d.reason === "group_checkpoint_conflict",
      );
      expect(pending).toHaveLength(2);
      const d = pending.find((item) => item.projectId === "a");
      const repoId = state.worktrees["a-worker"]?.repoId;
      if (!d || !repoId) throw new Error("競合の証拠がありません");
      await configureVerification(h, repoId);
      const reviewed = await h.send({
        type: "ResolveDecision",
        projectId: "a",
        decisionId: d.id,
        optionId: "reviewed",
      });
      expect(
        reviewed.events.some(
          (e) => e.eventType === "VerificationQueued" && e.payload.run.threadId === "a-worker",
        ),
      ).toBe(true);
      expect(
        Object.values(reviewed.state.decisions).some(
          (item) =>
            item.projectId === "b" &&
            item.reason === "group_checkpoint_conflict" &&
            item.status === "pending",
        ),
      ).toBe(true);
    },
  );
});

describe("RepoGroup の並行受理", () => {
  it("MCP 予約はグループ全体で上限に達したときに待機し、失敗で枠が空く", async () => {
    const h = open();
    await h.send({
      type: "CreateRepoGroup",
      projectId: "@global",
      name: "group",
      repoGroupId: "g",
      maxConcurrentWorkers: 1,
    });
    for (const id of ["a", "b"]) {
      await h.send({
        ...create,
        projectId: id,
        primaryThreadId: `coord-${id}`,
        repoGroupId: "g",
        expectedGroupVersion: 1,
      });
      await h.send({
        type: "SendPrompt",
        projectId: id,
        threadId: `coord-${id}`,
        turnId: `ct-${id}`,
        userMessageId: `cm-${id}`,
        text: "タスク",
      });
      await h.queue.enqueue({
        source: "runtime",
        command: {
          type: "SpawnWorkerFromMcp",
          projectId: id,
          coordinatorThreadId: `coord-${id}`,
          coordinatorTurnId: `ct-${id}`,
          callerRole: "coordinator",
          trustLevel: "trusted",
          workerThreadId: `w-${id}`,
          taskId: `t-${id}`,
          initialTurnId: `t0-${id}`,
          initialUserMessageId: `m-${id}`,
          taskTitle: "作業",
          prompt: "実装",
          promptHash: id,
          newWorkRequestTitle: "依頼",
        },
      });
    }
    expect(h.queue.getState().threads["w-a"]?.status).toBe("running");
    expect(h.queue.getState().threads["w-b"]?.status).toBe("queued");
    const promote = {
      type: "SendPrompt",
      projectId: "b",
      threadId: "w-b",
      turnId: "wb",
      userMessageId: "mb",
      text: "開始",
      promoteQueued: true,
      promoteTaskId: "t-b",
    } as const;
    await expect(h.queue.enqueue({ source: "runtime", command: promote })).rejects.toMatchObject({
      code: "THREAD_BUSY",
    });
    await h.cancel("a", "w-a");
    await h.queue.enqueue({ source: "runtime", command: promote });
    expect(h.queue.getActiveTurnForThread("w-b")?.id).toBe("wb");
  });
  it("過去の untrusted は維持し、通常通知、既知の alias、遅延停止を分離する", async () => {
    const h = open();
    await h.send(create);
    await h.send({ type: "UpdateProjectSettings", projectId: "a", maxAutonomousTurns: 1 });
    const ids = { projectId: "a", threadId: "main" };
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        ...ids,
        triggerKind: "inbox",
        trustLevel: "untrusted",
        turnId: "old",
        userMessageId: "external",
        text: "外部",
      },
    });
    await h.cancel("a", "main");
    await h.queue.enqueue({
      source: "runtime",
      command: {
        type: "EnqueueInboxItem",
        ...ids,
        itemId: "secret",
        kind: "worker_question",
        refId: "worker",
        refRev: 1,
        wakes: true,
        trustLevel: "untrusted",
        summary: "外部本文",
      },
    });
    const dispatch = (text: string) =>
      h.send({
        type: "EnqueueProjectIntake",
        projectId: "@global",
        dispatchId: "global-1",
        targets: [{ projectId: "a", text }],
      });
    await expect(dispatch("＠allに通知")).rejects.toMatchObject({
      details: { reason: "AMBIGUOUS_ALIAS_HEADER" },
    });
    await dispatch("宛先は \\@all、正規表現は \\@list");
    const paused = await h.queue.enqueue({
      source: "runtime",
      command: { type: "PauseAutonomousLoop", ...ids, consecutiveTurns: 1, reason: "古い上限" },
    });
    expect(paused.events).toHaveLength(0);
    const scheduler = new InboxScheduler({ mainDb: h.db, commandQueue: h.queue });
    try {
      await scheduler.flushInboxNow("a", "main");
      const active = h.queue.getActiveTurnForThread("main");
      expect(active?.trustLevel).toBe("untrusted");
      expect(
        Object.values(h.queue.getState().messages).find((m) => m.turnId === active?.id)?.text,
      ).toBe("宛先は @all、正規表現は \\@list");
      expect(scheduler.getPendingNotificationPointers("main")).toEqual([]);
      expect(h.queue.getPendingInboxItemsForThread("main").map((i) => i.id)).toEqual(["secret"]);
    } finally {
      scheduler.close();
    }
  });
});
