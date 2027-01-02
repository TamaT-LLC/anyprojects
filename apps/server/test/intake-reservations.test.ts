import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  type ClientCommandPayload,
  type Command,
  type DomainEvent,
  type GroupCoordinatorAction,
  LOCAL_AUTH_CONTEXT,
  MAX_PROJECT_INTAKE_TEXT_LENGTH,
  type RemoteScope,
  type ServerFrame,
  sha256Hex,
  type WorkRequestOutcome,
} from "@anyprojects/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { EventSink, JournalDb, MainDb } from "../src/db/index.js";
import {
  createIsolatedGitEnv,
  GitCheckpointService,
  GitWorktreeService,
} from "../src/git/index.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import { runStartupRecovery } from "../src/orchestrator/recovery.js";
import {
  applyEventToState,
  createEmptyOrchestratorState,
  decide,
} from "../src/orchestrator/state-machine.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { InboxScheduler } from "../src/runtime/inbox-scheduler.js";
import { changedIntakeCards, groupProjection, scopedOps } from "../src/ws/gateway/subscriptions.js";
import { WsGateway } from "../src/ws/gateway.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const group = { projectId: "@global", repoGroupId: "g" };
const prompt = { type: "SendGroupPrompt", ...group, text: "調査実装検証報告" } as const;
const a = { startOffset: 0, endOffset: 2 },
  b = { startOffset: 2, endOffset: 4 },
  c = { startOffset: 4, endOffset: 6 },
  d = { startOffset: 6, endOffset: 8 };
const first = { ...a, projectId: "a" };
const second = { ...b, projectId: "b", after: [a] };
const fresh = { ...c, createProject: true, after: [b] };
const ordinary = (projectId: string, text: string) =>
  ({
    type: "EnqueueProjectIntake",
    ...group,
    dispatchId: text,
    targets: [{ projectId, text }],
  }) as const;

function open(dir = mkdtempSync(join(tmpdir(), "baton-"))) {
  const db = new MainDb(join(dir, "main.db"));
  cleanup.push(() => db.close());
  const sink = new EventSink(db);
  const queue = new CommandQueue({ mainDb: db, eventSink: sink });
  const send = (payload: ClientCommandPayload) => queue.enqueueClientCommand(randomUUID(), payload);
  const run = (command: Command) => queue.enqueue({ source: "runtime", command });
  const state = () => queue.getState();
  const item = (projectId: string) => {
    const i = state().projectIntakeReceipts[JSON.stringify([projectId, "split"])];
    if (!i) throw Error("受理記録なし");
    return i;
  };
  const manual = (projectId = "b", cancel = false) =>
    ({
      type: cancel ? "CancelProjectIntakeReservation" : "ReleaseProjectIntake",
      projectId,
      repoGroupId: "g",
      intakeId: item(projectId).id,
    }) as const;
  return { db, dir, sink, queue, send, run, state, item, manual };
}
type Harness = ReturnType<typeof open>;

async function setup(text: string = prompt.text) {
  const h = open();
  cleanup.unshift(() => rmSync(h.dir, { recursive: true, force: true }));
  const rootPath = join(h.dir, "repo");
  mkdirSync(rootPath);
  await h.send({
    type: "CreateRepoGroup",
    ...group,
    name: "G",
    repositories: [
      { id: "repo", kind: "git", rootPath, defaultBaseBranch: "main", isPrimary: true },
    ],
  });
  for (const id of ["a", "b"])
    await h.send({
      type: "CreateProject",
      projectId: id,
      name: id,
      primaryThreadId: `${id}-main`,
      repoGroupId: "g",
      expectedGroupVersion: 1,
    });
  await h.send({ ...prompt, text });
  const threadId = h.state().repoGroups.g?.coordinatorThreadId;
  const msg = Object.values(h.state().messages).find((m) => m.threadId === threadId);
  if (!msg || !threadId) throw Error("元発話なし");
  const ids = { threadId, projectId: CHAT_SCOPE, turnId: msg.turnId };
  await h.run({ type: "DispatchTurn", ...ids, engineSessionId: null });
  const action = (targets: object[] = [first, second]): GroupCoordinatorAction => ({
    type: "GroupCoordinatorAction",
    ...group,
    turnId: msg.turnId,
    threadId,
    trustLevel: "trusted",
    ledgerTrust: "trusted",
    tool: "send_to_project",
    originMessageId: msg.id,
    args: { originMessageId: msg.id, dispatchId: "split", targets },
  });
  const accept = (targets?: object[]) => h.run(action(targets));
  return { ...h, rootPath, ids, action, accept };
}

async function deliver(
  h: Harness,
  projectId: string,
  route: "create" | "chat_only" | "unrouted" = "create",
  output?: string,
) {
  const threadId = h.item(projectId).coordinatorThreadId;
  await h.run({ type: "StartIntakeTurn", projectId, threadId });
  const turnId = h.queue.getActiveTurnForThread(threadId)?.id;
  const m = h.db.listMessagesForThread(threadId).at(-1);
  if (!turnId || !m) throw Error("配達なし");
  const ids = { threadId, projectId, turnId };
  await h.run({ type: "DispatchTurn", ...ids, engineSessionId: null });
  if (route !== "unrouted")
    await h.run({
      type: "UpdateWorkRequests",
      projectId,
      coordinatorThreadId: threadId,
      coordinatorTurnId: turnId,
      trustLevel: "trusted",
      updates: [
        { action: route, userMessageId: m.id, ...(route === "create" ? { title: "作業" } : {}) },
      ],
    });
  if (output) {
    const messageId = randomUUID();
    await h.run({ type: "StartMessage", ...ids, messageId, role: "assistant" });
    await h.run({ type: "CompleteMessage", ...ids, messageId, text: output });
  }
  await h.run({ type: "CompleteTurn", ...ids });
  const workRequestId = h.state().promptIntakes[m.id]?.workRequestId ?? "";
  const close = (outcome: WorkRequestOutcome = "completed") =>
    h.send({ type: "CloseWorkRequest", projectId, workRequestId, outcome });
  return { workRequestId, close, text: m.text, turnId };
}

