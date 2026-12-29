import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  type DomainEvent,
  HTML_ARTIFACT_MAX_BYTES,
  HTML_ARTIFACT_MAX_BYTES_PER_THREAD,
  LOCAL_AUTH_CONTEXT,
  normalizeToolCallDisplay,
  type ServerFrame,
  SURFACE_VALUES_MAX_BYTES,
} from "@anyprojects/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { EventSink, MainDb } from "../src/db/index.js";
import { REQUIRED_SCHEMA_COUNT_SQL } from "../src/db/schema.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { HtmlArtifactStore } from "../src/html-artifacts.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import {
  applyEventToState,
  createEmptyOrchestratorState,
} from "../src/orchestrator/state-machine.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { InboxScheduler } from "../src/runtime/inbox-scheduler.js";
import { formatPermissionInputSummary } from "../src/runtime/session-manager.js";
import { WsGateway } from "../src/ws/gateway.js";

const dirs: string[] = [];
const databases: MainDb[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "ap-html-"));
  dirs.push(dir);
  return dir;
}
function open(dir: string) {
  const db = new MainDb(join(dir, "main.db"));
  databases.push(db);
  return db;
}
afterEach(() => {
  for (const db of databases.splice(0)) if (db.writer.open) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const html = "<p>秘密の本文</p>";

it("CAS で同一内容を一度だけ公開し、GC はコミット後の参照で判定する", async () => {
  const cas = new HtmlArtifactStore(temp());
  const live = new Set<string>();
  let gc: Promise<void> | undefined;
  const save = () =>
    cas.save(html, async (hash, size) => {
      const path = join(cas.root, hash.slice(0, 2), hash);
      expect(readFileSync(path, "utf8")).toBe(html);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(size).toBe(Buffer.byteLength(html));
      gc ??= cas.collect((h) => live.has(h));
      live.add(hash);
      return hash;
    });
  const [hash, other] = await Promise.all([save(), save()]);
  expect(hash).toBe(other);
  await gc;
  expect(await cas.read(hash, Buffer.byteLength(html))).toBe(html);
  const shard = join(cas.root, hash.slice(0, 2));
  expect(statSync(shard).mode & 0o777).toBe(0o700);
  expect(readdirSync(shard)).toEqual([hash]);
  const tmp = join(shard, `${hash}.${randomUUID()}.tmp`);
  writeFileSync(tmp, "old");
  await cas.collect(new Set());
  expect(readdirSync(shard)).toHaveLength(1);
  await cas.collect(new Set(), Date.now() + 7200000);
  expect(readdirSync(shard)).toEqual([]);
});

it("CAS はパス逸脱、ファイル・親のリンク、サイズ・SHA-256 不一致を拒否する", async () => {
  const cas = new HtmlArtifactStore(temp());
  const hash = await cas.save("abcd", async (h) => h);
  const dir = join(cas.root, hash.slice(0, 2));
  const path = join(dir, hash);
  await expect(cas.read("../outside", 4)).rejects.toThrow();
  await expect(cas.read(hash, 3)).rejects.toThrow();
  writeFileSync(path, "abce");
  await expect(cas.read(hash, 4)).rejects.toThrow(/SHA/);
  writeFileSync(path, "x".repeat(HTML_ARTIFACT_MAX_BYTES + 1));
  await expect(cas.read(hash, HTML_ARTIFACT_MAX_BYTES + 1)).rejects.toThrow();
  await expect(cas.save("あ".repeat(90000), async (h) => h)).rejects.toThrow(/256/);
  unlinkSync(path);
  const outside = join(temp(), "data");
  writeFileSync(outside, "abcd", { mode: 0o600 });
  symlinkSync(outside, path);
  await expect(cas.read(hash, 4)).rejects.toThrow();
  await expect(cas.save("abcd", async (h) => h)).rejects.toThrow();
  unlinkSync(path);
  renameSync(dir, `${dir}-moved`);
  symlinkSync(`${dir}-moved`, dir);
  await expect(cas.save("abcd", async (h) => h)).rejects.toThrow();
  await cas.collect(new Set());
  expect(existsSync(outside)).toBe(true);
});

async function setup(
  role: "chat" | "worker" | "coordinator" = "chat",
  readOnly = false,
  trustLevel: "trusted" | "untrusted" = "untrusted",
) {
  const dir = temp();
  const db = open(dir);
  const sink = new EventSink(db);
  const queue = new CommandQueue({ mainDb: db, eventSink: sink });
  const mcp = new UdsMcpServer({
    mainDb: db,
    commandQueue: queue,
    gitWorktree: new GitWorktreeService(),
    sockPath: join(dir, "mcp.sock"),
    dataDir: dir,
  });
  const projectId = role === "chat" ? CHAT_SCOPE : "p";
  const threadId = role;
  const turnId = "t";
  await queue.enqueueClientCommand(randomUUID(), {
    type: "CreateProject",
    projectId: "p",
    primaryThreadId: "coordinator",
    name: "Project",
  });
  if (role === "chat") {
    await queue.enqueueClientCommand(randomUUID(), {
      type: "StartChat",
      threadId,
      turnId,
      userMessageId: "msg",
      text: "Chat",
      engine: "codex",
    });
  } else {
    if (role === "worker") {
      await queue.enqueueClientCommand(randomUUID(), {
        type: "CreateThread",
        projectId,
        threadId,
        title: "Worker",
      });
      if (readOnly) {
        db.writer.prepare("UPDATE threads SET read_only=1 WHERE id=?").run(threadId);
        queue.reloadStateFromDb();
        expect(queue.getState().threads[threadId]?.readOnly).toBe(true);
      }
    }
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        projectId,
        threadId,
        turnId,
        userMessageId: "msg",
        text: "Show",
        trustLevel,
      },
    });
  }
  await queue.enqueue({
    source: "runtime",
    command: { type: "DispatchTurn", projectId, threadId, turnId, engineSessionId: null },
  });
  const grant = { projectId, threadId, turnId, role };
  const { token } = mcp.issueCapabilityToken(grant);
  const call = async (body: unknown = html, title: unknown = " Chart ", cap = token) =>
    mcp.handleRequest({
      id: 1,
      token: cap,
      method: "tools/call",
      params: { name: "present_html", arguments: { title, html: body } },
    });
  const interactive = (overrides: Record<string, unknown> = {}, cap = token) =>
    mcp.handleRequest({
      token: cap,
      id: 2,
      method: "tools/call",
      params: {
        name: "present_interactive",
        arguments: {
          surfaceId: "plan",
          title: "Plan",
          html,
          fieldsJson: JSON.stringify({
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", title: "表示名", minLength: 2 },
              amount: { type: "integer", minimum: 1 },
            },
          }),
          ...overrides,
        },
      },
    });
  return { dir, db, queue, sink, grant, mcp, call, interactive };
}

