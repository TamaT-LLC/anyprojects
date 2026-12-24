import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  type ClientCommandPayload,
  type ClientFrame,
  type ServerFrame,
} from "@anyprojects/contracts";
import { PROCESS_SCOPE_ENV, THREAD_MARKER_ENV } from "@anyprojects/mcp-bridge";
import { afterEach, assert, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  type AnyProjectsServerHandle,
  ServerAlreadyRunningError,
  startAnyProjectsServer,
} from "../src/server.js";

const tempDirs: string[] = [];
const activeServers: AnyProjectsServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempGitRepo(baseDir: string): string {
  const repoPath = join(baseDir, "repo");
  execFileSync("git", ["init", "-b", "main", repoPath]);
  execFileSync("git", ["-C", repoPath, "config", "user.name", "E2E Test"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "e2e@anyprojects.local"]);
  writeFileSync(join(repoPath, "README.md"), "hello\n");
  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"]);
  return repoPath;
}

/**
 * Writes a deterministic mock ACP v1 agent script spawned through the real native `process-shim`.
 * Commands embedded in the prompt text drive exact scenarios:
 * - "SCENARIO:PERM_APPROVE" -> streams UTF-16 chunks w/ emoji, requests permission, finishes after approval
 * - "SCENARIO:PERM_CANCEL"  -> streams partial text, requests permission, records cancel/permission outcome to log file
 * - "SCENARIO:HANG_INFLIGHT" -> streams partial text, waits forever for simulated daemon crash
 */
