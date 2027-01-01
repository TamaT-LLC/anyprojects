import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AcpSessionClient,
  buildEngineSpawnSpec,
  type EngineSpawnOptions,
  EngineSpawnStagger,
} from "@anyprojects/acp-adapters";
import {
  CHAT_SCOPE,
  type ClientFrame,
  type EngineId,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { CommandRunner } from "../src/git/pr.js";
import { AdapterBinaryUpdater } from "../src/runtime/adapter-binary-updater.js";
import { AntigravityMcpProfileService } from "../src/runtime/antigravity-mcp-profile.js";
import { EngineBinaryResolver } from "../src/runtime/engine-binary-resolver.js";
import { RehydrationFiles } from "../src/runtime/rehydration-files.js";
import {
  DEFAULT_INTERACTIVE_IDLE_SESSION_TTL_MS,
  DEFAULT_MAX_IDLE_SESSIONS,
  DEFAULT_WORKER_IDLE_SESSION_TTL_MS,
  launchFailureNotice,
} from "../src/runtime/session-manager.js";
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
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Rehydration Test"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);
  writeFileSync(join(repoPath, "shared.txt"), "line 1\nline 2\nline 3\n", "utf8");
  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "initial commit"]);
  return repoPath;
}

/**
 * Multi-engine mock ACP v1 agent script supporting:
 * - Engine-specific capabilities (`antigravity` `systemPrompt.append`, `grok` `cancelRewind` + `_x.ai/settings/update`)
 * - Optional `session/load` failure (`--fail-load`)
 * - Runtime `session/set_config_option` / `session/set_model` logging
 * - File edit scenario (`SCENARIO:EDIT_FILE:<filename>:<content>`) inside the agent's cwd (worktree!)
 * - Cancel-on-permission scenario (`SCENARIO:CANCEL_REWIND`)
 */