it("DB v17 から v23 へ再実行可能で、投影・履歴・再生・移動・外部キーが整合する", async () => {
  const { dir, db, queue, sink, call } = await setup();
  const result = await call();
  expect(result.result).toMatchObject({
    structuredContent: { title: "Chart", byteLength: Buffer.byteLength(html) },
  });
  const [item] = db.listHtmlArtifactsForThread("chat");
  if (!item) throw new Error("HTML がありません");
  expect(item).toMatchObject({
    projectId: CHAT_SCOPE,
    kind: "html",
    ordinal: 1,
    untrusted: false,
  });
  const history = db.readThreadHistory("chat");
  expect(history?.timeline).toEqual(["msg", item.id]);
  expect(db.readWorkspaceSnapshot(CHAT_SCOPE).state.items[item.id]).toEqual(item);
  const seq = db.readLatestSeq(CHAT_SCOPE);
  expect(db.reconstructThreadHistoryUpToSeq(CHAT_SCOPE, "chat", seq - 1).htmlArtifacts).toEqual([]);
  expect(db.reconstructThreadHistoryUpToSeq(CHAT_SCOPE, "chat", seq).htmlArtifacts).toEqual([item]);
  const events = sink.readUpcastedEvents(null);
  expect(events.at(-1)).toMatchObject({ eventType: "HtmlArtifactPresented", eventVersion: 1 });
  expect(
    JSON.stringify([result, history, events, db.readWorkspaceSnapshot(CHAT_SCOPE)]),
  ).not.toContain(html);
  const replay = events.reduce(
    (state, event) => applyEventToState(state, event as DomainEvent),
    createEmptyOrchestratorState(),
  );
  expect(replay.nextOrdinalByThread.chat).toBe(2);
  expect(db.readOrchestratorState().nextOrdinalByThread.chat).toBe(2);
  await queue.enqueueClientCommand(randomUUID(), {
    type: "CancelTurn",
    projectId: CHAT_SCOPE,
    threadId: "chat",
  });
  await queue.enqueueClientCommand(randomUUID(), {
    type: "MoveChat",
    threadId: "chat",
    projectId: CHAT_SCOPE,
    destination: { kind: "project", projectId: "p" },
  });
  expect(db.readHtmlArtifact(CHAT_SCOPE, "chat", item.id)).toBeUndefined();
  expect(db.readHtmlArtifact("p", "chat", item.id)).toEqual({ ...item, projectId: "p" });
  expect(db.readWorkspaceSnapshot("p").state.items[item.id]).toMatchObject({ projectId: "p" });
  expect(db.writer.pragma("foreign_key_list(html_artifacts)")).toEqual(
    expect.arrayContaining(
      ["turns", "threads"].map((table) => expect.objectContaining({ table, on_delete: "CASCADE" })),
    ),
  );
  db.writer.exec("DROP TABLE html_artifacts; PRAGMA user_version=17");
  db.close();
  const upgraded = open(dir);
  expect(upgraded.writer.pragma("user_version", { simple: true })).toBe(29);
  expect(upgraded.writer.pragma("table_info(html_artifacts)")).toHaveLength(15);
  expect(upgraded.listMessagesForThread("chat")).toHaveLength(1);
  upgraded.writer.exec("DROP TABLE html_artifacts");
  upgraded.close();
  const repaired = open(dir);
  expect(repaired.listHtmlArtifactsForThread("chat")).toEqual([]);
  repaired.close();
  expect(open(dir).writer.pragma("foreign_key_check")).toEqual([]);
});

