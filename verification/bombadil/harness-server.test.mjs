import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocket } from "ws";
import { DEFAULT_FIXTURE, startHarnessServer } from "./harness-server.mjs";

async function connect(t, options) {
  const server = await startHarnessServer(options);
  t.after(() => server.close());
  return openClient(server.wsUrl);
}

async function openClient(url) {
  const ws = new WebSocket(url);
  await once(ws, "open");
  const frames = [];
  ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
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
  return {
    command,
    snapshot,
    exchange,
    frames,
    send: (frame) => ws.send(JSON.stringify(frame)),
    peer: () => openClient(url),
  };
}

test("初回チャットを Project に追加すると本文は移動先だけに表示し、一覧は両方で更新する", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot } = await connect(t, { holdTurns: true });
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
    (await command({ type: "SendPrompt", projectId: scope, threadId, text: "重複送信" })).code,
    "THREAD_BUSY",
  );
  assert.equal(Object.keys((await snapshot(scope)).turns).length, 1);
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

test("チャットを保持してプロジェクトをゴミ箱へ移し、復元しても再所属させない", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot } = await connect(t, { holdTurns: true });
  const projectId = "workspace",
    threadId = "first";
  const project = {
    type: "ManageLibraryItem",
    target: { kind: "project" },
    projectId,
    expectedVersion: 0,
  };
  const chat = { ...project, target: { kind: "chat", threadId } };
  assert.equal(
    (await command({ type: "CreateProject", projectId, name: "整理" })).t,
    "command.ack",
  );
  await command({ type: "StartChat", projectId, threadId, text: "相談", userMessageId: "u" });
  const trash = { ...project, action: { kind: "trash", chats: "keep" } };
  assert.equal((await command(trash)).code, "THREAD_BUSY");
  await command({ type: "CancelTurn", projectId, threadId });
  await command({ ...chat, action: { kind: "rename", name: "予定" } });
  await command({ ...chat, expectedVersion: 1, action: { kind: "archive" } });
  const archived = await snapshot(projectId);
  assert.equal(archived.libraryItems[0].name, "予定");
  assert.equal(archived.items.u, undefined);
  assert.equal((await command(trash)).t, "command.ack");
  const hidden = await snapshot(projectId);
  assert.equal(hidden.projectId, "@chats");
  assert.equal(hidden.libraryItems.length, 2);
  await command({ ...project, expectedVersion: 1, action: { kind: "restore" } });
  await command({ ...chat, projectId: "@chats", expectedVersion: 2, action: { kind: "restore" } });
  assert.equal((await snapshot("@chats")).items.u.text, "相談");
  assert.equal((await snapshot(projectId)).threads[threadId], undefined);
});

test("移動元の Worker が稼働中なら未所属に戻せず、停止後に同じチャットを移動できる", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot } = await connect(t, { holdTurns: true });
  const threadId = "chat";
  const { workerThreadId } = DEFAULT_FIXTURE;
  const move = { type: "MoveChat", threadId, destination: { kind: "unfiled" } };
  assert.equal((await command({ type: "StartChat", threadId, text: "質問" })).t, "command.ack");
  assert.equal((await command({ type: "CancelTurn", threadId })).t, "command.ack");
  assert.equal(
    (await command({ type: "SendPrompt", threadId: workerThreadId, text: "調査" })).t,
    "command.ack",
  );
  assert.equal((await command(move)).code, "THREAD_BUSY");
  assert.equal((await snapshot()).threads[threadId].projectId, DEFAULT_FIXTURE.projectId);
  assert.equal((await command({ type: "CancelTurn", threadId: workerThreadId })).t, "command.ack");
  assert.equal((await command(move)).t, "command.ack");
  assert.equal((await snapshot("@chats")).threads[threadId].projectId, "@chats");
});

