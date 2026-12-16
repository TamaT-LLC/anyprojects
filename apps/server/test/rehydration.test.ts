import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
    log({ event: "initialize" });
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
          { id: "model", category: "model", currentValue: spawnModel ?? "default", options: [{ value: "claude-sonnet-4-5", name: "Sonnet (test)" }] },
          { id: "reasoning_effort", category: "thought_level", currentValue: spawnEffort ?? "medium", options: [{ value: "high", name: "High" }] },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    log({ event: "session_load", sessionId: msg.params?.sessionId, failLoad });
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
    log({ event: "session_prompt", sessionId, promptText });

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
        expect(s.contractVersionInjected).toBe(1);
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
      ).toContain("[Role Contract v1]");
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
    const repoPath = createTempGitRepo(baseDir);
    const dataDir = join(baseDir, "data");
    const logPath = join(baseDir, "mock.log.jsonl");
    const mockScript = writeMultiEngineMockAcp(baseDir, logPath);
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
          text: "Claude turn 1",
        },
      });
      await waitForTurnStatus(client, "tc1", "completed");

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
            models: [{ id: "claude-sonnet-4-5", label: "Sonnet (test)" }],
            efforts: ["high"],
          },
        },
      });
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
          text: "Claude default",
        },
      });
      await waitForTurnStatus(client, "tc3", "completed");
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
});
