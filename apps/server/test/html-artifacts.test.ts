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
} from "@anyprojects/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { EventSink, MainDb } from "../src/db/index.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { HtmlArtifactStore } from "../src/html-artifacts.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import {
  applyEventToState,
  createEmptyOrchestratorState,
} from "../src/orchestrator/state-machine.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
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

async function setup(role: "chat" | "worker" | "coordinator" = "chat", readOnly = false) {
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
        trustLevel: "untrusted",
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
  return { dir, db, queue, sink, grant, mcp, call };
}

it("DB v17 から v18 へ再実行可能で、投影・履歴・再生・移動・外部キーが整合する", async () => {
  const { dir, db, queue, sink, call } = await setup();
  const result = await call();
  expect(result.result).toMatchObject({
    structuredContent: { title: "Chart", byteLength: Buffer.byteLength(html) },
  });
  const [item] = db.listHtmlArtifactsForThread("chat");
  if (!item) throw new Error("HTML がありません");
  expect(item).toMatchObject({
    projectId: CHAT_SCOPE,
    kind: "htmlArtifact",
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
  expect(upgraded.writer.pragma("user_version", { simple: true })).toBe(18);
  expect(upgraded.writer.pragma("table_info(html_artifacts)")).toHaveLength(10);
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
  const { db, mcp, grant, call } = await setup(role, readOnly);
  expect((await call()).result).toMatchObject({ structuredContent: { title: "Chart" } });
  expect(db.listHtmlArtifactsForThread(role)[0]?.untrusted).toBe(true);
  if (role === "worker") {
    const { token } = mcp.issueCapabilityToken({ ...grant, workerIntentRole: "review" });
    expect(
      JSON.stringify(await mcp.handleRequest({ token, id: 1, method: "tools/list" })),
    ).not.toContain("present_html");
    expect((await call(html, "test", token)).error?.code).toBe(-32004);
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
    const { db, dir, queue, call } = await setup();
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