it("専用 MCP で既存・新規の予約を一括受理し、配達時だけ安全な担当名を付ける", async () => {
  const h = await setup();
  const mcp = new UdsMcpServer({
    mainDb: h.db,
    commandQueue: h.queue,
    sockPath: join(h.dir, "mcp.sock"),
    gitWorktree: new GitWorktreeService(),
  });
  const grant = mcp.issueCapabilityToken({ ...h.ids, role: "chat", trustLevel: "trusted" });
  const call = (name: string, args: object = {}) =>
    mcp.handleRequest({
      id: 1,
      token: grant.token,
      method: "tools/call",
      params: { name, arguments: args },
    });
  const list = await mcp.handleRequest({ id: 1, token: grant.token, method: "tools/list" });
  expect(list.result).toMatchObject({
    tools: [
      { name: "list_group_projects" },
      { name: "create_project_and_dispatch" },
      {
        name: "send_to_project",
        inputSchema: {
          properties: {
            targets: {
              items: {
                additionalProperties: false,
                properties: {
                  releaseGate: { enum: ["landed", "work_completed"] },
                  after: {
                    type: "array",
                    items: {
                      additionalProperties: false,
                      required: ["startOffset", "endOffset"],
                      properties: {
                        startOffset: { type: "integer", minimum: 0 },
                        endOffset: { type: "integer", minimum: 1 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      { name: "propose_project_close" },
    ],
  });
  expect((await call("requestGroupDispatchReceipt")).error?.code).toBe(-32004);
  const targets = [
    { ...first, releaseGate: "work_completed" },
    { ...second, releaseGate: "landed" },
    fresh,
  ];
  const send = (items: object[]) => call("send_to_project", h.action(items).args);
  await call("list_group_projects");
  grant.trustLevel = "untrusted";
  expect((await send(targets)).error?.code).toBe(-32004);
  grant.trustLevel = "trusted";
  await call("list_group_projects");
  for (const bad of [
    [first, { ...second, after: [b] }],
    [{ ...first, after: [b] }, second],
    [first, { ...second, after: [{ startOffset: 8, endOffset: 99 }] }],
  ])
    expect((await send(bad)).error?.message).toBe("INVALID_INTAKE_DEPENDENCIES");
  expect(
    (
      await call("create_project_and_dispatch", {
        originMessageId: h.action().originMessageId,
        dispatchId: "only",
        ...a,
        after: [b],
      })
    ).error?.message,
  ).toBe("INVALID_INTAKE_DEPENDENCIES");
  expect(h.state().groupDispatchReceipts).toEqual({});
  const sent = await send(targets);
  const next = h.state().groupDispatchReceipts.split?.deliveries[2]?.projectId;
  if (!next) throw Error("予約なし");
  expect(sent.result).toMatchObject({
    structuredContent: {
      dispatchId: "split",
      deliveries: ["a", "b", next].map((projectId, index) => ({
        projectId,
        intakeId: h.item(projectId).id,
        holdStatus: index === 0 ? "ready" : "held",
      })),
    },
  });
  expect(JSON.stringify(sent.result)).not.toMatch(/調査|実装|検証|coordinatorThreadId|title/);
  expect(h.item("a").releaseGate).toBe("work_completed");
  expect(h.item("b").releaseGate).toBe("landed");
  await h.send({
    type: "ManageLibraryItem",
    projectId: "a",
    target: { kind: "project" },
    action: { kind: "rename", name: "確認済みの担当名" },
    expectedVersion: 0,
  });
  await (await deliver(h, "a", "create", "先行の出力")).close();
  await (await deliver(h, "b", "create", "非公開の要約")).close();
  expect(h.item(next).holdStatus).toBe("released");
  expect((await deliver(h, next)).text).toBe(
    `担当は「Project ${sha256Hex(next).slice(0, 10)}」。確認済みの担当名、Project ${sha256Hex("b").slice(0, 10)} は別の Project に配送済み。\n検証`,
  );
  expect(
    h.db.writer
      .prepare("SELECT body_text, wire_body_sha256 FROM project_intakes WHERE id=?")
      .get(h.item(next).id),
  ).toEqual({ body_text: "検証", wire_body_sha256: sha256Hex("検証") });
});

it("担当境界を含めて単独配達できない予約は一括拒否する", async () => {
  const h = await setup(`調査${"x".repeat(MAX_PROJECT_INTAKE_TEXT_LENGTH - 2)}`);
  await expect(
    h.accept([first, { ...second, endOffset: MAX_PROJECT_INTAKE_TEXT_LENGTH }]),
  ).rejects.toThrow("INVALID_INTAKE_TEXT");
  expect(h.state().projectIntakeReceipts).toEqual({});
});

it.each([
  ["自己参照", [first, { ...fresh, after: [c] }]],
  ["循環", [{ ...first, after: [c] }, second, fresh]],
  ["範囲なし", [first, { ...fresh, after: [b] }]],
  ["別グループ", [first, { ...fresh, after: [{ ...a, repoGroupId: "else" }] }]],
  ["別発話", [first, { ...fresh, after: [{ ...a, originMessageId: "else" }] }]],
  ["別の Intake ID", [first, { ...fresh, after: ["old"] }]],
  ["不正ゲート", [first, { ...fresh, after: [a], releaseGate: "none" }]],
] as const)("DAG が不正なら採番前に新規起票ごと拒否する（%s）", async (_, targets) => {
  const h = await setup();
  const command = h.action([...targets]);
  const nextId = vi.fn(() => randomUUID());
  expect(() => decide(h.state(), command, { nextId, now: 10, commandId: "test" })).toThrow(
    "INVALID_INTAKE_DEPENDENCIES",
  );
  expect(nextId).not.toHaveBeenCalled();
  await expect(h.run(command)).rejects.toThrow("INVALID_INTAKE_DEPENDENCIES");
  expect(Object.keys(h.db.readOrchestratorState().projects)).toHaveLength(2);
  expect(h.state().inboxItems).toEqual({});
  expect(h.state().groupDispatchReceipts).toEqual({});
});

it("複数先行と多段の予約を原文順に照合し、最後の成功だけで自動解禁する", async () => {
  const h = await setup();
  const fan = { ...fresh, after: [b, a, b] };
  const targets = [first, { ...b, projectId: "b" }, fan, { ...d, createProject: true, after: [c] }];
  const accepted = await h.accept(targets);
  const receipt = h.state().groupDispatchReceipts.split;
  const next = receipt?.deliveries[2]?.projectId;
  const last = receipt?.deliveries[3]?.projectId;
  if (!next || !last) throw Error("起票なし");
  expect(accepted.events.filter((e) => e.eventType === "InboxItemEnqueued")).toHaveLength(2);
  expect(h.item(next)).toMatchObject({
    holdStatus: "held",
    afterIntakeIds: [h.item("a").id, h.item("b").id],
    releaseGate: "landed",
  });
  expect(
    (
      await h.accept(
        [
          ...targets.slice(0, 2),
          { ...fan, after: [a, b], releaseGate: "landed" },
          ...targets.slice(3),
        ].reverse(),
      )
    ).events,
  ).toEqual([]);
  for (const patch of [{ after: [a] }, { release_gate: "work_completed" }])
    await expect(
      h.accept([...targets.slice(0, 2), { ...fan, ...patch }, ...targets.slice(3)]),
    ).rejects.toMatchObject({ code: "INVALID_STATE", details: { reason: "DISPATCH_ID_CONFLICT" } });
  await (await deliver(h, "a")).close();
  expect(h.item(next).holdStatus).toBe("held");
  const r = open(h.dir);
  const end = await (await deliver(r, "b")).close();
  expect(end.events.slice(-3).map((e) => [e.eventType, e.projectId])).toEqual([
    ["ProjectIntakeSettled", "b"],
    ["ProjectIntakeReleased", next],
    ["InboxItemEnqueued", next],
  ]);
  expect(end.outboxEffects).toEqual([]);
  expect(r.item(last).holdStatus).toBe("held");
  const w = await deliver(r, next);
  expect(w.text).toMatch(/^担当は「Project [a-f0-9]{10}」。.+ は別の Project に配送済み。\n検証$/);
  expect(w.text).not.toMatch(/調査|実装|報告|作業/);
  expect(r.item(next).wireBodySha256).toBe(sha256Hex("検証"));
  await w.close();
  expect(r.item(last).holdStatus).toBe("released");
  const replay = r.sink
    .readUpcastedEvents(null)
    .reduce((s, e) => applyEventToState(s, e as DomainEvent), createEmptyOrchestratorState());
  expect(replay.projectIntakeReceipts).toEqual(r.db.readOrchestratorState().projectIntakeReceipts);
  expect(Object.values(replay.turns).filter((t) => t.threadId === h.ids.threadId)).toHaveLength(1);
  expect(
    (await h.run({ type: "CompleteTurn", ...h.ids })).outboxEffects.some(
      (e) => e.effectType === "START_TURN",
    ),
  ).toBe(false);
});

it("held を飛ばして FIFO で配達し、先行の前後でバッチを区切る", async () => {
  const h = await setup();
  for (const text of ["前1", "前2"]) await h.send(ordinary("a", text));
  await h.accept();
  await h.send(ordinary("a", "後"));
  await h.send(ordinary("b", "通常"));
  expect((await deliver(h, "b", "chat_only")).text).toBe("通常");
  expect(h.item("b").deliveredTurnId).toBeNull();
  expect((await deliver(h, "a", "chat_only")).text).toBe("前1\n\n前2");
  const work = await deliver(h, "a");
  expect(work.text).toMatch(/^担当は「.+」。.+ は別の Project に配送済み。\n調査$/);
  expect(h.item("a").deliveredTurnId).toBe(work.turnId);
  expect((await deliver(h, "a", "chat_only")).text).toBe("後");
  await work.close();
  expect((await deliver(h, "b")).text).toMatch(
    /^担当は「.+」。.+ は別の Project に配送済み。\n実装$/,
  );
  const r = open(h.dir);
  expect(
    (await r.run({ type: "StartIntakeTurn", projectId: "b", threadId: "b-main" })).events,
  ).toEqual([]);
});

it.each(["chat_only", "unrouted"] as const)("%s は自動解禁しない", async (route) => {
  const h = await setup();
  await h.accept();
  await deliver(h, "a", route);
  expect(h.item("a").settledOutcome).toBeNull();
  expect(h.item("b").holdStatus).toBe("held");
});

it.each(["completed", "failed", "cancelled"] as const)(
  "外部起点の履歴を保持し %s より blocked_untrusted を優先する",
  async (outcome) => {
    const h = await setup();
    await h.accept();
    const work = await deliver(h, "a");
    const ids = { projectId: "a", threadId: "a-main", turnId: "external" };
    await h.run({
      type: "SendPrompt",
      ...ids,
      userMessageId: "external-source",
      triggerKind: "inbox",
      trustLevel: "untrusted",
      text: "外部通知",
    });
    await h.run({ type: "DispatchTurn", ...ids, engineSessionId: null });
    await h.run({ type: "CompleteTurn", ...ids });
    const r = open(h.dir);
    await r.send({
      type: "CloseWorkRequest",
      projectId: "a",
      workRequestId: work.workRequestId,
      outcome,
    });
    expect(r.item("a").settledOutcome).toBe("blocked_untrusted");
    expect(r.item("b").holdStatus).toBe("held");
    await r.send(r.manual());
    expect((await deliver(r, "b")).text).toMatch(
      /^担当は「.+」。.+ は別の Project に配送済み。\n実装$/,
    );
  },
);

it.each(["failed", "cancelled"] as const)(
  "%s の決済を再開しても覆さず、手動操作は許す",
  async (outcome) => {
    const h = await setup();
    await h.accept();
    const w = await deliver(h, "a");
    await w.close(outcome);
    const settled = h.item("a");
    expect(settled.settledOutcome).toBe(outcome);
    expect(settled.settledAt).toEqual(expect.any(Number));
    await h.send({ type: "ReopenWorkRequest", projectId: "a", workRequestId: w.workRequestId });
    await w.close();
    expect(h.item("a")).toEqual(settled);
    expect(h.item("b").holdStatus).toBe("held");
    await h.send(h.manual("b", outcome === "cancelled"));
    expect(h.item("b").holdStatus).toBe(outcome === "cancelled" ? "cancelled" : "released");
  },
);

it.each(["自動", "手動"] as const)(
  "%s解禁で別 Project の待機中の Coordinator だけを起こす",
  async (mode) => {
    const h = await setup();
    const autonomous = async (turnId: string) => {
      const ids = { projectId: "b", threadId: "b-main", turnId };
      await h.run({
        type: "SendPrompt",
        ...ids,
        text: "通知",
        userMessageId: `msg-${turnId}`,
        triggerKind: "inbox",
        trustLevel: "trusted",
      });
      await h.run({ type: "DispatchTurn", ...ids, engineSessionId: null });
      await h.run({ type: "CompleteTurn", ...ids });
    };
    await autonomous("before");
    const accepted = await h.accept();
    expect(accepted.events.filter((e) => e.eventType === "AutonomousLoopResumed")).toHaveLength(1);
    expect(h.state().autonomousTurnsSinceUserByProject.b).toBe(0);
    const work = await deliver(h, "a");
    await autonomous("after");
    expect(h.state().autonomousTurnsSinceUserByProject.b).toBe(1);
    const scheduler = new InboxScheduler({ mainDb: h.db, commandQueue: h.queue });
    cleanup.push(() => scheduler.close());
    const result = mode === "自動" ? await work.close() : await h.send(h.manual());
    const released = result.events.find((e) => e.eventType === "ProjectIntakeReleased");
    expect(released?.payload).toMatchObject(
      mode === "自動"
        ? { actor: "orchestrator", reason: "all_succeeded" }
        : { actor: "user", reason: "manual" },
    );
    expect(Object.values(changedIntakeCards(result).get("b")?.projectIntakes ?? {})).toMatchObject([
      { holdStatus: "released", afterIntakeIds: [h.item("a").id] },
    ]);
    expect(
      scopedOps(result.state, true, "b", [
        { op: "repoGroups.changed", ...changedIntakeCards(result).get("b") },
      ]),
    ).toEqual([]);
    expect(groupProjection(result.state, true, "b").projectIntakes).toBeUndefined();
    await vi.waitFor(() => expect(h.queue.getActiveTurnForThread("b-main")).toBeDefined());
    expect(
      h.db
        .listMessagesForThread("b-main")
        .filter((m) => m.turnId === h.item("b").deliveredTurnId)
        .map((m) => m.text),
    ).toEqual([expect.stringMatching(/^担当は「.+」。.+ は別の Project に配送済み。\n実装$/)]);
    expect(h.item("b").deliveredTurnId).toBe(h.queue.getActiveTurnForThread("b-main")?.id);
    expect(h.state().autonomousTurnsSinceUserByProject.b).toBe(1);
    expect(
      Object.values(h.state().turns).filter((t) => t.threadId === h.ids.threadId),
    ).toHaveLength(1);
    expect(
      h.db.writer
        .prepare(
          "SELECT COUNT(*) n FROM event_log WHERE project_id='b' AND event_type='InboxItemEnqueued'",
        )
        .get(),
    ).toEqual({ n: 1 });
  },
);

it("Inbox 投入失敗で最後の決済、解禁、作業完了を一括ロールバックする", async () => {
  const h = await setup();
  await h.accept();
  const w = await deliver(h, "a");
  h.db.writer.exec(
    "CREATE TRIGGER fail_release BEFORE INSERT ON coordinator_inbox BEGIN SELECT RAISE(ABORT,'inbox failed'); END",
  );
  await expect(w.close()).rejects.toThrow("inbox failed");
  const r = open(h.dir);
  expect(r.item("a").settledOutcome).toBeNull();
  expect(r.item("b").holdStatus).toBe("held");
  expect(r.state().workRequests[w.workRequestId]?.closure).toBeNull();
  expect(
    r.db.writer
      .prepare(
        "SELECT COUNT(*) n FROM event_log WHERE event_type IN ('ProjectIntakeSettled','ProjectIntakeReleased')",
      )
      .get(),
  ).toEqual({ n: 0 });
  h.db.writer.exec("DROP TRIGGER fail_release");
  await w.close();
  expect(h.item("b").holdStatus).toBe("released");
});

it.each([true, false])(
  "手動操作（取消 %s）と遅延決済で二重遷移せず、CloseProject の阻害を再評価する",
  async (cancel) => {
    const h = await setup();
    await h.accept();
    const check = (projectId: string, blockers: object) =>
      expect(h.send({ type: "CloseProject", projectId })).rejects.toMatchObject({
        details: { reason: "PROJECT_CLOSE_BLOCKED", blockers },
      });
    await check("a", { dependentReservations: 1, intakes: 1 });
    await check("b", { heldIntakes: 1, intakes: 0 });
    const w = await deliver(h, "a");
    await check("a", { dependentReservations: 1, intakes: 0 });
    await expect(h.send({ ...h.manual(), repoGroupId: "other" })).rejects.toThrow();
    const action = h.manual("b", cancel);
    const [manual, late, repeated] = await Promise.allSettled([
      h.send(action),
      w.close(),
      h.send(h.manual("b", !cancel)),
    ]);
    expect([manual.status, late.status, repeated.status]).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
    ]);
    const r = open(h.dir);
    expect(r.item("a").settledOutcome).toBe("succeeded");
    expect(r.item("b").holdStatus).toBe(cancel ? "cancelled" : "released");
    expect(Object.values(r.state().inboxItems).filter((i) => i.id === r.item("b").id)).toHaveLength(
      cancel ? 0 : 1,
    );
    expect((await h.accept()).events).toEqual([]);
    await h.send({ type: "CloseProject", projectId: "a" });
    if (cancel) await h.send({ type: "CloseProject", projectId: "b" });
    else await check("b", { intakes: 1, heldIntakes: 0 });
  },
);

function socket(h: Harness, scope: "local" | RemoteScope) {
  const gateway = new WsGateway({
    epoch: "t",
    port: 0,
    mainDb: h.db,
    commandQueue: h.queue,
    dataDir: h.dir,
    remoteAuthenticator: { authenticate: () => null, isDeviceActive: () => true },
  });
  const frames: ServerFrame[] = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    close: vi.fn(),
    send: (s: string) => frames.push(JSON.parse(s)),
  });
  const detach = gateway.attachExternalAuthenticatedClient(
    ws as unknown as WebSocket,
    scope === "local"
      ? LOCAL_AUTH_CONTEXT
      : { mode: "remote", scope, deviceName: "d", deviceId: "d" },
    { deliveryTransport: scope === "local" ? "local" : "direct_remote" },
  );
  cleanup.push(() => {
    detach();
    return gateway.close();
  });
  const frame = (data: object) => ws.emit("message", Buffer.from(JSON.stringify(data)));
  return {
    query(request: object) {
      const requestId = randomUUID();
      frame({ t: "requestGroupDispatchReceipt", requestId, request });
      return frames.find((f) => f.t === "groupDispatchReceipt" && f.requestId === requestId);
    },
    async send(payload: ClientCommandPayload, commandId: string = randomUUID()) {
      const start = frames.length;
      frame({ t: "command", commandId, payload });
      return vi.waitFor(
        () => {
          const f = frames
            .slice(start)
            .find(
              (f) =>
                (f.t === "command.ack" || f.t === "command.error") && f.commandId === commandId,
            );
          if (!f) throw Error("応答なし");
          return f;
        },
        { interval: 5 },
      );
    },
  };
}
const token = {
  id: "d",
  deviceName: "d",
  scope: "full" as const,
  tokenHash: "hash",
  tokenPrefix: "prefix",
  createdAt: 0,
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
};

it.each([true, false])(
  "応答消失と再起動後、元ターンを再送せず初回 ID だけを WS 照会する（取消 %s）",
  async (cancel) => {
    const h = await setup();
    await h.accept([first, second, fresh]);
    const deliveries = h.state().groupDispatchReceipts.split?.deliveries;
    if (!deliveries) throw Error("配送なし");
    h.db.close();
    const recovered = open(h.dir);
    const journalDb = new JournalDb(join(h.dir, "journal.db"));
    cleanup.push(() => journalDb.close());
    await runStartupRecovery({
      mainDb: recovered.db,
      eventSink: recovered.sink,
      journalDb,
      acquireServerLock: () => ({ acquired: true }),
    });
    const r = open(h.dir);
    expect(r.state().turns[h.ids.turnId]?.status).toBe("interrupted");
    const spans = [
      { ...a, projectId: "a", wireBodySha256: sha256Hex("調査") },
      { ...second, wireBodySha256: sha256Hex("実装") },
      { ...c, projectId: null, after: [b], wireBodySha256: sha256Hex("検証") },
    ];
    const request = {
      repoGroupId: "g",
      dispatchId: "split",
      route: "existing",
      originKind: "group_coordinator",
      originMessageId: h.action().originMessageId,
      allocation: { sharedEndOffset: 0, spans },
    };
    vi.spyOn(r.db, "getDeviceToken").mockReturnValue(token);
    const local = socket(r, "local"),
      full = socket(r, "full"),
      supervisor = socket(r, "supervisor");
    const before = r.state();
    expect(local.query(request)).toMatchObject({ ok: true, deliveries });
    expect(supervisor.query(request)).toMatchObject({ ok: false, code: "REMOTE_SCOPE_FORBIDDEN" });
    expect(supervisor.query({ ...request, dispatchId: "absent" })).toMatchObject({
      ok: false,
      code: "REMOTE_SCOPE_FORBIDDEN",
    });
    expect(r.state()).toBe(before);
    expect(await full.send(r.manual("b", cancel))).toMatchObject({ t: "command.ack" });
    const frozen = r.state();
    const counts = () =>
      [
        "event_log",
        "projects",
        "threads",
        "turns",
        "coordinator_inbox",
        "project_intakes",
        "command_receipts",
      ].map((table) => r.db.writer.prepare(`SELECT count(*) n FROM ${table}`).get());
    const initial = counts();
    for (const ws of [local, full]) {
      expect(ws.query(request)).toMatchObject({ ok: true, deliveries });
      expect(ws.query({ ...request, dispatchId: "absent" })).toMatchObject({
        ok: true,
        deliveries: null,
      });
      for (const patch of [
        { after: [] },
        { releaseGate: "work_completed" },
        { wireBodySha256: sha256Hex("別") },
        { endOffset: 3 },
        { projectId: "a" },
      ]) {
        const changed = {
          ...request,
          allocation: {
            sharedEndOffset: 0,
            spans: [spans[0], { ...spans[1], ...patch }, spans[2]],
          },
        };
        expect(ws.query(changed)).toMatchObject({ ok: false, code: "DISPATCH_ID_CONFLICT" });
      }
      for (const patch of [
        { repoGroupId: "g2" },
        { originMessageId: "m" },
        { originKind: "human_direct" },
        { route: "create" },
      ])
        expect(ws.query({ ...request, ...patch })).toMatchObject({
          ok: false,
          code: "DISPATCH_ID_CONFLICT",
        });
    }
    expect(r.state()).toBe(frozen);
    expect(counts()).toEqual(initial);
    const mcp = new UdsMcpServer({
      mainDb: r.db,
      commandQueue: r.queue,
      sockPath: join(h.dir, "mcp.sock"),
      gitWorktree: new GitWorktreeService(),
    });
    const verifyForbidden = async (turnId: string) => {
      const grant = mcp.issueCapabilityToken({
        ...h.ids,
        turnId,
        role: "chat",
        trustLevel: "trusted",
      });
      const call = (name: string, args: object) =>
        mcp.handleRequest({
          id: 1,
          token: grant.token,
          method: "tools/call",
          params: { name, arguments: args },
        });
      await call("list_group_projects", {});
      for (const dispatchId of ["split", "absent"])
        expect(
          (
            await call("send_to_project", {
              ...h.action().args,
              dispatchId,
              targets: [first, second, fresh],
            })
          ).error?.code,
        ).toBe(-32004);
    };
    await verifyForbidden(h.ids.turnId);
    expect(counts()).toEqual(initial);
    await r.send(prompt);
    const next = r.queue.getActiveTurnForThread(h.ids.threadId);
    if (!next) throw Error("次の発話なし");
    await r.run({ type: "DispatchTurn", ...h.ids, turnId: next.id, engineSessionId: null });
    const secondCounts = counts();
    await verifyForbidden(next.id);
    expect(counts()).toEqual(secondCounts);
    await r.send({
      type: "ManageLibraryItem",
      projectId: "a",
      target: { kind: "project" },
      action: { kind: "archive" },
      expectedVersion: 0,
    });
    expect(local.query({ ...request, repoGroupId: "other" })).toMatchObject({
      ok: true,
      deliveries: null,
    });
  },
);

it.each([true, false])("supervisor と確定前の降格を WS で拒否する（取消 %s）", async (cancel) => {
  const h = await setup();
  await h.accept();
  const action = h.manual("b", cancel);
  const no = { t: "command.error", code: "REMOTE_SCOPE_FORBIDDEN" };
  expect(await socket(h, "supervisor").send(action)).toMatchObject(no);
  const auth = vi
    .spyOn(h.db, "getDeviceToken")
    .mockReturnValueOnce(token)
    .mockReturnValue({ ...token, scope: "supervisor" });
  expect(await socket(h, "full").send(action)).toMatchObject(no);
  expect(auth.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(h.item("b").holdStatus).toBe("held");
  expect(await socket(h, "local").send(action)).toMatchObject({ t: "command.ack" });
});

it.each([true, false])(
  "手動操作の再送は同じグループ・Project・予約だけに限る（取消 %s）",
  async (cancel) => {
    const h = await setup();
    await h.accept();
    await h.run({ type: "CompleteTurn", ...h.ids });
    await h.send(prompt);
    const m = h.db.listMessagesForThread(h.ids.threadId).at(-1);
    if (!m) throw Error("元発話なし");
    await h.run({ type: "DispatchTurn", ...h.ids, turnId: m.turnId, engineSessionId: null });
    const action = h.action();
    await h.run({
      ...action,
      turnId: m.turnId,
      originMessageId: m.id,
      args: { ...action.args, dispatchId: "next", originMessageId: m.id },
    });
    const target = h.manual("b", cancel);
    const id = "manual";
    const ack = await socket(h, "local").send(target, id);
    expect(ack).toMatchObject({ t: "command.ack" });
    const r = open(h.dir);
    const ws = socket(r, "local");
    const otherKey = JSON.stringify(["b", "next"]);
    const other = r.state().projectIntakeReceipts[otherKey];
    if (!other) throw Error("2 件目の予約なし");
    const before = r.state();
    expect(await ws.send(target, id)).toEqual(ack);
    for (const patch of [{ intakeId: other.id }, { projectId: "a" }, { repoGroupId: "g2" }]) {
      const changed = { ...target, ...patch };
      expect(await ws.send(changed, id)).toMatchObject({
        t: "command.error",
        code: "INVALID_STATE",
      });
      await expect(
        r.queue.enqueue({ source: "runtime", commandId: id, command: changed }),
      ).rejects.toMatchObject({ code: "INVALID_STATE" });
    }
    expect(await socket(r, "supervisor").send(target, id)).toMatchObject({
      code: "REMOTE_SCOPE_FORBIDDEN",
    });
    expect(r.state()).toBe(before);
    expect(other.holdStatus).toBe("held");
    expect(r.state().inboxItems[other.id]).toBeUndefined();
    expect(
      (await r.queue.enqueue({ source: "runtime", commandId: id, command: target })).duplicate,
    ).toBe(true);
  },
);

it.each(["after", "releaseGate", "release_gate"])(
  "直接起票の initialIntake に %s を混入させた初回と再送を拒否する",
  async (field) => {
    const h = await setup();
    const ws = socket(h, "local");
    const initialIntake = { dispatchId: "new", text: "原文" };
    const cmd = {
      type: "CreateProject",
      repoGroupId: "g",
      expectedGroupVersion: h.state().repoGroups.g?.version ?? 0,
      initialIntake,
    } as const;
    const invalid = {
      ...cmd,
      initialIntake: { ...initialIntake, [field]: field === "after" ? [a] : "work_completed" },
    };
    const before = h.state();
    expect(await ws.send(invalid, "bad")).toMatchObject({
      t: "command.error",
      code: "INVALID_STATE",
      details: { reason: "INVALID_INTAKE_DEPENDENCIES" },
    });
    expect(h.state()).toBe(before);
    expect(h.db.getCommandReceipt("bad")).toBeNull();
    const ack = await ws.send(cmd, "once");
    expect(ack).toMatchObject({ t: "command.ack" });
    const r = open(h.dir);
    const retry = socket(r, "local");
    const after = r.state();
    for (const id of ["once", "another"])
      expect(await retry.send(invalid, id)).toMatchObject({
        t: "command.error",
        code: "INVALID_STATE",
        details: { reason: "DISPATCH_ID_CONFLICT" },
      });
    expect(await retry.send(cmd, "once")).toEqual(ack);
    expect(r.state()).toBe(after);
    expect(Object.values(after.inboxItems)).toHaveLength(1);
    expect(Object.values(after.projects)).toHaveLength(3);
  },
);

async function gitWork(gate: "work_completed" | "landed" = "landed") {
  const h = await setup();
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd: h.rootPath, encoding: "utf8", env: createIsolatedGitEnv() },
    ).trim();
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const baseCommit = git("rev-parse", "HEAD");
  git("switch", "-q", "-c", "feature");
  writeFileSync(join(h.rootPath, "file"), "change");
  git("add", "file");
  git("commit", "-q", "-m", "feature");
  const ref = "refs/anyprojects/checkpoints/worker/worker-turn";
  git("update-ref", ref, "HEAD");
  git("switch", "-q", "main");
  git("commit", "-q", "--allow-empty", "-m", "unrelated");
  h.queue.setCheckpointServices(new GitCheckpointService(), new GitWorktreeService());
  const projectId = "a";
  const repoId = Object.values(h.state().repositories).find((r) => r.projectId === projectId)?.id;
  if (!repoId) throw Error("リポジトリなし");
  await h.accept([{ ...first, releaseGate: gate }, second]);
  const work = await deliver(h, "a");
  await h.send({
    type: "CreateThread",
    projectId,
    threadId: "worker",
    role: "worker",
    title: "作業",
    repoId,
  });
  await h.run({
    type: "RecordWorktreeCreated",
    projectId,
    worktree: {
      threadId: "worker",
      worktreePath: h.rootPath,
      repoId,
      baseBranch: "main",
      baseCommit,
      branchName: "feature",
    },
  });
  const worker = { projectId, threadId: "worker", turnId: "worker-turn" };
  await h.run({ type: "SendPrompt", ...worker, userMessageId: "worker-msg", text: "実装" });
  await h.run({ type: "DispatchTurn", ...worker, engineSessionId: null });
  await h.run({ type: "CompleteTurn", ...worker, endCheckpointRef: ref });
  // 既存の作業台帳を復元し、作業に紐づく Git の観測だけを検査する。
  const request = h.state().workRequests[work.workRequestId];
  if (!request) throw Error("作業なし");
  h.db.writer
    .prepare("UPDATE work_requests SET data_json=? WHERE id=?")
    .run(JSON.stringify({ ...request, threadIds: ["worker"] }), request.id);
  const r = open(h.dir);
  r.queue.setCheckpointServices(new GitCheckpointService(), new GitWorktreeService());
  const observe = (baseBranch = "main") =>
    r.run({
      type: "ObserveRepositoryBase",
      projectId,
      repoId,
      baseBranch,
      baseRef: `refs/heads/${baseBranch}`,
      currentBaseSha: git("rev-parse", "HEAD"),
    });
  const close = () => r.send({ type: "CloseWorkRequest", projectId, workRequestId: request.id });
  const merge = () => {
    git("merge", "--no-ff", "-q", "-m", "merged", "feature");
    git("commit", "-q", "--allow-empty", "-m", "later");
  };
  return { ...r, observe, merge, close, repoId, request, git, ref };
}

it("work_completed だけは未マージの worktree でも完了時に解禁する", async () => {
  const h = await gitWork("work_completed");
  await h.close();
  expect(h.item("a").settledOutcome).toBe("succeeded");
  expect(h.item("b").holdStatus).toBe("released");
});
it("landed は無関係な前進や別ブランチで解禁せず対象の変更を含む既定ブランチを待つ", async () => {
  const h = await gitWork();
  await h.close();
  await h.observe();
  expect(h.item("a").settledOutcome).toBeNull();
  h.merge();
  await h.observe("else");
  expect(h.item("b").holdStatus).toBe("held");
  const result = await h.observe();
  expect(result.events.map((e) => e.eventType)).toContain("ProjectIntakeReleased");
  expect(h.item("a").settledOutcome).toBe("succeeded");
  expect(open(h.dir).item("b").holdStatus).toBe("released");
});
it("先に観測した着地を再起動後の作業完了で決済する", async () => {
  const h = await gitWork();
  h.merge();
  await h.observe();
  expect(h.item("a").settledOutcome).toBeNull();
  const r = open(h.dir);
  await r.send({ type: "CloseWorkRequest", projectId: "a", workRequestId: h.request.id });
  expect(r.item("a").settledOutcome).toBe("succeeded");
});
async function prWork() {
  const h = await gitWork();
  const projectId = "a";
  await h.run({
    type: "RecordPullRequestCreated",
    projectId,
    pr: {
      repoId: h.repoId,
      threadId: "worker",
      prUrl: "https://github.com/acme/app/pull/7",
      title: "変更",
      branchName: "feature",
      createdAt: Date.now(),
    },
  });
  const observeMerge = async (
    prNumber: number,
    headOid?: string,
    mode: "trigger" | "poll" | "unchanged" = "poll",
  ) => {
    const subscriptionId = `watch-${prNumber}`;
    await h.run({
      type: "CreateSubscription",
      projectId,
      subscriptionId,
      name: "監視",
      enabled: true,
      config: {
        source: "github_pr",
        repo: "acme/app",
        events: [],
        pollIntervalSeconds: 30,
        oneShot: { prNumber, expiresAt: Date.now() + 3600000 },
      },
    });
    const cursorStateJson = headOid
      ? JSON.stringify({
          baseline: {
            prState: "OPEN",
            totalReviews: 0,
            totalComments: 0,
            totalReviewThreads: 0,
            checksPending: 0,
            checksTotal: 0,
            headOid: h.git("rev-parse", "feature"),
          },
          head: { oid: headOid, seenAt: Date.now() },
        })
      : null;
    if (mode === "trigger")
      return h.run({
        type: "RecordSubscriptionTrigger",
        projectId,
        coordinatorThreadId: "a-main",
        inboxItemId: "merge-event",
        prMerged: true,
        cursorStateJson,
        trigger: {
          subscriptionId,
          source: "github_pr",
          dedupeKey: "merge",
          summary: "マージ",
          body: "",
          trustLevel: "trusted",
          prNumber,
          ...(headOid ? { headOid } : {}),
        },
      });
    const poll = {
      type: "RecordSubscriptionPollState",
      projectId,
      subscriptionId,
      lastError: null,
    } as const;
    if (mode === "unchanged") {
      await h.run({ ...poll, cursorStateJson });
      return h.run({ ...poll, prMerged: true, expectedCursorStateJson: cursorStateJson });
    }
    return h.run({ ...poll, prMerged: true, cursorStateJson });
  };
  return { ...h, observeMerge };
}

it("対象 PR のマージ観測時だけ自動解禁する", async () => {
  const h = await prWork();
  await h.close();
  for (const prNumber of [8, 7]) {
    const result = await h.observeMerge(prNumber, h.git("rev-parse", "feature"));
    expect(result.events.some((e) => e.eventType === "PullRequestMerged")).toBe(prNumber === 7);
    expect(h.item("b").holdStatus).toBe(prNumber === 7 ? "released" : "held");
  }
});

it.each(["trigger", "poll"] as const)(
  "PR 作成後の未 push 変更を遅いマージ観測で解禁しない（%s）",
  async (mode) => {
    const h = await prWork();
    const pushed = h.git("rev-parse", "feature");
    h.git("switch", "-q", "feature");
    writeFileSync(join(h.dir, "repo", "file"), "未 push");
    h.git("commit", "-qam", "unpublished");
    const ref = "refs/anyprojects/checkpoints/worker/second-turn";
    h.git("update-ref", ref, "HEAD");
    h.git("switch", "-q", "main");
    const worker = { projectId: "a", threadId: "worker", turnId: "second-turn" };
    await h.run({ type: "SendPrompt", ...worker, userMessageId: "second-msg", text: "追記" });
    await h.run({ type: "DispatchTurn", ...worker, engineSessionId: null });
    await h.run({ type: "CompleteTurn", ...worker, endCheckpointRef: ref });
    expect(h.state().threads.worker?.latestCheckpointRef).toBe(ref);
    await h.close();
    const r = await h.observeMerge(7, pushed, mode);
    expect(r.events.some((e) => e.eventType === "PullRequestMerged")).toBe(true);
    expect(h.item("a").settledOutcome).toBeNull();
    expect(open(h.dir).item("b").holdStatus).toBe("held");
    h.merge();
    await h.observe();
    expect(h.item("b").holdStatus).toBe("released");
  },
);

it.each([undefined, "f".repeat(40)])(
  "PR の HEAD が欠落またはローカルにない場合は既定ブランチへの着地を待つ（%s）",
  async (head) => {
    const h = await prWork();
    await h.observeMerge(7, head);
    await h.close();
    expect(h.item("a").settledOutcome).toBeNull();
    expect(h.item("b").holdStatus).toBe("held");
    h.merge();
    await h.observe();
    expect(h.item("b").holdStatus).toBe("released");
  },
);

it("ポーリングでカーソルが変わらない場合も同じ監視の HEAD で照合する", async () => {
  const h = await prWork();
  await h.close();
  const head = h.git("rev-parse", "feature");
  const result = await h.observeMerge(7, head, "unchanged");
  expect(
    result.events.find((e) => e.eventType === "PullRequestMerged")?.payload.landing?.headOid,
  ).toBe(head);
  expect(h.item("b").holdStatus).toBe("released");
});

it("マージ済み HEAD と同一ツリーの証拠を再起動後の決済でも使う", async () => {
  const h = await prWork();
  const sameTree = h.git("commit-tree", "feature^{tree}", "-p", "main", "-m", "published");
  await h.observeMerge(7, sameTree, "trigger");
  const r = open(h.dir);
  const replay = r.sink
    .readUpcastedEvents(null)
    .reduce(
      (state, e) => applyEventToState(state, e as DomainEvent),
      createEmptyOrchestratorState(),
    );
  expect(Object.values(replay.landedCheckpoints ?? {})).toEqual([sameTree]);
  expect(r.state().landedCheckpoints).toEqual(replay.landedCheckpoints);
  await r.send({ type: "CloseWorkRequest", projectId: "a", workRequestId: h.request.id });
  expect(r.item("a").settledOutcome).toBe("succeeded");
  expect(r.item("b").holdStatus).toBe("released");
});

it("v1 の受理・配送イベントは復元と全イベント再生で同じ既定値を得る", async () => {
  const h = await setup();
  const targets = [first, { ...b, projectId: "b" }];
  await h.accept(targets);
  h.db.writer.exec(`
    UPDATE event_log SET event_version=1, payload_json=json_remove(payload_json,
      '$.receipt.allocation.spans[0].after', '$.receipt.allocation.spans[0].releaseGate',
      '$.receipt.allocation.spans[0].wireBodySha256', '$.receipt.allocation.spans[1].after',
      '$.receipt.allocation.spans[1].releaseGate', '$.receipt.allocation.spans[1].wireBodySha256')
      WHERE event_type='RepoGroupDispatchAccepted';
    UPDATE event_log SET event_version=1, payload_json=json_remove(payload_json,
      '$.intake.afterIntakeIds', '$.intake.releaseGate', '$.intake.holdStatus',
      '$.intake.settledOutcome', '$.intake.settledAt') WHERE event_type='ProjectIntakeEnqueued';
    UPDATE project_intakes SET hold_status=NULL, after_intake_ids_json=NULL, release_gate=NULL;
  `);
  const r = open(h.dir);
  const replay = r.sink
    .readUpcastedEvents(null)
    .reduce((s, e) => applyEventToState(s, e as DomainEvent), createEmptyOrchestratorState());
  expect(replay.groupDispatchReceipts).toEqual(r.state().groupDispatchReceipts);
  expect(replay.projectIntakeReceipts).toEqual(r.state().projectIntakeReceipts);
  expect(r.state().groupDispatchReceipts.split?.allocation?.spans[0]).toMatchObject({
    after: [],
    releaseGate: "landed",
  });
  expect(r.item("a")).toMatchObject({
    holdStatus: "ready",
    afterIntakeIds: [],
    settledOutcome: null,
  });
  expect((await r.run(h.action(targets))).events).toEqual([]);
  await expect(r.run(h.action())).rejects.toMatchObject({
    details: { reason: "DISPATCH_ID_CONFLICT" },
  });
});

it("commandId を再利用しても条件を照合し、自動解禁後の手動操作を拒否する", async () => {
  const h = await setup();
  const send = (targets?: object[]) =>
    h.queue.enqueue({ source: "runtime", commandId: "same", command: h.action(targets) });
  await send();
  await (await deliver(h, "a")).close();
  expect((await send()).events).toEqual([]);
  for (const patch of [{ after: [] }, { releaseGate: "work_completed" }])
    await expect(send([first, { ...second, ...patch }])).rejects.toMatchObject({
      details: { reason: "DISPATCH_ID_CONFLICT" },
    });
  for (const cancel of [false, true])
    await expect(h.send(h.manual("b", cancel))).rejects.toMatchObject({
      details: { reason: "INTAKE_NOT_HELD" },
    });
  expect(h.item("b").holdStatus).toBe("released");
  expect(
    h.db.writer
      .prepare(
        "SELECT count(*) n FROM event_log WHERE project_id='b' AND event_type='InboxItemEnqueued'",
      )
      .get(),
  ).toEqual({ n: 1 });
});

it("未マージ完了後、着地前に外部入力があれば blocked_untrusted のままにする", async () => {
  const h = await gitWork();
  await h.close();
  expect(h.item("a").settledOutcome).toBeNull();
  await h.run({
    type: "SendPrompt",
    projectId: "a",
    threadId: "a-main",
    turnId: "external",
    userMessageId: "external-source",
    triggerKind: "inbox",
    trustLevel: "untrusted",
    text: "外部通知",
  });
  expect(h.item("a").settledOutcome).toBe("blocked_untrusted");
  h.merge();
  await h.observe();
  expect(open(h.dir).item("a").settledOutcome).toBe("blocked_untrusted");
  expect(h.item("b").holdStatus).toBe("held");
});

it("旧版の結果欠落は着地が確認できても成功扱いしない", async () => {
  const h = await gitWork();
  await h.close();
  h.db.writer
    .prepare(
      "UPDATE work_requests SET data_json=json_remove(data_json, '$.closure.outcome') WHERE id=?",
    )
    .run(h.request.id);
  const r = open(h.dir);
  expect(r.state().workRequests[h.request.id]?.closure?.outcome).toBeUndefined();
  r.queue.setCheckpointServices(new GitCheckpointService(), new GitWorktreeService());
  h.merge();
  const root = r.state().repositories[h.repoId]?.rootPath;
  if (!root) throw Error("リポジトリなし");
  const result = await r.run({
    type: "ObserveRepositoryBase",
    projectId: "a",
    repoId: h.repoId,
    baseBranch: "main",
    baseRef: "refs/heads/main",
    currentBaseSha: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      env: createIsolatedGitEnv(),
    }).trim(),
  });
  expect(
    result.events.find((e) => e.eventType === "RepositoryBaseAdvanced")?.payload.landedCheckpoints,
  ).toHaveLength(1);
  expect(r.item("a").settledOutcome).toBeNull();
  expect(r.item("b").holdStatus).toBe("held");
});

it("人間の直接配送も本文ハッシュと宛先集合を照合し、予約条件を無視しない", async () => {
  const h = await setup();
  await h.send(ordinary("a", "直接"));
  const ws = socket(h, "local");
  const query = {
    repoGroupId: "g",
    dispatchId: "直接",
    originKind: "human_direct",
    originMessageId: null,
    route: "existing",
    createBodySha256: null,
    targets: [{ projectId: "a", wireBodySha256: sha256Hex("直接") }],
  };
  expect(ws.query(query)).toMatchObject({
    ok: true,
    deliveries: h.state().groupDispatchReceipts["直接"]?.deliveries,
  });
  for (const patch of [
    { after: [a] },
    { releaseGate: "work_completed" },
    { wireBodySha256: sha256Hex("別") },
  ])
    expect(ws.query({ ...query, targets: [{ ...query.targets[0], ...patch }] })).toMatchObject({
      ok: false,
      code: "DISPATCH_ID_CONFLICT",
    });
});

it("Git の置換参照で着地を誤認せず、同じツリーの親が本当に着地したら解禁する", async () => {
  const h = await gitWork();
  await h.close();
  const synthetic = h.git("commit-tree", "feature^{tree}", "-p", "feature", "-m", "checkpoint");
  h.git("update-ref", h.ref, synthetic);
  h.git("replace", "main", synthetic);
  await h.observe();
  expect(h.item("b").holdStatus).toBe("held");
  h.git("replace", "-d", "main");
  h.merge();
  await h.observe();
  expect(h.item("b").holdStatus).toBe("released");
});

it("着地を観測済みでも先行の Worker が untrusted なら自動解禁しない", async () => {
  const h = await gitWork();
  h.merge();
  await h.observe();
  const ids = { projectId: "a", threadId: "worker", turnId: "tainted" };
  await h.run({
    type: "SendPrompt",
    ...ids,
    userMessageId: "external-worker",
    triggerKind: "inbox",
    trustLevel: "untrusted",
    text: "外部通知",
  });
  await h.run({ type: "DispatchTurn", ...ids, engineSessionId: null });
  await h.run({ type: "CompleteTurn", ...ids, endCheckpointRef: h.ref });
  await h.close();
  expect(h.item("a").settledOutcome).toBe("blocked_untrusted");
  expect(h.item("b").holdStatus).toBe("held");
  await h.send(h.manual("b", true));
  expect(open(h.dir).item("b").holdStatus).toBe("cancelled");
});

it.each(["close", "leave"])(
  "先行が失敗後にグループから消えても、後続の参照は残し先行の会話リンクを除く（%s）",
  async (change) => {
    const h = await setup();
    await h.accept();
    await (await deliver(h, "a")).close("failed");
    const firstId = h.item("a").id;
    expect(h.item("a").settledOutcome).toBe("failed");
    const result = await h.send(
      change === "close"
        ? { type: "CloseProject", projectId: "a" }
        : { type: "AssignProjectRepoGroup", projectId: "a", repoGroupId: null },
    );
    const patch = changedIntakeCards(result).get("a");
    const snapshot = groupProjection(result.state, false, "b").projectIntakes;
    if (change === "close") {
      expect(patch?.removedIntakeIds).toEqual([firstId]);
      expect(snapshot?.[firstId]).toBeUndefined();
    } else {
      expect(patch?.projectIntakes?.[firstId]?.originMessageId).toBeNull();
      expect(snapshot?.[firstId]?.originMessageId).toBeNull();
    }
    expect(snapshot?.[h.item("b").id]).toMatchObject({
      holdStatus: "held",
      afterIntakeIds: [firstId],
      originMessageId: h.action().originMessageId,
    });
    expect(groupProjection(result.state, true, "b").projectIntakes).toBeUndefined();
  },
);

it("複数先行の最後の決済時にも全 Project の信頼を再確認する", async () => {
  const h = await setup();
  await h.accept([first, { ...b, projectId: "b" }, { ...fresh, after: [a, b] }]);
  const next = h.state().groupDispatchReceipts.split?.deliveries[2]?.projectId;
  if (!next) throw Error("起票なし");
  await (await deliver(h, "a")).close();
  const settled = h.item("a");
  expect(settled.settledOutcome).toBe("succeeded");
  await h.run({
    type: "SendPrompt",
    projectId: "a",
    threadId: "a-main",
    turnId: "external",
    userMessageId: "external-source",
    triggerKind: "inbox",
    trustLevel: "untrusted",
    text: "外部通知",
  });
  const result = await (await deliver(h, "b")).close();
  expect(h.item("a")).toEqual(settled);
  expect(h.item("b").settledOutcome).toBe("succeeded");
  expect(h.item(next).holdStatus).toBe("held");
  expect(h.state().inboxItems[h.item(next).id]).toBeUndefined();
  const changes = changedIntakeCards(result);
  expect(changes.get("b")?.projectIntakes?.[h.item("b").id]?.settledOutcome).toBe("succeeded");
  expect(changes.has(next)).toBe(false);
  const snapshot = groupProjection(result.state, false, next).projectIntakes;
  for (const id of ["a", "b"]) expect(snapshot?.[h.item(id).id]?.settledOutcome).toBe("succeeded");
  expect(snapshot?.[h.item(next).id]).toMatchObject({
    holdStatus: "held",
    afterIntakeIds: [h.item("a").id, h.item("b").id],
  });
});