it.each([
  ["coordinator", false],
  ["worker", false],
  ["worker", true],
] as const)("未信頼 %s (readOnly=%s) を記録し review を拒否する", async (role, readOnly) => {
  const { db, mcp, grant, call, interactive } = await setup(role, readOnly);
  expect((await call()).result).toMatchObject({ structuredContent: { title: "Chart" } });
  await interactive();
  expect(db.listHtmlArtifactsForThread(role)[1]).toMatchObject({
    kind: "interactive",
    untrusted: true,
  });
  expect(db.listHtmlArtifactsForThread(role)[0]?.untrusted).toBe(true);
  if (role === "worker") {
    const { token } = mcp.issueCapabilityToken({ ...grant, workerIntentRole: "review" });
    expect(
      JSON.stringify(await mcp.handleRequest({ token, id: 1, method: "tools/list" })),
    ).not.toContain("present_html");
    expect((await call(html, "test", token)).error?.code).toBe(-32004);
    expect((await interactive({}, token)).error?.code).toBe(-32004);
  }
});

it("MCP は文字数・UTF-8 長・同時要求を含む件数とスレッド合計を制限する", async () => {
  const { db, call } = await setup();
  for (const [source, title] of [
    ["", "title"],
    ["  ", "t"],
    [html, 1],
    [html, "\n\t"],
    [html, "😃".repeat(161)],
    ["あ".repeat(90000), "t"],
  ]) {
    expect((await call(source, title)).result).toMatchObject({ isError: true });
  }
  const title = "😃".repeat(160);
  expect(
    (await call("a".repeat(HTML_ARTIFACT_MAX_BYTES), `\n${title}\u0001`)).result,
  ).toMatchObject({ structuredContent: { title, byteLength: HTML_ARTIFACT_MAX_BYTES } });
  db.writer
    .prepare("UPDATE html_artifacts SET byte_length=?")
    .run(HTML_ARTIFACT_MAX_BYTES_PER_THREAD);
  expect(JSON.stringify(await call())).toContain("20 MiB");
  db.writer.prepare("UPDATE html_artifacts SET byte_length=?").run(HTML_ARTIFACT_MAX_BYTES);
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => call(html + i)));
  expect(results.filter((r) => (r.result as { isError?: boolean })?.isError === true)).toHaveLength(
    3,
  );
  expect(db.listHtmlArtifactsForThread("chat")).toHaveLength(4);
  expect(JSON.stringify(await call())).toContain("4 件");
});