test("Worker の次のターンを取り消しても、前の承認が残る間はチャットを移動できない", {
  timeout: 5000,
}, async (t) => {
  const options = { holdTurns: false };
  const { command, exchange, snapshot } = await connect(t, options);
  const { projectId, workerThreadId } = DEFAULT_FIXTURE;
  const prompt = { type: "SendPrompt", projectId, threadId: workerThreadId, text: "調査" };
  await exchange(
    { t: "command", commandId: "first", payload: { ...prompt, turnId: "turn-a" } },
    (f) =>
      f.t === "delta" &&
      f.ops.some(
        (o) => o.op === "turn.upserted" && o.turn.id === "turn-a" && o.turn.status === "completed",
      ),
  );
  const before = await snapshot();
  const pending = Object.values(before.permissions).find((p) => p.turnId === "turn-a");
  assert.equal(pending?.status, "pending");
  assert.equal(before.threads[workerThreadId].status, "awaiting_permission");

  // 以降のターンは明示的に取り消すまで自動完了させない。
  options.holdTurns = true;
  const threadId = "chat";
  const move = { type: "MoveChat", threadId, destination: { kind: "unfiled" } };
  assert.equal((await command({ type: "StartChat", threadId, text: "質問" })).t, "command.ack");
  assert.equal((await command({ type: "CancelTurn", threadId })).t, "command.ack");
  assert.equal((await command({ ...prompt, turnId: "turn-b" })).t, "command.ack");
  assert.equal(
    (await command({ type: "CancelTurn", threadId: workerThreadId, turnId: "turn-b" })).t,
    "command.ack",
  );
  const after = await snapshot();
  assert.equal(after.turns["turn-b"].status, "interrupted");
  assert.equal(after.permissions[pending.id].status, "pending");
  assert.equal(after.threads[workerThreadId].status, "awaiting_permission");
  assert.equal((await command(move)).code, "THREAD_BUSY");
  assert.equal(
    (await command({ type: "ResolvePermission", permissionId: pending.id, decision: "approved" }))
      .t,
    "command.ack",
  );
  assert.equal((await snapshot()).threads[workerThreadId].status, "idle");
  assert.equal((await command(move)).t, "command.ack");
});

test("承認待ちのない Worker はターンを取り消すとリマインダー待ちに戻る", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot } = await connect(t, { holdTurns: true });
  const threadId = DEFAULT_FIXTURE.seedRemindedThreadId;
  const { remindAt } = (await snapshot()).threads[threadId];
  assert.equal((await command({ type: "SendPrompt", threadId, text: "確認" })).t, "command.ack");
  assert.equal((await command({ type: "CancelTurn", threadId })).t, "command.ack");
  const thread = (await snapshot()).threads[threadId];
  assert.equal(thread.status, "reminded");
  assert.equal(thread.remindAt, remindAt);
});

test("未所属の購読先をプロジェクト ID に使えず、検証失敗時に副作用を残さない", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot } = await connect(t, { holdTurns: true });
  const threadId = "chat";
  const reserved = { projectId: "@chats", primaryThreadId: "invalid-main", name: "予約値" };
  await command({ type: "StartChat", threadId, text: "質問" });
  await command({ type: "CancelTurn", threadId });
  assert.equal(
    (await command({ type: "MoveChat", threadId, destination: { kind: "new", ...reserved } })).code,
    "INVALID_STATE",
  );
  assert.equal((await command({ type: "CreateProject", ...reserved })).code, "INVALID_STATE");
  const state = await snapshot("@chats");
  assert.equal(state.projects["@chats"], undefined);
  assert.deepEqual(state.threads, {});
  assert.equal(state.threadSummaries[threadId].projectId, DEFAULT_FIXTURE.projectId);
});

