import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocket } from "ws";
import { DEFAULT_FIXTURE, startHarnessServer } from "./harness-server.mjs";

async function connect(t) {
  const server = await startHarnessServer();
  t.after(() => server.close());
  const ws = new WebSocket(server.wsUrl);
  await once(ws, "open");
  let nextId = 0;
  const exchange = (request, matches) =>
    new Promise((resolve) => {
      function receive(raw) {
        const frame = JSON.parse(raw.toString());
        if (!matches(frame)) return;
        ws.off("message", receive);
        resolve(frame);
      }
      ws.on("message", receive);
      ws.send(JSON.stringify(request));
    });
  const { projectId } = DEFAULT_FIXTURE;
  const snapshot = async (scope = projectId) =>
    (await exchange({ t: "subscribe", projectId: scope }, (f) => f.t === "snapshot")).state;
  const command = (payload) => {
    const commandId = String(++nextId);
    return exchange(
      { t: "command", commandId, payload: { projectId, ...payload } },
      (f) => f.commandId === commandId,
    );
  };
  await snapshot();
  return { command, snapshot, exchange };
}

test("初回チャットを Project に追加すると本文は移動先だけに表示し、一覧は両方で更新する", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot } = await connect(t);
  const scope = "@chats";
  const initial = await snapshot(scope);
  assert.deepEqual(initial.threads, {});
  assert.deepEqual(initial.repositories, {});
  const threadId = "new-chat";
  assert.equal(
    (
      await command({
        type: "StartChat",
        projectId: null,
        threadId,
        userMessageId: "u",
        text: "最初の会話",
      })
    ).t,
    "command.ack",
  );
  const move = {
    type: "MoveChat",
    projectId: scope,
    threadId,
    destination: { kind: "project", projectId: DEFAULT_FIXTURE.projectId },
  };
  assert.equal((await command(move)).code, "THREAD_BUSY");
  assert.equal(
    (await command({ type: "CancelTurn", projectId: scope, threadId })).t,
    "command.ack",
  );
  assert.equal((await command(move)).t, "command.ack");
  const source = await snapshot(scope);
  assert.equal(source.items.u, undefined);
  assert.equal(source.threadSummaries[threadId].projectId, DEFAULT_FIXTURE.projectId);
  const target = await snapshot();
  assert.equal(target.threads[threadId].role, "chat");
  assert.equal(target.items.u.text, "最初の会話");
  assert.equal(
    (
      await command({
        ...move,
        projectId: DEFAULT_FIXTURE.projectId,
        destination: { kind: "unfiled" },
      })
    ).t,
    "command.ack",
  );
  assert.equal((await snapshot(scope)).items.u.text, "最初の会話");
});

test("比較中・実行中の作業先を変更せず、対象が異なる操作は許可する", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot } = await connect(t);
  const { repoId, coordinatorThreadId } = DEFAULT_FIXTURE;
  const attach = { type: "AttachRepository", repoId: "other", rootPath: "/other" };
  assert.equal((await command(attach)).t, "command.ack");
  const { repositories } = await snapshot();
  const reject = async (payload) => {
    const response = await command(payload);
    assert.equal(response.t, "command.error");
    assert.equal(response.code, "INVALID_STATE");
    assert.deepEqual((await snapshot()).repositories, repositories);
  };
  await reject({ type: "DetachRepository", repoId });
  const create = { type: "CreateThread", threadId: "w", title: "W", repoId: "other" };
  assert.equal((await command(create)).t, "command.ack");
  const prompt = { type: "SendPrompt", text: "Run" };
  const detach = { type: "DetachRepository", repoId: "other" };
  const [started] = await Promise.all([command({ ...prompt, threadId: "w" }), reject(detach)]);
  assert.equal(started.t, "command.ack");
  assert.equal((await command({ type: "CancelTurn", threadId: "w" })).t, "command.ack");
  const [main] = await Promise.all([
    command({ ...prompt, threadId: coordinatorThreadId }),
    reject({ type: "SetPrimaryRepository", repoId: "other" }),
  ]);
  assert.equal(main.t, "command.ack");
  assert.equal((await command(detach)).t, "command.ack");
});

test("切断した Worker への送信は保存前に拒否し、別の対象で新しい作業を許可する", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot } = await connect(t);
  const { repoId } = DEFAULT_FIXTURE;
  const create = { type: "CreateThread", threadId: "w", title: "W", repoId: "other" };
  const attach = { type: "AttachRepository", repoId: "other", rootPath: "/other" };
  assert.equal((await command(attach)).t, "command.ack");
  assert.equal((await command(create)).t, "command.ack");
  assert.equal((await command({ type: "DetachRepository", repoId: "other" })).t, "command.ack");
  const prompt = { type: "SendPrompt", threadId: "w", text: "Run" };
  const blocked = await command({ ...prompt, userMessageId: "blocked", turnId: "blocked-turn" });
  assert.equal(blocked.t, "command.error");
  assert.equal(blocked.code, "NOT_FOUND");
  const state = await snapshot();
  assert.equal(state.items.blocked, undefined);
  assert.equal(state.turns["blocked-turn"], undefined);
  assert.equal(state.threads.w.repoId, "other");
  const arena = {
    type: "StartArena",
    sourceThreadId: "w",
    prompt: "Compare",
    engines: ["claude", "codex"],
  };
  assert.equal((await command(arena)).t, "command.error");
  assert.equal((await command({ ...arena, repoId: null })).t, "command.error");
  assert.equal((await command({ ...arena, repoId, fromSeq: 1 })).t, "command.error");
  assert.equal((await command({ ...arena, repoId })).t, "command.ack");
  const comparison = Object.values((await snapshot()).arenas).find(
    (entry) => entry.sourceThreadId === "w",
  );
  assert.equal(comparison?.repoId, repoId);
  assert.equal((await command({ ...create, threadId: "docs", repoId: null })).t, "command.ack");
  assert.equal((await command({ ...prompt, threadId: "docs" })).t, "command.ack");
  assert.equal((await command(attach)).t, "command.ack");
  assert.equal((await command(prompt)).t, "command.ack");
});

test("通常の /btw は Workspace を選べるが、--from には Git が必要", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot, exchange } = await connect(t);
  const { coordinatorThreadId, workerThreadId, repoId } = DEFAULT_FIXTURE;
  const create = { type: "CreateThread", threadId: "docs", repoId: null, title: "Docs" };
  assert.equal((await command(create)).t, "command.ack");
  const btw = { type: "BtwRequested", coordinatorThreadId, fromThreadId: "docs", text: "Read" };
  assert.equal((await command(btw)).t, "command.error");
  assert.equal((await command({ ...btw, repoId })).t, "command.error");
  assert.equal(
    (await command({ ...btw, fromThreadId: workerThreadId, repoId: null })).t,
    "command.error",
  );
  const direct = { type: "BtwRequested", coordinatorThreadId, text: "Read" };
  assert.equal((await command({ ...direct, repoId: "unknown" })).t, "command.error");
  assert.equal((await command({ ...direct, repoId: null })).t, "command.ack");
  const { threads, worktrees } = await snapshot();
  const child = Object.values(threads).find((th) => th.origin === "btw" && th.repoId === null);
  assert.ok(child);
  assert.match(child.finishSummary, /Workspace/);
  assert.equal(worktrees[child.id], undefined);
  assert.equal((await command({ ...btw, fromThreadId: workerThreadId })).t, "command.ack");
  const { diff } = await exchange(
    { t: "requestDiff", threadId: workerThreadId },
    (f) => f.t === "diff",
  );
  assert.equal(diff.repoId, repoId);
});