it("ACP の直接呼び出しとラッパーで表示用入力にソースを残さない", () => {
  expect(formatPermissionInputSummary("present_html", { command: "echo test" })).toContain(
    "echo test",
  );
  const args = { title: "図", html, fieldsJson: "非表示", surfaceId: "id" };
  for (const rawInput of [args, { ToolName: "present_interactive", Arguments: args }]) {
    expect(formatPermissionInputSummary(html, rawInput, "anyprojects")).toBe(
      `[MCP: anyprojects] 図 (${Buffer.byteLength(html)} B)`,
    );
    expect(formatPermissionInputSummary("present_interactive", rawInput, "mail")).toContain(
      "非表示",
    );
  }
  for (const rawInput of [
    { title: "図", html },
    { ToolName: "present_html", Arguments: { title: "図", html } },
    { ToolName: "present_html", Arguments: JSON.stringify({ title: "図", html }) },
  ]) {
    const display = normalizeToolCallDisplay({
      toolName: "anyprojects.present_html",
      title: html,
      toolKind: "other",
      rawInput,
    });
    expect(display.inputSummary).toEqual(`図 (${Buffer.byteLength(html)} B)`);
    expect(formatPermissionInputSummary(html, rawInput, "anyprojects")).toBe(
      `[MCP: anyprojects] 図 (${Buffer.byteLength(html)} B)`,
    );
  }
});

it.each([
  ["local", "local"],
  ["direct_remote", "supervisor"],
  ["direct_remote", "full"],
  ["e2ee", "supervisor"],
  ["e2ee", "full"],
] as const)(
  "WS %s/%s は購読と所属を照合し、本文を要求時のみ返す",
  async (deliveryTransport, scope) => {
    const { db, dir, queue, call, interactive } = await setup();
    const gateway = new WsGateway({
      epoch: "html",
      mainDb: db,
      commandQueue: queue,
      port: 0,
      dataDir: dir,
      remoteAuthenticator: { authenticate: () => null, isDeviceActive: () => true },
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
      { deliveryTransport },
    );
    const send = (v: object) => socket.emit("message", Buffer.from(JSON.stringify(v)));
    try {
      const request = {
        t: "requestHtmlArtifact",
        requestId: "r",
        projectId: CHAT_SCOPE,
        threadId: "chat",
        artifactId: "unknown",
      };
      send(request);
      expect(frames.at(-1)).toMatchObject({ t: "htmlArtifact", ok: false });
      send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: ["chat"] });
      await call();
      const item = db.listHtmlArtifactsForThread("chat")[0];
      if (!item) throw new Error("HTML がありません");
      expect(JSON.stringify(frames)).toContain("htmlArtifact.presented");
      expect(JSON.stringify(frames)).not.toContain(html);
      await interactive();
      const panel = db.listHtmlArtifactsForThread("chat")[1];
      if (!panel) throw new Error("操作画面がありません");
      expect(JSON.stringify(frames)).not.toContain("表示名");
      send({ ...request, artifactId: panel.id });
      await vi.waitFor(() =>
        expect(frames.at(-1)).toMatchObject({
          t: "htmlArtifact",
          ok: true,
          schema: { properties: { name: { title: "表示名" } } },
        }),
      );
      send(read);
      expect(frames.at(-1)).toMatchObject({
        t: "surfaceDraft",
        ok: true,
        draft: { draftVersion: 0 },
      });
      send(save);
      expect(frames.at(-1)).toMatchObject(
        scope === "supervisor"
          ? { t: "surfaceDraft", ok: false, code: "FORBIDDEN" }
          : { t: "surfaceDraft", ok: true, draft: { draftVersion: 1 } },
      );
      request.artifactId = item.id;
      for (const override of [
        { projectId: "p" },
        { threadId: "other" },
        { artifactId: "absent" },
      ]) {
        send({ ...request, ...override });
        expect(frames.at(-1)).toMatchObject({ t: "htmlArtifact", ok: false, code: "NOT_FOUND" });
      }
      send(request);
      await vi.waitFor(() =>
        expect(frames.at(-1)).toMatchObject({ t: "htmlArtifact", ok: true, artifact: item, html }),
      );
      // 同一イベントループ内で読み取りを開始し、最初の8件が完了する前に上限を検証する。
      for (let i = 0; i < 9; i++) send({ ...request, requestId: `burst-${i}` });
      expect(frames.at(-1)).toEqual({
        t: "htmlArtifact",
        requestId: "burst-8",
        ok: false,
        code: "BUSY",
      });
      send({ ...request, threadId: "other" });
      expect(frames.at(-1)).toMatchObject({ ok: false, code: "NOT_FOUND" });
      await vi.waitFor(() =>
        expect(
          frames.filter((f) => f.t === "htmlArtifact" && f.ok && f.requestId.startsWith("burst-")),
        ).toHaveLength(8),
      );
      // 正しい ID を持っていても、CAS 読み取り中の購読変更後は配信しない。
      const pending = { ...request, requestId: "changed" };
      send(pending);
      send({ t: "subscribe", projectId: "p", liveThreads: [] });
      await vi.waitFor(() =>
        expect(frames).toContainEqual({
          t: "htmlArtifact",
          requestId: "changed",
          ok: false,
          code: "NOT_FOUND",
        }),
      );
      send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: ["chat"] });
      unlinkSync(join(dir, "html-artifacts", item.sha256.slice(0, 2), item.sha256));
      send({ ...request, requestId: "missing" });
      await vi.waitFor(() =>
        expect(frames.at(-1)).toMatchObject({
          t: "htmlArtifact",
          requestId: "missing",
          ok: false,
          code: "NOT_FOUND",
        }),
      );
    } finally {
      detach();
      await gateway.close();
    }
  },
);