function writeMultiEngineMockAcp(dir: string, logPath: string): string {
  const scriptPath = join(dir, "mock-multi-engine-acp.mjs");
  const script = `
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const LOG_PATH = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);
const engineArgIdx = args.indexOf("--engine");
const engine = engineArgIdx >= 0 ? args[engineArgIdx + 1] : "claude";
const failLoad = args.includes("--fail-load");
const modelIdx = args.indexOf("--model");
const spawnModel = modelIdx >= 0 ? args[modelIdx + 1] : null;
const effortIdx = args.indexOf("--effort");
const spawnEffort = effortIdx >= 0 ? args[effortIdx + 1] : null;

const log = (entry) => appendFileSync(LOG_PATH, JSON.stringify({ engine, pid: process.pid, cwd: process.cwd(), spawnModel, spawnEffort, ...entry }) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

if (engine === "grok") {
  // Emit pre-initialize vendor extension notification (verified real Grok CLI behavior)
  send({ jsonrpc: "2.0", method: "_x.ai/settings/update", params: { model: spawnModel ?? "grok-default" } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextServerReqId = 200;
const pendingReplies = new Map();
let activePromptRpcId = null;

function sendUpdate(sessionId, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function requestPermission(sessionId, toolName) {
  const id = nextServerReqId++;
  send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: "tc-" + id, title: "Run " + toolName, kind: "execute" },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    },
  });
  return new Promise((resolve) => pendingReplies.set(id, resolve));
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingReplies.get(msg.id);
    if (resolver) {
      pendingReplies.delete(msg.id);
      resolver(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    const caps = { loadSession: true };
    const topMeta = {};
    if (engine === "antigravity") {
      caps._meta = { antigravity: { systemPrompt: { append: true } } };
    } else if (engine === "claude") {
      caps.sessionCapabilities = { systemPrompt: { mode: { override: true } } };
    } else if (engine === "grok") {
      topMeta.cancelRewind = true;
    }
    log({ event: "initialize", scope: process.env.ANYPROJECTS_PROCESS_SCOPE });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-" + engine, version: "2.0.0" },
        agentCapabilities: caps,
        _meta: topMeta,
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = "sess-" + engine + "-" + process.pid;
    log({ event: "session_new", sessionId, meta: msg.params?._meta ?? null });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        configOptions: [
          { id: "model", category: "model", currentValue: spawnModel ?? (args.includes("--opus-alias") ? "opus" : "default"), options: [{ value: "claude-sonnet-4-5", name: "Sonnet (test)" }] },
          { id: "reasoning_effort", category: "thought_level", currentValue: spawnEffort ?? "medium", options: [{ value: "high", name: "High" }] },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    log({ event: "session_load", sessionId: msg.params?.sessionId, failLoad });
    if (args.includes("--auth-load")) {
      send({jsonrpc:"2.0",id:msg.id,error:{code:-32000,message:"Authentication required"}});
      return;
    }
    if (args.includes("--stderr-load")) {
      process.stderr.write("Authentication required\\n");
      setTimeout(() => send({jsonrpc:"2.0",id:msg.id,error:{code:-32603,message:"failed"}}),50);
      return;
    }
    if (failLoad) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32002, message: "Session expired or not found" },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: msg.params?.sessionId },
    });
    return;
  }

  if (msg.method === "session/set_config_option" || msg.method === "session/set_model") {
    log({ event: msg.method, params: msg.params });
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
        result: {
          stopReason: "cancelled",
          ...(engine === "grok" ? { _meta: { cancelRewind: true } } : {}),
        },
      });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const promptText = msg.params.prompt.map((b) => b.text ?? "").join("");
    activePromptRpcId = msg.id;
    log({ event: "session_prompt", sessionId, promptText, promptBlocks: msg.params.prompt });

    if (promptText.includes("SCENARIO:CANCEL_WAIT")) {
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Partial before cancel on " + engine },
      });
      await new Promise((r) => setTimeout(r, 25));
      await requestPermission(sessionId, "slow_op");
      return;
    }

    const editMatch = /SCENARIO:EDIT_FILE:([^:]+):(.+)/.exec(promptText);
    if (editMatch) {
      const fileName = editMatch[1].trim();
      const content = editMatch[2].trim().replace(/\\\\n/g, "\\n") + "\\n";
      writeFileSync(join(process.cwd(), fileName), content, "utf8");
    }

    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Reply from " + engine + (spawnModel ? " (" + spawnModel + ")" : "") },
    });
    activePromptRpcId = null;
 if(promptText.includes("SCENARIO:LATE_MODEL")){
 sendUpdate(sessionId,{sessionUpdate:"tool_call",toolCallId:"late-tool",title:"Read",kind:"read",status:"completed"});
 send({jsonrpc:"2.0",id:msg.id,result:{stopReason:"end_turn",_meta:{quota:{model_usage:[{model:args.includes("--opus-alias")?"claude-opus-5-6":"actual-late",input_tokens:10,output_tokens:5}]}}}});
 return;
 }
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
              `Timed out waiting for WS frame (last 5: ${JSON.stringify(this.frames.slice(-5))})`,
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

function readJsonlLog(logPath: string): Array<Record<string, unknown>> {
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function waitForTurnStatus(
  client: TestWsClient,
  turnId: string,
  expected: "completed" | "interrupted" | "failed",
): Promise<void> {
  await client.waitFor(
    (f) =>
      f.t === "delta" &&
      f.ops.some(
        (op) => op.op === "turn.upserted" && op.turn.id === turnId && op.turn.status === expected,
      ),
  );
}

afterEach(async () => {
  vi.unstubAllEnvs();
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

describe("ACP セッション回収", () => {
  async function setup(
    options: {
      mcpReadinessTimeoutMs?: number;
      workerIdleSessionTtlMs?: number;
      interactiveIdleSessionTtlMs?: number;
      maxIdleSessions?: number;
    },
    engine: EngineId = "claude",
  ) {
    const dir = makeTempDir("anyp-idle-");
    const log = join(dir, "mock.log");
    const script = writeMultiEngineMockAcp(dir, log);
    const server = await startAnyProjectsServer({
      ...options,
      dataDir: join(dir, "data"),
      port: 0,
      scanThreadMarkersOnStartup: false,
      enableWorkerFinishNudge: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        [engine]: { engine, command: process.execPath, args: [script, "--engine", engine] },
      },
    });
    activeServers.push(server);
    const projectId = "p";
    const queue = server.commandQueue;
    await queue.enqueueClientCommand("project", {
      type: "CreateProject",
      projectId,
      primaryThreadId: "coord",
      name: "Idle",
      defaultCoordinatorEngine: engine,
      defaultWorkerEngine: engine,
    });
    const prompt = async (threadId: string, turnId = threadId, wait = false) => {
      if (!queue.getState().threads[threadId])
        await queue.enqueueClientCommand(`create-${threadId}`, {
          type: "CreateThread",
          threadId,
          projectId,
          role: "worker",
          origin: "spawned",
          title: threadId,
          preferredEngine: engine,
          createWorktree: false,
        });
      await queue.enqueueClientCommand(`send-${turnId}`, {
        type: "SendPrompt",
        projectId,
        threadId,
        turnId,
        userMessageId: `m-${turnId}`,
        text: wait ? "SCENARIO:CANCEL_WAIT" : "続き",
      });
      if (wait) {
        await vi.waitFor(
          () =>
            expect(
              Object.values(queue.getState().permissions).some(
                (p) => p.threadId === threadId && p.status === "pending",
              ),
            ).toBe(true),
          5000,
        );
      } else {
        await vi.waitFor(
          () => expect(queue.getState().turns[turnId]?.status).toBe("completed"),
          5000,
        );
        await server.sessionManager.waitForTurnSettled(threadId);
      }
    };
    const generation = (id: string) => server.sessionManager.getActiveSessionGeneration(id);
    return { server, queue, prompt, generation, log };
  }

  it("Antigravity 以外ではプロファイルの確認を開始しない", async () => {
    const { server, prompt } = await setup({});
    const frames = vi.spyOn(server.wsGateway, "broadcastMcpReadiness");
    try {
      await prompt("plain");
      expect(frames).not.toHaveBeenCalled();
    } finally {
      frames.mockRestore();
    }
  });
  it.each([
    "continue",
    "cancel",
    "preparing",
    "retry",
    "empty",
    "prePrompt",
    "crash",
    "inboxSwitch",
    "inboxCancel",
    "inboxCrash",
    "worker",
    "inbox",
    "switch",
    "model",
  ])(
    "MCP 初回送信 %s",
    async (scenario) => {
      const { server, queue, prompt, log } = await setup(
        ["worker", "inbox"].includes(scenario) ? { mcpReadinessTimeoutMs: 50 } : {},
        "antigravity",
      );
      const client = await TestWsClient.connect(server.wsUrl);
      const profile = vi
        .spyOn(AntigravityMcpProfileService.prototype, "prepareAntigravityMcpProfileForSpawn")
        .mockImplementation(async (capture) => {
          if (scenario !== "empty")
            capture?.([
              { server: { name: "remote", transport: "http" }, address: "https://example.org" },
            ]);
          return undefined;
        });
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => new Response(null, { status: 503 }));
      if (
        [
          "preparing",
          "worker",
          "inbox",
          "crash",
          "inboxSwitch",
          "inboxCancel",
          "inboxCrash",
        ].includes(scenario)
      )
        fetch.mockImplementation(() => new Promise(() => {}));
      const frames = vi.spyOn(server.wsGateway, "broadcastMcpReadiness");
      const prompts = vi.spyOn(AcpSessionClient.prototype, "prompt");
      const enqueue = queue.enqueue.bind(queue);
      const cancel = () =>
        queue.enqueueClientCommand("cancel", {
          type: "CancelTurn",
          projectId: "p",
          threadId: "coord",
          turnId: "first",
        });
      const dispatch = vi.spyOn(queue, "enqueue").mockImplementation(async (input) => {
        const result = await enqueue(input);
        if (input.command.type === "DispatchTurn" && scenario === "prePrompt") await cancel();
        return result;
      });
      const send = async (turnId: string) =>
        queue.enqueueClientCommand(`send-${turnId}`, {
          type: "SendPrompt",
          projectId: "p",
          threadId: "coord",
          turnId,
          userMessageId: `msg-${turnId}`,
          text: "test",
        });
      const complete = async (id: string) => {
        await vi.waitFor(() => expect(queue.getState().turns[id]?.status).toBe("completed"), 5000);
        await server.sessionManager.waitForTurnSettled("coord");
      };
      try {
        if (["crash", "inboxSwitch", "inboxCancel", "inboxCrash"].includes(scenario)) {
          const threadId = scenario === "crash" ? "worker" : "coord";
          if (scenario === "crash") {
            await queue.enqueueClientCommand("create-worker", {
              type: "CreateThread",
              threadId,
              projectId: "p",
              role: "worker",
              origin: "spawned",
              title: "worker",
              preferredEngine: "antigravity",
              createWorktree: false,
            });
          } else {
            await queue.enqueue({
              source: "runtime",
              command: {
                type: "EnqueueInboxItem",
                projectId: "p",
                threadId,
                itemId: "notice",
                kind: "worker_finished",
                refId: "worker",
                refRev: 1,
                wakes: false,
                trustLevel: "trusted",
                summary: "完了",
              },
            });
          }
          await queue.enqueue({
            source: "runtime",
            command: {
              type: "SendPrompt",
              projectId: "p",
              threadId,
              turnId: "first",
              userMessageId: "m-first",
              text: "test",
              triggerKind: scenario === "inboxSwitch" ? "inbox" : "user",
            },
          });
          await vi.waitFor(
            () => expect(frames.mock.calls.some(([, f]) => f.phase === "preparing")).toBe(true),
            5000,
          );
          if (scenario === "crash") {
            const pid = readJsonlLog(log).find((e) => e.event === "initialize")?.pid;
            if (typeof pid !== "number" || pid <= 1) throw Error("mock ACP pid");
            const notifications = vi.spyOn(server.notificationHub, "publish");
            process.kill(pid, "SIGTERM");
            await vi.waitFor(
              () => expect(queue.getState().turns.first?.status).toBe("failed"),
              5000,
            );
            expect(queue.getState().threads.worker?.status).toBe("failed");
            expect(notifications).toHaveBeenCalledWith(
              expect.objectContaining({ kind: "worker_failed", threadId }),
            );
            notifications.mockRestore();
            expect(
              dispatch.mock.calls.some(
                ([{ command }]) =>
                  command.type === "FailTurn" && command.errorKind === "ProcessCrashedError",
              ),
            ).toBe(true);
          } else {
            await queue.enqueue({
              source: "runtime",
              command: {
                type: "DeliverInboxBatch",
                projectId: "p",
                threadId,
                turnId: "first",
                itemIds: ["notice"],
                triggerKind: "inbox",
              },
            });
            expect(queue.getState().inboxItems.notice?.status).toBe("delivered");
            if (scenario === "inboxCrash") {
              const pid = readJsonlLog(log).find((e) => e.event === "initialize")?.pid;
              if (typeof pid !== "number" || pid <= 1) throw Error("mock ACP pid");
              process.kill(pid, "SIGTERM");
            } else if (scenario === "inboxCancel") await cancel();
            else
              await queue.enqueueClientCommand("switch", {
                type: "SwitchEngine",
                projectId: "p",
                threadId,
                engine: "claude",
              });
            await vi.waitFor(() =>
              expect(queue.getState().turns.first?.status).toBe(
                scenario === "inboxCrash" ? "failed" : "interrupted",
              ),
            );
            await server.sessionManager.waitForTurnSettled(threadId);
            expect(queue.getState().inboxItems.notice?.status).toBe("pending");
          }
          expect(
            dispatch.mock.calls.some(
              ([{ command }]) => command.type === "DispatchTurn" && command.turnId === "first",
            ),
          ).toBe(false);
          expect(prompts).not.toHaveBeenCalled();
          return;
        }
        if (["worker", "inbox"].includes(scenario)) {
          if (scenario === "worker") await prompt("unattended");
          else {
            await queue.enqueue({
              source: "runtime",
              command: {
                type: "SendPrompt",
                projectId: "p",
                threadId: "coord",
                turnId: "first",
                userMessageId: "m-first",
                text: "test",
                triggerKind: "inbox",
              },
            });
            await complete("first");
          }
          const timeout = frames.mock.calls.find(([, f]) => f.phase === "timed_out")?.[1];
          expect(timeout).toMatchObject({ timeoutMs: 50, canRetry: false, canContinue: false });
          expect(prompts).toHaveBeenCalledTimes(1);
          return;
        }
        await send("first");
        if (scenario === "empty") {
          await complete("first");
          expect(frames).not.toHaveBeenCalled();
          return;
        }
        await vi.waitFor(
          () =>
            expect(
              frames.mock.calls.some(
                ([, f]) => f.phase === (scenario === "preparing" ? "preparing" : "timed_out"),
              ),
            ).toBe(true),
          5000,
        );
        client.send({ t: "subscribe", projectId: "p", liveThreads: ["coord"] });
        await client.waitFor(
          (f, all) =>
            f.t === "mcpReadiness" &&
            f.turnId === "first" &&
            all.findIndex((item) => item.t === "snapshot") >= 0 &&
            all.findIndex((item) => item.t === "snapshot") < all.indexOf(f),
        );
        expect(queue.getState().turns.first?.status).toBe("requested");
        expect(prompts).not.toHaveBeenCalled();
        if (scenario === "switch" || scenario === "model") {
          await queue.enqueueClientCommand("switch", {
            type: "SwitchEngine",
            projectId: "p",
            threadId: "coord",
            engine: scenario === "switch" ? "claude" : "antigravity",
            model: "new-model",
          });
        } else if (scenario === "cancel" || scenario === "preparing") await cancel();
        else {
          if (scenario === "retry") {
            const request = {
              t: "resolveMcpReadiness",
              threadId: "coord",
              turnId: "first",
              attempt: 1,
            } as const;
            client.send({ ...request, action: "retry" });
            await client.waitFor(
              (f) => f.t === "mcpReadiness" && f.phase === "timed_out" && f.attempt === 2,
            );
            client.send({ ...request, action: "continue" });
            // 同じ接続の再購読で、遅延操作の処理後にも選択待ちであることを確認する。
            const start = client.frames.length;
            client.send({ t: "subscribe", projectId: "p", liveThreads: ["coord"] });
            await client.waitFor(
              (f, all) =>
                all.indexOf(f) >= start &&
                f.t === "mcpReadiness" &&
                f.phase === "timed_out" &&
                f.attempt === 2,
            );
            expect(queue.getState().turns.first?.status).toBe("requested");
            expect(prompts).not.toHaveBeenCalled();
          }
          fetch.mockResolvedValue(new Response());
          client.send({
            t: "resolveMcpReadiness",
            threadId: "coord",
            turnId: "stale",
            attempt: 1,
            action: "continue",
          });
          client.send({
            t: "resolveMcpReadiness",
            threadId: "coord",
            turnId: "first",
            attempt: scenario === "retry" ? 2 : 1,
            action: scenario === "retry" ? "retry" : "continue",
          });
        }
        if (["prePrompt", "cancel", "preparing", "switch", "model"].includes(scenario)) {
          await vi.waitFor(() => expect(queue.getState().turns.first?.status).toBe("interrupted"));
          await server.sessionManager.waitForTurnSettled("coord");
          expect(prompts).not.toHaveBeenCalled();
          expect(dispatch.mock.calls.some(([input]) => input.command.type === "DispatchTurn")).toBe(
            scenario === "prePrompt",
          );
          return;
        }
        await complete("first");
        const count = scenario === "retry" ? 3 : 1;
        expect(fetch).toHaveBeenCalledTimes(count);
        await send("second");
        await complete("second");
        expect(fetch).toHaveBeenCalledTimes(count);
        await server.sessionManager.recycleIdleSessions("antigravity");
        await send("third");
        await complete("third");
        expect(fetch).toHaveBeenCalledTimes(count + 1);
        expect(prompts).toHaveBeenCalledTimes(3);
      } finally {
        profile.mockRestore();
        fetch.mockRestore();
        frames.mockRestore();
        prompts.mockRestore();
        dispatch.mockRestore();
        await client.close();
      }
    },
    20000,
  );
  it("Worktree のない Worker をアーカイブするとトークンを失効させ ACP を閉じる", async () => {
    const { server, queue, prompt, generation, log } = await setup({});
    await prompt("worker");
    expect(readJsonlLog(log).find((e) => e.event === "initialize")?.scope).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(server.mainDb.getThreadWorktree("worker")).toBeFalsy();
    expect(generation("worker")).toBe(1);
    if (!server.udsMcpServer) throw new Error("MCP 未起動");
    const revoke = vi.spyOn(server.udsMcpServer, "revokeThreadTokens");
    const close = vi.spyOn(AcpSessionClient.prototype, "close");
    try {
      await queue.enqueueClientCommand("archive", {
        type: "ArchiveWorkers",
        projectId: "p",
        threadIds: ["worker"],
      });
      expect(generation("worker")).toBeNull();
      expect(revoke).toHaveBeenCalledWith("worker");
      expect(close).toHaveBeenCalled();
    } finally {
      close.mockRestore();
      revoke.mockRestore();
    }
  });

  it("既定のアイドルセッション回収上限と TTL が省メモリ寄りに設定されている", () => {
    expect(DEFAULT_MAX_IDLE_SESSIONS).toBe(2);
    expect(DEFAULT_WORKER_IDLE_SESSION_TTL_MS).toBe(60_000);
    expect(DEFAULT_INTERACTIVE_IDLE_SESSION_TTL_MS).toBe(10 * 60_000);
  });

  it("承認待ちのターンを保持し、直近で再利用した Worker を LRU で優先する", async () => {
    const { queue, prompt, generation } = await setup({ maxIdleSessions: 2 });
    await prompt("pending", "pending", true);
    await prompt("a");
    await prompt("b");
    await prompt("a", "again");
    await prompt("c");
    expect(["pending", "a", "b", "c"].map(generation)).toEqual([1, 1, null, 1]);
    await queue.enqueueClientCommand("cancel", {
      type: "CancelTurn",
      projectId: "p",
      threadId: "pending",
      turnId: "pending",
    });
  }, 15000);

  it("ターン終了直後の更新はプールから外れた対象エンジンの停止を待つ", async () => {
    const engine = "grok";
    const { server, prompt, generation } = await setup({ maxIdleSessions: 0 }, engine);
    const manager = server.sessionManager;
    const dir = realpathSync.native(makeTempDir("ap-disposal-"));
    writeFileSync(join(dir, process.platform === "win32" ? "grok.exe" : "grok"), "grok", {
      mode: 0o755,
    });
    const resolver = new EngineBinaryResolver(dir, {
      localDirs: [dir],
      probe: async () => "grok 2.0.21",
    });
    const execSelfUpdate = vi.fn(async () => {});
    const prepare = vi.fn(() => manager.disposeIdleSessionsForEngine(engine));
    const updater = new AdapterBinaryUpdater(resolver, {
      verify: async () => {},
      execSelfUpdate,
      isEngineBusy: (id) => manager.isBinarySwapBusy(id),
      prepareEngineForBinarySwap: prepare,
      tryBeginBinarySwap: (id) => manager.tryBeginBinarySwap(id),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const close = AcpSessionClient.prototype.close;
    const spy = vi
      .spyOn(AcpSessionClient.prototype, "close")
      .mockImplementationOnce(async function (this: AcpSessionClient, options) {
        await gate;
        await close.call(this, options);
      });
    try {
      await prompt("worker");
      expect(spy).toHaveBeenCalledOnce();
      expect(generation("worker")).toBeNull();
      expect(manager.tryBeginBinarySwap(engine)).toBeUndefined();
      const other = manager.tryBeginBinarySwap("antigravity");
      expect(other).toBeDefined();
      other?.();
      const check = updater.checkForUpdates({ engine });
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
      expect(execSelfUpdate).not.toHaveBeenCalled();
      release();
      await check;
      expect(execSelfUpdate).toHaveBeenCalledOnce();
    } finally {
      release();
      spy.mockRestore();
      await updater.shutdown();
    }
  });
  it("LRU 回収中の同一 Worker は旧クライアントの終了後に再開する", async () => {
    const { prompt, log } = await setup({ maxIdleSessions: 0 });
    const close = AcpSessionClient.prototype.close;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi
      .spyOn(AcpSessionClient.prototype, "close")
      .mockImplementationOnce(async function (this: AcpSessionClient, options) {
        await gate;
        await close.call(this, options);
      });
    try {
      await prompt("worker");
      expect(spy).toHaveBeenCalledTimes(1);
      const next = prompt("worker", "again");
      try {
        // 別スレッドのターンは同じ待機に巻き込まれない。
        await prompt("other");
        expect(readJsonlLog(log).some((e) => e.event === "session_load")).toBe(false);
      } finally {
        release();
        await next;
      }
      expect(readJsonlLog(log).some((e) => e.event === "session_load")).toBe(true);
    } finally {
      release();
      spy.mockRestore();
    }
  }, 15000);

  it.each(["coord", "worker"])(
    "%s の TTL 後も同じ世代を session/load で再開する",
    async (id) => {
      const { server, prompt, generation, log } = await setup(
        id === "coord" ? { interactiveIdleSessionTtlMs: 100 } : { workerIdleSessionTtlMs: 100 },
      );
      await prompt(id);
      expect(generation(id)).toBe(1);
      await vi.waitFor(() => expect(generation(id)).toBeNull(), 3000);
      expect(server.mainDb.getLatestEngineSession(id)?.status).toBe("active");
      await prompt(id, "second");
      expect(readJsonlLog(log).some((e) => e.event === "session_load")).toBe(true);
      expect(server.mainDb.listEngineSessions(id)).toHaveLength(1);
    },
    10000,
  );
});

describe("Phase 2 Rehydration, 4-Engine Switching, Worktree Conflicts, Diff & PR", () => {
  it("switches claude -> grok -> antigravity -> codex with generation bumps, Rehydration Packets, and agy systemPrompt.append", async () => {
    const baseDir = makeTempDir("anyprojects-rehyd-4eng-");
    const repoPath = createTempGitRepo(baseDir);
    const dataDir = join(baseDir, "data");
    const logPath = join(baseDir, "mock.log.jsonl");
    const mockScript = writeMultiEngineMockAcp(baseDir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: (engine, opts) => ({
        engine,
        command: process.execPath,
        args: [
          mockScript,
          "--engine",
          engine,
          ...(opts.model ? ["--model", opts.model] : []),
          ...(opts.effort ? ["--effort", opts.effort] : []),
        ],
      }),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "c-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-4e",
          repoId: "repo-4e",
          primaryThreadId: "th-main",
          name: "Four Engine Switch",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-proj");

      const steps: Array<{ engine: EngineId; turnId: string; msgId: string; prompt: string }> = [
        { engine: "claude", turnId: "t1", msgId: "u1", prompt: "First turn on Claude" },
        { engine: "grok", turnId: "t2", msgId: "u2", prompt: "Second turn on Grok" },
        { engine: "antigravity", turnId: "t3", msgId: "u3", prompt: "Third turn on Antigravity" },
        { engine: "codex", turnId: "t4", msgId: "u4", prompt: "Fourth turn on Codex" },
      ];

      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i];
        if (!step) {
          continue;
        }
        if (i > 0) {
          client.send({
            t: "command",
            commandId: `c-sw-${i}`,
            payload: {
              type: "SwitchEngine",
              projectId: "proj-4e",
              threadId: "th-main",
              engine: step.engine,
            },
          });
          await client.waitFor((f) => f.t === "command.ack" && f.commandId === `c-sw-${i}`);
        }
        client.send({
          t: "command",
          commandId: `c-p-${i}`,
          payload: {
            type: "SendPrompt",
            projectId: "proj-4e",
            threadId: "th-main",
            turnId: step.turnId,
            userMessageId: step.msgId,
            text: step.prompt,
          },
        });
        await waitForTurnStatus(client, step.turnId, "completed");
      }

      // Verify engine_sessions generation 1 -> 2 -> 3 -> 4 and status transitions
      const sessions = server.mainDb.listEngineSessions("th-main");
      expect(sessions).toHaveLength(4);
      expect(sessions.map((s) => ({ g: s.generation, e: s.engine, st: s.status }))).toEqual([
        { g: 1, e: "claude", st: "superseded" },
        { g: 2, e: "grok", st: "superseded" },
        { g: 3, e: "antigravity", st: "superseded" },
        { g: 4, e: "codex", st: "active" },
      ]);
      for (const s of sessions) {
        expect(s.syncedThroughSeq).toBeGreaterThan(0);
        expect(s.contractVersionInjected).toBe(2);
        expect(s.cliVersion).toBe("2.0.0");
      }

      // Verify deterministic Rehydration Handoff Packets were persisted to blobs and sent to agents
      const logs = readJsonlLog(logPath);
      const grokPrompt = logs.find((e) => e.event === "session_prompt" && e.engine === "grok")
        ?.promptText as string;
      expect(grokPrompt).toContain("[Rehydration Handoff Packet — Generation 2]");
      expect(grokPrompt).toContain("First turn on Claude");
      expect(grokPrompt).toContain("Reply from claude");
      expect(grokPrompt).toContain("claude -> grok, reason=engine_switch");

      const codexPrompt = logs.find((e) => e.event === "session_prompt" && e.engine === "codex")
        ?.promptText as string;
      expect(codexPrompt).toContain("[Rehydration Handoff Packet — Generation 4]");
      expect(codexPrompt).toContain("First turn on Claude");
      expect(codexPrompt).toContain("Second turn on Grok");
      expect(codexPrompt).toContain("Third turn on Antigravity");
      expect(codexPrompt).toContain("antigravity -> codex, reason=engine_switch");

      // Verify Antigravity received `_meta.antigravity.systemPrompt.append` while Claude did NOT
      const agyNew = logs.find((e) => e.event === "session_new" && e.engine === "antigravity");
      const claudeNew = logs.find((e) => e.event === "session_new" && e.engine === "claude");
      expect(
        (agyNew?.meta as { antigravity?: { systemPrompt?: { append?: string } } })?.antigravity
          ?.systemPrompt?.append,
      ).toContain("[Role Contract v2]");
      expect(claudeNew?.meta).toBeNull();

      // Verify preamble blob was recorded on Turn 4
      const t4 = server.commandQueue.getState().turns["t4"];
      const preambleSha = t4?.preambleBlobSha256 ?? "";
      expect(preambleSha.length).toBeGreaterThan(0);
      const blob = server.mainDb.getBlob(preambleSha);
      expect(blob?.content.toString("utf8")).toContain(
        "[Rehydration Handoff Packet — Generation 4]",
      );
    } finally {
      await client.close();
    }
  });

  it("respawns Grok on model/effort change (spawn-arg) with Rehydration, while reusing Claude session via runtime switch", async () => {
    const baseDir = makeTempDir("anyprojects-grok-respawn-");
    vi.stubEnv("CLAUDE_CONFIG_DIR", baseDir);
    const repoPath = createTempGitRepo(baseDir);
    const dataDir = join(baseDir, "data");
    const logPath = join(baseDir, "mock.log.jsonl");
    const mockScript = writeMultiEngineMockAcp(baseDir, logPath);
    let useOpusAlias = false;
    const seenGrokSpecs: Array<{ options: EngineSpawnOptions; realArgs: readonly string[] }> = [];

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      enableWorkerFinishNudge: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: (engine, opts) => {
        if (engine === "grok") {
          seenGrokSpecs.push({
            options: opts,
            realArgs: buildEngineSpawnSpec("grok", opts).args,
          });
        }
        return {
          engine,
          command: process.execPath,
          args: [
            mockScript,
            "--engine",
            engine,
            ...(useOpusAlias ? ["--opus-alias"] : []),
            ...(opts.model ? ["--model", opts.model] : []),
            ...(opts.effort ? ["--effort", opts.effort] : []),
          ],
        };
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "c-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-m",
          repoId: "repo-m",
          primaryThreadId: "th-claude",
          name: "Model Switch Test",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "grok",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-proj");

      client.send({
        t: "command",
        commandId: "c-th-grok",
        payload: {
          type: "CreateThread",
          projectId: "proj-m",
          threadId: "th-grok",
          title: "Grok Worker",
          preferredEngine: "grok",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-th-grok");

      // Turn 1 on Grok (default model)
      client.send({
        t: "command",
        commandId: "c-g1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-m",
          threadId: "th-grok",
          turnId: "tg1",
          userMessageId: "ug1",
          text: "Grok initial turn",
        },
      });
      await waitForTurnStatus(client, "tg1", "completed");

      // Switch Grok model & effort -> must supersede gen 1 & respawn gen 2 with spawn args
      client.send({
        t: "command",
        commandId: "c-g-sw",
        payload: {
          type: "SwitchEngine",
          projectId: "proj-m",
          threadId: "th-grok",
          engine: "grok",
          model: "grok-4",
          effort: "high",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-g-sw");

      client.send({
        t: "command",
        commandId: "c-g2",
        payload: {
          type: "SendPrompt",
          projectId: "proj-m",
          threadId: "th-grok",
          turnId: "tg2",
          userMessageId: "ug2",
          text: "Grok turn with grok-4",
        },
      });
      await waitForTurnStatus(client, "tg2", "completed");

      const grokSessions = server.mainDb.listEngineSessions("th-grok");
      expect(grokSessions.map((s) => ({ g: s.generation, st: s.status }))).toEqual([
        { g: 1, st: "superseded" },
        { g: 2, st: "active" },
      ]);
      expect(seenGrokSpecs[1]?.realArgs).toEqual([
        "agent",
        "--no-leader",
        "-m",
        "grok-4",
        "--reasoning-effort",
        "high",
        "stdio",
      ]);

      // Meanwhile Claude runtime switch reuses generation 1 without respawning
      client.send({
        t: "command",
        commandId: "c-c1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-m",
          threadId: "th-claude",
          turnId: "tc1",
          userMessageId: "uc1",
          text: "Claude turn 1 SCENARIO:LATE_MODEL",
        },
      });
      await waitForTurnStatus(client, "tc1", "completed");
      const late = server.mainDb
        .listMessagesForThread("th-claude")
        .find((m) => m.turnId === "tc1" && m.role === "assistant");
      expect(late?.model).toBe("actual-late");
      expect(
        server.mainDb
          .reconstructThreadHistoryUpToSeq("proj-m", "th-claude", Number.MAX_SAFE_INTEGER)
          .messages.find((m) => m.id === late?.id),
      ).toMatchObject({ model: "actual-late", status: "complete", text: late?.text });
      expect(
        client.frames.flatMap((frame) => (frame.t === "delta" ? frame.ops : [])),
      ).toContainEqual({ op: "message.modelUpdated", id: late?.id, model: "actual-late" });

      client.send({
        t: "command",
        commandId: "c-c-sw",
        payload: {
          type: "SwitchEngine",
          projectId: "proj-m",
          threadId: "th-claude",
          engine: "claude",
          model: "claude-sonnet-4-5",
          effort: "high",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-c-sw");

      client.send({
        t: "command",
        commandId: "c-c2",
        payload: {
          type: "SendPrompt",
          projectId: "proj-m",
          threadId: "th-claude",
          turnId: "tc2",
          userMessageId: "uc2",
          text: "Claude turn 2",
        },
      });
      await waitForTurnStatus(client, "tc2", "completed");

      expect(
        server.mainDb
          .listMessagesForThread("th-claude")
          .find((item) => item.turnId === "tc2" && item.role === "assistant")?.model,
      ).toBe("claude-sonnet-4-5");
      const claudeSessions = server.mainDb.listEngineSessions("th-claude");
      expect(claudeSessions).toHaveLength(1);
      expect(claudeSessions[0]?.generation).toBe(1);
      expect(claudeSessions[0]?.status).toBe("active");

      client.send({ t: "subscribe", projectId: "proj-m", liveThreads: ["th-claude"] });
      client.send({
        t: "requestModelCatalog",
        requestId: "catalog-1",
        engine: "claude",
        threadId: "th-claude",
      });
      expect(
        await client.waitFor((f) => f.t === "modelCatalog" && f.requestId === "catalog-1"),
      ).toEqual({
        t: "modelCatalog",
        requestId: "catalog-1",
        catalog: {
          claude: {
            defaultModel: null,
            models: [{ id: "claude-sonnet-4-5", label: "Sonnet (test)" }],
            efforts: ["high"],
          },
        },
      });
      useOpusAlias = true;
      // 既定値へ戻した次の発話には前のモデルと推論強度を引き継がない。
      client.send({
        t: "command",
        commandId: "reset",
        payload: {
          type: "SwitchEngine",
          projectId: "proj-m",
          threadId: "th-claude",
          engine: "claude",
          model: null,
          effort: null,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "reset");
      client.send({
        t: "command",
        commandId: "next",
        payload: {
          type: "SendPrompt",
          projectId: "proj-m",
          threadId: "th-claude",
          turnId: "tc3",
          userMessageId: "uc3",
          text: "Claude default SCENARIO:LATE_MODEL",
        },
      });
      await waitForTurnStatus(client, "tc3", "completed");
      const reply = server.mainDb
        .listMessagesForThread("th-claude")
        .find((m) => m.turnId === "tc3" && m.role === "assistant");
      expect(reply?.model).toBe("claude-opus-5-6");
      const ops = client.frames.flatMap((frame) => (frame.t === "delta" ? frame.ops : []));
      expect(ops).toContainEqual(
        expect.objectContaining({ op: "message.completed", id: reply?.id, model: "opus" }),
      );
      expect(ops).toContainEqual({
        op: "message.modelUpdated",
        id: reply?.id,
        model: "claude-opus-5-6",
      });
      expect(
        server.mainDb
          .reconstructThreadHistoryUpToSeq("proj-m", "th-claude", Number.MAX_SAFE_INTEGER)
          .messages.find((m) => m.id === reply?.id)?.model,
      ).toBe("claude-opus-5-6");
      expect(server.mainDb.listEngineSessions("th-claude")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ generation: 1, status: "superseded" }),
          expect.objectContaining({ generation: 2, model: null, status: "active" }),
        ]),
      );
      const logs = readJsonlLog(logPath);
      expect(
        logs.some((e) => e.engine === "claude" && e.event === "session/set_config_option"),
      ).toBe(true);
      const grokGen2Prompt = logs.find(
        (e) => e.engine === "grok" && e.event === "session_prompt" && e.spawnModel === "grok-4",
      )?.promptText as string;
      expect(grokGen2Prompt).toContain("[Rehydration Handoff Packet — Generation 2]");
      expect(grokGen2Prompt).toContain("reason=model_respawn");
    } finally {
      await client.close();
    }
  });

  it("preserves synced_through_seq on Grok cancelRewind and injects post-interruption verification preamble on next turn", async () => {
    const baseDir = makeTempDir("anyprojects-grok-cancel-");
    const repoPath = createTempGitRepo(baseDir);
    const dataDir = join(baseDir, "data");
    const logPath = join(baseDir, "mock.log.jsonl");
    const mockScript = writeMultiEngineMockAcp(baseDir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      enableWorkerFinishNudge: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: (engine) => ({
        engine,
        command: process.execPath,
        args: [mockScript, "--engine", engine],
      }),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "c-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-gc",
          repoId: "repo-gc",
          primaryThreadId: "th-grok-coord",
          name: "Grok Cancel Rewind",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "grok",
          defaultWorkerEngine: "grok",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-proj");

      client.send({
        t: "command",
        commandId: "c-th-grok",
        payload: {
          type: "CreateThread",
          projectId: "proj-gc",
          threadId: "th-grok",
          title: "Grok Cancel Worker",
          role: "worker",
          preferredEngine: "grok",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-th-grok");

      // Turn 1 completes normally -> establishes synced_through_seq
      client.send({
        t: "command",
        commandId: "c-t1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-gc",
          threadId: "th-grok",
          turnId: "t1",
          userMessageId: "u1",
          text: "Baseline completed turn",
        },
      });
      await waitForTurnStatus(client, "t1", "completed");

      const seqAfterTurn1 = server.mainDb.getActiveEngineSession("th-grok")?.syncedThroughSeq ?? 0;
      expect(seqAfterTurn1).toBeGreaterThan(0);

      // Turn 2 pauses for permission -> client sends CancelTurn -> Grok rewinds!
      client.send({
        t: "command",
        commandId: "c-t2",
        payload: {
          type: "SendPrompt",
          projectId: "proj-gc",
          threadId: "th-grok",
          turnId: "t2",
          userMessageId: "u2",
          text: "SCENARIO:CANCEL_WAIT",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some((op) => op.op === "permission.upserted" && op.permission.status === "pending"),
      );

      client.send({
        t: "command",
        commandId: "c-cancel",
        payload: {
          type: "CancelTurn",
          projectId: "proj-gc",
          threadId: "th-grok",
          turnId: "t2",
          reason: "user_cancelled",
        },
      });
      await waitForTurnStatus(client, "t2", "interrupted");

      // Wait briefly for Grok cancel RPC response to finish unwinding in SessionManager
      await new Promise((r) => setTimeout(r, 80));

      const latestProjectSeq = server.mainDb.readLatestSeq("proj-gc");
      expect(latestProjectSeq).toBeGreaterThan(seqAfterTurn1);
      // CRITICAL INVARIANT: Grok cancelRewind must NOT advance synced_through_seq!
      const seqAfterCancel = server.mainDb.getActiveEngineSession("th-grok")?.syncedThroughSeq;
      expect(seqAfterCancel).toBe(seqAfterTurn1);

      // Turn 3 after TurnInterrupted MUST include verification preamble
      client.send({
        t: "command",
        commandId: "c-t3",
        payload: {
          type: "SendPrompt",
          projectId: "proj-gc",
          threadId: "th-grok",
          turnId: "t3",
          userMessageId: "u3",
          text: "Continue after cancel",
        },
      });
      await waitForTurnStatus(client, "t3", "completed");

      const logs = readJsonlLog(logPath);
      const turn3Prompt = logs.filter((e) => e.event === "session_prompt").at(-1)
        ?.promptText as string;
      expect(turn3Prompt).toContain(
        "Previous turn was interrupted; verify git status before continuing",
      );
      expect(server.mainDb.getActiveEngineSession("th-grok")?.syncedThroughSeq).toBeGreaterThan(
        seqAfterTurn1,
      );
    } finally {
      await client.close();
    }
  });

  it("再起動後にモデルを維持して推論強度だけ既定に戻すと旧セッションを引き継がない", async () => {
    const dir = makeTempDir("anyp-reset-effort-");
    const script = writeMultiEngineMockAcp(dir, join(dir, "mock.log"));
    const start = () =>
      startAnyProjectsServer({
        dataDir: join(dir, "data"),
        port: 0,
        scanThreadMarkersOnStartup: false,
        engineSpecs: { claude: { engine: "claude", command: process.execPath, args: [script] } },
      });
    const config = { threadId: "chat", engine: "claude", model: "claude-sonnet-4-5" } as const;
    const before = await start();
    try {
      await before.commandQueue.enqueueClientCommand("start", {
        type: "StartChat",
        ...config,
        effort: "high",
        turnId: "first",
        userMessageId: "msg",
        text: "テスト",
      });
      await vi.waitFor(
        () => expect(before.commandQueue.getState().turns.first?.status).toBe("completed"),
        5000,
      );
    } finally {
      await before.shutdown();
    }
    const server = await start();
    activeServers.push(server);
    expect(server.mainDb.getActiveEngineSession("chat")?.model).toBe(config.model);
    await server.commandQueue.enqueueClientCommand("reset", {
      type: "SwitchEngine",
      projectId: CHAT_SCOPE,
      ...config,
      effort: null,
    });
    expect(server.mainDb.getLatestEngineSession("chat")?.status).toBe("superseded");
  });

  it("チャットの session/load 中に中止しても、同じセッションを次のターンで再開できる", async () => {
    const dir = makeTempDir("anyp-stop-load-");
    const log = join(dir, "mock.log");
    const script = writeMultiEngineMockAcp(dir, log);
    const start = () =>
      startAnyProjectsServer({
        dataDir: join(dir, "data"),
        port: 0,
        scanThreadMarkersOnStartup: false,
        spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
        engineSpecs: { claude: { engine: "claude", command: process.execPath, args: [script] } },
      });
    const before = await start();
    try {
      await before.commandQueue.enqueueClientCommand("start", {
        type: "StartChat",
        threadId: "chat",
        turnId: "first",
        userMessageId: "m1",
        text: "保存する",
      });
      await vi.waitFor(
        () => expect(before.commandQueue.getState().turns.first?.status).toBe("completed"),
        5000,
      );
    } finally {
      await before.shutdown();
    }
    const server = await start();
    activeServers.push(server);
    const ids = { projectId: CHAT_SCOPE, threadId: "chat" };
    const load = AcpSessionClient.prototype.loadSession;
    const spy = vi
      .spyOn(AcpSessionClient.prototype, "loadSession")
      .mockImplementationOnce(async function (this: AcpSessionClient, params) {
        const loaded = await load.call(this, params);
        await server.commandQueue.enqueueClientCommand("cancel", {
          type: "CancelTurn",
          ...ids,
          turnId: "second",
        });
        return loaded;
      });
    try {
      await server.commandQueue.enqueueClientCommand("send-2", {
        type: "SendPrompt",
        ...ids,
        turnId: "second",
        userMessageId: "m2",
        text: "取り消す",
      });
      await vi.waitFor(() => {
        expect(server.commandQueue.getState().turns.second?.status).toBe("interrupted");
        expect(server.sessionManager.getActiveTurnCount()).toBe(0);
      }, 5000);
      expect(server.mainDb.getLatestEngineSession("chat")?.status).toBe("active");
      await server.commandQueue.enqueueClientCommand("send-3", {
        type: "SendPrompt",
        ...ids,
        turnId: "third",
        userMessageId: "m3",
        text: "続き",
      });
      await vi.waitFor(
        () => expect(server.commandQueue.getState().turns.third?.status).toBe("completed"),
        5000,
      );
      expect(spy).toHaveBeenCalledTimes(2);
      expect(server.mainDb.listEngineSessions("chat")).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["--auth-load", "--stderr-load"])(
    "認証拒否の根拠による再開世代の選択 %s",
    async (flag) => {
      const dir = makeTempDir("anyp-auth-load-");
      const script = writeMultiEngineMockAcp(dir, join(dir, "mock.log"));
      const start = (...args: string[]) =>
        startAnyProjectsServer({
          dataDir: join(dir, "data"),
          port: 0,
          scanThreadMarkersOnStartup: false,
          spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
          engineSpecs: {
            claude: { engine: "claude", command: process.execPath, args: [script, ...args] },
          },
        });
      const first = await start();
      try {
        await first.commandQueue.enqueueClientCommand("start", {
          type: "StartChat",
          threadId: "chat",
          turnId: "first",
          userMessageId: "m1",
          text: "開始",
        });
        await vi.waitFor(
          () => expect(first.commandQueue.getState().turns.first?.status).toBe("completed"),
          5000,
        );
      } finally {
        await first.shutdown();
      }
      const send = async (server: AnyProjectsServerHandle, id: string, status: string) => {
        await server.commandQueue.enqueueClientCommand(id, {
          type: "SendPrompt",
          projectId: CHAT_SCOPE,
          threadId: "chat",
          turnId: id,
          userMessageId: `m${id}`,
          text: "続き",
        });
        await vi.waitFor(
          () => expect(server.commandQueue.getState().turns[id]?.status).toBe(status),
          5000,
        );
      };
      const second = await start(flag);
      try {
        await send(second, "second", flag === "--auth-load" ? "failed" : "completed");
        const rows = second.mainDb.listEngineSessions("chat");
        expect(rows).toHaveLength(flag === "--auth-load" ? 1 : 2);
        expect(rows.find((row) => row.generation === 1)?.status).toBe(
          flag === "--auth-load" ? "active" : "expired",
        );
      } finally {
        await second.shutdown();
      }
      if (flag === "--auth-load") {
        const third = await start();
        try {
          await send(third, "third", "completed");
          expect(third.mainDb.listEngineSessions("chat")).toHaveLength(1);
        } finally {
          await third.shutdown();
        }
      }
    },
  );

  it("marks old engine_session expired and rehydrates next generation when session/load fails after restart", async () => {
    const baseDir = makeTempDir("anyprojects-load-fail-");
    const repoPath = createTempGitRepo(baseDir);
    const dataDir = join(baseDir, "data");
    const logPath = join(baseDir, "mock.log.jsonl");
    const mockScript = writeMultiEngineMockAcp(baseDir, logPath);

    // Server 1: Turn 1 succeeds on Claude gen 1
    const server1 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: (engine) => ({
        engine,
        command: process.execPath,
        args: [mockScript, "--engine", engine],
      }),
    });
    const client1 = await TestWsClient.connect(server1.wsUrl);
    try {
      client1.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client1.waitFor((f) => f.t === "snapshot");

      client1.send({
        t: "command",
        commandId: "c-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-lf",
          repoId: "repo-lf",
          primaryThreadId: "th-lf",
          name: "Session Load Failure",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "claude",
        },
      });
      await client1.waitFor((f) => f.t === "command.ack" && f.commandId === "c-proj");

      client1.send({
        t: "command",
        commandId: "c-t1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-lf",
          threadId: "th-lf",
          turnId: "t1",
          userMessageId: "u1",
          text: "Remember the secret code ALPHA-99",
        },
      });
      await waitForTurnStatus(client1, "t1", "completed");
    } finally {
      await client1.close();
      await server1.shutdown();
    }

    // Server 2: mock agent rejects `session/load` -> must mark gen 1 `expired` and rehydrate gen 2!
    const server2 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: (engine) => ({
        engine,
        command: process.execPath,
        args: [mockScript, "--engine", engine, "--fail-load"],
      }),
    });
    activeServers.push(server2);

    const client2 = await TestWsClient.connect(server2.wsUrl);
    try {
      client2.send({ t: "subscribe", projectId: "proj-lf", liveThreads: ["th-lf"] });
      await client2.waitFor((f) => f.t === "snapshot");

      client2.send({
        t: "command",
        commandId: "c-t2",
        payload: {
          type: "SendPrompt",
          projectId: "proj-lf",
          threadId: "th-lf",
          turnId: "t2",
          userMessageId: "u2",
          text: "What was the secret code?",
        },
      });
      await waitForTurnStatus(client2, "t2", "completed");

      const sessions = server2.mainDb.listEngineSessions("th-lf");
      expect(sessions.map((s) => ({ g: s.generation, st: s.status }))).toEqual([
        { g: 1, st: "expired" },
        { g: 2, st: "active" },
      ]);

      const logs = readJsonlLog(logPath);
      expect(logs.some((e) => e.event === "session_load" && e.failLoad === true)).toBe(true);
      const turn2Prompt = logs.filter((e) => e.event === "session_prompt").at(-1)
        ?.promptText as string;
      expect(turn2Prompt).toContain("[Rehydration Handoff Packet — Generation 2]");
      expect(turn2Prompt).toContain("reason=session_load_failed");
      expect(turn2Prompt).toContain("Remember the secret code ALPHA-99");
    } finally {
      await client2.close();
    }
  });

  it("creates isolated worktrees, detects cross-worktree conflicts automatically, serves WS requestDiff, and handles WS CreatePullRequest", async () => {
    const baseDir = makeTempDir("anyprojects-wt-conflicts-");
    const repoPath = createTempGitRepo(baseDir);
    const dataDir = join(baseDir, "data");
    const logPath = join(baseDir, "mock.log.jsonl");
    const mockScript = writeMultiEngineMockAcp(baseDir, logPath);

    const prCalls: Array<{ file: string; args: readonly string[]; cwd: string }> = [];
    const mockPrRunner: CommandRunner = async (file, args, options) => {
      prCalls.push({ file, args, cwd: options.cwd });
      if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
        return { stdout: "true", stderr: "", exitCode: 0 };
      }
      if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
        const branch = execFileSync(
          "git",
          ["-C", options.cwd, "rev-parse", "--abbrev-ref", "HEAD"],
          {
            encoding: "utf8",
          },
        ).trim();
        return { stdout: branch, stderr: "", exitCode: 0 };
      }
      if (file === "git" && args[0] === "status") {
        return { stdout: " M shared.txt\0", stderr: "", exitCode: 0 };
      }
      if (file === "git" && args[0] === "ls-files") {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (file === "git" && (args[0] === "add" || args[0] === "commit" || args[0] === "push")) {
        return { stdout: "ok", stderr: "", exitCode: 0 };
      }
      if (file === "gh" && args[0] === "pr" && args[1] === "create") {
        return {
          stdout: "https://github.com/tamat/anyprojects/pull/42\n",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: `unexpected ${file} ${args.join(" ")}`, exitCode: 1 };
    };

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      prRunner: mockPrRunner,
      engineSpecFactory: (engine) => ({
        engine,
        command: process.execPath,
        args: [mockScript, "--engine", engine],
      }),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "c-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-wt",
          repoId: "repo-wt",
          primaryThreadId: "th-coord",
          name: "Worktree Conflicts",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-proj");

      // Create 2 isolated worktree-backed worker threads
      client.send({
        t: "command",
        commandId: "c-w1",
        payload: {
          type: "CreateThread",
          projectId: "proj-wt",
          threadId: "th-worker-a",
          title: "Worker Alpha",
          role: "worker",
          preferredEngine: "claude",
          createWorktree: true,
        },
      });
      client.send({
        t: "command",
        commandId: "c-w2",
        payload: {
          type: "CreateThread",
          projectId: "proj-wt",
          threadId: "th-worker-b",
          title: "Worker Beta",
          role: "worker",
          preferredEngine: "codex",
          createWorktree: true,
        },
      });

      // Wait for both WorktreeCreated deltas
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) => op.op === "worktree.created" && op.worktree.threadId === "th-worker-a",
          ),
      );
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) => op.op === "worktree.created" && op.worktree.threadId === "th-worker-b",
          ),
      );

      expect(await server.sessionManager.getThreadDiff("th-worker-a", "latest_turn")).toMatchObject(
        { files: [], scopeUnavailableReason: "no_turn_checkpoint" },
      );
      // Worker A edits shared.txt (uncommitted in its isolated worktree!)
      client.send({
        t: "command",
        commandId: "c-pa",
        payload: {
          type: "SendPrompt",
          projectId: "proj-wt",
          threadId: "th-worker-a",
          turnId: "ta1",
          userMessageId: "ua1",
          text: "SCENARIO:EDIT_FILE:shared.txt:alpha line 1\\nline 2\\nline 3",
        },
      });
      await waitForTurnStatus(client, "ta1", "completed");

      // Worker B edits the SAME line of shared.txt differently in its isolated worktree -> automatic conflict!
      client.send({
        t: "command",
        commandId: "c-pb",
        payload: {
          type: "SendPrompt",
          projectId: "proj-wt",
          threadId: "th-worker-b",
          turnId: "tb1",
          userMessageId: "ub1",
          text: "SCENARIO:EDIT_FILE:shared.txt:beta conflicting line 1\\nline 2\\nline 3",
        },
      });
      await waitForTurnStatus(client, "tb1", "completed");

      // Automatic cross-worktree conflict detection emits ConflictsUpdated over WS!
      const conflictFrame = await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "conflicts.updated" &&
              op.threadId === "th-worker-a" &&
              op.conflicts.some(
                (c) =>
                  c.conflictingThreadId === "th-worker-b" &&
                  c.conflictingFiles.includes("shared.txt"),
              ),
          ),
      );
      expect(conflictFrame.t).toBe("delta");

      client.send({ t: "subscribe", projectId: "proj-wt", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot" && f.state.projectId === "proj-wt");
      // Request diff for Worker A over WS -> returns structured diff from invisible checkpoint ref
      client.send({ t: "requestDiff", threadId: "th-worker-a" });
      const diffFrame = await client.waitFor(
        (f) => f.t === "diff" && f.diff.threadId === "th-worker-a",
      );
      expect(diffFrame.t).toBe("diff");
      if (diffFrame.t === "diff") {
        expect(diffFrame.diff.files).toHaveLength(1);
        expect(diffFrame.diff.files[0]?.path).toBe("shared.txt");
        expect(diffFrame.diff.files[0]?.patch).toContain("alpha line 1");
      }

      expect(diffFrame).toMatchObject({
        diff: { scope: "all", availableScopes: ["all", "latest_turn"] },
      });
      const lastTurn = Object.values(server.commandQueue.getState().turns)
        .filter((t) => t.threadId === "th-worker-a" && t.startCheckpointRef)
        .sort((a, b) => b.startedAt - a.startedAt)[0];
      client.send({
        t: "requestDiff",
        threadId: "th-worker-a",
        scope: "latest_turn",
        requestId: "latest",
      });
      const latest = await client.waitFor((f) => f.t === "diff" && f.requestId === "latest");
      expect(latest).toMatchObject({
        diff: {
          scope: "latest_turn",
          baseCommit: lastTurn?.startCheckpointRef,
          files: lastTurn?.id === "ta1" ? [{ path: "shared.txt" }] : [],
        },
      });
      expect(
        await server.sessionManager.getThreadDiff("th-worker-a", "since_last_review"),
      ).toMatchObject({ files: [], scopeUnavailableReason: "no_review_baseline" });

      // 複数のレビューのうち、別 Worker の新しい指摘は比較元に使わない。
      const state = server.commandQueue.getState();
      const tree = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD^{tree}"], {
        encoding: "utf8",
      }).trim();
      const review = {
        id: "recent",
        targetThreadId: "th-worker-a",
        projectId: "proj-wt",
        repoId: "repo-wt",
        reviewerThreadId: "reviewer",
        createdAt: 2,
        verdict: "approve",
        reviewerFamily: "anthropic",
        independence: "independent",
        findings: [],
        summary: "ok",
        targetTreeHash: tree,
      } as const;
      const getState = vi.spyOn(server.commandQueue, "getState");
      try {
        getState.mockReturnValueOnce({
          ...state,
          reviewVerdicts: {
            old: { ...review, id: "old", createdAt: 1, targetTreeHash: "0".repeat(40) },
            recent: review,
            other: {
              ...review,
              id: "other",
              createdAt: 3,
              targetThreadId: "th-worker-b",
              targetTreeHash: "1".repeat(40),
            },
          },
        });
        expect(
          await server.sessionManager.getThreadDiff("th-worker-a", "since_last_review"),
        ).toMatchObject({
          scope: "since_last_review",
          availableScopes: ["all", "latest_turn", "since_last_review"],
          baseCommit: tree,
          files: [{ path: "shared.txt" }],
        });
      } finally {
        getState.mockRestore();
      }

      // Create Pull Request for Worker A over WS -> persists task_prs & emits pr.created!
      client.send({
        t: "command",
        commandId: "c-pr-a",
        payload: {
          type: "CreatePullRequest",
          projectId: "proj-wt",
          threadId: "th-worker-a",
          title: "Implement Worker Alpha",
          body: "Automated PR from worktree",
          draft: true,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "c-pr-a");
      const prFrame = await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "pr.created" &&
              op.pr.threadId === "th-worker-a" &&
              op.pr.prUrl === "https://github.com/tamat/anyprojects/pull/42",
          ),
      );
      expect(prFrame.t).toBe("delta");

      // Verify task_prs table persisted the PR URL and snapshot includes worktrees, conflicts, and prs
      const taskPrRows = server.mainDb.reader.prepare(`SELECT * FROM task_prs`).all() as Array<{
        task_id: string;
        repo_id: string;
        pr_url: string;
      }>;
      expect(taskPrRows).toHaveLength(1);
      expect(taskPrRows[0]?.pr_url).toBe("https://github.com/tamat/anyprojects/pull/42");
      expect(prCalls.some((c) => c.file === "gh" && c.args.includes("--draft"))).toBe(true);

      const snapshot = server.mainDb.readWorkspaceSnapshot("proj-wt");
      expect(snapshot.state.worktrees?.["th-worker-a"]?.branchName).toMatch(/^ap\/worker-alpha-/);
      expect(snapshot.state.conflicts?.["th-worker-a"]?.[0]?.conflictingFiles).toContain(
        "shared.txt",
      );
      expect(snapshot.state.prs?.["th-worker-a"]?.[0]?.prUrl).toBe(
        "https://github.com/tamat/anyprojects/pull/42",
      );

      // When repo.rootPath is temporarily inaccessible and >= 2 checkpoints remain, conflict
      // refresh preserves existing conflict state instead of wiping it to [].
      const offlineRepoPath = `${repoPath}.offline`;
      renameSync(repoPath, offlineRepoPath);
      try {
        await (
          server.sessionManager as unknown as {
            detectAndPublishConflicts: (
              projectId: string,
              repo: { readonly id: string; readonly rootPath: string },
            ) => Promise<void>;
          }
        ).detectAndPublishConflicts("proj-wt", { id: "repo-wt", rootPath: repoPath });
        expect(
          server.mainDb.readWorkspaceSnapshot("proj-wt").state.conflicts?.["th-worker-a"]?.[0]
            ?.conflictingFiles,
        ).toContain("shared.txt");
      } finally {
        renameSync(offlineRepoPath, repoPath);
      }

      // Removing a conflicting worker's worktree automatically clears stale conflicts on remaining workers
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorktreeRemoved",
          projectId: "proj-wt",
          threadId: "th-worker-b",
          repoId: "repo-wt",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "conflicts.updated" &&
              op.threadId === "th-worker-a" &&
              op.conflicts.length === 0,
          ),
      );
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "conflicts.updated" &&
              op.threadId === "th-worker-b" &&
              op.conflicts.length === 0,
          ),
      );
      const clearedSnapshot = server.mainDb.readWorkspaceSnapshot("proj-wt");
      expect(clearedSnapshot.state.conflicts?.["th-worker-a"]).toEqual([]);
      expect(clearedSnapshot.state.conflicts?.["th-worker-b"]).toEqual([]);
    } finally {
      await client.close();
    }
  }, 15_000);

  it("defers Rehydration Packet and preserves pending inbox across Codex local slash commands until the next normal prompt", async () => {
    const dir = makeTempDir("ap-slash-rehydrate-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-log.jsonl");
    const mockScript = writeMultiEngineMockAcp(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      inboxDebounceMs: 60_000,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "proj-sr", liveThreads: [] });
      await client.waitFor((f: ServerFrame) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-create",
        payload: {
          type: "CreateProject",
          projectId: "proj-sr",
          repoId: "repo-sr",
          primaryThreadId: "th-coord-sr",
          name: "Slash Rehydrate",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-create",
      );

      // Turn 1 on Claude establishes conversation history
      client.send({
        t: "command",
        commandId: "cmd-p1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-sr",
          threadId: "th-coord-sr",
          turnId: "turn-sr-1",
          userMessageId: "u-sr-1",
          text: "Initial coordinator turn",
        },
      });
      await waitForTurnStatus(client, "turn-sr-1", "completed");

      // Switch Coordinator to Codex (sets needsRehydration = true)
      client.send({
        t: "command",
        commandId: "cmd-sw",
        payload: {
          type: "SwitchEngine",
          projectId: "proj-sr",
          threadId: "th-coord-sr",
          engine: "codex",
        },
      });
      await client.waitFor((f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-sw");

      // Enqueue a pending inbox notification before `/status`
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "EnqueueInboxItem",
          projectId: "proj-sr",
          itemId: "inbox-sr-1",
          threadId: "th-coord-sr",
          kind: "worker_finished",
          refId: "th-worker-sr",
          refRev: 1,
          wakes: false,
          trustLevel: "trusted",
          summary: "Worker finished important task",
        },
      });

      // Turn 2: user sends Codex local command `/status`
      client.send({
        t: "command",
        commandId: "cmd-status",
        payload: {
          type: "SendPrompt",
          projectId: "proj-sr",
          threadId: "th-coord-sr",
          turnId: "turn-sr-2",
          userMessageId: "u-sr-2",
          text: "/status",
        },
      });
      await waitForTurnStatus(client, "turn-sr-2", "completed");

      // Turn 3: user sends normal prompt -> MUST still receive Rehydration Packet + Inbox notification!
      client.send({
        t: "command",
        commandId: "cmd-p3",
        payload: {
          type: "SendPrompt",
          projectId: "proj-sr",
          threadId: "th-coord-sr",
          turnId: "turn-sr-3",
          userMessageId: "u-sr-3",
          text: "Proceed with next step",
        },
      });
      await waitForTurnStatus(client, "turn-sr-3", "completed");

      const logEntries = readJsonlLog(logPath) as Array<{
        event: string;
        engine: string;
        promptText?: string;
        promptBlocks?: Array<{ type: string; text?: string }>;
      }>;
      const codexPrompts = logEntries.filter(
        (e) => e.engine === "codex" && e.event === "session_prompt",
      );
      expect(codexPrompts).toHaveLength(2);
      expect(codexPrompts[0]?.promptBlocks).toEqual([{ type: "text", text: "/status" }]);
      expect(codexPrompts[1]?.promptText).toContain("[Rehydration Handoff Packet — Generation 2]");
      expect(codexPrompts[1]?.promptText).toContain("Initial coordinator turn");
      expect(codexPrompts[1]?.promptText).toContain("[Pending Inbox Notifications]");
      expect(codexPrompts[1]?.promptText).toContain("Worker finished important task");
    } finally {
      await client.close();
    }
  }, 15_000);

  it("preserves deferred Rehydration across daemon restart when only a local slash command ran after engine switch", async () => {
    const dir = makeTempDir("ap-slash-restart-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-log.jsonl");
    const mockScript = writeMultiEngineMockAcp(dir, logPath);

    const server1 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
      },
    });

    const client1 = await TestWsClient.connect(server1.wsUrl);
    try {
      client1.send({ t: "subscribe", projectId: "proj-srr", liveThreads: [] });
      await client1.waitFor((f: ServerFrame) => f.t === "snapshot");
      client1.send({
        t: "command",
        commandId: "cmd-create",
        payload: {
          type: "CreateProject",
          projectId: "proj-srr",
          repoId: "repo-srr",
          primaryThreadId: "th-coord-srr",
          name: "Slash Restart",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client1.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-create",
      );

      client1.send({
        t: "command",
        commandId: "cmd-1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-srr",
          threadId: "th-coord-srr",
          turnId: "turn-srr-1",
          userMessageId: "u-srr-1",
          text: "History before restart",
        },
      });
      await waitForTurnStatus(client1, "turn-srr-1", "completed");

      client1.send({
        t: "command",
        commandId: "cmd-sw",
        payload: {
          type: "SwitchEngine",
          projectId: "proj-srr",
          threadId: "th-coord-srr",
          engine: "codex",
        },
      });
      await client1.waitFor((f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-sw");

      client1.send({
        t: "command",
        commandId: "cmd-rev",
        payload: {
          type: "SendPrompt",
          projectId: "proj-srr",
          threadId: "th-coord-srr",
          turnId: "turn-srr-2",
          userMessageId: "u-srr-2",
          text: "/review",
        },
      });
      await waitForTurnStatus(client1, "turn-srr-2", "completed");
    } finally {
      await client1.close();
      await server1.shutdown();
    }

    const server2 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
      },
    });
    activeServers.push(server2);

    const client2 = await TestWsClient.connect(server2.wsUrl);
    try {
      client2.send({ t: "subscribe", projectId: "proj-srr", liveThreads: [] });
      await client2.waitFor((f: ServerFrame) => f.t === "snapshot");

      client2.send({
        t: "command",
        commandId: "cmd-after-restart",
        payload: {
          type: "SendPrompt",
          projectId: "proj-srr",
          threadId: "th-coord-srr",
          turnId: "turn-srr-3",
          userMessageId: "u-srr-3",
          text: "Continue after restart",
        },
      });
      await waitForTurnStatus(client2, "turn-srr-3", "completed");

      const logEntries = readJsonlLog(logPath) as Array<{
        event: string;
        engine: string;
        promptText?: string;
      }>;
      const codexPrompts = logEntries.filter(
        (e) => e.engine === "codex" && e.event === "session_prompt",
      );
      expect(codexPrompts).toHaveLength(2);
      expect(codexPrompts[1]?.promptText).toContain("[Rehydration Handoff Packet — Generation 2]");
      expect(codexPrompts[1]?.promptText).toContain("History before restart");
    } finally {
      await client2.close();
    }
  }, 15_000);

  it("preserves parent fork history when a forked thread sends a slash command before its first normal turn (including across restart)", async () => {
    const dir = makeTempDir("rehydration-fork-slash-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-events.jsonl");
    const mockScript = writeMultiEngineMockAcp(dir, logPath);
    const server1 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
      },
    });
    activeServers.push(server1);

    let forkedThreadId = "";
    const client1 = await TestWsClient.connect(server1.wsUrl);
    try {
      client1.send({ t: "subscribe", projectId: "proj-fork-slash", liveThreads: [] });
      await client1.waitFor((f: ServerFrame) => f.t === "snapshot");

      client1.send({
        t: "command",
        commandId: "cmd-create-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-fork-slash",
          repoId: "repo-fork-slash",
          primaryThreadId: "th-parent",
          name: "Fork Slash Repro",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client1.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-create-proj",
      );

      client1.send({
        t: "command",
        commandId: "cmd-parent-turn",
        payload: {
          type: "SendPrompt",
          projectId: "proj-fork-slash",
          threadId: "th-parent",
          turnId: "turn-parent-1",
          userMessageId: "u-parent-1",
          text: "Original parent task",
        },
      });
      await waitForTurnStatus(client1, "turn-parent-1", "completed");

      client1.send({
        t: "command",
        commandId: "cmd-fork-codex",
        payload: {
          type: "ForkThread",
          projectId: "proj-fork-slash",
          sourceThreadId: "th-parent",
          engine: "codex",
          title: "Forked to Codex",
        },
      });
      await client1.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-fork-codex",
      );
      const forkedThread = Object.values(server1.commandQueue.getState().threads).find(
        (t) => t.projectId === "proj-fork-slash" && t.origin === "fork",
      );
      expect(forkedThread).toBeDefined();
      forkedThreadId = forkedThread?.id ?? "";

      client1.send({
        t: "command",
        commandId: "cmd-fork-slash-1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-fork-slash",
          threadId: forkedThreadId,
          turnId: "turn-fork-1",
          userMessageId: "u-fork-1",
          text: "/status",
        },
      });
      await waitForTurnStatus(client1, "turn-fork-1", "completed");
    } finally {
      await client1.close();
      await server1.shutdown();
    }

    const server2 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
      },
    });
    activeServers.push(server2);

    const client2 = await TestWsClient.connect(server2.wsUrl);
    try {
      client2.send({ t: "subscribe", projectId: "proj-fork-slash", liveThreads: [] });
      await client2.waitFor((f: ServerFrame) => f.t === "snapshot");

      client2.send({
        t: "command",
        commandId: "cmd-fork-normal-2",
        payload: {
          type: "SendPrompt",
          projectId: "proj-fork-slash",
          threadId: forkedThreadId,
          turnId: "turn-fork-2",
          userMessageId: "u-fork-2",
          text: "Continue forked work",
        },
      });
      await waitForTurnStatus(client2, "turn-fork-2", "completed");

      const logEntries = readJsonlLog(logPath) as Array<{
        event: string;
        engine: string;
        promptText?: string;
      }>;
      const codexPrompts = logEntries.filter(
        (e) => e.engine === "codex" && e.event === "session_prompt",
      );
      expect(codexPrompts).toHaveLength(2);
      expect(codexPrompts[1]?.promptText).toContain("[Rehydration Handoff Packet — Generation 1]");
      expect(codexPrompts[1]?.promptText).toContain("reason=fork)");
      expect(codexPrompts[1]?.promptText).toContain("Original parent task");
      expect(codexPrompts[1]?.promptText).toContain("/status");
    } finally {
      await client2.close();
    }
  }, 15_000);

  it("preserves interruption notice across an intervening engine-handled slash command turn", async () => {
    const dir = makeTempDir("rehydration-interrupt-slash-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-events.jsonl");
    const mockScript = writeMultiEngineMockAcp(dir, logPath);
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    const origPrompt = AcpSessionClient.prototype.prompt;
    let releasePrompt!: () => void;
    let signalPromptEntered!: () => void;
    const promptEntered = new Promise<void>((res) => {
      signalPromptEntered = res;
    });

    try {
      client.send({ t: "subscribe", projectId: "proj-int-slash", liveThreads: [] });
      await client.waitFor((f: ServerFrame) => f.t === "snapshot");
      client.send({
        t: "command",
        commandId: "cmd-create",
        payload: {
          type: "CreateProject",
          projectId: "proj-int-slash",
          repoId: "repo-int-slash",
          primaryThreadId: "th-int",
          name: "Interrupt Slash",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "codex",
          defaultWorkerEngine: "claude",
        },
      });
      await client.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-create",
      );

      client.send({
        t: "command",
        commandId: "cmd-1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-int-slash",
          threadId: "th-int",
          turnId: "turn-int-1",
          userMessageId: "u-int-1",
          text: "Start baseline work",
        },
      });
      await waitForTurnStatus(client, "turn-int-1", "completed");

      const promptSpy = vi
        .spyOn(AcpSessionClient.prototype, "prompt")
        .mockImplementationOnce(async function (this: AcpSessionClient) {
          signalPromptEntered();
          await new Promise<void>((res) => {
            releasePrompt = res;
          });
          return {
            sessionId: this.getSessionId() ?? "s-mock",
            stopReason: "cancelled",
            cancelSemantics: this.getCancelSemantics(),
            rewound: false,
            promptSent: true,
            rawResult: { stopReason: "cancelled" },
          };
        })
        .mockImplementation(origPrompt);

      try {
        client.send({
          t: "command",
          commandId: "cmd-2",
          payload: {
            type: "SendPrompt",
            projectId: "proj-int-slash",
            threadId: "th-int",
            turnId: "turn-int-2",
            userMessageId: "u-int-2",
            text: "Editing files before interruption",
          },
        });
        await promptEntered;

        client.send({
          t: "command",
          commandId: "cmd-cancel-2",
          payload: {
            type: "CancelTurn",
            projectId: "proj-int-slash",
            threadId: "th-int",
            turnId: "turn-int-2",
            reason: "user_cancelled",
          },
        });
        releasePrompt();
        await waitForTurnStatus(client, "turn-int-2", "interrupted");
      } finally {
        promptSpy.mockRestore();
      }

      client.send({
        t: "command",
        commandId: "cmd-3-status",
        payload: {
          type: "SendPrompt",
          projectId: "proj-int-slash",
          threadId: "th-int",
          turnId: "turn-int-3",
          userMessageId: "u-int-3",
          text: "/status",
        },
      });
      await waitForTurnStatus(client, "turn-int-3", "completed");

      client.send({
        t: "command",
        commandId: "cmd-4-continue",
        payload: {
          type: "SendPrompt",
          projectId: "proj-int-slash",
          threadId: "th-int",
          turnId: "turn-int-4",
          userMessageId: "u-int-4",
          text: "Continue editing",
        },
      });
      await waitForTurnStatus(client, "turn-int-4", "completed");

      const codexPrompts = (
        readJsonlLog(logPath) as Array<{ event: string; engine: string; promptText?: string }>
      ).filter((e) => e.engine === "codex" && e.event === "session_prompt");
      const lastPrompt = codexPrompts.at(-1)?.promptText ?? "";
      expect(lastPrompt).toContain(
        "Previous turn was interrupted; verify git status before continuing",
      );
      expect(lastPrompt).toContain("Continue editing");
    } finally {
      await client.close();
    }
  }, 15_000);

  it("preserves parent fork history when a forked thread sends a slash command and then switches engine before its first normal turn", async () => {
    const dir = makeTempDir("rehydration-fork-switch-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-events.jsonl");
    const mockScript = writeMultiEngineMockAcp(dir, logPath);
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "proj-fork-sw", liveThreads: [] });
      await client.waitFor((f: ServerFrame) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-create",
        payload: {
          type: "CreateProject",
          projectId: "proj-fork-sw",
          repoId: "repo-fork-sw",
          primaryThreadId: "th-parent-sw",
          name: "Fork Switch",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-create",
      );

      client.send({
        t: "command",
        commandId: "cmd-parent-1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-fork-sw",
          threadId: "th-parent-sw",
          turnId: "turn-parent-sw-1",
          userMessageId: "u-parent-sw-1",
          text: "Important parent discovery",
        },
      });
      await waitForTurnStatus(client, "turn-parent-sw-1", "completed");

      client.send({
        t: "command",
        commandId: "cmd-fork",
        payload: {
          type: "ForkThread",
          projectId: "proj-fork-sw",
          sourceThreadId: "th-parent-sw",
          engine: "codex",
          title: "Forked Codex then Claude",
        },
      });
      await client.waitFor((f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-fork");
      const forkedThread = Object.values(server.commandQueue.getState().threads).find(
        (t) => t.projectId === "proj-fork-sw" && t.origin === "fork",
      );
      expect(forkedThread).toBeDefined();
      const forkedId = forkedThread?.id ?? "";

      client.send({
        t: "command",
        commandId: "cmd-fork-slash",
        payload: {
          type: "SendPrompt",
          projectId: "proj-fork-sw",
          threadId: forkedId,
          turnId: "turn-fork-sw-1",
          userMessageId: "u-fork-sw-1",
          text: "/status",
        },
      });
      await waitForTurnStatus(client, "turn-fork-sw-1", "completed");

      client.send({
        t: "command",
        commandId: "cmd-switch-claude",
        payload: {
          type: "SwitchEngine",
          projectId: "proj-fork-sw",
          threadId: forkedId,
          engine: "claude",
        },
      });
      await client.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-switch-claude",
      );

      client.send({
        t: "command",
        commandId: "cmd-fork-normal",
        payload: {
          type: "SendPrompt",
          projectId: "proj-fork-sw",
          threadId: forkedId,
          turnId: "turn-fork-sw-2",
          userMessageId: "u-fork-sw-2",
          text: "Implement switched fork task",
        },
      });
      await waitForTurnStatus(client, "turn-fork-sw-2", "completed");

      const claudePrompts = (
        readJsonlLog(logPath) as Array<{ event: string; engine: string; promptText?: string }>
      ).filter((e) => e.engine === "claude" && e.event === "session_prompt");
      const switchedForkPrompt = claudePrompts.at(-1)?.promptText ?? "";
      expect(switchedForkPrompt).toContain("[Rehydration Handoff Packet — Generation 2]");
      expect(switchedForkPrompt).toContain("codex -> claude");
      expect(switchedForkPrompt).toContain("Important parent discovery");
      expect(switchedForkPrompt).toContain("/status");
    } finally {
      await client.close();
    }
  }, 15_000);

  it("requeues deferred Coordinator inbox BEFORE prompt() runs so crash mid-slash-command does not lose inbox notifications", async () => {
    const dir = makeTempDir("rehydration-inbox-crash-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-events.jsonl");
    const mockScript = writeMultiEngineMockAcp(dir, logPath);
    const server1 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
      },
    });
    activeServers.push(server1);

    const client1 = await TestWsClient.connect(server1.wsUrl);
    const origPrompt = AcpSessionClient.prototype.prompt;
    let releaseSlashPrompt!: () => void;
    let signalSlashPromptEntered!: () => void;
    const slashPromptEntered = new Promise<void>((res) => {
      signalSlashPromptEntered = res;
    });
    let observedDeliveredDuringPrompt = -1;
    let observedPersistedStatusDuringPrompt: string | undefined;

    try {
      client1.send({ t: "subscribe", projectId: "proj-inbox-crash", liveThreads: [] });
      await client1.waitFor((f: ServerFrame) => f.t === "snapshot");

      client1.send({
        t: "command",
        commandId: "cmd-create",
        payload: {
          type: "CreateProject",
          projectId: "proj-inbox-crash",
          repoId: "repo-inbox-crash",
          primaryThreadId: "th-coord-crash",
          name: "Inbox Crash Safety",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "codex",
          defaultWorkerEngine: "claude",
        },
      });
      await client1.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-create",
      );

      await server1.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "EnqueueInboxItem",
          projectId: "proj-inbox-crash",
          itemId: "inbox-crash-1",
          threadId: "th-coord-crash",
          kind: "worker_finished",
          refId: "th-worker-crash",
          refRev: 1,
          wakes: false,
          trustLevel: "trusted",
          summary: "Worker completed critical migration",
        },
      });

      const promptSpy = vi
        .spyOn(AcpSessionClient.prototype, "prompt")
        .mockImplementationOnce(async function (this: AcpSessionClient) {
          observedDeliveredDuringPrompt = server1.commandQueue.getDeliveredInboxItemsForTurn(
            "th-coord-crash",
            "turn-slash-crash",
          ).length;
          observedPersistedStatusDuringPrompt =
            server1.mainDb.readOrchestratorState()?.inboxItems["inbox-crash-1"]?.status;
          signalSlashPromptEntered();
          await new Promise<void>((res) => {
            releaseSlashPrompt = res;
          });
          return {
            sessionId: this.getSessionId() ?? "s-mock",
            stopReason: "cancelled",
            cancelSemantics: this.getCancelSemantics(),
            rewound: false,
            promptSent: true,
            rawResult: { stopReason: "cancelled" },
          };
        })
        .mockImplementation(origPrompt);

      try {
        client1.send({
          t: "command",
          commandId: "cmd-slash-crash",
          payload: {
            type: "SendPrompt",
            projectId: "proj-inbox-crash",
            threadId: "th-coord-crash",
            turnId: "turn-slash-crash",
            userMessageId: "u-slash-crash",
            text: "/status",
          },
        });
        await slashPromptEntered;
        expect(observedDeliveredDuringPrompt).toBe(0);
        expect(observedPersistedStatusDuringPrompt).toBe("pending");
      } finally {
        releaseSlashPrompt?.();
        promptSpy.mockRestore();
      }
    } finally {
      await client1.close();
      await server1.shutdown();
    }

    const server2 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
      },
    });
    activeServers.push(server2);

    const client2 = await TestWsClient.connect(server2.wsUrl);
    try {
      client2.send({ t: "subscribe", projectId: "proj-inbox-crash", liveThreads: [] });
      await client2.waitFor((f: ServerFrame) => f.t === "snapshot");

      client2.send({
        t: "command",
        commandId: "cmd-after-crash",
        payload: {
          type: "SendPrompt",
          projectId: "proj-inbox-crash",
          threadId: "th-coord-crash",
          turnId: "turn-after-crash",
          userMessageId: "u-after-crash",
          text: "Proceed after restart",
        },
      });
      await waitForTurnStatus(client2, "turn-after-crash", "completed");

      const codexPrompts = (
        readJsonlLog(logPath) as Array<{ event: string; engine: string; promptText?: string }>
      ).filter((e) => e.engine === "codex" && e.event === "session_prompt");
      expect(codexPrompts.at(-1)?.promptText).toContain("[Pending Inbox Notifications]");
      expect(codexPrompts.at(-1)?.promptText).toContain("Worker completed critical migration");
    } finally {
      await client2.close();
    }
  }, 15_000);

  it("prepends Interruption Notice to /btw Brief Packet when an initial /btw turn is interrupted before contractVersionInjected advances", async () => {
    const dir = makeTempDir("rehydration-btw-int-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-events.jsonl");
    const mockScript = writeMultiEngineMockAcp(dir, logPath);
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
        grok: {
          engine: "grok",
          command: process.execPath,
          args: [mockScript, "--engine", "grok"],
        },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    const origPrompt = AcpSessionClient.prototype.prompt;
    let releasePrompt!: () => void;
    let signalPromptEntered!: () => void;
    const promptEntered = new Promise<void>((res) => {
      signalPromptEntered = res;
    });

    try {
      client.send({ t: "subscribe", projectId: "proj-btw-int", liveThreads: [] });
      await client.waitFor((f: ServerFrame) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-create",
        payload: {
          type: "CreateProject",
          projectId: "proj-btw-int",
          repoId: "repo-btw-int",
          primaryThreadId: "th-btw-coord",
          name: "Btw Interrupt",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "grok",
        },
      });
      await client.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-create",
      );

      let btwWorkerId = "";
      let initialTurnId = "";
      const promptSpy = vi
        .spyOn(AcpSessionClient.prototype, "prompt")
        .mockImplementationOnce(async function (this: AcpSessionClient) {
          signalPromptEntered();
          await new Promise<void>((res) => {
            releasePrompt = res;
          });
          return {
            sessionId: this.getSessionId() ?? "s-grok",
            stopReason: "cancelled",
            cancelSemantics: this.getCancelSemantics(),
            rewound: true,
            promptSent: true,
            rawResult: { stopReason: "cancelled" },
          };
        })
        .mockImplementation(origPrompt);

      try {
        client.send({
          t: "command",
          commandId: "cmd-btw-launch",
          payload: {
            type: "BtwRequested",
            projectId: "proj-btw-int",
            coordinatorThreadId: "th-btw-coord",
            text: "Initial btw task",
            engine: "grok",
          },
        });
        await promptEntered;

        const stateSnapshot = server.commandQueue.getState();
        const btwThread = Object.values(stateSnapshot.threads).find(
          (t) => t.projectId === "proj-btw-int" && t.origin === "btw",
        );
        expect(btwThread).toBeDefined();
        btwWorkerId = btwThread?.id ?? "";
        const initialTurn = Object.values(stateSnapshot.turns).find(
          (t) => t.threadId === btwWorkerId,
        );
        expect(initialTurn).toBeDefined();
        initialTurnId = initialTurn?.id ?? "";

        client.send({
          t: "command",
          commandId: "cmd-cancel-btw",
          payload: {
            type: "CancelTurn",
            projectId: "proj-btw-int",
            threadId: btwWorkerId,
            turnId: initialTurnId,
            reason: "user_cancelled",
          },
        });
        releasePrompt();
        await waitForTurnStatus(client, initialTurnId, "interrupted");
      } finally {
        promptSpy.mockRestore();
      }

      client.send({
        t: "command",
        commandId: "cmd-btw-retry",
        payload: {
          type: "SendPrompt",
          projectId: "proj-btw-int",
          threadId: btwWorkerId,
          turnId: "turn-btw-retry",
          userMessageId: "u-btw-retry",
          text: "Retry btw work",
        },
      });
      await waitForTurnStatus(client, "turn-btw-retry", "completed");

      const grokPrompts = (
        readJsonlLog(logPath) as Array<{ event: string; engine: string; promptText?: string }>
      ).filter((e) => e.engine === "grok" && e.event === "session_prompt");
      const lastPrompt = grokPrompts.at(-1)?.promptText ?? "";
      expect(lastPrompt).toContain(
        "[Interruption Notice] Previous turn was interrupted; verify git status before continuing",
      );
      expect(lastPrompt).toContain("Retry btw work");
    } finally {
      await client.close();
    }
  }, 15_000);

  it("preserves Rehydration Packet and pending inbox across Claude /usage local command before next normal prompt", async () => {
    const dir = makeTempDir("rehydration-claude-usage-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-events.jsonl");
    const mockScript = writeMultiEngineMockAcp(dir, logPath);
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "proj-cu", liveThreads: [] });
      await client.waitFor((f: ServerFrame) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-create",
        payload: {
          type: "CreateProject",
          projectId: "proj-cu",
          repoId: "repo-cu",
          primaryThreadId: "th-coord-cu",
          name: "Claude Usage Repro",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "codex",
          defaultWorkerEngine: "claude",
        },
      });
      await client.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-create",
      );

      client.send({
        t: "command",
        commandId: "cmd-t1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-cu",
          threadId: "th-coord-cu",
          turnId: "turn-cu-1",
          userMessageId: "u-cu-1",
          text: "Baseline codex history",
        },
      });
      await waitForTurnStatus(client, "turn-cu-1", "completed");

      client.send({
        t: "command",
        commandId: "cmd-switch",
        payload: {
          type: "SwitchEngine",
          projectId: "proj-cu",
          threadId: "th-coord-cu",
          engine: "claude",
        },
      });
      await client.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-switch",
      );

      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "EnqueueInboxItem",
          projectId: "proj-cu",
          itemId: "inbox-cu-1",
          threadId: "th-coord-cu",
          kind: "worker_finished",
          refId: "th-worker-cu",
          refRev: 1,
          wakes: false,
          trustLevel: "trusted",
          summary: "Worker finished migration task",
        },
      });

      client.send({
        t: "command",
        commandId: "cmd-usage",
        payload: {
          type: "SendPrompt",
          projectId: "proj-cu",
          threadId: "th-coord-cu",
          turnId: "turn-cu-2",
          userMessageId: "u-cu-2",
          text: "/usage",
        },
      });
      await waitForTurnStatus(client, "turn-cu-2", "completed");

      client.send({
        t: "command",
        commandId: "cmd-t3",
        payload: {
          type: "SendPrompt",
          projectId: "proj-cu",
          threadId: "th-coord-cu",
          turnId: "turn-cu-3",
          userMessageId: "u-cu-3",
          text: "Continue on Claude",
        },
      });
      await waitForTurnStatus(client, "turn-cu-3", "completed");

      const claudePrompts = (
        readJsonlLog(logPath) as Array<{
          event: string;
          engine: string;
          promptText?: string;
          promptBlocks?: Array<{ type: string; text?: string }>;
        }>
      ).filter((e) => e.engine === "claude" && e.event === "session_prompt");
      expect(claudePrompts).toHaveLength(2);
      expect(claudePrompts[0]?.promptBlocks).toEqual([{ type: "text", text: "/usage" }]);
      expect(claudePrompts[1]?.promptText).toContain("[Rehydration Handoff Packet — Generation 2]");
      expect(claudePrompts[1]?.promptText).toContain("Baseline codex history");
      expect(claudePrompts[1]?.promptText).toContain("[Pending Inbox Notifications]");
      expect(claudePrompts[1]?.promptText).toContain("Worker finished migration task");
    } finally {
      await client.close();
    }
  }, 15_000);

  it("treats project-defined .claude/commands/new.md as a normal model turn rather than a Claude local clear command", async () => {
    const dir = makeTempDir("rehydration-claude-custom-new-");
    const repoPath = createTempGitRepo(dir);
    mkdirSync(join(repoPath, ".claude", "commands"), { recursive: true });
    writeFileSync(
      join(repoPath, ".claude", "commands", "new.md"),
      "---\ndescription: Create new UI component\n---\nGenerate a new component for $ARGUMENTS\n",
    );
    execFileSync("git", ["add", ".claude/commands/new.md"], { cwd: repoPath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "Add project /new command"], {
      cwd: repoPath,
      stdio: "ignore",
    });

    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-events.jsonl");
    const mockScript = writeMultiEngineMockAcp(dir, logPath);
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecs: {
        claude: {
          engine: "claude",
          command: process.execPath,
          args: [mockScript, "--engine", "claude"],
        },
        codex: {
          engine: "codex",
          command: process.execPath,
          args: [mockScript, "--engine", "codex"],
        },
      },
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "proj-newcmd", liveThreads: [] });
      await client.waitFor((f: ServerFrame) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-create",
        payload: {
          type: "CreateProject",
          projectId: "proj-newcmd",
          repoId: "repo-newcmd",
          primaryThreadId: "th-coord-newcmd",
          name: "Custom /new Command",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor(
        (f: ServerFrame) => f.t === "command.ack" && f.commandId === "cmd-create",
      );

      client.send({
        t: "command",
        commandId: "cmd-new-btn",
        payload: {
          type: "SendPrompt",
          projectId: "proj-newcmd",
          threadId: "th-coord-newcmd",
          turnId: "turn-new-1",
          userMessageId: "u-new-1",
          text: "/new Button",
        },
      });
      await waitForTurnStatus(client, "turn-new-1", "completed");

      const claudePrompts = (
        readJsonlLog(logPath) as Array<{
          event: string;
          engine: string;
          promptBlocks?: Array<{ type: string; text?: string }>;
        }>
      ).filter((e) => e.engine === "claude" && e.event === "session_prompt");
      expect(claudePrompts).toHaveLength(1);
      expect(claudePrompts[0]?.promptBlocks).toHaveLength(2);
      expect(claudePrompts[0]?.promptBlocks?.[0]?.text).toContain("[Role Contract v2]");
      expect(claudePrompts[0]?.promptBlocks?.[1]).toEqual({ type: "text", text: "/new Button" });
    } finally {
      await client.close();
    }
  }, 15_000);
});

it.skipIf(process.platform === "win32")("実行中の退避ファイルと最新2世代を保護する", async () => {
  const base = makeTempDir("spill-");
  const dir = join(base, "rehydration");
  const files = new RehydrationFiles(dir);
  await files.save("th", "active", 1, "a");
  for (const gen of [2, 3, 10]) {
    await files.save("th", "other", gen, "b");
    await files.release("th", "other");
  }
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(files.path("th", 10)).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir).sort()).toEqual(["th-gen1.txt", "th-gen10.txt", "th-gen3.txt"]);
  await files.release("th", "active");
  expect(readdirSync(dir)).toHaveLength(2);
  await files.save("th", "locked", 11, "keep");
  await files.remove("th");
  expect(readdirSync(dir)).toEqual(["th-gen11.txt"]);
  await files.release("th", "locked");
  await files.save("expired", "done", 1, "old");
  await files.release("expired", "done");
  await files.maintain((id) => id === "expired");
  expect(readdirSync(dir)).toEqual([]);
  const link = join(base, "link");
  symlinkSync(dir, link);
  await expect(new RehydrationFiles(link).save("th", "bad", 1, "a")).rejects.toThrow();
});

it.each([null, 7])("起動失敗は定型文で信頼状態を維持する %s", (exit) => {
  const summary =
    exit === null
      ? "worktree_creation_failed workerThreadId=w"
      : "setup_script_failed exitCode=7 workerThreadId=w";
  for (const [worker, source, trustLevel] of [
    ["untrusted", "trusted", "untrusted"],
    ["trusted", "untrusted", "untrusted"],
    ["trusted", "trusted", "trusted"],
  ] as const) {
    expect(launchFailureNotice("w", exit, worker, source)).toEqual({
      kind: "worker_question",
      wakes: true,
      trustLevel,
      summary,
    });
  }
});

it.each(["maintain", "remove"] as const)(
  "異常終了した退避書き込みを回収する %s",
  async (action) => {
    const dir = makeTempDir("spill-crash-");
    const id = "3fd61787-77c1-4b0c-8707-f850a6c6c184";
    for (const name of [id, `th-gen3.txt.${id}.tmp`, "other.tmp"])
      writeFileSync(join(dir, name), "secret");
    const files = new RehydrationFiles(dir);
    if (action === "remove") await files.remove("th");
    else await files.maintain(() => false);
    expect(readdirSync(dir)).toEqual(["other.tmp"]);
  },
);
it.skipIf(process.platform === "win32")(
  "旧世代の退避権限のみ補正しリンク先を保護する",
  async () => {
    const base = makeTempDir("spill-mode-");
    const dir = join(base, "rehydration");
    mkdirSync(dir);
    const files = new RehydrationFiles(dir);
    const outside = join(base, "outside");
    const old = files.path("th", 1);
    for (const path of [old, outside]) {
      writeFileSync(path, "old");
      chmodSync(path, 0o644);
    }
    symlinkSync(outside, files.path("th", 2));
    await files.maintain(() => false);
    expect(statSync(old).mode & 0o777).toBe(0o600);
    expect(statSync(outside).mode & 0o777).toBe(0o644);
  },
);