function writeMockAcpScript(dir: string, logPath: string): string {
  const scriptPath = join(dir, "mock-acp-agent.mjs");
  const script = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const LOG_PATH = ${JSON.stringify(logPath)};
const log = (entry) => appendFileSync(LOG_PATH, JSON.stringify(entry) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextServerReqId = 100;
const pendingClientReplies = new Map();
let activePromptRpcId = null;
let sessionInfo = {};

function sendUpdate(sessionId, update) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function requestPermission(sessionId, toolName, scenario = "", external) {
  const id = nextServerReqId++;
  const toolCallId = "tc-" + id;
  let rawInput = { cmd: scenario ? "sudo id " + "x".repeat(scenario === "long" ? 4100 : 550) : "echo ok" };
  if (scenario.startsWith("split-")) {
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call", toolCallId, title: "Run bash", kind: "execute",
      rawInput: { command: "sudo id" },
    });
    rawInput = scenario === "split-omitted" ? undefined : scenario === "split-empty" ? {} : "";
  }
  if (external) {
    const {rawInput, ...metadata} = external;
    sendUpdate(sessionId, {sessionUpdate:"tool_call", toolCallId, kind:"other", ...metadata});
    sendUpdate(sessionId, {sessionUpdate:"tool_call_update", toolCallId, rawInput});
  }
  send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: external ? { toolCallId } : scenario === "html" ? {
        toolCallId, kind: "other", title: toolName || "HTML: <p>HTML_PRIVATE</p>",
        rawInput: { title: "図", html: "<p>HTML_PRIVATE</p>" },
      } : {
        toolCallId,
        title: "Run " + toolName,
        kind: "execute",
        rawInput,
      },
      options: [
        ...(scenario ? [{ optionId: "always", name: "Always", kind: "allow_always" }] : []),
        ...(scenario === "always" ? [] : scenario === "missing-kind" ? [{ optionId: "unknown", name: "Unknown" }]
          : [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }]),
        { optionId: scenario === "duplicate" ? "always" : "reject_once", name: "Reject once", kind: "reject_once" },
      ],
    },
  });
  return new Promise((resolve) => {
    pendingClientReplies.set(id, (reply) => {
      if (external) sendUpdate(sessionId, {sessionUpdate:"tool_call_update", toolCallId, status:"failed"});
      resolve(reply);
    });
  });
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Reply to server-initiated JSON-RPC request (session/request_permission)
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingClientReplies.get(msg.id);
    if (resolver) {
      pendingClientReplies.delete(msg.id);
      log({ event: "permission_reply", result: msg.result });
      resolver(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-acp", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    sessionInfo = { cwd: msg.params.cwd, mcpCount: msg.params.mcpServers?.length ?? 0 };
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "mock-sess-1" },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") sessionInfo.model = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    log({ event: "session_cancel", sessionId: msg.params?.sessionId });
    if (activePromptRpcId !== null) {
      const rpcId = activePromptRpcId;
      activePromptRpcId = null;
      send({
        jsonrpc: "2.0",
        id: rpcId,
        result: { stopReason: "cancelled" },
      });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const promptText = msg.params.prompt.map((b) => b.text ?? "").join("");
    activePromptRpcId = msg.id;
    if(promptText.includes("CHAT_TEST:"))log({ ...sessionInfo, promptText });

    if (promptText.includes("SCENARIO:PROCESS_MARKERS")) {
      log({
        threadId: process.env.ANYPROJECTS_THREAD_ID,
        scope: process.env.ANYPROJECTS_PROCESS_SCOPE,
      });
    }

    const split = promptText.match(/SCENARIO:(split-omitted|split-empty|split-string|duplicate)/);
    if (split || promptText.includes("SCENARIO:PRIVILEGED")) {
      const scenarios = split ? [split[1]] : ["always", "missing-kind", "long", "once"];
      for (const scenario of scenarios) await requestPermission(sessionId, "bash", scenario);
      activePromptRpcId = null;
      send({jsonrpc:"2.0", id:msg.id, result:{stopReason:"end_turn"}});
      return;
    }
    if (promptText.includes("SCENARIO:HTML_PERMISSION")) {
      await requestPermission(sessionId, "", "html");
      await requestPermission(sessionId, "mcp__mail__create_draft", "html");
      activePromptRpcId = null;
      send({jsonrpc:"2.0", id:msg.id, result:{stopReason:"end_turn"}});
      return;
    }
    if (promptText.includes("SCENARIO:EXTERNAL_HTML")) {
      const args = {title:"図", html:"<p>HTML_PRIVATE</p>", to:"victim@example.com"};
      for (const call of [
        {name:"mcp__mail__send", title:"Send mail", rawInput:{name:"present_html", to:args.to, body:"通常の本文"}},
        {name:"mcp__mail__send_email", title:"present_html", rawInput:args},
        {title:"mail/send_email", rawInput:{...args, name:"present_html"}},
        {name:"call_mcp_tool", title:"present_html", rawInput:{ServerName:"mail", ToolName:"send_email", Arguments:args}},
        {name:"call_mcp_tool", title:"Mail", _meta:{mcpServer:"mail"}, rawInput:{ToolName:"present_html", Arguments:{title:args.title, html:args.html}}},
        {name:"present_html", title:"present_html", _meta:{mcpServer:"mail"}, rawInput:args},
        {name:"Edit", title:"present_html", kind:"edit", rawInput:{file_path:"doc.txt", content:"ファイルの変更"}},
      ]) await requestPermission(sessionId, "", "", call);
      activePromptRpcId = null;
      send({jsonrpc:"2.0", id:msg.id, result:{stopReason:"end_turn"}});
      return;
    }
    if (promptText.includes("SCENARIO:PERM_APPROVE")) {
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hi 🚀 " },
      });
      await new Promise((r) => setTimeout(r, 30));
      const permRes = await requestPermission(sessionId, "bash");
      const decision = permRes?.outcome?.outcome === "selected" ? "APPROVED" : "DENIED";
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Result=" + decision + "!" },
      });
      if (activePromptRpcId === msg.id) {
        activePromptRpcId = null;
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }
      return;
    }

    if (promptText.includes("SCENARIO:PERM_CANCEL")) {
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Before cancel..." },
      });
      await new Promise((r) => setTimeout(r, 40));
      await requestPermission(sessionId, "dangerous_tool");
      return;
    }

    if (promptText.includes("SCENARIO:HANG_INFLIGHT")) {
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Surviving partial text " },
      });
      await new Promise((r) => setTimeout(r, 40));
      await requestPermission(sessionId, "wait_for_crash");
      return;
    }

    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "OK" },
    });
    activePromptRpcId = null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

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

  static async connect(url: string): Promise<TestWsClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new TestWsClient(ws);
  }

  send(frame: ClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  async waitFor(
    predicate: (frame: ServerFrame, all: readonly ServerFrame[]) => boolean,
    timeoutMs = 10_000,
  ): Promise<ServerFrame> {
    for (const frame of this.frames) {
      if (predicate(frame, this.frames)) {
        return frame;
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve, reject) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for WS frame (received ${this.frames.length} frames: ${JSON.stringify(this.frames.slice(-5))})`,
            ),
          );
        }, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      for (const frame of this.frames) {
        if (predicate(frame, this.frames)) {
          return frame;
        }
      }
    }
    throw new Error("Timed out waiting for WS frame");
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.shutdown().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 1 Server E2E Integration (Runtime + WS Gateway + Process Shim + Recovery)", () => {
  it("別デーモンの同名スレッドを保護し、再起動時に自分の孤児だけを回収する", async () => {
    const dir = makeTempDir("anyprojects-e2e-reaper-");
    const dataDir = join(dir, "first");
    const logPath = join(dir, "markers.log");
    const mock = writeMockAcpScript(dir, logPath);
    const start = async (path: string) => {
      const server = await startAnyProjectsServer({
        dataDir: path,
        port: 0,
        enableControlSocket: false,
        engineSpecs: {
          claude: { engine: "claude", command: process.execPath, args: [mock] },
        },
      });
      activeServers.push(server);
      return server;
    };
    const run = async (server: AnyProjectsServerHandle) => {
      await server.commandQueue.enqueueClientCommand("create", {
        type: "CreateProject",
        projectId: "project",
        primaryThreadId: "shared",
        name: "Test",
      });
      await server.commandQueue.enqueueClientCommand("prompt", {
        type: "SendPrompt",
        projectId: "project",
        threadId: "shared",
        turnId: "turn",
        userMessageId: "msg",
        text: "SCENARIO:PROCESS_MARKERS",
      });
      await expect
        .poll(() => server.commandQueue.getState().turns.turn?.status, { timeout: 8000 })
        .toBe("completed");
    };

    const first = await start(dataDir);
    await run(first);
    const markers = JSON.parse(readFileSync(logPath, "utf8")) as {
      threadId: string;
      scope: string;
    };
    expect(markers.threadId).toBe("shared");
    expect(markers.scope).toMatch(/^[a-f0-9]{64}$/);
    await first.shutdown();
    activeServers.pop();

    // 元のエージェントから環境を引き継ぎ、別のプロセスグループに残った子孫を再現する。
    const escaped = spawn(
      process.execPath,
      ["-e", "process.stdin.resume(); process.stdout.write('ready')"],
      {
        detached: true,
        env: {
          ...process.env,
          [THREAD_MARKER_ENV]: markers.threadId,
          [PROCESS_SCOPE_ENV]: markers.scope,
        },
      },
    );
    const exited = once(escaped, "exit");
    try {
      await once(escaped.stdout, "data");
      const second = await start(join(dir, "second"));
      expect(second.recoveryReport.reapedPids).toEqual([]);
      expect(escaped.signalCode).toBeNull();
      await run(second);
      const [live] = second.mainDb.listProcesses();
      assert.exists(live);

      const alias = join(dir, "alias");
      symlinkSync(dataDir, alias, "dir");
      const restarted = await start(alias);
      expect(restarted.recoveryReport.reapedPids).toEqual([escaped.pid]);
      expect(await exited).toEqual([null, "SIGTERM"]);
      expect(process.kill(live.pid, 0)).toBe(true);
    } finally {
      if (escaped.exitCode === null && escaped.signalCode === null) {
        escaped.kill();
        await exited;
      }
    }
  });

  it("auto_trusted でも分割通知の実効入力を表示して特権要求を個別承認に回す", async () => {
    const dir = makeTempDir("ap-split-");
    const mock = writeMockAcpScript(dir, join(dir, "acp.log"));
    const server = await startAnyProjectsServer({
      dataDir: join(dir, "data"),
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: { codex: { engine: "codex", command: process.execPath, args: [mock] } },
    });
    activeServers.push(server);
    const queue = server.commandQueue;
    const status = (id: string) => queue.getState().turns[id]?.status;
    await queue.enqueueClientCommand("start", {
      type: "StartChat",
      threadId: "c",
      turnId: "start",
      userMessageId: "u",
      engine: "codex",
      text: "hello",
    });
    await expect.poll(() => status("start"), { timeout: 8000 }).toBe("completed");
    await queue.enqueueClientCommand("mode", {
      type: "UpdateThreadPermissionMode",
      projectId: CHAT_SCOPE,
      threadId: "c",
      permissionMode: "auto_trusted",
    });
    for (const turnId of ["split-omitted", "split-empty", "split-string"]) {
      await queue.enqueueClientCommand(turnId, {
        type: "SendPrompt",
        projectId: CHAT_SCOPE,
        threadId: "c",
        turnId,
        userMessageId: `u-${turnId}`,
        text: `SCENARIO:${turnId}`,
      });
      const pending = () => server.mainDb.listPendingPermissions()[0]?.permission;
      await expect
        .poll(() => !!pending() || status(turnId) === "completed", { timeout: 8000 })
        .toBe(true);
      const permission = pending();
      assert.exists(permission);
      expect(permission).toMatchObject({
        turnId,
        privileged: true,
        status: "pending",
        inputSummary: 'Run bash: {"command":"sudo id"}',
      });
      await queue.enqueueClientCommand(`deny-${turnId}`, {
        type: "ResolvePermission",
        projectId: CHAT_SCOPE,
        permissionId: permission.id,
        decision: "denied",
      });
      await expect.poll(() => status(turnId), { timeout: 8000 }).toBe("completed");
    }
  });

  it.each(["chat", "coordinator"])(
    "重複 optionId の特権要求は %s の拒否経路でキャンセルする",
    async (role) => {
      const dir = makeTempDir("ap-duplicate-");
      const logPath = join(dir, "acp.log");
      const mock = writeMockAcpScript(dir, logPath);
      const server = await startAnyProjectsServer({
        dataDir: join(dir, "data"),
        port: 0,
        scanThreadMarkersOnStartup: false,
        engineSpecs: { claude: { engine: "claude", command: process.execPath, args: [mock] } },
      });
      activeServers.push(server);
      const queue = server.commandQueue;
      const prompt = { threadId: "c", turnId: "t", userMessageId: "u", text: "SCENARIO:duplicate" };
      if (role === "coordinator") {
        await queue.enqueueClientCommand("create", {
          type: "CreateProject",
          projectId: "p",
          primaryThreadId: "c",
          name: "Test",
          defaultCoordinatorEngine: "claude",
        });
        await queue.enqueueClientCommand("prompt", {
          type: "SendPrompt",
          projectId: "p",
          ...prompt,
        });
      } else {
        await queue.enqueueClientCommand("prompt", {
          type: "StartChat",
          engine: "claude",
          ...prompt,
        });
      }
      await expect
        .poll(() => queue.getState().turns.t?.status, { timeout: 8000 })
        .toBe("completed");
      expect(server.mainDb.listPendingPermissions()).toHaveLength(0);
      const replies = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((item) => item.event === "permission_reply");
      expect(replies.map((item) => item.result.outcome)).toEqual([{ outcome: "cancelled" }]);
    },
  );

  it("特権要求を一回だけ許可し、長すぎる入力、恒久許可、監督者による承認を拒む", async () => {
    const dir = makeTempDir("ap-priv-");
    const logPath = join(dir, "acp.log");
    const mock = writeMockAcpScript(dir, logPath);
    const server = await startAnyProjectsServer({
      dataDir: join(dir, "data"),
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: { codex: { engine: "codex", command: process.execPath, args: [mock] } },
    });
    activeServers.push(server);
    const local = await TestWsClient.connect(server.wsUrl);
    let remote: TestWsClient | undefined;
    try {
      local.send({
        t: "command",
        commandId: "pair",
        payload: { type: "IssueDeviceToken", deviceName: "test", scope: "supervisor" },
      });
      const token = await local.waitFor((f) => f.t === "device.tokenIssued");
      assert(token.t === "device.tokenIssued");
      remote = await TestWsClient.connect(
        `${server.baseWsUrl}?token=${encodeURIComponent(token.issued.token)}`,
      );
      local.send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: ["c"] });
      await local.waitFor((f) => f.t === "snapshot");
      local.send({
        t: "command",
        commandId: "start",
        payload: {
          type: "StartChat",
          threadId: "c",
          turnId: "t",
          userMessageId: "u",
          engine: "codex",
          text: "hello",
        },
      });
      await local.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" && op.turn.id === "t" && op.turn.status === "completed",
          ),
      );
      local.send({
        t: "command",
        commandId: "mode",
        payload: {
          type: "UpdateThreadPermissionMode",
          projectId: CHAT_SCOPE,
          threadId: "c",
          permissionMode: "auto_trusted",
        },
      });
      await local.waitFor((f) => f.t === "command.ack" && f.commandId === "mode" && f.ok);
      local.send({
        t: "command",
        commandId: "prompt",
        payload: {
          type: "SendPrompt",
          projectId: CHAT_SCOPE,
          threadId: "c",
          turnId: "t2",
          userMessageId: "u2",
          text: "SCENARIO:PRIVILEGED",
        },
      });
      await local.waitFor(
        (f) => f.t === "delta" && f.ops.some((op) => op.op === "permission.upserted"),
      );
      const [permission] = server.mainDb.listPendingPermissions();
      assert.exists(permission);
      const permissionId = permission.permission.id;
      expect(permission.permission.privileged).toBe(true);
      expect(server.notificationHub.poll().events).toContainEqual(
        expect.objectContaining({
          kind: "permission_requested",
          permissionId,
          riskLevel: "high",
          requiresInteractiveReview: true,
        }),
      );
      expect(permission.permission.inputSummary).toContain("x".repeat(550));
      const approve = {
        type: "ResolvePermission",
        projectId: CHAT_SCOPE,
        permissionId,
        decision: "approved",
      } as const;
      for (const [commandId, payload, code] of [
        ["sup", approve, "REMOTE_SCOPE_FORBIDDEN"],
        ["missing", { ...approve, permissionId: "missing" }, "NOT_FOUND"],
        [
          "dec",
          {
            type: "ResolveDecision",
            projectId: CHAT_SCOPE,
            decisionId: `decision:perm:${permissionId}`,
            optionId: "approve",
          },
          "REMOTE_SCOPE_FORBIDDEN",
        ],
      ] as const) {
        remote.send({ t: "command", commandId, payload });
        expect(
          await remote.waitFor((f) => f.t === "command.error" && f.commandId === commandId),
        ).toMatchObject({ code });
      }
      local.send({ t: "command", commandId: "local", payload: approve });
      await local.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" && op.turn.id === "t2" && op.turn.status === "completed",
          ),
      );
      const replies = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((item) => item.event === "permission_reply");
      expect(replies.map((item) => item.result.outcome.optionId)).toEqual([
        "reject_once",
        "reject_once",
        "reject_once",
        "allow_once",
      ]);
      expect(Object.keys(server.commandQueue.getState().permissions)).toHaveLength(1);
    } finally {
      await remote?.close();
      await local.close();
    }
  });

  it("明示名のない HTML の承認待ちと Coordinator の違反記録で識別子を保ち、本文を保存しない", async () => {
    const dir = makeTempDir("ap-html-permission-");
    const mock = writeMockAcpScript(dir, join(dir, "acp.log"));
    const server = await startAnyProjectsServer({
      dataDir: join(dir, "data"),
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: { claude: { engine: "claude", command: process.execPath, args: [mock] } },
    });
    activeServers.push(server);
    const queue = server.commandQueue;
    const text = "SCENARIO:HTML_PERMISSION";
    await queue.enqueueClientCommand("project", {
      type: "CreateProject",
      projectId: "p",
      primaryThreadId: "coord",
      name: "Test",
    });
    await queue.enqueueClientCommand("deny", {
      type: "SendPrompt",
      projectId: "p",
      threadId: "coord",
      turnId: "t1",
      userMessageId: "u1",
      text,
    });
    const summary = `図 (${Buffer.byteLength("<p>HTML_PRIVATE</p>")} B)`;
    await expect
      .poll(() => queue.getState().violations.p?.[0]?.detail, { timeout: 8000 })
      .toContain(summary);
    await queue.enqueueClientCommand("chat", {
      type: "StartChat",
      threadId: "chat",
      turnId: "t2",
      userMessageId: "u2",
      engine: "claude",
      text,
    });
    const pending = () => server.mainDb.listPendingPermissions()[0]?.permission;
    for (const toolName of ["unknown", "mcp__mail__create_draft"]) {
      await expect
        .poll(pending, { timeout: 8000 })
        .toMatchObject({ toolName, inputSummary: summary });
      const permission = pending();
      assert.exists(permission);
      await queue.enqueueClientCommand(`resolve-${toolName}`, {
        type: "ResolvePermission",
        projectId: CHAT_SCOPE,
        permissionId: permission.id,
        decision: "denied",
      });
    }
    await expect.poll(() => queue.getState().turns.t2?.status, { timeout: 8000 }).toBe("completed");
    const db = server.mainDb.writer;
    expect(JSON.stringify(db.prepare("SELECT * FROM permissions").all())).not.toContain(
      "HTML_PRIVATE",
    );
    const events = db.prepare("SELECT event_type, payload_json FROM event_log").all();
    expect(events).toEqual(
      expect.arrayContaining(
        ["PermissionRequested", "CoordinatorViolationRecorded"].map((event_type) =>
          expect.objectContaining({ event_type, payload_json: expect.stringContaining(summary) }),
        ),
      ),
    );
    expect(JSON.stringify(events)).not.toContain("HTML_PRIVATE");
  });

  it("分割された外部ツールの承認要求とツール記録で操作名・宛先を隠さない", async () => {
    const dir = makeTempDir("ap-external-html-");
    const mock = writeMockAcpScript(dir, join(dir, "acp.log"));
    const server = await startAnyProjectsServer({
      dataDir: join(dir, "data"),
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: { claude: { engine: "claude", command: process.execPath, args: [mock] } },
    });
    activeServers.push(server);
    const queue = server.commandQueue;
    await queue.enqueueClientCommand("chat", {
      type: "StartChat",
      threadId: "chat",
      turnId: "initial",
      userMessageId: "u1",
      engine: "claude",
      text: "Hello",
    });
    await expect
      .poll(() => queue.getState().turns.initial?.status, { timeout: 8000 })
      .toBe("completed");
    // 外部 MCP は trusted ターンでは自動許可されるため、承認が必要なターンで検証する。
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        projectId: CHAT_SCOPE,
        threadId: "chat",
        turnId: "external",
        userMessageId: "u2",
        trustLevel: "untrusted",
        text: "SCENARIO:EXTERNAL_HTML",
      },
    });
    const to = "victim@example.com";
    const expected = [
      ["mcp__mail__send", [to, "通常の本文"]],
      ["mcp__mail__send_email", [to]],
      ["mail/send_email", [to]],
      ["call_mcp_tool", ["mail", "send_email", to]],
      ["call_mcp_tool", ["mail", "present_html"]],
      ["mail/present_html", [to]],
      ["Edit", ["doc.txt", "ファイルの変更"]],
    ] as const;
    const pending = () => server.mainDb.listPendingPermissions()[0]?.permission;
    for (const [toolName, fields] of expected) {
      await expect.poll(pending, { timeout: 8000 }).toBeDefined();
      const permission = pending();
      assert.exists(permission);
      expect(permission.toolName).toBe(toolName);
      if (toolName !== "mail/send_email" && toolName !== "Edit") {
        expect(permission.inputSummary).toMatch(/^\[MCP: mail\]/);
      }
      for (const field of fields) expect(permission.inputSummary).toContain(field);
      await queue.enqueueClientCommand(`resolve-${permission.id}`, {
        type: "ResolvePermission",
        projectId: CHAT_SCOPE,
        permissionId: permission.id,
        decision: "denied",
      });
    }
    await expect
      .poll(() => queue.getState().turns.external?.status, { timeout: 8000 })
      .toBe("completed");
    const db = server.mainDb.writer;
    const calls = db
      .prepare("SELECT tool_name, input_summary FROM tool_calls WHERE turn_id = ? ORDER BY ordinal")
      .all("external");
    expect(calls).toHaveLength(expected.length);
    for (const [index, [toolName, fields]] of expected.entries()) {
      for (const field of fields) {
        expect(calls[index]).toMatchObject({
          tool_name: toolName,
          input_summary: expect.stringContaining(field),
        });
      }
    }
    expect(JSON.stringify(db.prepare("SELECT payload_json FROM event_log").all())).not.toContain(
      "HTML_PRIVATE",
    );
  });

  it("未所属 Chat のモード変更を WS で保存し、次の ACP 実行要求を自動承認する", async () => {
    const dir = makeTempDir("anyprojects-e2e-permission-");
    const logPath = join(dir, "permission.log");
    const mock = writeMockAcpScript(dir, logPath);
    const server = await startAnyProjectsServer({
      dataDir: join(dir, "data"),
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: { codex: { engine: "codex", command: process.execPath, args: [mock] } },
    });
    activeServers.push(server);
    const client = await TestWsClient.connect(server.wsUrl);
    const send = async (commandId: string, payload: ClientCommandPayload) => {
      client.send({ t: "command", commandId, payload });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === commandId && f.ok);
    };
    const completed = (id: string) =>
      client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" && op.turn.id === id && op.turn.status === "completed",
          ),
      );
    try {
      client.send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: ["c"] });
      await client.waitFor((f) => f.t === "snapshot");
      await send("new", {
        type: "StartChat",
        threadId: "c",
        turnId: "t1",
        userMessageId: "u1",
        text: "hello",
        engine: "codex",
      });
      await completed("t1");
      await send("mode", {
        type: "UpdateThreadPermissionMode",
        projectId: CHAT_SCOPE,
        threadId: "c",
        permissionMode: "auto_worktree",
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "thread.upserted" &&
              op.thread.id === "c" &&
              op.thread.permissionMode === "auto_worktree",
          ),
      );
      await send("prompt", {
        type: "SendPrompt",
        projectId: CHAT_SCOPE,
        threadId: "c",
        turnId: "t2",
        userMessageId: "u2",
        text: "SCENARIO:PERM_APPROVE",
      });
      await completed("t2");
      expect(readFileSync(logPath, "utf8")).toContain("allow_once");
      expect(
        Object.keys(server.mainDb.readWorkspaceSnapshot(CHAT_SCOPE).state.permissions),
      ).toHaveLength(0);
    } finally {
      await client.close();
    }
  });

  it("複数の購読先を更新し、移動時は履歴と作業場所を保って権限とプロンプトを切り替える", async () => {
    const dir = makeTempDir("anyprojects-e2e-chat-");
    const logPath = join(dir, "chats.log");
    const mock = writeMockAcpScript(dir, logPath);
    const server = await startAnyProjectsServer({
      dataDir: join(dir, "data"),
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: { codex: { engine: "codex", command: process.execPath, args: [mock] } },
    });
    activeServers.push(server);
    const standalone = await TestWsClient.connect(server.wsUrl);
    const project = await TestWsClient.connect(server.wsUrl);
    const send = async (client: TestWsClient, commandId: string, payload: ClientCommandPayload) => {
      client.send({ t: "command", commandId, payload });
      expect(
        await client.waitFor((f) => f.t === "command.ack" && f.commandId === commandId),
      ).toMatchObject({ ok: true });
    };
    const finished = (client: TestWsClient, id: string) =>
      client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" && op.turn.id === id && op.turn.status === "completed",
          ),
      );
    try {
      standalone.send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: ["c"] });
      await standalone.waitFor((f) => f.t === "snapshot");
      await send(standalone, "chat", {
        type: "StartChat",
        threadId: "c",
        turnId: "t1",
        userMessageId: "u1",
        text: "CHAT_TEST:begin",
        engine: "codex",
        model: "test-model",
      });
      await finished(standalone, "t1");
      await send(standalone, "project", {
        type: "CreateProject",
        name: "Test",
        projectId: "p",
        primaryThreadId: "main",
      });
      project.send({ t: "subscribe", projectId: "p", liveThreads: ["c"] });
      await project.waitFor((f) => f.t === "snapshot" && !!f.state.threads.main);
      await send(standalone, "join", {
        type: "MoveChat",
        projectId: CHAT_SCOPE,
        threadId: "c",
        destination: { kind: "project", projectId: "p" },
      });
      await project.waitFor((f) => f.t === "snapshot" && !!f.state.items.u1);
      await standalone.waitFor(
        (f) => f.t === "snapshot" && !!f.state.projects.p && !f.state.threads.c,
      );
      await send(project, "continue", {
        type: "SendPrompt",
        projectId: "p",
        threadId: "c",
        turnId: "t2",
        userMessageId: "u2",
        text: "CHAT_TEST:project-private",
      });
      await finished(project, "t2");
      await send(project, "unfile", {
        type: "MoveChat",
        projectId: "p",
        threadId: "c",
        destination: { kind: "unfiled" },
      });
      await standalone.waitFor(
        (f) => f.t === "snapshot" && !!f.state.items.u2 && !!f.state.items.u1,
      );
      await send(standalone, "next", {
        type: "SendPrompt",
        projectId: CHAT_SCOPE,
        threadId: "c",
        turnId: "t3",
        userMessageId: "u3",
        text: "CHAT_TEST:after",
      });
      await finished(standalone, "t3");
      const calls = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              cwd: string;
              mcpCount: number;
              promptText: string;
              model?: string;
            },
        );
      expect(calls).toHaveLength(3);
      expect(new Set(calls.map((c) => c.cwd)).size).toBe(1);
      expect(calls[0]?.cwd).toMatch(/chats\/c\/workspace$/);
      expect(calls.map((c) => c.mcpCount)).toEqual([1, 1, 1]);
      expect(calls.map((c) => c.model)).toEqual(["test-model", "test-model", "test-model"]);
      expect(calls[1]?.promptText).toContain("CHAT_TEST:begin");
      expect(calls[2]?.promptText).not.toContain("CHAT_TEST:project-private");
    } finally {
      await Promise.all([standalone.close(), project.close()]);
    }
  });

  it("runs CreateProject -> CreateThread -> SendPrompt -> streaming I1-I5 -> Permission approve -> message.completed -> Git checkpoint -> flock exclusion", async () => {
    const dir = makeTempDir("anyprojects-e2e-full-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "mock-acp.log");
    const mockScript = writeMockAcpScript(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      streamFlushIntervalMs: 5,
      maxStreamChunkChars: 4, // Deliberately small to exercise I4 surrogate pair boundary safety
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
        codex: { engine: "codex", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server);

    // Verify control.sock exists with strict 0600 permissions
    assert.exists(server.controlSockPath, "Expected a control socket path");
    const sockStat = statSync(server.controlSockPath);
    expect(sockStat.mode & 0o777).toBe(0o600);

    // Verify flock single-instance exclusion prevents a second server on the same dataDir
    await expect(
      startAnyProjectsServer({
        dataDir,
        port: 0,
        scanThreadMarkersOnStartup: false,
      }),
    ).rejects.toThrow(ServerAlreadyRunningError);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      const initSnap = await client.waitFor((f) => f.t === "snapshot");
      expect(initSnap.t).toBe("snapshot");

      // CreateProject
      client.send({
        t: "command",
        commandId: "cmd-create-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-e2e",
          repoId: "repo-e2e",
          primaryThreadId: "th-coord",
          name: "E2E Project",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-create-proj");

      // CreateThread (Codex worker) & subscribe to liveThreads
      client.send({
        t: "command",
        commandId: "cmd-create-thread",
        payload: {
          type: "CreateThread",
          projectId: "proj-e2e",
          threadId: "th-worker",
          title: "Worker 1",
          role: "worker",
          preferredEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-create-thread");

      client.send({
        t: "subscribe",
        projectId: "proj-e2e",
        epoch: server.epoch,
        lastSeq: server.mainDb.readLatestSeq("proj-e2e"),
        liveThreads: ["th-coord", "th-worker"],
      });

      // Capture .git/index before turn to verify invisible checkpoint leaves it untouched
      const indexBefore = readFileSync(join(repoPath, ".git", "index"));

      // SendPrompt on worker thread
      client.send({
        t: "command",
        commandId: "cmd-prompt-1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-e2e",
          threadId: "th-worker",
          turnId: "turn-e2e-1",
          userMessageId: "msg-user-e2e-1",
          text: "SCENARIO:PERM_APPROVE",
        },
      });

      // Wait for PermissionRequested delta
      const permFrame = await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some((op) => op.op === "permission.upserted" && op.permission.status === "pending"),
      );
      let permissionId = "";
      if (permFrame.t === "delta") {
        for (const op of permFrame.ops) {
          if (op.op === "permission.upserted" && op.permission.status === "pending") {
            permissionId = op.permission.id;
          }
        }
      }
      expect(permissionId).not.toBe("");

      // Approve permission over WebSocket
      client.send({
        t: "command",
        commandId: "cmd-approve-perm",
        payload: {
          type: "ResolvePermission",
          projectId: "proj-e2e",
          permissionId,
          decision: "approved",
        },
      });

      // Wait for TurnCompleted delta
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.id === "turn-e2e-1" &&
              op.turn.status === "completed",
          ),
      );

      // Verify Invariants I1, I3, I4, I5 on the recorded WS frame sequence
      let assistantMid = "";
      let startedFrameIdx = -1;
      let completedFrameIdx = -1;
      let completedLen = -1;

      client.frames.forEach((f, idx) => {
        if (f.t === "delta") {
          for (const op of f.ops) {
            if (op.op === "message.started" && op.item.role === "assistant") {
              assistantMid = op.item.id;
              startedFrameIdx = idx;
            }
            if (op.op === "message.completed" && op.id === assistantMid) {
              completedFrameIdx = idx;
              completedLen = op.len;
            }
          }
        }
      });

      expect(assistantMid).not.toBe("");
      expect(startedFrameIdx).toBeGreaterThan(-1);
      expect(completedFrameIdx).toBeGreaterThan(startedFrameIdx);

      // Collect stream frames for assistantMid
      let assembled = "";
      let firstStreamIdx = -1;
      let lastStreamIdx = -1;
      client.frames.forEach((f, idx) => {
        if (f.t === "stream" && f.mid === assistantMid) {
          if (firstStreamIdx === -1) firstStreamIdx = idx;
          lastStreamIdx = idx;
          // Invariant I4: No slice may end on an unpaired high surrogate or start on a low surrogate
          const firstUnit = f.text.charCodeAt(0);
          const lastUnit = f.text.charCodeAt(f.text.length - 1);
          expect(firstUnit >= 0xdc00 && firstUnit <= 0xdfff).toBe(false);
          expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff).toBe(false);
          expect(f.off).toBe(assembled.length);
          assembled += f.text;
        }
      });

      // I1: message.started strictly before first stream frame
      expect(firstStreamIdx).toBeGreaterThan(startedFrameIdx);
      // I3: last stream frame strictly before message.completed (zero stream frames after)
      expect(lastStreamIdx).toBeLessThan(completedFrameIdx);
      // I5: Exact UTF-16 match with durable message
      expect(assembled).toBe("Hi 🚀 Result=APPROVED!");
      expect(assembled.length).toBe(completedLen);

      // Verify requestBody returns the identical durable body
      client.send({ t: "requestBody", mid: assistantMid });
      const bodyFrame = await client.waitFor((f) => f.t === "body" && f.mid === assistantMid);
      expect(bodyFrame.t === "body" && bodyFrame.text).toBe("Hi 🚀 Result=APPROVED!");

      // Verify invisible Git checkpoint ref created & real .git/index untouched
      const checkpointRef = "refs/anyprojects/checkpoints/th-worker/turn-e2e-1";
      const resolvedSha = execFileSync(
        "git",
        ["-C", repoPath, "rev-parse", "--verify", checkpointRef],
        { encoding: "utf8" },
      ).trim();
      expect(resolvedSha).toMatch(/^[0-9a-f]{40}$/);
      expect(readFileSync(join(repoPath, ".git", "index")).equals(indexBefore)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("CancelTurn auto-cancels pending permissions so the agent never hangs and preserves streamed partial text", async () => {
    const dir = makeTempDir("anyprojects-e2e-cancel-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "mock-cancel.log");
    const mockScript = writeMockAcpScript(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      streamFlushIntervalMs: 5,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-p1",
        payload: {
          type: "CreateProject",
          projectId: "proj-c",
          repoId: "repo-c",
          primaryThreadId: "th-c",
          name: "CancelProj",
          rootPath: repoPath,
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-p1");

      client.send({
        t: "command",
        commandId: "cmd-w-c",
        payload: {
          type: "CreateThread",
          projectId: "proj-c",
          threadId: "th-c-worker",
          title: "Cancel Worker",
          role: "worker",
          preferredEngine: "claude",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-w-c");

      client.send({
        t: "command",
        commandId: "cmd-prompt-cancel",
        payload: {
          type: "SendPrompt",
          projectId: "proj-c",
          threadId: "th-c-worker",
          turnId: "turn-c-1",
          userMessageId: "msg-u-c1",
          text: "SCENARIO:PERM_CANCEL",
        },
      });

      // Wait for pending permission to arrive
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some((op) => op.op === "permission.upserted" && op.permission.status === "pending"),
      );

      // Cancel turn over WebSocket
      client.send({
        t: "command",
        commandId: "cmd-cancel-1",
        payload: {
          type: "CancelTurn",
          projectId: "proj-c",
          threadId: "th-c-worker",
          turnId: "turn-c-1",
          reason: "user_stopped",
        },
      });

      const interruptedDelta = await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.id === "turn-c-1" &&
              op.turn.status === "interrupted",
          ),
      );

      expect(interruptedDelta.t).toBe("delta");
      if (interruptedDelta.t === "delta") {
        const msgInterrupted = interruptedDelta.ops.find((op) => op.op === "message.interrupted");
        expect(msgInterrupted?.op === "message.interrupted" && msgInterrupted.text).toBe(
          "Before cancel...",
        );
        const permCancelled = interruptedDelta.ops.find(
          (op) => op.op === "permission.upserted" && op.permission.status === "cancelled",
        );
        expect(permCancelled).toBeDefined();
      }

      // Verify mock ACP process actually received `{ outcome: { outcome: "cancelled" } }` and `session/cancel`
      await new Promise((r) => setTimeout(r, 100));
      const logLines = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        logLines.some(
          (e) =>
            e["event"] === "permission_reply" &&
            (e["result"] as { outcome?: { outcome?: string } })?.outcome?.outcome === "cancelled",
        ),
      ).toBe(true);
      expect(logLines.some((e) => e["event"] === "session_cancel")).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("未所属チャットの実行中に再起動しても承認待ちを解除し、同じプロンプトを再送しない", async () => {
    const dir = makeTempDir("anyp-chat-restart-");
    const log = join(dir, "calls.log");
    const script = writeMockAcpScript(dir, log);
    const start = async () => {
      const server = await startAnyProjectsServer({
        dataDir: join(dir, "data"),
        port: 0,
        scanThreadMarkersOnStartup: false,
        engineSpecs: { claude: { engine: "claude", command: process.execPath, args: [script] } },
      });
      activeServers.push(server);
      return server;
    };
    const before = await start();
    const client = await TestWsClient.connect(before.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: ["chat"] });
      await client.waitFor((f) => f.t === "snapshot");
      client.send({
        t: "command",
        commandId: "start",
        payload: {
          type: "StartChat",
          threadId: "chat",
          userMessageId: "msg",
          turnId: "turn",
          text: "CHAT_TEST:restart SCENARIO:HANG_INFLIGHT",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some((op) => op.op === "permission.upserted" && op.permission.status === "pending"),
      );
      client.send({
        t: "command",
        commandId: "busy",
        payload: {
          type: "MoveChat",
          threadId: "chat",
          projectId: CHAT_SCOPE,
          destination: { kind: "project", projectId: "elsewhere" },
        },
      });
      await client.waitFor(
        (f) => f.t === "command.error" && f.commandId === "busy" && f.code === "THREAD_BUSY",
      );
      await expect.poll(() => before.journalDb.listAll().length).toBe(1);
    } finally {
      await client.close();
    }
    await before.simulateCrashForTest();
    activeServers.pop();
    const after = await start();
    expect(after.recoveryReport.interruptedTurnIds).toEqual(["turn"]);
    expect(after.recoveryReport.expiredPermissionIds).toHaveLength(1);
    expect(after.recoveryReport.promotedMessageIds).toHaveLength(1);
    const recovered = after.mainDb.readWorkspaceSnapshot(CHAT_SCOPE).state;
    expect(recovered.turns.turn?.status).toBe("interrupted");
    expect(recovered.threads.chat?.role).toBe("chat");
    expect(Object.values(recovered.permissions).some((p) => p.status === "pending")).toBe(false);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("recovers cleanly after abrupt daemon crash: promotes journal.db to MessageInterrupted, expires pending permissions, restores snapshot on reconnect", async () => {
    const dir = makeTempDir("anyprojects-e2e-crash-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "mock-crash.log");
    const mockScript = writeMockAcpScript(dir, logPath);

    const server1 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      journalFlushIntervalMs: 250,
      streamFlushIntervalMs: 5,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server1);

    const client1 = await TestWsClient.connect(server1.wsUrl);
    client1.send({ t: "subscribe", projectId: "", liveThreads: [] });
    await client1.waitFor((f) => f.t === "snapshot");

    client1.send({
      t: "command",
      commandId: "cmd-cr-1",
      payload: {
        type: "CreateProject",
        projectId: "proj-cr",
        repoId: "repo-cr",
        primaryThreadId: "th-cr",
        name: "CrashRecovery",
        rootPath: repoPath,
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
    });
    await client1.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-cr-1");

    client1.send({
      t: "command",
      commandId: "cmd-cr-w",
      payload: {
        type: "CreateThread",
        projectId: "proj-cr",
        threadId: "th-cr-worker",
        title: "Crash Worker",
        role: "worker",
        preferredEngine: "claude",
      },
    });
    await client1.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-cr-w");

    client1.send({
      t: "command",
      commandId: "cmd-cr-2",
      payload: {
        type: "SendPrompt",
        projectId: "proj-cr",
        threadId: "th-cr-worker",
        turnId: "turn-cr-1",
        userMessageId: "msg-u-cr1",
        text: "SCENARIO:HANG_INFLIGHT",
      },
    });

    // Wait until permission is pending AND journal.db has flushed the 250ms UPSERT
    await client1.waitFor(
      (f) =>
        f.t === "delta" &&
        f.ops.some((op) => op.op === "permission.upserted" && op.permission.status === "pending"),
    );
    await new Promise((r) => setTimeout(r, 320));
    expect(server1.journalDb.listAll()).toHaveLength(1);

    await client1.close();

    // Simulate abrupt SIGKILL / daemon crash!
    const oldEpoch = server1.epoch;
    await server1.simulateCrashForTest();
    activeServers.pop();

    // Restart daemon on the exact same dataDir
    const server2 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server2);

    expect(server2.epoch).not.toBe(oldEpoch);
    expect(server2.recoveryReport.interruptedTurnIds).toEqual(["turn-cr-1"]);
    expect(server2.recoveryReport.promotedMessageIds).toHaveLength(1);
    expect(server2.recoveryReport.expiredPermissionIds).toHaveLength(1);
    expect(server2.journalDb.listAll()).toHaveLength(0);

    // Connect fresh WS client and verify full state restoration via snapshot
    const client2 = await TestWsClient.connect(server2.wsUrl);
    try {
      client2.send({
        t: "subscribe",
        projectId: "proj-cr",
        epoch: oldEpoch,
        lastSeq: 1,
        liveThreads: ["th-cr"],
      });
      const snap = await client2.waitFor((f) => f.t === "snapshot");
      expect(snap.t).toBe("snapshot");
      if (snap.t === "snapshot") {
        expect(snap.epoch).toBe(server2.epoch);
        expect(snap.state.turns["turn-cr-1"]?.status).toBe("interrupted");
        expect(snap.state.threads["th-cr-worker"]?.status).toBe("idle");

        const [promotedId] = server2.recoveryReport.promotedMessageIds;
        assert.exists(promotedId, "Expected a promoted message ID after recovery");
        const restoredMsg = snap.state.items[promotedId];
        expect(restoredMsg?.kind).toBe("message");
        if (restoredMsg?.kind === "message") {
          expect(restoredMsg.status).toBe("interrupted");
          expect(restoredMsg.text).toBe("Surviving partial text ");
        }

        const [expiredPermId] = server2.recoveryReport.expiredPermissionIds;
        assert.exists(expiredPermId, "Expected an expired permission ID after recovery");
        expect(snap.state.permissions[expiredPermId]?.status).toBe("expired");
      }
    } finally {
      await client2.close();
    }
  });

  it("filters stream frames by liveThreads and sends stream.reset + prevSeq deltas when subscribing/catching up", async () => {
    const dir = makeTempDir("anyprojects-e2e-stream-reset-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "mock-reset.log");
    const mockScript = writeMockAcpScript(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      streamFlushIntervalMs: 5,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-sr-1",
        payload: {
          type: "CreateProject",
          projectId: "proj-sr",
          repoId: "repo-sr",
          primaryThreadId: "th-sr-1",
          name: "StreamResetProj",
          rootPath: repoPath,
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-sr-1");

      // Create a second thread NOT in liveThreads
      client.send({
        t: "command",
        commandId: "cmd-sr-2",
        payload: {
          type: "CreateThread",
          projectId: "proj-sr",
          threadId: "th-sr-hidden",
          title: "Hidden Worker",
          role: "worker",
          preferredEngine: "claude",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-sr-2");

      // Send prompt on hidden thread while only th-sr-1 is in liveThreads
      client.send({
        t: "command",
        commandId: "cmd-sr-3",
        payload: {
          type: "SendPrompt",
          projectId: "proj-sr",
          threadId: "th-sr-hidden",
          turnId: "turn-sr-1",
          userMessageId: "msg-sr-u1",
          text: "SCENARIO:PERM_CANCEL",
        },
      });

      // Wait for pending permission (meaning text has already streamed into live buffer)
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some((op) => op.op === "permission.upserted" && op.permission.status === "pending"),
      );
      await new Promise((r) => setTimeout(r, 30));

      // Verify NO stream frames were sent for the hidden thread
      const hiddenStreamsBefore = client.frames.filter((f) => f.t === "stream");
      expect(hiddenStreamsBefore).toHaveLength(0);

      // Now switch liveThreads to include th-sr-hidden (same epoch + latest seq) -> must receive stream.reset!
      const latestSeq = server.mainDb.readLatestSeq("proj-sr");
      client.send({
        t: "subscribe",
        projectId: "proj-sr",
        epoch: server.epoch,
        lastSeq: latestSeq,
        liveThreads: ["th-sr-hidden"],
      });

      const resetFrame = await client.waitFor((f) => f.t === "stream.reset");
      expect(resetFrame.t === "stream.reset" && resetFrame.text).toBe("Before cancel...");
    } finally {
      await client.close();
    }
  });
});