const target = { projectId: CHAT_SCOPE, threadId: "chat", surfaceId: "plan" };
const read = { ...target, t: "requestSurfaceDraft", requestId: "r" } as const;
const save = {
  ...target,
  t: "saveSurfaceDraft",
  requestId: "s",
  baseRevision: 1,
  expectedDraftVersion: 0,
  values: { name: "draft-only-value", amount: 4 },
} as const;
const prompt = {
  type: "SendPrompt",
  threadId: "chat",
  projectId: CHAT_SCOPE,
  userMessageId: "submitted",
  text: "ignored",
  surfaceSubmission: { surfaceId: "plan", revision: 1, values: { name: "confirmed" } },
} as const;

it("v18 の HTML を保持し、実際の必須スキーマは 104、版の索引は部分一意", async () => {
  const { dir, db, call } = await setup();
  await call();
  const [item] = db.listHtmlArtifactsForThread("chat");
  db.writer.exec("DROP INDEX idx_html_artifacts_surface_rev; DROP TABLE surface_drafts");
  for (const col of ["kind", "surface_id", "revision", "schema_json", "submitted_revision"])
    db.writer.exec(`ALTER TABLE html_artifacts DROP COLUMN ${col}`);
  db.writer.pragma("user_version=18");
  db.close();
  const next = open(dir);
  expect(next.writer.prepare(REQUIRED_SCHEMA_COUNT_SQL).get()).toEqual({ cnt: 106 });
  expect(next.writer.pragma("user_version", { simple: true })).toBe(29);
  expect(next.listHtmlArtifactsForThread("chat")).toEqual([item]);
  expect(next.writer.pragma("index_list(html_artifacts)")).toContainEqual(
    expect.objectContaining({ name: "idx_html_artifacts_surface_rev", unique: 1, partial: 1 }),
  );
});

it("state の復元上限を保存・読出し・版更新で守り、復元不能な旧データを上書きしない", async () => {
  const { db, interactive } = await setup();
  await interactive();
  const values = {
    name: "a".repeat(SURFACE_VALUES_MAX_BYTES - JSON.stringify({ name: "" }).length),
  };
  const over = { name: `${values.name}!` };
  expect(db.surfaceDraft({ ...save, values: over })).toMatchObject({
    ok: false,
    code: "INVALID_STATE",
  });
  expect(db.surfaceDraft({ ...save, values })).toMatchObject({ ok: true, draft: { values } });
  await interactive();
  expect(db.surfaceDraft(read)).toMatchObject({ ok: true, draft: { baseRevision: 2, values } });
  const legacy = JSON.stringify(over);
  db.writer
    .prepare("UPDATE surface_drafts SET values_json=? WHERE thread_id=? AND surface_id=?")
    .run(legacy, target.threadId, target.surfaceId);
  expect(db.surfaceDraft(read)).toMatchObject({ ok: false, code: "INVALID_STATE" });
  expect(db.writer.prepare("SELECT values_json FROM surface_drafts").get()).toEqual({
    values_json: legacy,
  });
});

