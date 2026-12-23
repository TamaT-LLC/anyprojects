import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizeElicitationResolution,
  CHAT_SCOPE,
  type ClientFrame,
  REDACTED_SECRET_PLACEHOLDER,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type ServerFrame,
} from "@anyprojects/contracts";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { JournalDb } from "../src/db/journal-db.js";
import { MainDb } from "../src/db/main-db.js";
import { MAIN_DB_SCHEMA_SQL } from "../src/db/schema.js";
import { runStartupRecovery } from "../src/orchestrator/recovery.js";
import {
  createEmptyOrchestratorState,
  decide,
  OrchestratorError,
} from "../src/orchestrator/state-machine.js";
import { CommandQueue, normalizeClientCommand } from "../src/runtime/command-queue.js";
import { type AnyProjectsServerHandle, startAnyProjectsServer } from "../src/server.js";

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

function writeElicitationMockAcpScript(dir: string, logPath: string): string {
  const scriptPath = join(dir, "mock-elicit-acp-agent.mjs");
  const script = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const LOG_PATH = ${JSON.stringify(logPath)};
const log = (entry) => appendFileSync(LOG_PATH, JSON.stringify(entry) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextServerReqId = 500;
const pendingClientReplies = new Map();
let activePromptRpcId = null;

function sendUpdate(sessionId, update) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function requestElicitation(id, params) {
  send({
    jsonrpc: "2.0",
    id,
    method: "elicitation/create",
    params,
  });
  return new Promise((resolve) => {
    pendingClientReplies.set(id, resolve);
  });
}

function requestPermission(id, sessionId, toolName, extraToolCall = {}) {
  send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: {
        toolCallId: "tc-" + id,
        title: "Run " + toolName,
        name: toolName,
        kind: "execute",
        rawInput: { cmd: "echo ok" },
        ...extraToolCall,
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      ],
    },
  });
  return new Promise((resolve) => {
    pendingClientReplies.set(id, resolve);
  });
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingClientReplies.get(msg.id);
    log({ event: "rpc_reply", id: msg.id, result: msg.result ?? null, error: msg.error ?? null });
    if (resolver) {
      pendingClientReplies.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  if (msg.method === "initialize") {
    log({ event: "initialize", clientCapabilities: msg.params?.clientCapabilities ?? null });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-elicit-acp", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "mock-elicit-sess-1" },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    log({ event: "session_cancel" });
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

    if (promptText.includes("SCENARIO:ASK_WITH_SECRET")) {
      sendUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-ask-1",
        title: "AskUserQuestion",
        kind: "other",
        status: "in_progress",
      });
      const reqId = nextServerReqId++;
      const reply = await requestElicitation(reqId, {
        sessionId,
        toolCallId: "tc-ask-1",
        mode: "form",
        message: "Choose deployment target and provide deploy token",
        requestedSchema: {
          type: "object",
          properties: {
            question_0: {
              type: "string",
              title: "Target environment",
              oneOf: [
                {
                  const: "staging",
                  title: "Staging",
                  _meta: { "_claude/askUserQuestionOption": { preview: "env: staging" } },
                },
                { const: "prod", title: "Production" },
              ],
            },
            question_0_custom: {
              type: "string",
              title: "Other environment",
            },
            api_token: {
              type: "string",
              title: "Deploy Token",
            },
          },
          required: ["api_token"],
        },
        _meta: {
          codex: {
            delivery: "sync",
            fields: {
              api_token: { isSecret: true },
            },
          },
        },
      });
      const action = reply.result?.action ?? "error";
      const target =
        reply.result?.content?.question_0_custom ||
        reply.result?.content?.question_0 ||
        "none";
      const hasRawToken = reply.result?.content?.api_token === "sk-super-secret-token-999";
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "Action=" + action + " Target=" + target + " SecretOk=" + hasRawToken,
        },
      });
      if (activePromptRpcId === msg.id) {
        activePromptRpcId = null;
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
      return;
    }

    if (promptText.includes("SCENARIO:ENUM_ONLY") || promptText.includes("[coordinator_inbox")) {
      const reqId = nextServerReqId++;
      const reply = await requestElicitation(reqId, {
        sessionId,
        mode: "form",
        message: "Pick strategy",
        requestedSchema: {
          type: "object",
          properties: {
            strategy: {
              type: "string",
              title: "Strategy",
              enum: ["fast", "safe"],
            },
          },
          required: ["strategy"],
        },
      });
      const summary = reply.error
        ? "ERR:" + reply.error.code
        : "ACT:" + (reply.result?.action ?? "none") + ":" + (reply.result?.content?.strategy ?? "");
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: summary },
      });
      if (activePromptRpcId === msg.id) {
        activePromptRpcId = null;
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
      return;
    }

    if (promptText.includes("SCENARIO:ASYNC_SETTLE")) {
      const reqId = nextServerReqId++;
      void requestElicitation(reqId, {
        sessionId,
        mode: "form",
        message: "Optional async feedback",
        requestedSchema: {
          type: "object",
          properties: {
            choice: { type: "string", enum: ["a", "b"] },
          },
        },
        _meta: { codex: { delivery: "async" } },
      });
      await new Promise((r) => setTimeout(r, 80));
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Async prompt done" },
      });
      if (activePromptRpcId === msg.id) {
        activePromptRpcId = null;
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
      return;
    }

    if (promptText.includes("SCENARIO:AGENT_CANCEL_BOTH")) {
      const permId = nextServerReqId++;
      const elicitId = nextServerReqId++;
      void requestPermission(permId, sessionId, "ls");
      void requestElicitation(elicitId, {
        sessionId,
        mode: "form",
        message: "Will be cancelled by agent",
        requestedSchema: {
          type: "object",
          properties: {
            choice: { type: "string", enum: ["x", "y"] },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 120));
      send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: permId } });
      send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: elicitId } });
      await new Promise((r) => setTimeout(r, 80));
      if (activePromptRpcId === msg.id) {
        activePromptRpcId = null;
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
      return;
    }

    if (promptText.includes("SCENARIO:WAIT_PERMISSION")) {
      const permId = nextServerReqId++;
      const reply = await requestPermission(permId, sessionId, "mcp__github__create_issue", {
        kind: "other",
        rawInput: { server: "github", title: "issue" },
      });
      const outcome = reply.result?.outcome?.outcome ?? "none";
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "PERM:" + outcome },
      });
      if (activePromptRpcId === msg.id) {
        activePromptRpcId = null;
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
      return;
    }

    if (promptText.includes("SCENARIO:HANG_ELICIT")) {
      const reqId = nextServerReqId++;
      await requestElicitation(reqId, {
        sessionId,
        mode: "form",
        message: "Waiting before crash",
        requestedSchema: {
          type: "object",
          properties: {
            choice: { type: "string", enum: ["yes", "no"] },
          },
        },
      });
      return;
    }

    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "OK" },
    });
    activePromptRpcId = null;
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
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

  static async connect(
    url: string,
    headers?: Readonly<Record<string, string>>,
  ): Promise<TestWsClient> {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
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
              `Timed out waiting for WS frame (${this.frames.length} frames: ${JSON.stringify(this.frames.slice(-5))})`,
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

describe("ACP Form Elicitation Phase 2 Server & Persistence E2E", () => {
  it.each(["auto_worktree", "auto_trusted"] as const)(
    "%s はローカルコマンドを許可しても、同時に届いたフォームには自動応答しない",
    async (permissionMode) => {
      const dir = makeTempDir("anyprojects-elicit-mode-");
      const logPath = join(dir, "acp.log");
      const mock = writeElicitationMockAcpScript(dir, logPath);
      const server = await startAnyProjectsServer({
        dataDir: join(dir, "data"),
        port: 0,
        scanThreadMarkersOnStartup: false,
        engineSpecs: { claude: { engine: "claude", command: process.execPath, args: [mock] } },
      });
      activeServers.push(server);
      const queue = server.commandQueue;
      const chat = { projectId: CHAT_SCOPE, threadId: "chat" };
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "StartChat",
          ...chat,
          turnId: "first",
          userMessageId: "u1",
          engine: "claude",
          text: "hello",
        },
      });
      await expect.poll(() => queue.getState().turns.first?.status).toBe("completed");
      await queue.enqueue({
        source: "runtime",
        command: { type: "UpdateThreadPermissionMode", ...chat, permissionMode },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "SendPrompt",
          ...chat,
          turnId: "second",
          userMessageId: "u2",
          text: "SCENARIO:AGENT_CANCEL_BOTH",
        },
      });
      await expect.poll(() => queue.getState().turns.second?.status).toBe("completed");
      expect(readFileSync(logPath, "utf8")).toContain("allow_once");
      expect(Object.values(queue.getState().permissions)).toHaveLength(0);
      expect(Object.values(queue.getState().elicitations)).toEqual([
        expect.objectContaining({ turnId: "second", status: "cancelled" }),
      ]);
    },
  );

  it("v11 から v16 へ移行し、権限設定と未所属 Chat の質問用 decisions 制約・elicitations を追加する", () => {
    const dir = makeTempDir("anyprojects-v11-upgrade-");
    const dbPath = join(dir, "main.db");

    // Simulate a legacy v11 database with the old decisions CHECK constraint and without elicitations
    const legacySql = MAIN_DB_SCHEMA_SQL.replace(
      "kind IN ('permission', 'question')",
      "kind = 'permission'",
    ).replace(/CREATE TABLE IF NOT EXISTS elicitations[\s\S]*?\);/, "");
    const rawDb = new Database(dbPath);
    rawDb.exec(legacySql);
    rawDb.exec("ALTER TABLE projects DROP COLUMN permission_mode");
    rawDb.exec("ALTER TABLE threads DROP COLUMN permission_mode");
    rawDb.pragma("user_version = 11");
    rawDb.close();

    const upgraded = new MainDb(dbPath);
    const sink = new EventSink(upgraded);
    try {
      const version = Number(upgraded.writer.pragma("user_version", { simple: true }));
      expect(version).toBe(16);

      // Start an unaffiliated @chats thread & turn and commit RequestElicitation (NULL project_id decision of kind='question')
      let state = createEmptyOrchestratorState();
      const startRes = decide(
        state,
        {
          type: "StartChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-v12",
          turnId: "turn-v12",
          userMessageId: "msg-v12",
          engine: "claude",
          text: "Hello",
        },
        { now: 1_000, commandId: "cmd-1", nextId: () => `id-${Math.random()}` },
      );
      sink.commit({
        commandId: "cmd-1",
        commandType: "StartChat",
        projectId: CHAT_SCOPE,
        events: startRes.events,
        outboxEffects: startRes.outboxEffects,
        now: 1_000,
      });
      state = startRes.nextState;

      let seqCounter = 1;
      const elicitRes = decide(
        state,
        {
          type: "RequestElicitation",
          projectId: CHAT_SCOPE,
          threadId: "chat-v12",
          turnId: "turn-v12",
          elicitationId: "elicit-v12",
          engineGeneration: 1,
          acpRequestId: "acp-1",
          sourceKind: "ask_user_question",
          delivery: "sync",
          trustLevel: "trusted",
          message: "Which framework?",
          requestedSchema: {
            type: "object",
            properties: {
              fw: { type: "string", enum: ["solid", "react"] },
            },
          },
          hasSecretField: false,
          hasFreeformField: false,
        },
        { now: 1_100, commandId: "cmd-2", nextId: () => `ev-${seqCounter++}` },
      );
      sink.commit({
        commandId: "cmd-2",
        commandType: "RequestElicitation",
        projectId: CHAT_SCOPE,
        events: elicitRes.events,
        outboxEffects: elicitRes.outboxEffects,
        now: 1_100,
      });

      const snap = upgraded.readWorkspaceSnapshot(CHAT_SCOPE).state;
      expect(snap.elicitations?.["elicit-v12"]?.status).toBe("pending");
      expect(snap.decisions?.["decision:elicit:elicit-v12"]?.kind).toBe("question");
      expect(snap.decisions?.["decision:elicit:elicit-v12"]?.projectId).toBeNull();
      expect(snap.threadSummaries?.["chat-v12"]?.pendingElicitationCount).toBe(1);
      expect(snap.threads["chat-v12"]?.permissionMode).toBeNull();
    } finally {
      upgraded.close();
    }
  });

  it("handles full WS AskUserQuestion + secret redaction round-trip, pauses Coordinator budget timer, blocks MoveChat & concurrent user prompt, and supports commandId idempotent replay", async () => {
    const dir = makeTempDir("anyprojects-elicit-e2e-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp.log");
    const mockScript = writeElicitationMockAcpScript(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      coordinatorTurnBudgetMs: 180,
      scanThreadMarkersOnStartup: false,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      // 1. Direct normalizeClientCommand guard must forbid ResolveElicitation
      expect(() =>
        normalizeClientCommand(
          {
            type: "ResolveElicitation",
            projectId: CHAT_SCOPE,
            elicitationId: "e-1",
            action: "decline",
          },
          createEmptyOrchestratorState(),
          () => "id-x",
        ),
      ).toThrow(/Direct ResolveElicitation enqueue is forbidden/);

      // 2. Create project with Coordinator thread and test paused budget timer + secret redaction
      client.send({
        t: "subscribe",
        projectId: "",
        lastSeq: 0,
        liveThreads: ["coord-1", "chat-1"],
      });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-create-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "ElicitProj",
          rootPath: repoPath,
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "claude",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-create-proj");

      client.send({
        t: "command",
        commandId: "cmd-coord-ask",
        payload: {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "coord-1",
          turnId: "turn-coord-1",
          userMessageId: "u-coord-1",
          text: "SCENARIO:ASK_WITH_SECRET",
        },
      });

      const elicitDelta = await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) => op.op === "elicitation.upserted" && op.elicitation.status === "pending",
          ),
      );
      expect(elicitDelta.t).toBe("delta");
      const elicitOp =
        elicitDelta.t === "delta"
          ? elicitDelta.ops.find((op) => op.op === "elicitation.upserted")
          : undefined;
      const elicitationId =
        elicitOp && elicitOp.op === "elicitation.upserted" ? elicitOp.elicitation.id : "";
      expect(elicitationId).not.toBe("");

      // Wait longer than coordinatorTurnBudgetMs (180ms) while sync elicitation is pending:
      // PausableBudgetTimer must keep wall_clock_exceeded paused!
      await new Promise((r) => setTimeout(r, 260));
      expect(server.commandQueue.getState().violations["proj-1"] ?? []).toHaveLength(0);

      // Sending another user prompt to Coordinator while sync elicitation is pending must fail with THREAD_BUSY
      client.send({
        t: "command",
        commandId: "cmd-coord-busy",
        payload: {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "coord-1",
          userMessageId: "u-busy",
          text: "Should not queue",
        },
      });
      const busyErr = await client.waitFor(
        (f) => f.t === "command.error" && f.commandId === "cmd-coord-busy",
      );
      if (busyErr.t === "command.error") {
        expect(busyErr.code).toBe("THREAD_BUSY");
      }

      // Malformed action JSON must fail with INVALID_COMMAND
      client.send({
        t: "command",
        commandId: "cmd-bad-action",
        payload: {
          type: "ResolveElicitation",
          projectId: "proj-1",
          elicitationId,
          action: "bogus" as "accept",
        },
      });
      const badActionErr = await client.waitFor(
        (f) => f.t === "command.error" && f.commandId === "cmd-bad-action",
      );
      if (badActionErr.t === "command.error") {
        expect(badActionErr.code).toBe("INVALID_COMMAND");
      }

      // Direct ResolveDecision("open_thread") must fail closed with ELICITATION_FORM_REQUIRED
      client.send({
        t: "command",
        commandId: "cmd-dec-open",
        payload: {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: `decision:elicit:${elicitationId}`,
          optionId: "open_thread",
        },
      });
      const openErr = await client.waitFor(
        (f) => f.t === "command.error" && f.commandId === "cmd-dec-open",
      );
      if (openErr.t === "command.error") {
        expect(openErr.message).toContain("ELICITATION_FORM_REQUIRED");
      }

      // Submit valid answer including raw secret
      const rawSecret = "sk-super-secret-token-999";
      client.send({
        t: "command",
        commandId: "cmd-resolve-1",
        payload: {
          type: "ResolveElicitation",
          projectId: "proj-1",
          elicitationId,
          action: "accept",
          content: {
            question_0_custom: "eu-west-1",
            api_token: rawSecret,
          },
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-resolve-1");

      // Idempotent replay with same commandId & target succeeds; conflicting target with same commandId fails
      client.send({
        t: "command",
        commandId: "cmd-resolve-1",
        payload: {
          type: "ResolveElicitation",
          projectId: "proj-1",
          elicitationId,
          action: "accept",
          content: {
            question_0_custom: "eu-west-1",
            api_token: rawSecret,
          },
        },
      });
      await client.waitFor(
        (_f, all) =>
          all.filter((x) => x.t === "command.ack" && x.commandId === "cmd-resolve-1").length === 2,
      );

      client.send({
        t: "command",
        commandId: "cmd-resolve-1",
        payload: {
          type: "ResolveElicitation",
          projectId: "proj-1",
          elicitationId,
          action: "decline",
        },
      });
      const conflictReplay = await client.waitFor(
        (f) => f.t === "command.error" && f.commandId === "cmd-resolve-1",
      );
      if (conflictReplay.t === "command.error") {
        expect(conflictReplay.code).toBe("INVALID_STATE");
      }

      // Wait for turn completion and delivery confirmation
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.id === "turn-coord-1" &&
              op.turn.status === "completed",
          ),
      );
      await expect
        .poll(() => server.commandQueue.getState().elicitations[elicitationId]?.deliveryStatus)
        .toBe("delivered");

      const messages = server.mainDb.listMessagesForThread("coord-1");
      const assistantReply = messages.find((m) => m.role === "assistant");
      expect(assistantReply?.text).toContain("Action=accept Target=eu-west-1 SecretOk=true");

      // Zero-persistence check: rawSecret MUST NOT appear anywhere in event_log, elicitations table, or WS frames
      const serializedFrames = JSON.stringify(client.frames);
      expect(serializedFrames).not.toContain(rawSecret);
      expect(serializedFrames).toContain(REDACTED_SECRET_PLACEHOLDER);

      const eventRows = server.mainDb.reader
        .prepare("SELECT payload_json FROM event_log")
        .all() as Array<{ payload_json: string }>;
      for (const row of eventRows) {
        expect(row.payload_json).not.toContain(rawSecret);
      }
      const elicitRow = server.mainDb.reader
        .prepare("SELECT response_content_json FROM elicitations WHERE id = ?")
        .get(elicitationId) as { response_content_json: string | null } | undefined;
      expect(elicitRow?.response_content_json).not.toContain(rawSecret);
      expect(elicitRow?.response_content_json).toContain(REDACTED_SECRET_PLACEHOLDER);
    } finally {
      await client.close();
    }
  });

  it("enforces Alignment vs Delegation scope: rejects Coordinator background inbox elicitations with -32000 and disables elicitation capability on spawned workers", async () => {
    const dir = makeTempDir("anyprojects-elicit-scope-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "scope-acp.log");
    const mockScript = writeElicitationMockAcpScript(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({
        t: "subscribe",
        projectId: "",
        lastSeq: 0,
        liveThreads: ["coord-s", "worker-spawned"],
      });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "c-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-s",
          repoId: "repo-s",
          primaryThreadId: "coord-s",
          name: "ScopeProj",
          rootPath: repoPath,
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "claude",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-proj");

      // 1. Spawned autonomous worker must NOT receive elicitation.form capability (receives -32601 on rogue elicitation/create)
      client.send({
        t: "command",
        commandId: "c-worker",
        payload: {
          type: "CreateThread",
          projectId: "proj-s",
          threadId: "worker-spawned",
          role: "worker",
          origin: "spawned",
          title: "Autonomous Worker",
          preferredEngine: "claude",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-worker");

      client.send({
        t: "command",
        commandId: "c-worker-prompt",
        payload: {
          type: "SendPrompt",
          projectId: "proj-s",
          threadId: "worker-spawned",
          turnId: "turn-w-1",
          userMessageId: "u-w-1",
          text: "SCENARIO:ENUM_ONLY",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.id === "turn-w-1" &&
              op.turn.status === "completed",
          ),
      );
      const workerMsgs = server.mainDb.listMessagesForThread("worker-spawned");
      expect(workerMsgs.find((m) => m.role === "assistant")?.text).toContain("ERR:-32601");

      // 2. Coordinator background inbox turn must reject elicitation/create with -32000 and finish without stalling
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "EnqueueInboxItem",
          projectId: "proj-s",
          itemId: "inbox-1",
          threadId: "coord-s",
          kind: "worker_finished",
          refId: "worker-spawned",
          refRev: 1,
          wakes: true,
          summary: "Worker completed SCENARIO:ENUM_ONLY",
        },
      });
      await server.inboxScheduler.flushInboxNow("proj-s", "coord-s");

      await expect
        .poll(
          () => {
            const msgs = server.mainDb.listMessagesForThread("coord-s");
            return msgs.find((m) => m.role === "assistant")?.text ?? "";
          },
          { timeout: 10_000 },
        )
        .toContain("ERR:-32000");
      expect(Object.keys(server.commandQueue.getState().elicitations)).toHaveLength(0);
    } finally {
      await client.close();
    }
  });

  it("enforces untrusted defense (INV-ELC-003), remote supervisor authorization, Decision decline delegation, async prompt-settle close, and $/cancel_request exclusivity", async () => {
    const dir = makeTempDir("anyprojects-elicit-sec-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "sec-acp.log");
    const mockScript = writeElicitationMockAcpScript(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server);

    const localClient = await TestWsClient.connect(server.wsUrl);
    try {
      localClient.send({
        t: "subscribe",
        projectId: CHAT_SCOPE,
        lastSeq: 0,
        liveThreads: ["chat-sec"],
      });
      await localClient.waitFor((f) => f.t === "snapshot");

      // Issue a remote supervisor device token
      localClient.send({
        t: "command",
        commandId: "cmd-issue-sup",
        payload: {
          type: "IssueDeviceToken",
          deviceName: "Mobile Supervisor",
          scope: "supervisor",
        },
      });
      const tokenFrame = await localClient.waitFor(
        (f) => f.t === "device.tokenIssued" && f.commandId === "cmd-issue-sup",
      );
      const rawToken = tokenFrame.t === "device.tokenIssued" ? tokenFrame.issued.token : "";
      expect(rawToken).not.toBe("");

      // Connect as remote supervisor by supplying X-Forwarded-For / non-local or Authorization header:
      // Note: loopback with Authorization Bearer + X-AnyProjects-Force-Remote or DevicePairing check:
      // Let's also verify Mobile Decision summary card fail-closed interactive review calculation!
      localClient.send({
        t: "command",
        commandId: "cmd-chat-start",
        payload: {
          type: "StartChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-sec",
          turnId: "turn-chat-1",
          userMessageId: "u-chat-1",
          engine: "claude",
          text: "SCENARIO:ENUM_ONLY",
        },
      });

      const pendingFrame = await localClient.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) => op.op === "elicitation.upserted" && op.elicitation.status === "pending",
          ),
      );
      const pendingOp =
        pendingFrame.t === "delta"
          ? pendingFrame.ops.find((op) => op.op === "elicitation.upserted")
          : undefined;
      const enumElicit =
        pendingOp && pendingOp.op === "elicitation.upserted" ? pendingOp.elicitation : undefined;
      expect(enumElicit).toBeDefined();

      // Verify MoveChat is blocked while pending
      localClient.send({
        t: "command",
        commandId: "cmd-create-dest",
        payload: {
          type: "CreateProject",
          projectId: "proj-dest",
          primaryThreadId: "coord-dest",
          name: "DestProj",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "claude",
        },
      });
      await localClient.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-create-dest");

      localClient.send({
        t: "command",
        commandId: "cmd-move-busy",
        payload: {
          type: "MoveChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-sec",
          destination: { kind: "project", projectId: "proj-dest" },
        },
      });
      const moveErr = await localClient.waitFor(
        (f) => f.t === "command.error" && f.commandId === "cmd-move-busy",
      );
      if (moveErr.t === "command.error") {
        expect(moveErr.code).toBe("THREAD_BUSY");
      }

      // Verify supervisor authorization allows pure enum accept on trusted elicitation
      const dec = server.commandQueue.getState().decisions[`decision:elicit:${enumElicit?.id}`];
      expect(dec).toBeDefined();
      if (dec && enumElicit) {
        expect(
          authorizeElicitationResolution({
            scope: "supervisor",
            trustLevel: enumElicit.trustLevel,
            hasSecretField: enumElicit.hasSecretField,
            sourceKind: enumElicit.sourceKind,
            action: "accept",
            containsFreeformInput: false,
          }).allowed,
        ).toBe(true);
      }

      // Resolve via ResolveDecision(optionId: "decline") -> delegates to ResolveElicitation(action: "decline")!
      localClient.send({
        t: "command",
        commandId: "cmd-dec-decline",
        payload: {
          type: "ResolveDecision",
          projectId: CHAT_SCOPE,
          decisionId: `decision:elicit:${enumElicit?.id}`,
          optionId: "decline",
        },
      });
      await localClient.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-dec-decline");
      await expect
        .poll(() => server.commandQueue.getState().turns["turn-chat-1"]?.status)
        .toBe("completed");
      expect(server.commandQueue.getState().elicitations[enumElicit?.id ?? ""]?.status).toBe(
        "declined",
      );

      // Verify supervisor rejection on freeform/secret via SessionManager.resolveElicitationFromClient
      localClient.send({
        t: "command",
        commandId: "cmd-chat-secret",
        payload: {
          type: "SendPrompt",
          projectId: CHAT_SCOPE,
          threadId: "chat-sec",
          turnId: "turn-chat-2",
          userMessageId: "u-chat-2",
          text: "SCENARIO:ASK_WITH_SECRET",
        },
      });
      await expect
        .poll(
          () =>
            Object.values(server.commandQueue.getState().elicitations).find(
              (e) => e.turnId === "turn-chat-2" && e.status === "pending",
            )?.id ?? "",
        )
        .not.toBe("");
      const secretElicit = Object.values(server.commandQueue.getState().elicitations).find(
        (e) => e.turnId === "turn-chat-2" && e.status === "pending",
      );
      if (!secretElicit) {
        throw new Error("Expected pending secret elicitation");
      }
      await expect(
        server.sessionManager.resolveElicitationFromClient(
          "cmd-sup-forbidden",
          {
            type: "ResolveElicitation",
            projectId: CHAT_SCOPE,
            elicitationId: secretElicit.id,
            action: "decline",
          },
          { mode: "remote", deviceId: "dev-sup", deviceName: "Sup", scope: "supervisor" },
        ),
      ).rejects.toMatchObject({ code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE });

      // Cancel turn-chat-2 and verify pending elicitation transitions to cancelled
      localClient.send({
        t: "command",
        commandId: "cmd-cancel-2",
        payload: {
          type: "CancelTurn",
          projectId: CHAT_SCOPE,
          threadId: "chat-sec",
          turnId: "turn-chat-2",
        },
      });
      await localClient.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-cancel-2");
      expect(server.commandQueue.getState().elicitations[secretElicit.id]?.status).toBe(
        "cancelled",
      );

      // Verify async elicitation is closed synchronously on session/prompt settle
      localClient.send({
        t: "command",
        commandId: "cmd-chat-async",
        payload: {
          type: "SendPrompt",
          projectId: CHAT_SCOPE,
          threadId: "chat-sec",
          turnId: "turn-chat-3",
          userMessageId: "u-chat-3",
          text: "SCENARIO:ASYNC_SETTLE",
        },
      });
      await expect
        .poll(() => server.commandQueue.getState().turns["turn-chat-3"]?.status)
        .toBe("completed");
      const asyncElicit = Object.values(server.commandQueue.getState().elicitations).find(
        (e) => e.turnId === "turn-chat-3",
      );
      expect(asyncElicit?.status).toBe("cancelled");

      // Verify $/cancel_request cancels both permission and elicitation
      localClient.send({
        t: "command",
        commandId: "cmd-chat-agent-cancel",
        payload: {
          type: "SendPrompt",
          projectId: CHAT_SCOPE,
          threadId: "chat-sec",
          turnId: "turn-chat-4",
          userMessageId: "u-chat-4",
          text: "SCENARIO:AGENT_CANCEL_BOTH",
        },
      });
      await expect
        .poll(() => server.commandQueue.getState().turns["turn-chat-4"]?.status)
        .toBe("completed");
      const cancelledPerm = Object.values(server.commandQueue.getState().permissions).find(
        (p) => p.turnId === "turn-chat-4",
      );
      const cancelledElicit = Object.values(server.commandQueue.getState().elicitations).find(
        (e) => e.turnId === "turn-chat-4",
      );
      expect(cancelledPerm?.status).toBe("cancelled");
      expect(cancelledElicit?.status).toBe("cancelled");

      // Verify sticky untrusted thread rejects freeform/secret elicitation with -32000
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "SendPrompt",
          projectId: CHAT_SCOPE,
          threadId: "chat-sec",
          turnId: "turn-chat-untrusted",
          userMessageId: "u-chat-untrusted",
          text: "SCENARIO:ASK_WITH_SECRET",
          trustLevel: "untrusted",
        },
      });
      await expect
        .poll(() => server.commandQueue.getState().turns["turn-chat-untrusted"]?.status)
        .toBe("completed");
      expect(
        Object.values(server.commandQueue.getState().elicitations).filter(
          (e) => e.turnId === "turn-chat-untrusted",
        ),
      ).toHaveLength(0);
      const logLines = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { event: string; error?: { code: number } | null });
      expect(logLines.some((l) => l.event === "rpc_reply" && l.error?.code === -32000)).toBe(true);
    } finally {
      await localClient.close();
      void repoPath;
    }
  });

  it("distinguishes live runtime InterruptTurn (cancelled) from Crash Recovery Step 5 (expired + unconfirmed deliveryStatus)", async () => {
    const dir = makeTempDir("anyprojects-elicit-recovery-");
    const dbPath = join(dir, "main.db");
    const journalPath = join(dir, "journal.db");

    const mainDb = new MainDb(dbPath);
    const journalDb = new JournalDb(journalPath);
    const eventSink = new EventSink(mainDb);

    try {
      let idSeq = 1;
      const nextId = () => `rec-${idSeq++}`;
      let state = createEmptyOrchestratorState();

      // Turn 1: interrupted during live runtime (graceful_shutdown) -> pending elicitation becomes "cancelled"
      const s1 = decide(
        state,
        {
          type: "StartChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-r1",
          turnId: "turn-live",
          userMessageId: "m-live",
          engine: "claude",
          text: "hi",
        },
        { now: 1_000, commandId: "c1", nextId },
      );
      eventSink.commit({
        commandId: "c1",
        commandType: "StartChat",
        projectId: CHAT_SCOPE,
        events: s1.events,
        outboxEffects: s1.outboxEffects,
        now: 1_000,
      });
      state = s1.nextState;

      const e1 = decide(
        state,
        {
          type: "RequestElicitation",
          projectId: CHAT_SCOPE,
          threadId: "chat-r1",
          turnId: "turn-live",
          elicitationId: "el-live",
          engineGeneration: 1,
          acpRequestId: "r-1",
          sourceKind: "ask_user_question",
          delivery: "sync",
          trustLevel: "trusted",
          message: "Live question",
          requestedSchema: {
            type: "object",
            properties: { q: { type: "string", enum: ["a", "b"] } },
          },
          hasSecretField: false,
          hasFreeformField: false,
        },
        { now: 1_050, commandId: "c2", nextId },
      );
      eventSink.commit({
        commandId: "c2",
        commandType: "RequestElicitation",
        projectId: CHAT_SCOPE,
        events: e1.events,
        outboxEffects: e1.outboxEffects,
        now: 1_050,
      });
      state = e1.nextState;

      const liveInt = decide(
        state,
        {
          type: "InterruptTurn",
          projectId: CHAT_SCOPE,
          threadId: "chat-r1",
          turnId: "turn-live",
          reason: "graceful_shutdown",
        },
        { now: 1_100, commandId: "c3", nextId },
      );
      eventSink.commit({
        commandId: "c3",
        commandType: "InterruptTurn",
        projectId: CHAT_SCOPE,
        events: liveInt.events,
        outboxEffects: liveInt.outboxEffects,
        now: 1_100,
      });
      state = liveInt.nextState;
      expect(state.elicitations["el-live"]?.status).toBe("cancelled");
      expect(state.decisions["decision:elicit:el-live"]?.status).toBe("expired");

      // Turn 2: simulated abrupt crash with 1 pending elicitation + 1 resolved-but-unconfirmed elicitation
      const s2 = decide(
        state,
        {
          type: "SendPrompt",
          projectId: CHAT_SCOPE,
          threadId: "chat-r1",
          turnId: "turn-crash",
          userMessageId: "m-crash",
          text: "crash test",
        },
        { now: 2_000, commandId: "c4", nextId },
      );
      eventSink.commit({
        commandId: "c4",
        commandType: "SendPrompt",
        projectId: CHAT_SCOPE,
        events: s2.events,
        outboxEffects: s2.outboxEffects,
        now: 2_000,
      });
      state = s2.nextState;

      for (const elId of ["el-pending-crash", "el-unconfirmed-crash"]) {
        const req = decide(
          state,
          {
            type: "RequestElicitation",
            projectId: CHAT_SCOPE,
            threadId: "chat-r1",
            turnId: "turn-crash",
            elicitationId: elId,
            engineGeneration: 1,
            acpRequestId: `acp-${elId}`,
            sourceKind: "ask_user_question",
            delivery: "sync",
            trustLevel: "trusted",
            message: elId,
            requestedSchema: {
              type: "object",
              properties: { q: { type: "string", enum: ["a", "b"] } },
            },
            hasSecretField: false,
            hasFreeformField: false,
          },
          { now: 2_100, commandId: `c-${elId}`, nextId },
        );
        eventSink.commit({
          commandId: `c-${elId}`,
          commandType: "RequestElicitation",
          projectId: CHAT_SCOPE,
          events: req.events,
          outboxEffects: req.outboxEffects,
          now: 2_100,
        });
        state = req.nextState;
      }

      const commitUnconfirmed = decide(
        state,
        {
          type: "CommitElicitationResolution",
          projectId: CHAT_SCOPE,
          elicitationId: "el-unconfirmed-crash",
          action: "accept",
          redactedContent: { q: "a" },
        },
        { now: 2_200, commandId: "c-res-unconf", nextId },
      );
      eventSink.commit({
        commandId: "c-res-unconf",
        commandType: "CommitElicitationResolution",
        projectId: CHAT_SCOPE,
        events: commitUnconfirmed.events,
        outboxEffects: commitUnconfirmed.outboxEffects,
        now: 2_200,
      });

      const report = await runStartupRecovery({
        mainDb,
        journalDb,
        eventSink,
        acquireServerLock: () => ({ acquired: true }),
        now: () => 3_000,
        nextId,
      });

      expect(report.interruptedTurnIds).toEqual(["turn-crash"]);
      expect(report.expiredElicitationIds).toEqual(["el-pending-crash"]);
      expect(report.unconfirmedElicitationIds).toEqual(["el-unconfirmed-crash"]);

      const recovered = mainDb.readOrchestratorState();
      expect(recovered.elicitations["el-pending-crash"]?.status).toBe("expired");
      expect(recovered.elicitations["el-unconfirmed-crash"]?.status).toBe("accepted");
      expect(recovered.elicitations["el-unconfirmed-crash"]?.deliveryStatus).toBe("unconfirmed");
    } finally {
      journalDb.close();
      mainDb.close();
    }

    expect(OrchestratorError).toBeDefined();
  });

  it("pauses Coordinator budget timer while Permission is pending and invokes beforeCommitValidator in enqueueClientCommand", async () => {
    // 1. Direct CommandQueue check: enqueueClientCommand MUST invoke beforeCommitValidator (and roll back if validator throws)
    const unitDir = makeTempDir("anyprojects-cq-validator-");
    const unitDb = new MainDb(join(unitDir, "main.db"));
    const unitSink = new EventSink(unitDb);
    try {
      let idCounter = 1;
      const cq = new CommandQueue({
        mainDb: unitDb,
        eventSink: unitSink,
        now: () => 1_000,
        nextId: () => `u-${idCounter++}`,
      });
      await cq.enqueue({
        commandId: "seed-chat",
        source: "runtime",
        command: {
          type: "StartChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-u1",
          turnId: "turn-u1",
          userMessageId: "m-u1",
          engine: "claude",
          text: "hello",
        },
      });
      await cq.enqueue({
        commandId: "seed-perm",
        source: "runtime",
        command: {
          type: "RequestPermission",
          projectId: CHAT_SCOPE,
          permissionId: "perm-u1",
          threadId: "chat-u1",
          turnId: "turn-u1",
          engineGeneration: 1,
          acpRequestId: "acp-perm-1",
          toolName: "bash",
          toolKind: "execute",
          inputSummary: "ls",
          trustLevel: "trusted",
        },
      });

      let validatorCalls = 0;
      cq.setBeforeCommitValidator((events) => {
        if (events.some((e) => e.eventType === "PermissionResolved")) {
          validatorCalls += 1;
          throw new OrchestratorError(
            "INVALID_STATE",
            "Permission perm-u1 was already cancelled on the ACP transport",
          );
        }
        return undefined;
      });

      await expect(
        cq.enqueueClientCommand("client-resolve-perm", {
          type: "ResolvePermission",
          projectId: CHAT_SCOPE,
          permissionId: "perm-u1",
          decision: "approved",
        }),
      ).rejects.toThrow(/already cancelled on the ACP transport/);
      expect(validatorCalls).toBe(1);
      expect(cq.getState().permissions["perm-u1"]?.status).toBe("pending");
      expect(unitDb.getCommandReceipt("client-resolve-perm")).toBeNull();
    } finally {
      unitDb.close();
    }

    // 2. Live Coordinator E2E check: pending Permission pauses coordinatorTurnBudgetMs without wall_clock_exceeded
    const dir = makeTempDir("anyprojects-perm-budget-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "perm-acp.log");
    const mockScript = writeElicitationMockAcpScript(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      coordinatorTurnBudgetMs: 180,
      scanThreadMarkersOnStartup: false,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({
        t: "subscribe",
        projectId: "",
        lastSeq: 0,
        liveThreads: ["coord-perm"],
      });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-perm-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-perm",
          repoId: "repo-perm",
          primaryThreadId: "coord-perm",
          name: "PermBudgetProj",
          rootPath: repoPath,
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "claude",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-perm-proj");

      await server.commandQueue.enqueue({
        commandId: "cmd-perm-turn",
        source: "runtime",
        command: {
          type: "SendPrompt",
          projectId: "proj-perm",
          threadId: "coord-perm",
          turnId: "turn-coord-perm",
          userMessageId: "u-coord-perm",
          text: "SCENARIO:WAIT_PERMISSION",
          trustLevel: "untrusted",
        },
      });

      const permDelta = await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some((op) => op.op === "permission.upserted" && op.permission.status === "pending"),
      );
      const permOp =
        permDelta.t === "delta"
          ? permDelta.ops.find((op) => op.op === "permission.upserted")
          : undefined;
      const permId = permOp && permOp.op === "permission.upserted" ? permOp.permission.id : "";
      expect(permId).not.toBe("");

      // Sleep > 180ms budget while Permission is pending -> no wall_clock_exceeded violation!
      await new Promise((r) => setTimeout(r, 260));
      expect(server.commandQueue.getState().violations["proj-perm"] ?? []).toHaveLength(0);

      client.send({
        t: "command",
        commandId: "cmd-approve-perm",
        payload: {
          type: "ResolvePermission",
          projectId: "proj-perm",
          permissionId: permId,
          decision: "approved",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-approve-perm");
      await expect
        .poll(() => server.commandQueue.getState().turns["turn-coord-perm"]?.status)
        .toBe("completed");
      expect(server.commandQueue.getState().violations["proj-perm"] ?? []).toHaveLength(0);
    } finally {
      await client.close();
    }
  });
});