test("追加先の共有情報は再購読しても残り、既定プロジェクトの情報とは混ざらない", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot, peer } = await connect(t, { holdTurns: true });
  const other = await peer();
  const initial = (await other.snapshot()).sharedContext;
  const projectId = "notes";
  const threadId = "solo";
  await command({ type: "StartChat", projectId: null, threadId, text: "下書き" });
  await command({ type: "CancelTurn", projectId: "@chats", threadId });
  assert.equal(
    (
      await command({
        type: "MoveChat",
        projectId: "@chats",
        threadId,
        destination: { kind: "new", projectId, primaryThreadId: "notes-main", name: "ノート" },
      })
    ).t,
    "command.ack",
  );
  assert.equal((await snapshot(projectId)).sharedContext?.overallVersion, 0);
  const proposal = {
    type: "ReviewContextProposal",
    proposalId: DEFAULT_FIXTURE.seedProposalId,
    decision: "accept",
  };
  assert.equal((await command({ ...proposal, projectId })).code, "INVALID_PROPOSAL");
  for (const payload of [
    {
      type: "UpdateGoalDocument",
      expectedVersion: 0,
      sections: [{ sectionId: "goal-1", heading: "目標", body: "試作" }],
    },
    { type: "AppendContextEntry", docName: "decisions", title: "方針", body: "試す" },
    {
      type: "ReplaceContextSection",
      docName: "architecture",
      expectedVersion: 0,
      sectionId: "section",
      heading: "構成",
      body: "構成案",
    },
  ])
    assert.equal((await command({ ...payload, projectId })).t, "command.ack");
  assert.deepEqual((await other.snapshot()).sharedContext, initial);
  assert.equal(
    other.frames.some((f) => f.t === "delta" && f.ops.some((o) => o.op.startsWith("context."))),
    false,
  );
  assert.equal((await command(proposal)).t, "command.ack");
  const context = (await snapshot(projectId)).sharedContext;
  assert.equal(context.overallVersion, 3);
  assert.equal(context.docs.goal.sections[0].body, "試作");
  assert.equal(context.docs.architecture.sections[0].body, "構成案");
  assert.deepEqual(
    context.entries.map((e) => e.title),
    ["方針"],
  );
  assert.deepEqual(context.proposals, []);
  assert.equal((await snapshot("@chats")).sharedContext, undefined);
  assert.equal((await snapshot()).sharedContext.proposals[0].status, "accepted");
});