it("版を直列採番し、下書きの競合と互換値を扱い、MoveChat で両方を移す", async () => {
  const { db, interactive, call, queue, sink } = await setup();
  for (const args of [
    { surfaceId: "a/b" },
    { fieldsJson: '{"properties":{"pass":{"type":"string","secret":true}}}' },
    { fieldsJson: "x".repeat(65537) },
  ])
    expect((await interactive(args)).result).toMatchObject({ isError: true });
  expect((await interactive()).result).toMatchObject({
    structuredContent: { surfaceId: "plan", revision: 1 },
  });
  const draft = { baseRevision: 1, draftVersion: 1, values: save.values };
  expect(db.surfaceDraft(save)).toMatchObject({ ok: true, draft });
  expect(db.surfaceDraft({ ...save, values: { name: "lost" } })).toMatchObject({
    ok: false,
    code: "CONFLICT",
    draft,
  });
  expect(db.surfaceDraft({ ...save, expectedDraftVersion: 1 })).toMatchObject({
    ok: true,
    draft: { draftVersion: 2 },
  });
  const fieldsJson = JSON.stringify({
    type: "object",
    properties: {
      amount: { type: "integer", maximum: 2, default: 1 },
      name: { type: "string", title: "新ラベル" },
    },
  });
  await Promise.all([
    interactive({ html: "<p>two</p>", fieldsJson }),
    interactive({ html: "<p>three</p>", fieldsJson }),
  ]);
  expect(db.listHtmlArtifactsForThread("chat").map((x) => x.revision)).toEqual([1, 2, 3]);
  const latest = {
    baseRevision: 3,
    draftVersion: 4,
    values: { name: "draft-only-value", amount: 1 },
  };
  expect(db.surfaceDraft(read)).toMatchObject({ ok: true, draft: latest });
  expect(db.surfaceDraft({ ...save, expectedDraftVersion: 4 })).toMatchObject({
    ok: false,
    code: "CONFLICT",
    draft: latest,
  });
  await call();
  expect((await interactive()).result).toMatchObject({ isError: true });
  const visible = JSON.stringify([
    sink.readUpcastedEvents(null),
    db.readWorkspaceSnapshot(CHAT_SCOPE),
  ]);
  for (const hidden of [html, "新ラベル", "draft-only-value"])
    expect(visible).not.toContain(hidden);
  await queue.enqueueClientCommand(randomUUID(), {
    type: "CancelTurn",
    projectId: CHAT_SCOPE,
    threadId: "chat",
  });
  await expect(queue.enqueueClientCommand(randomUUID(), prompt)).rejects.toMatchObject({
    code: "INVALID_STATE",
  });
  await queue.enqueueClientCommand(randomUUID(), {
    type: "MoveChat",
    threadId: "chat",
    projectId: CHAT_SCOPE,
    destination: { kind: "project", projectId: "p" },
  });
  for (const table of ["html_artifacts", "surface_drafts"])
    expect(db.writer.prepare(`SELECT DISTINCT project_id FROM ${table}`).all()).toEqual([
      { project_id: "p" },
    ]);
  expect(db.surfaceDraft(read)).toMatchObject({ ok: false });
  expect(db.surfaceDraft({ ...read, projectId: "p" })).toMatchObject({ ok: true, draft: latest });
});

it("検証済みの内容だけを通常メッセージにし、明示再送信まで同じ版を保護する", async () => {
  const { db, interactive, queue, sink } = await setup();
  await interactive();
  db.surfaceDraft(save);
  await expect(queue.enqueueClientCommand(randomUUID(), prompt)).rejects.toMatchObject({
    code: "THREAD_BUSY",
  });
  const cancel = () =>
    queue.enqueueClientCommand(randomUUID(), {
      type: "CancelTurn",
      projectId: CHAT_SCOPE,
      threadId: "chat",
    });
  await cancel();
  const submit = (s: object) =>
    queue.enqueueClientCommand(randomUUID(), {
      ...prompt,
      userMessageId: randomUUID(),
      surfaceSubmission: { ...prompt.surfaceSubmission, ...s },
    });
  for (const bad of [
    { surfaceId: "missing" },
    { revision: 2 },
    { values: { name: "x" } },
    { values: { other: true } },
  ]) {
    await expect(submit(bad)).rejects.toMatchObject({ code: "INVALID_STATE" });
  }
  expect(db.surfaceDraft(read)).toMatchObject({ draft: { draftVersion: 1, values: save.values } });
  expect(db.readAllThreadSummaries().chat?.pendingInteractiveCount).toBe(1);
  const result = await submit({});
  expect(db.readThreadSummariesByIds(["chat"])[0]?.pendingInteractiveCount).toBe(0);
  const requested = result.events.find((e) => e.eventType === "TurnRequested");
  expect(requested?.payload.surfaceSubmission).toEqual({ surfaceId: "plan", revision: 1 });
  expect(JSON.stringify(requested)).not.toContain("confirmed");
  const message = db.listMessagesForThread("chat").at(-1);
  expect(message?.text).toContain("表示名");
  expect(message?.text).toContain("confirmed");
  expect(message?.text).not.toContain("ignored");
  expect(result.outboxEffects).toContainEqual(
    expect.objectContaining({
      effectType: "START_TURN",
      idempotencyClass: "at-most-once",
      payload: expect.objectContaining({ text: message?.text }),
    }),
  );
  expect(
    db.reconstructThreadHistoryUpToSeq(CHAT_SCOPE, "chat", result.seq).htmlArtifacts[0]
      ?.submittedRevision,
  ).toBe(1);
  expect(db.listHtmlArtifactsForThread("chat")[0]?.submittedRevision).toBe(1);
  expect(JSON.stringify(sink.readUpcastedEvents(null))).not.toContain("draft-only-value");
  await cancel();
  await expect(submit({})).rejects.toMatchObject({ code: "INVALID_STATE" });
  await expect(submit({ resubmit: true })).resolves.toMatchObject({ duplicate: false });
});