test("チャット本文とターンは購読範囲内だけに配信し、別の購読者の seq も進める", {
  timeout: 5000,
}, async (t) => {
  const { exchange, snapshot, frames, peer } = await connect(t);
  const other = await peer();
  await snapshot("@chats");
  const previous = other.frames.at(-1).seq;
  await exchange(
    {
      t: "command",
      commandId: "begin",
      payload: {
        type: "StartChat",
        threadId: "solo",
        projectId: null,
        userMessageId: "first",
        text: "非公開の発話",
      },
    },
    (f) => f.t === "delta" && f.ops.some((o) => o.op === "message.completed"),
  );
  const body = await exchange({ t: "requestBody", mid: "first" }, (f) => f.t === "body");
  assert.equal(body.text, "非公開の発話");
  assert.ok(frames.some((f) => f.t === "stream"));
  other.send({ t: "requestBody", mid: "first" });
  const after = await other.exchange(
    { t: "subscribe", projectId: DEFAULT_FIXTURE.projectId },
    (f) => f.t === "snapshot",
  );
  assert.equal(after.t, "snapshot");
  const deltas = other.frames.filter((f) => f.t === "delta");
  assert.equal(deltas.length, 2);
  assert.deepEqual(
    deltas.map((f) => [f.prevSeq, f.seq, f.ops]),
    [
      [previous, previous + 1, []],
      [previous + 1, previous + 2, []],
    ],
  );
  assert.equal(after.seq, previous + 2);
  assert.equal(after.state.threads.solo, undefined);
  assert.equal(after.state.items.first, undefined);
  assert.equal(
    other.frames.some((f) => f.t === "stream" || f.t === "body"),
    false,
  );
  assert.ok(
    other.frames.some(
      (f) =>
        f.t === "threadSummaries" &&
        f.summaries.some((s) => s.id === "solo" && s.projectId === "@chats"),
    ),
  );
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
  const omitted = await command(arena);
  assert.equal(omitted.t, "command.error");
  assert.equal(omitted.code, "INVALID_STATE");
  assert.deepEqual((await snapshot()).arenas, state.arenas);
  assert.equal((await command({ ...arena, repoId, fromSeq: 1 })).t, "command.error");
  assert.equal((await command({ ...arena, repoId })).t, "command.ack");
  const comparison = Object.values((await snapshot()).arenas).find(
    (entry) => entry.sourceThreadId === "w",
  );
  assert.equal(comparison?.repoId, repoId);
  assert.equal((await command({ ...arena, repoId: null })).t, "command.ack");
  assert.ok(
    Object.values((await snapshot()).arenas).some(
      (entry) => entry.sourceThreadId === "w" && entry.repoId === null && entry.baseCommit === "",
    ),
  );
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

test("Companion 3-route 構成・QR チケット発行・Push 登録とリモート境界を検証する", {
  timeout: 5000,
}, async (t) => {
  const server = await startHarnessServer();
  t.after(() => server.close());
  const local = await openClient(server.wsUrl);
  const initial = await local.snapshot();
  assert.equal(initial.companionStatus.lanEnabled, false);
  assert.equal(initial.companionStatus.tailscaleEnabled, false);
  assert.equal(initial.companionStatus.cloudflaredEnabled, false);
  assert.deepEqual(initial.companionStatus.activeRoutes, []);

  assert.equal(
    (
      await local.command({
        type: "ConfigureCompanionTransports",
        lanEnabled: true,
        cloudflaredEnabled: true,
        cloudflaredMode: { kind: "quick" },
        sleepPolicy: "ac_only",
      })
    ).t,
    "command.ack",
  );
  const afterConfig = await local.snapshot();
  assert.equal(afterConfig.companionStatus.lanEnabled, true);
  assert.equal(afterConfig.companionStatus.mdnsActive, true);
  assert.equal(afterConfig.companionStatus.cloudflaredRunning, true);
  assert.equal(afterConfig.companionStatus.caffeinateActive, true);
  assert.equal(afterConfig.companionStatus.activeRoutes.length, 2);

  const issuedFrame = await local.exchange(
    {
      t: "command",
      commandId: "pair-qr-1",
      payload: {
        type: "IssueMobilePairingTicket",
        scope: "supervisor",
        suggestedDeviceName: "Harness Phone",
      },
    },
    (f) => f.t === "mobile.pairingTicketIssued" && f.commandId === "pair-qr-1",
  );
  assert.equal(issuedFrame.qrPayload.v, 1);
  assert.equal(issuedFrame.qrPayload.scope, "supervisor");
  assert.equal(issuedFrame.qrPayload.routes.length, 2);

  const remoteSupervisor = await openClient(
    `${server.baseWsUrl}?token=${DEFAULT_FIXTURE.seedSupervisorToken}`,
  );
  remoteSupervisor.send({ t: "clientPresence", foreground: true });
  assert.equal(
    (
      await remoteSupervisor.command({
        type: "RegisterPushSubscription",
        platform: "ios",
        pushToken: "apns-harness-1",
        privacyMode: "redacted",
      })
    ).t,
    "command.ack",
  );
  assert.equal(
    (
      await remoteSupervisor.command({
        type: "IssueMobilePairingTicket",
        scope: "supervisor",
      })
    ).code,
    "REMOTE_SCOPE_FORBIDDEN",
  );
});

test("Phase 7 localToken 必須認証・プロキシ非昇格・Adopt/PR ゲートと ResolveDecision 境界を検証する", {
  timeout: 5000,
}, async (t) => {
  const server = await startHarnessServer();
  t.after(() => server.close());

  // 1. Direct loopback without localToken closes with 4401
  const unauthWs = new WebSocket(server.baseWsUrl);
  const [unauthCode] = await once(unauthWs, "close");
  assert.equal(unauthCode, 4401);

  // 2. Proxy headers + valid localToken MUST NOT escalate to local (closes 4401 without apd_ token)
  const proxiedLocalTokenWs = new WebSocket(server.wsUrl, {
    headers: { "x-forwarded-for": "100.101.102.103" },
  });
  const [proxiedCode] = await once(proxiedLocalTokenWs, "close");
  assert.equal(proxiedCode, 4401);

  // 3. Direct loopback with localToken succeeds as local
  const local = await openClient(server.wsUrl);
  const snap = await local.snapshot();
  assert.equal(snap.authContext.mode, "local");

  // 4. CreatePullRequest blocked for contract_partial, failed, unmergeable, stale, and unverifiable
  for (const tid of [
    DEFAULT_FIXTURE.seedPartialThreadId,
    DEFAULT_FIXTURE.seedFailedThreadId,
    DEFAULT_FIXTURE.seedUnmergeableThreadId,
    DEFAULT_FIXTURE.seedStaleThreadId,
  ]) {
    const res = await local.command({
      type: "CreatePullRequest",
      threadId: tid,
      title: `Blocked PR for ${tid}`,
      body: "",
    });
    assert.equal(res.t, "command.error");
    assert.equal(res.code, "EVIDENCE_GATE_BLOCKED");
  }
  const nonGitRes = await local.command({
    type: "CreatePullRequest",
    threadId: DEFAULT_FIXTURE.seedNonGitThreadId,
    title: "Blocked Non-Git PR",
    body: "",
  });
  assert.equal(nonGitRes.t, "command.error");

  // 5. RunVerification upgrades stale thread to passed + adoptable
  assert.equal(
    (
      await local.command({
        type: "RunVerification",
        threadId: DEFAULT_FIXTURE.seedStaleThreadId,
      })
    ).t,
    "command.ack",
  );
  const afterVerify = await local.exchange(
    { t: "subscribe", projectId: DEFAULT_FIXTURE.projectId },
    (f) =>
      f.t === "snapshot" &&
      Object.values(f.state.verificationRuns).some(
        (r) =>
          r.threadId === DEFAULT_FIXTURE.seedStaleThreadId && r.status === "passed" && r.adoptable,
      ),
  );
  assert.ok(afterVerify);

  // 6. Supervisor ResolveDecision boundaries
  const sup = await openClient(`${server.baseWsUrl}?token=${DEFAULT_FIXTURE.seedSupervisorToken}`);
  const supAdopt = await sup.command({
    type: "ResolveDecision",
    decisionId: DEFAULT_FIXTURE.seedDecisionAdoptPartialId,
    optionId: "discard",
  });
  assert.equal(supAdopt.code, "REMOTE_SCOPE_FORBIDDEN");

  const supCustomNote = await sup.command({
    type: "ResolveDecision",
    decisionId: DEFAULT_FIXTURE.seedDecisionQuestionId,
    optionId: "opt-no",
    responseNote: "Custom note forbidden for supervisor",
  });
  assert.equal(supCustomNote.code, "REMOTE_SCOPE_FORBIDDEN");

  const supPredefined = await sup.command({
    type: "ResolveDecision",
    decisionId: DEFAULT_FIXTURE.seedDecisionQuestionId,
    optionId: "opt-no",
  });
  assert.equal(supPredefined.t, "command.ack");
});

test("ExecutionPlan 初期スナップショットと Non-Git WorkspaceVerificationRun 境界を検証する", {
  timeout: 5000,
}, async (t) => {
  const server = await startHarnessServer();
  t.after(() => server.close());
  const local = await openClient(server.wsUrl);
  const snap = await local.snapshot();

  const plan = snap.executionPlans[DEFAULT_FIXTURE.seedExecutionPlanId];
  const nodes = snap.executionPlanNodes[DEFAULT_FIXTURE.seedExecutionPlanId];
  assert.equal(plan?.status, "running");
  assert.equal(plan?.goal, "Verify token validator and audit security");
  assert.equal(nodes?.length, 3);
  assert.deepEqual(
    nodes?.map((n) => [n.stage, n.status]),
    [
      ["contract", "verified"],
      ["implement", "running"],
      ["audit", "pending"],
    ],
  );

  const seedWsRun = snap.workspaceVerificationRuns[DEFAULT_FIXTURE.seedWorkspaceRunId];
  assert.equal(seedWsRun?.threadId, DEFAULT_FIXTURE.seedNonGitThreadId);
  assert.equal(seedWsRun?.status, "passed");
  assert.match(seedWsRun?.manifestSha256 ?? "", /^[0-9a-f]{64}$/);

  const sup = await openClient(`${server.baseWsUrl}?token=${DEFAULT_FIXTURE.seedSupervisorToken}`);
  const supWsRes = await sup.command({
    type: "RunWorkspaceVerification",
    threadId: DEFAULT_FIXTURE.seedNonGitThreadId,
    commands: [{ id: "notes-lint", label: "Check notes", executable: "echo", args: ["ok"] }],
  });
  assert.equal(supWsRes.code, "REMOTE_SCOPE_FORBIDDEN");

  await local.exchange(
    {
      t: "command",
      commandId: "ws-run-cmd-02",
      payload: {
        projectId: DEFAULT_FIXTURE.projectId,
        type: "RunWorkspaceVerification",
        threadId: DEFAULT_FIXTURE.seedNonGitThreadId,
        runId: "ws-run-test-02",
        commands: [{ id: "notes-lint", label: "Check notes", executable: "echo", args: ["ok"] }],
      },
    },
    (f) =>
      f.t === "delta" &&
      f.ops.some(
        (o) =>
          o.op === "workspaceVerificationRun.upserted" &&
          o.run.id === "ws-run-test-02" &&
          o.run.status === "passed",
      ),
  );
  const afterSnap = await local.snapshot();
  assert.equal(afterSnap.workspaceVerificationRuns?.["ws-run-test-02"]?.status, "passed");

  const blockedNonGitPr = await local.command({
    type: "CreatePullRequest",
    threadId: DEFAULT_FIXTURE.seedNonGitThreadId,
    title: "Non-Git PR must remain blocked after workspace verification",
    body: "",
  });
  assert.equal(blockedNonGitPr.t, "command.error");
});

test("Phase 9 mediaArtifacts スナップショット・media.issueTicket・GET/HEAD /media/:id (200/206/401/403) を検証する", {
  timeout: 5000,
}, async (t) => {
  const server = await startHarnessServer();
  t.after(() => server.close());
  const local = await openClient(server.wsUrl);
  const snap = await local.snapshot();

  assert.equal(snap.mediaDeliveryMode, "direct_http");
  const trustedArt = snap.mediaArtifacts?.[DEFAULT_FIXTURE.seedTrustedMediaArtifactId];
  const untrustedArt = snap.mediaArtifacts?.[DEFAULT_FIXTURE.seedUntrustedMediaArtifactId];
  assert.equal(trustedArt?.trustLevel, "trusted");
  assert.equal(trustedArt?.source?.kind, "repository_verification");
  assert.equal(trustedArt?.source?.runId, "vrun-worker-01");
  assert.equal(trustedArt?.mimeType, "image/png");
  assert.equal(untrustedArt?.trustLevel, "untrusted");
  assert.equal(untrustedArt?.source?.kind, "turn");

  const ticketFrame = await local.exchange(
    {
      t: "media.issueTicket",
      requestId: "media-ticket-1",
      target: { kind: "artifact", artifactId: DEFAULT_FIXTURE.seedTrustedMediaArtifactId },
    },
    (f) => f.t === "mediaTicket" && f.requestId === "media-ticket-1",
  );
  assert.ok(typeof ticketFrame.url === "string" && ticketFrame.url.includes("/media/"));
  assert.ok(typeof ticketFrame.expiresAt === "number" && ticketFrame.expiresAt > Date.now());

  // 200 OK full PNG response
  const fullRes = await fetch(ticketFrame.url);
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get("content-type"), "image/png");
  assert.equal(fullRes.headers.get("accept-ranges"), "bytes");
  assert.equal(fullRes.headers.get("x-content-type-options"), "nosniff");
  const fullBytes = new Uint8Array(await fullRes.arrayBuffer());
  assert.equal(fullBytes.length, trustedArt.byteLength);
  assert.deepEqual([...fullBytes.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // HEAD 200 OK with empty body and exact Content-Length
  const headRes = await fetch(ticketFrame.url, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers.get("content-length")), trustedArt.byteLength);
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // 206 Partial Content single Range request
  const rangeRes = await fetch(ticketFrame.url, { headers: { Range: "bytes=0-7" } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("content-range"), `bytes 0-7/${trustedArt.byteLength}`);
  const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer());
  assert.deepEqual([...rangeBytes], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // 416 Range Not Satisfiable for out-of-bounds range
  const oobRes = await fetch(ticketFrame.url, { headers: { Range: "bytes=9999-10000" } });
  assert.equal(oobRes.status, 416);

  // Missing or tampered ticket -> 401
  const missingTicketRes = await fetch(
    `${server.origin}/media/${DEFAULT_FIXTURE.seedTrustedMediaArtifactId}`,
  );
  assert.equal(missingTicketRes.status, 401);

  const badTicketUrl = new URL(ticketFrame.url);
  badTicketUrl.searchParams.set("ticket", "tampered.signature");
  const tamperedRes = await fetch(badTicketUrl);
  assert.equal(tamperedRes.status, 401);

  // Local ticket sent over proxied headers -> 403
  const proxiedRes = await fetch(ticketFrame.url, {
    headers: { "x-forwarded-for": "100.101.102.103" },
  });
  assert.equal(proxiedRes.status, 403);
});

test("整理案を一括採用・却下し、二重送信と Undo で版を余分に進めない", {
  timeout: 5000,
}, async (t) => {
  const { command, snapshot } = await connect(t);
  const review = { type: "ReviewContextCuration", proposalId: "curation-seed", decision: "accept" };
  const edit = {
    type: "ReplaceContextSection",
    docName: "architecture",
    sectionId: "other",
    heading: "Other",
    body: "Edited",
    expectedVersion: 1,
  };
  assert.equal((await command(edit)).t, "command.ack");
  for (let i = 0; i < 2; i++) assert.equal((await command(review)).t, "command.ack");
  const applied = (await snapshot()).sharedContext;
  assert.equal(applied.overallVersion, 4);
  assert.equal(applied.entries[0].status, "retired");
  for (let i = 0; i < 2; i++)
    assert.equal(
      (
        await command({
          type: "RevertContextCuration",
          curationId: applied.latestAppliedCuration.id,
        })
      ).t,
      "command.ack",
    );
  const restored = (await snapshot()).sharedContext;
  assert.equal(restored.overallVersion, 5);
  assert.equal(restored.docs.architecture.sections.at(-1).body, "Edited");
  const conflict = await connect(t);
  await conflict.command({ ...edit, sectionId: "mcp-socket" });
  assert.equal((await conflict.command(review)).code, "VERSION_CONFLICT");
  assert.notEqual(restored.entries[0].status, "retired");
  const other = await connect(t);
  await other.command({ ...review, decision: "reject" });
  assert.equal((await other.snapshot()).sharedContext.curationProposals[0].status, "rejected");
});

test("Routing の実績は購読中のプロジェクトだけに返す", { timeout: 5000 }, async (t) => {
  const { exchange, snapshot } = await connect(t);
  const { projectId } = DEFAULT_FIXTURE;
  await snapshot(projectId);
  const request = async (target) =>
    (
      await exchange(
        { t: "requestRoutingOutcomes", requestId: target, projectId: target },
        (frame) => frame.t === "routingOutcomes" && frame.requestId === target,
      )
    ).summary;
  const [implement, ...rest] = (await request(projectId)).slots;
  assert.deepEqual(
    implement.generations.map((entry) => entry.isCurrentGeneration),
    [true, false],
  );
  assert.ok(rest.every((slot) => slot.sampleSize === 0));
  assert.equal(await request("@chats"), null);
});

test("ルールファイルの走査は購読中の Project と full 以上に限り、supervisor を拒否する", {
  timeout: 5000,
}, async (t) => {
  const server = await startHarnessServer();
  t.after(() => server.close());
  const local = await openClient(server.wsUrl);
  const ask = (client, requestId, projectId) =>
    client.exchange(
      { t: "requestProjectInstructions", requestId, projectId },
      (f) => f.t === "projectInstructions" && f.requestId === requestId,
    );
  const { projectId, repoId } = DEFAULT_FIXTURE;
  const reply = await ask(local, "ok", projectId);
  assert.equal(reply.ok, true);
  assert.equal(reply.projectId, projectId);
  const repo = reply.repositories.find((item) => item.repoId === repoId);
  assert.deepEqual(
    repo.files.map((file) => file.path),
    ["AGENTS.md", "CLAUDE.md", ".gemini/GEMINI.md"],
  );
  assert.equal((await ask(local, "chat", "@chats")).code, "NOT_FOUND");
  await local.snapshot("@chats");
  assert.equal((await ask(local, "moved", projectId)).code, "NOT_FOUND");

  const supervisor = await openClient(
    `${server.baseWsUrl}?token=${DEFAULT_FIXTURE.seedSupervisorToken}`,
  );
  assert.equal((await ask(supervisor, "denied", projectId)).code, "REMOTE_SCOPE_FORBIDDEN");
});

test("保留予約の操作・配信・受理記録照会を supervisor から隔離する", {
  timeout: 5000,
}, async (t) => {
  const server = await startHarnessServer();
  t.after(() => server.close());
  const local = await openClient(server.wsUrl);
  const supervisor = await openClient(
    `${server.baseWsUrl}?token=${DEFAULT_FIXTURE.seedSupervisorToken}`,
  );
  const { projectId } = DEFAULT_FIXTURE;
  const repoGroupId = "studio";
  for (const [type, intakeId, status] of [
    ["ReleaseProjectIntake", "hold1", "released"],
    ["CancelProjectIntakeReservation", "hold3", "cancelled"],
  ]) {
    const cmd = { type, repoGroupId, intakeId };
    assert.equal((await supervisor.command(cmd)).code, "REMOTE_SCOPE_FORBIDDEN");
    assert.equal((await local.snapshot()).projectIntakes[intakeId].holdStatus, "held");
    assert.equal((await local.command(cmd)).t, "command.ack");
    assert.equal((await local.snapshot()).projectIntakes[intakeId].holdStatus, status);
    assert.equal((await local.command(cmd)).t, "command.error");
  }
  const dispatchId = "human";
  const text = "  引き継ぎ😀\n";
  const request = {
    dispatchId,
    repoGroupId,
    originKind: "human_direct",
    originMessageId: null,
    route: "existing",
    targets: [{ projectId, wireBodySha256: hash("sha256", text) }],
    createBodySha256: null,
  };
  const ask = (client, query = request) =>
    client.exchange(
      { t: "requestGroupDispatchReceipt", requestId: "lookup", request: query },
      (f) => f.t === "groupDispatchReceipt",
    );
  assert.equal((await ask(local)).deliveries, null);
  assert.equal(
    (
      await local.command({
        type: "EnqueueProjectIntake",
        repoGroupId,
        dispatchId,
        targets: [{ projectId, text }],
      })
    ).t,
    "command.ack",
  );
  const other = await local.peer();
  assert.equal((await ask(other)).deliveries[0].projectId, projectId);
  assert.equal((await ask(other, { ...request, targets: [] })).code, "DISPATCH_ID_CONFLICT");
  assert.equal((await ask(supervisor)).code, "REMOTE_SCOPE_FORBIDDEN");
  assert.equal((await supervisor.snapshot()).projectIntakes, undefined);
  assert.equal(
    supervisor.frames.some((frame) => frame.projectIntakes),
    false,
  );
  assert.equal(server.getCounters().supervisor_group_requests, 3);
});