it("Coordinator 実行中と権限待ちでは Inbox を迂回し、未信頼の内容を送らない", async () => {
  const { db, interactive, queue, dir } = await setup("coordinator");
  await interactive();
  const scheduler = new InboxScheduler({ mainDb: db, commandQueue: queue });
  const handler = vi.fn(scheduler.handleCoordinatorUserPrompt.bind(scheduler));
  const gateway = new WsGateway({
    epoch: "surface",
    mainDb: db,
    commandQueue: queue,
    port: 0,
    dataDir: dir,
    coordinatorPrompt: handler,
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
    LOCAL_AUTH_CONTEXT,
    { deliveryTransport: "local" },
  );
  const send = (v: object) => socket.emit("message", Buffer.from(JSON.stringify(v)));
  const payload = { ...prompt, threadId: "coordinator", projectId: "p" };
  try {
    send({ t: "subscribe", projectId: "p", liveThreads: ["coordinator"] });
    send({ t: "command", commandId: "busy", payload });
    await vi.waitFor(() =>
      expect(frames).toContainEqual(
        expect.objectContaining({ t: "command.error", code: "THREAD_BUSY" }),
      ),
    );
    expect(handler).not.toHaveBeenCalled();
    await expect(scheduler.handleCoordinatorUserPrompt("busy2", payload)).rejects.toMatchObject({
      code: "THREAD_BUSY",
    });
    expect(scheduler.getQueuedUserPromptCount("coordinator")).toBe(0);
    expect(queue.getActiveTurnForThread("coordinator")?.id).toBe("t");
    await queue.enqueueClientCommand(randomUUID(), {
      type: "CancelTurn",
      projectId: "p",
      threadId: "coordinator",
    });
    await expect(queue.enqueueClientCommand(randomUUID(), payload)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const sync = vi.spyOn(queue, "hasPendingSyncElicitationForThread").mockReturnValue(true);
    await expect(scheduler.handleCoordinatorUserPrompt("sync", payload)).rejects.toMatchObject({
      code: "THREAD_BUSY",
    });
    send({ t: "command", commandId: "sync-ws", payload });
    await vi.waitFor(() =>
      expect(frames).toContainEqual(
        expect.objectContaining({ commandId: "sync-ws", t: "command.error", code: "THREAD_BUSY" }),
      ),
    );
    expect(scheduler.getQueuedUserPromptCount("coordinator")).toBe(0);
    sync.mockRestore();
    db.writer.exec("UPDATE threads SET status='awaiting_permission' WHERE id='coordinator'");
    queue.reloadStateFromDb();
    await expect(queue.enqueueClientCommand(randomUUID(), payload)).rejects.toMatchObject({
      code: "THREAD_BUSY",
    });
    await expect(
      queue.enqueueClientCommand(randomUUID(), {
        type: "SendPrompt",
        threadId: "coordinator",
        projectId: "p",
        text: "ordinary",
        userMessageId: "m2",
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
  } finally {
    detach();
    scheduler.close();
  }
});

it("操作画面のターンに pending Inbox を混ぜず、次の自律ターンで一度だけ配送する", async () => {
  const { db, interactive, queue } = await setup("coordinator", false, "trusted");
  await interactive();
  const target = { projectId: "p", threadId: "coordinator" };
  const cancel = () => queue.enqueueClientCommand(randomUUID(), { type: "CancelTurn", ...target });
  await cancel();
  const scheduler = new InboxScheduler({ mainDb: db, commandQueue: queue, debounceMs: 60_000 });
  try {
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "EnqueueInboxItem",
        ...target,
        itemId: "new",
        kind: "worker_finished",
        refId: "worker-one",
        refRev: 1,
        wakes: true,
      },
    });
    const payload = { ...prompt, ...target, turnId: "surface" };
    await queue.enqueueClientCommand(randomUUID(), payload);
    expect(scheduler.getInboxLinesForTurn("coordinator", "surface")).toEqual([]);
    expect(db.listInboxItems("coordinator", "pending")).toHaveLength(1);
    await cancel();
    await scheduler.flushInboxNow("p", "coordinator");
    const active = queue.getActiveTurnForThread("coordinator");
    expect(active?.triggerKind).toBe("inbox");
    expect(scheduler.getInboxLinesForTurn("coordinator", active?.id ?? "")).toEqual([
      expect.stringContaining("worker-one"),
    ]);
    expect(db.listInboxItems("coordinator", "pending")).toEqual([]);
    await expect(
      scheduler.handleCoordinatorUserPrompt(randomUUID(), {
        ...payload,
        turnId: "blocked",
        userMessageId: "blocked",
        surfaceSubmission: { ...payload.surfaceSubmission, resubmit: true },
      }),
    ).rejects.toMatchObject({ code: "THREAD_BUSY" });
    expect(queue.getActiveTurnForThread("coordinator")?.id).toBe(active?.id);
    expect(scheduler.getQueuedUserPromptCount("coordinator")).toBe(0);
    await cancel();
    expect(await scheduler.flushInboxNow("p", "coordinator")).toBeNull();
  } finally {
    scheduler.close();
  }
});

it("信頼済みの操作画面でも直近が未信頼の間は Coordinator から送信できない", async () => {
  const { queue, interactive } = await setup("coordinator", false, "trusted");
  await interactive();
  const target = { projectId: "p", threadId: "coordinator" };
  const cancel = () => queue.enqueueClientCommand(randomUUID(), { type: "CancelTurn", ...target });
  const turn = async (trustLevel: "trusted" | "untrusted") => {
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        ...target,
        text: "next",
        triggerKind: "inbox",
        userMessageId: randomUUID(),
        turnId: randomUUID(),
        trustLevel,
      },
    });
    await cancel();
  };
  await cancel();
  await turn("untrusted");
  await expect(
    queue.enqueueClientCommand(randomUUID(), { ...prompt, ...target }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await turn("trusted");
  await expect(
    queue.enqueueClientCommand(randomUUID(), { ...prompt, ...target }),
  ).resolves.toMatchObject({ duplicate: false });
});
