import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineSpawnStagger } from "@anyprojects/acp-adapters";
import type { ClientFrame, EngineId, ServerFrame } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createIsolatedGitEnv } from "../src/git/index.js";
import { OrchestratorError } from "../src/orchestrator/state-machine.js";
import { type AnyProjectsServerHandle, startAnyProjectsServer } from "../src/server.js";

function runGitSync(args: readonly string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    env: createIsolatedGitEnv(),
  });
}

const tempDirs: string[] = [];
const activeServers: AnyProjectsServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempGitRepo(baseDir: string): string {
  const repoPath = join(baseDir, "repo");
  const emptyExcludesFile = join(baseDir, "empty-excludes");
  writeFileSync(emptyExcludesFile, "", "utf8");
  runGitSync(["init", "-b", "main", repoPath]);
  runGitSync(["-C", repoPath, "config", "core.excludesFile", emptyExcludesFile]);
  runGitSync(["-C", repoPath, "config", "user.name", "Phase4 Test"]);
  runGitSync(["-C", repoPath, "config", "user.email", "phase4@anyprojects.local"]);
  writeFileSync(join(repoPath, "README.md"), "phase4 baseline\n", "utf8");
  writeFileSync(join(repoPath, ".env.example"), "API_MODE=test\n", "utf8");
  runGitSync(["-C", repoPath, "add", "."]);
  runGitSync(["-C", repoPath, "commit", "-m", "init"]);
  return repoPath;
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
    timeoutMs = 15_000,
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
              `Timed out waiting for WS frame (received ${this.frames.length}, last=${JSON.stringify(this.frames.slice(-3))})`,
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

interface MockLogEntry {
  readonly engine: string;
  readonly event: string;
  readonly cwd: string;
  readonly roleEnv: string | null;
  readonly readOnlyEnv: string | null;
  readonly prompt?: string;
  readonly sessionId?: string;
  readonly meta?: Record<string, unknown>;
  readonly decision?: unknown;
}

function readLog(logPath: string): MockLogEntry[] {
  if (!existsSync(logPath)) {
    return [];
  }
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as MockLogEntry);
}

/**
 * Deterministic mock ACP v1 agent exercising Phase 4 scenarios:
 * - `HOLD_COORDINATOR`: holds turn open until `session/cancel`
 * - `WRITE_FILE:<name>:<content>`: writes file inside cwd before completing
 * - `READONLY_PROBE`: requests `edit` permission and logs the decision
 * - `QUOTA_429_ON:<engine>`: writes `progress-<engine>.txt` then returns JSON-RPC 429 QuotaExceededError
 */
function writePhase4MockAcp(dir: string, logPath: string): string {
  const scriptPath = join(dir, "mock-phase4-acp.mjs");
  const script = `
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const LOG_PATH = ${JSON.stringify(logPath)};
const ENGINE = process.argv[2] || "mock";
const SUPPORTS_FORK = process.argv[3] === "1";

const log = (entry) =>
  appendFileSync(
    LOG_PATH,
    JSON.stringify({
      engine: ENGINE,
      cwd: process.cwd(),
      roleEnv: process.env.ANYPROJECTS_ROLE ?? null,
      readOnlyEnv: process.env.ANYPROJECTS_READ_ONLY ?? null,
      ...entry,
    }) + "\\n",
    "utf8",
  );

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activeSessionId = null;
let heldPromptId = null;
let permSeq = 1;
const pendingPerms = new Map();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Handle response to server-initiated session/request_permission
  if (msg.id !== undefined && !msg.method && pendingPerms.has(msg.id)) {
    const resolver = pendingPerms.get(msg.id);
    pendingPerms.delete(msg.id);
    resolver(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    log({ event: "initialize" });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: ENGINE, version: "1.0.0" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            load: true,
            ...(SUPPORTS_FORK ? { fork: true } : {}),
          },
        },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    activeSessionId = ENGINE + "-sess-" + process.pid;
    log({ event: "session/new", sessionId: activeSessionId });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeSessionId } });
    return;
  }

  if (msg.method === "session/load") {
    activeSessionId = msg.params?.sessionId || (ENGINE + "-loaded-" + process.pid);
    log({ event: "session/load", sessionId: activeSessionId, meta: msg.params?._meta });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeSessionId } });
    return;
  }

  if (msg.method === "session/cancel") {
    log({ event: "session/cancel", sessionId: activeSessionId });
    if (heldPromptId !== null) {
      const id = heldPromptId;
      heldPromptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const promptText = promptBlocks.map((b) => b.text || "").join("");
    log({ event: "session/prompt", sessionId: activeSessionId, prompt: promptText });

    if ((process.env.ANYPROJECTS_ROLE === "coordinator" && promptText.includes("HOLD_COORDINATOR")) || promptText.includes("HOLD_WORKER")) {
      heldPromptId = msg.id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Holding..." } },
        },
      });
      return;
    }

    if (promptText.includes("QUOTA_429_ON:" + ENGINE)) {
      writeFileSync(join(process.cwd(), "progress-" + ENGINE + ".txt"), "partial work by " + ENGINE + "\\n", "utf8");
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: 429, message: "429 rate limit exceeded for " + ENGINE },
      });
      return;
    }

    const requestSeparator = "\\n\\n---\\n\\n";
    const currentRequestText = promptText.includes(requestSeparator)
      ? promptText.slice(promptText.lastIndexOf(requestSeparator) + requestSeparator.length)
      : promptText;

    const writeMatch = currentRequestText.match(/WRITE_FILE:([A-Za-z0-9._-]+):([A-Za-z0-9._-]+)/);
    if (writeMatch) {
      const fileName = writeMatch[1].replace("ENGINE", ENGINE);
      const body = writeMatch[2].replace("ENGINE", ENGINE);
      writeFileSync(join(process.cwd(), fileName), body + "\\n", "utf8");
    }

    if (
      promptText.includes("READONLY_PROBE") ||
      currentRequestText.includes("PERM_BEFORE_END")
    ) {
      const reqId = "perm-" + (permSeq++);
      pendingPerms.set(reqId, (res) => {
        log({ event: "permission_outcome", sessionId: activeSessionId, decision: res });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answer complete." } },
          },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      });
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: activeSessionId,
          toolCall: {
            toolCallId: "tc-edit-1",
            title: currentRequestText.includes("PERM_BEFORE_END") ? "Run command" : "Edit file",
            kind: currentRequestText.includes("PERM_BEFORE_END") ? "execute" : "edit",
            rawInput: currentRequestText.includes("PERM_BEFORE_END")
              ? { command: "echo test" }
              : { path: "README.md" },
          },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Completed by " + ENGINE },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

function buildEngineSpecFactory(scriptPath: string) {
  return (engine: EngineId) => ({
    engine,
    command: process.execPath,
    args: [scriptPath, engine, engine === "grok" ? "0" : "1"],
  });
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

describe("Phase 4 E2E — /btw, /fork Arena, Reminders, and Circuit Breaker Quota Failover", () => {
  it("E2E 1: /btw runs non-blocking while Coordinator is busy, injects 7-section Brief Packet, supports readOnly without worktree, and branches --from worker checkpoint", async () => {
    const dir = makeTempDir("anyprojects-p4-e2e-btw-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-create-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-btw",
          repoId: "repo-btw",
          primaryThreadId: "coord-btw",
          name: "BtwE2E",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-create-proj");

      // Hold Coordinator busy on a long turn
      client.send({
        t: "command",
        commandId: "cmd-coord-hold",
        payload: {
          type: "SendPrompt",
          projectId: "proj-btw",
          threadId: "coord-btw",
          userMessageId: "coord-u1",
          text: "HOLD_COORDINATOR Discussing login refactor for @README.md",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some((op) => op.op === "turn.upserted" && op.turn.status === "streaming"),
      );

      // Launch /btw while Coordinator is actively streaming -> MUST run and finish immediately!
      client.send({
        t: "command",
        commandId: "cmd-btw-1",
        payload: {
          type: "BtwRequested",
          projectId: "proj-btw",
          coordinatorThreadId: "coord-btw",
          text: "WRITE_FILE:btw-note.txt:from-btw Fix @README.md typo",
          mentions: ["@README.md"],
          engine: "codex",
        },
      });

      let btwWorkerId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (op.op === "btw.spawned") {
            btwWorkerId = op.chip.workerThreadId;
            return true;
          }
        }
        return false;
      });
      expect(btwWorkerId.length).toBeGreaterThan(0);

      // Wait for /btw worker turn to complete while Coordinator is STILL busy!
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === btwWorkerId &&
              op.turn.status === "completed",
          ),
      );

      // Coordinator is still running (never blocked or interrupted by /btw!)
      expect(server.commandQueue.getState().threads["coord-btw"]?.status).toBe("running");

      // Coordinator inbox has wakes=false btw_spawned
      const btwInbox = Object.values(server.commandQueue.getState().inboxItems).find(
        (i) => i.kind === "btw_spawned" && i.refId === btwWorkerId,
      );
      expect(btwInbox?.wakes).toBe(false);

      // Inspect logged Brief Packet delivered to the /btw worker: all 7 sections present!
      const logs = readLog(logPath);
      const btwPromptEntry = logs.find(
        (e) =>
          e.event === "session/prompt" &&
          e.engine === "codex" &&
          e.prompt?.includes("Brief Packet"),
      );
      expect(btwPromptEntry?.prompt).toContain("## 1. Worker Role Contract");
      expect(btwPromptEntry?.prompt).toContain("## 2. Shared Context Snapshot");
      expect(btwPromptEntry?.prompt).toContain("## 3. /btw Instruction & Resolved @file Mentions");
      expect(btwPromptEntry?.prompt).toContain("## 4. Recent Coordinator Conversation Excerpt");
      expect(btwPromptEntry?.prompt).toContain("Discussing login refactor");
      expect(btwPromptEntry?.prompt).toContain("## 5. Selected Worker Checkpoint Summary");
      expect(btwPromptEntry?.prompt).toContain("## 6. Active Workers & Modified Files");
      expect(btwPromptEntry?.prompt).toContain("## 7. Base Commit & Completion Contract");
      const btwWt = server.mainDb.getThreadWorktree(btwWorkerId);
      expect(btwWt).not.toBeNull();
      expect(btwWt?.worktreePath).not.toBe(repoPath);
      expect(btwPromptEntry?.prompt).toContain(join(btwWt?.worktreePath ?? "", "README.md"));

      // Branch a second /btw using --from <btwWorkerId> checkpoint ref -> inherits `btw-note.txt`!
      client.send({
        t: "command",
        commandId: "cmd-btw-from",
        payload: {
          type: "BtwRequested",
          projectId: "proj-btw",
          coordinatorThreadId: "coord-btw",
          text: "Follow up on stacked branch",
          fromThreadId: btwWorkerId,
          engine: "codex",
        },
      });
      let stackedWorkerId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (op.op === "btw.spawned" && op.chip.workerThreadId !== btwWorkerId) {
            stackedWorkerId = op.chip.workerThreadId;
            return true;
          }
        }
        return false;
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === stackedWorkerId &&
              op.turn.status === "completed",
          ),
      );
      const stackedWt = server.mainDb.getThreadWorktree(stackedWorkerId);
      expect(stackedWt).not.toBeNull();
      expect(existsSync(join(stackedWt?.worktreePath ?? "", "btw-note.txt"))).toBe(true);

      // Launch /btw --read-only (no worktree created + mechanical write denial)
      client.send({
        t: "command",
        commandId: "cmd-btw-ro",
        payload: {
          type: "BtwRequested",
          projectId: "proj-btw",
          coordinatorThreadId: "coord-btw",
          text: "READONLY_PROBE Explain retry behavior",
          engine: "grok",
          readOnly: true,
        },
      });
      let roWorkerId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (op.op === "btw.spawned" && op.chip.readOnly === true) {
            roWorkerId = op.chip.workerThreadId;
            return true;
          }
        }
        return false;
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === roWorkerId &&
              op.turn.status === "completed",
          ),
      );

      // Confirm NO worktree was created for read-only /btw and write permission was denied!
      expect(server.mainDb.getThreadWorktree(roWorkerId)).toBeNull();
      // Turn 2 on plain read-only /btw (after turn 1 created a checkpoint) must STILL succeed!
      const roCheckpointRef =
        server.commandQueue.getState().threads[roWorkerId]?.latestCheckpointRef;
      expect(typeof roCheckpointRef === "string" && roCheckpointRef.trim().length > 0).toBe(true);
      client.send({
        t: "command",
        commandId: "cmd-btw-ro-turn2",
        payload: {
          type: "SendPrompt",
          projectId: "proj-btw",
          threadId: roWorkerId,
          turnId: "turn-btw-ro-2",
          userMessageId: "u-btw-ro-t2",
          text: "Second question without --from",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === roWorkerId &&
              op.turn.id === "turn-btw-ro-2" &&
              op.turn.status === "completed",
          ),
      );

      const postLogs = readLog(logPath);
      const roPrompt = postLogs.find(
        (e) =>
          e.event === "session/prompt" &&
          e.engine === "grok" &&
          e.prompt?.includes("READONLY_PROBE"),
      );
      expect(roPrompt?.readOnlyEnv).toBe("1");
      expect(roPrompt?.prompt).toContain("Read-Only Quick Answer");
      const permOutcome = postLogs.find(
        (e) => e.event === "permission_outcome" && e.engine === "grok",
      );
      expect(JSON.stringify(permOutcome?.decision)).toContain("reject_once");

      // Launch /btw --read-only --from <btwWorkerId> -> MUST create detached read-only worktree at btwWorkerId's checkpoint!
      client.send({
        t: "command",
        commandId: "cmd-btw-ro-from",
        payload: {
          type: "BtwRequested",
          projectId: "proj-btw",
          coordinatorThreadId: "coord-btw",
          text: "Inspect @btw-note.txt from checkpoint",
          mentions: ["@btw-note.txt"],
          fromThreadId: btwWorkerId,
          engine: "codex",
          readOnly: true,
        },
      });
      let roFromWorkerId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (
            op.op === "btw.spawned" &&
            op.chip.readOnly === true &&
            op.chip.workerThreadId !== roWorkerId
          ) {
            roFromWorkerId = op.chip.workerThreadId;
            return true;
          }
        }
        return false;
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === roFromWorkerId &&
              op.turn.status === "completed",
          ),
      );
      const roFromWt = server.mainDb.getThreadWorktree(roFromWorkerId);
      expect(roFromWt).not.toBeNull();
      expect(roFromWt?.branchName).toBeNull();
      expect(existsSync(join(roFromWt?.worktreePath ?? "", "btw-note.txt"))).toBe(true);

      // Cancel held Coordinator turn cleanly
      client.send({
        t: "command",
        commandId: "cmd-cancel-coord",
        payload: {
          type: "CancelTurn",
          projectId: "proj-btw",
          threadId: "coord-btw",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-cancel-coord");
    } finally {
      await client.close();
    }
  }, 20_000);

  it("Compare はセットアップ失敗後も起動を続け、終了コードを再接続後も表示する", async () => {
    const dir = makeTempDir("ap-startup-");
    const repoPath = createTempGitRepo(dir);
    const server = await startAnyProjectsServer({
      dataDir: join(dir, "data"),
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      engineSpecFactory: buildEngineSpecFactory(writePhase4MockAcp(dir, join(dir, "mock.log"))),
    });
    activeServers.push(server);
    const projectId = "startup";
    const queue = server.commandQueue;
    await queue.enqueueClientCommand("create", {
      type: "CreateProject",
      projectId,
      primaryThreadId: "coord",
      name: "startup",
      repoId: "repo",
      rootPath: repoPath,
      defaultBaseBranch: "main",
    });
    await queue.enqueueClientCommand("settings", {
      type: "UpdateProjectSettings",
      projectId,
      worktreeSetupScript: process.platform === "win32" ? "exit /b 7" : "exit 7",
    });
    const phases = new Map<string, string[]>();
    const off = queue.onCommitted(({ ops }) => {
      for (const op of ops) {
        if (op.op !== "thread.upserted" || !op.thread.startup) continue;
        const list = phases.get(op.thread.id) ?? [];
        list.push(op.thread.startup.phase);
        phases.set(op.thread.id, list);
      }
    });
    try {
      const arena = await server.sessionManager.startArena("compare", {
        type: "StartArena",
        projectId,
        sourceThreadId: "coord",
        title: "test",
        engines: ["claude", "codex"],
        prompt: "test",
      });
      const ids = Object.values(arena.state.arenas)[0]?.workerThreadIds ?? [];
      expect(ids).toHaveLength(2);
      await vi.waitFor(
        () => {
          const snapshot = server.mainDb.readWorkspaceSnapshot(projectId).state;
          for (const id of ids) {
            expect(snapshot.threads[id]?.startup).toEqual({
              phase: "launch_failed",
              reason: "setup",
              exitCode: 7,
            });
            expect(server.mainDb.listTurnsForThread(id).map((t) => t.status)).toEqual([
              "completed",
            ]);
            expect(server.mainDb.getThreadWorktree(id)).not.toBeNull();
            expect(queue.hasActiveTurnForThread(id)).toBe(false);
            expect(phases.get(id)).toContain("running_setup");
            expect(phases.get(id)?.at(-1)).toBe("launch_failed");
          }
        },
        { timeout: 10000 },
      );
      expect(
        [...phases.values()].some(
          (list) => list[0] === "waiting_on_lock" && list.includes("running_setup"),
        ),
      ).toBe(true);
    } finally {
      off();
    }
  }, 20000);
  it("E2E 2: StartArena executes worktreeSetupScript with identical baseCommit/contextVersion, AdoptArenaWinner merges winner + removes loser worktree + rejects double adopt, and /fork rehydrates cross-engine", async () => {
    const dir = makeTempDir("anyprojects-p4-e2e-arena-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-arena",
          repoId: "repo-arena",
          primaryThreadId: "coord-arena",
          name: "ArenaE2E",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-proj");

      // Configure worktreeSetupScript via UpdateProjectSettings
      client.send({
        t: "command",
        commandId: "cmd-settings",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-arena",
          worktreeSetupScript:
            process.platform === "win32" ? "copy .env.example .env" : "cp .env.example .env",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-settings");

      // Seed a known Shared Context entry before StartArena so fairness check verifies exact version delivery
      client.send({
        t: "command",
        commandId: "cmd-ctx",
        payload: {
          type: "AppendContextEntry",
          projectId: "proj-arena",
          entryId: "entry-arena-1",
          docName: "decisions",
          title: "Cache Contract",
          body: "SHARED_CONTEXT_CACHE_V1",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-ctx");

      // Launch Arena competing claude vs codex
      client.send({
        t: "command",
        commandId: "cmd-arena",
        payload: {
          type: "StartArena",
          projectId: "proj-arena",
          sourceThreadId: "coord-arena",
          title: "Cache Layer",
          prompt: "WRITE_FILE:impl-ENGINE.txt:winner-ENGINE Build cache layer",
          engines: ["claude", "codex"],
        },
      });

      let arenaId = "";
      let workerIds: readonly string[] = [];
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (op.op === "arena.upserted" && op.arena.status === "running") {
            arenaId = op.arena.id;
            workerIds = op.arena.workerThreadIds;
            return true;
          }
        }
        return false;
      });
      expect(workerIds).toHaveLength(2);

      // Wait for Arena to transition to "ready" after both competing workers complete
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "arena.upserted" && op.arena.id === arenaId && op.arena.status === "ready",
          ),
      );

      const winnerId = workerIds[1] ?? ""; // codex
      const loserId = workerIds[0] ?? ""; // claude
      for (const id of workerIds)
        expect(
          server.mainDb.readWorkspaceSnapshot("proj-arena").state.threads[id]?.startup,
        ).toBeNull();
      const wtWinner = server.mainDb.getThreadWorktree(winnerId);
      const wtLoser = server.mainDb.getThreadWorktree(loserId);
      expect(wtWinner).not.toBeNull();
      expect(wtLoser).not.toBeNull();

      // Fairness check: identical baseCommit, identical Shared Context v1, AND both ran worktreeSetupScript (`.env` created!)
      expect(wtWinner?.baseCommit).toBe(wtLoser?.baseCommit);
      expect(existsSync(join(wtWinner?.worktreePath ?? "", ".env"))).toBe(true);
      expect(existsSync(join(wtLoser?.worktreePath ?? "", ".env"))).toBe(true);
      expect(existsSync(join(wtWinner?.worktreePath ?? "", "impl-codex.txt"))).toBe(true);
      expect(existsSync(join(wtLoser?.worktreePath ?? "", "impl-claude.txt"))).toBe(true);
      const arenaLogs = readLog(logPath).filter((e) => e.event === "session/prompt");
      const claudeArenaLog = arenaLogs.find((e) => e.engine === "claude");
      const codexArenaLog = arenaLogs.find((e) => e.engine === "codex");
      expect(claudeArenaLog?.prompt).toContain("[Shared Context v1]");
      expect(codexArenaLog?.prompt).toContain("[Shared Context v1]");
      expect(claudeArenaLog?.prompt).toContain("SHARED_CONTEXT_CACHE_V1");
      expect(codexArenaLog?.prompt).toContain("SHARED_CONTEXT_CACHE_V1");

      const loserWorktreePath = wtLoser?.worktreePath ?? "";

      // Reusing a commandId committed for another command (cmd-ctx) MUST reject BEFORE git adopt mutations!
      client.send({
        t: "command",
        commandId: "cmd-ctx",
        payload: {
          type: "AdoptArenaWinner",
          projectId: "proj-arena",
          arenaGroupId: arenaId,
          winnerThreadId: winnerId,
          strategy: "merge",
        },
      });
      const reusedIdErr = await client.waitFor(
        (f) => f.t === "command.error" && f.commandId === "cmd-ctx",
      );
      expect(reusedIdErr.t === "command.error" && reusedIdErr.code).toBe("INVALID_STATE");
      expect(server.commandQueue.getState().arenas[arenaId]?.status).toBe("ready");
      expect(existsSync(join(repoPath, "impl-codex.txt"))).toBe(false);

      // Adopt codex while pausing git adoption mid-flight -> competing adoption while in progress MUST fail with INVALID_STATE!
      const origAdoptWorktreeBranch = server.gitWorktree.adoptWorktreeBranch.bind(
        server.gitWorktree,
      );
      let signalAdoptEntered!: () => void;
      const adoptEntered = new Promise<void>((resolve) => {
        signalAdoptEntered = resolve;
      });
      let releaseAdopt!: () => void;
      const adoptGate = new Promise<void>((resolve) => {
        releaseAdopt = resolve;
      });
      (
        server.gitWorktree as {
          adoptWorktreeBranch: typeof server.gitWorktree.adoptWorktreeBranch;
        }
      ).adoptWorktreeBranch = async (...args) => {
        signalAdoptEntered();
        await adoptGate;
        return origAdoptWorktreeBranch(...args);
      };

      try {
        client.send({
          t: "command",
          commandId: "cmd-adopt",
          payload: {
            type: "AdoptArenaWinner",
            projectId: "proj-arena",
            arenaGroupId: arenaId,
            winnerThreadId: winnerId,
            strategy: "merge",
          },
        });
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (err?: Error) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          };
          const timer = setTimeout(
            () => finish(new Error("Timed out waiting for adoptWorktreeBranch")),
            5_000,
          );
          void adoptEntered.then(() => finish());
          void client
            .waitFor(
              (f) => (f.t === "command.error" && f.commandId === "cmd-adopt") || settled,
              5_000,
            )
            .then(
              (f) => {
                if (!settled && f.t === "command.error" && f.commandId === "cmd-adopt") {
                  finish(new Error(`cmd-adopt failed before reaching git: ${f.message}`));
                }
              },
              (err) => finish(err instanceof Error ? err : new Error(String(err))),
            );
        });
        expect(server.commandQueue.getState().arenas[arenaId]?.status).not.toBe("adopted");

        // Same commandId for a DIFFERENT target while cmd-adopt is in progress MUST reject immediately
        await expect(
          server.sessionManager.adoptArenaWinner("cmd-adopt", {
            type: "AdoptArenaWinner",
            projectId: "proj-arena",
            arenaGroupId: arenaId,
            winnerThreadId: loserId,
            strategy: "merge",
          }),
        ).rejects.toThrow(/already in progress for another Arena operation/);

        client.send({
          t: "command",
          commandId: "cmd-adopt-concurrent",
          payload: {
            type: "AdoptArenaWinner",
            projectId: "proj-arena",
            arenaGroupId: arenaId,
            winnerThreadId: loserId,
            strategy: "merge",
          },
        });
        const concurrentErr = await client.waitFor(
          (f) => f.t === "command.error" && f.commandId === "cmd-adopt-concurrent",
        );
        expect(concurrentErr.t === "command.error" && concurrentErr.code).toBe("INVALID_STATE");
        expect(concurrentErr.t === "command.error" && concurrentErr.message).toMatch(
          /in progress/i,
        );
        expect(server.commandQueue.getState().arenas[arenaId]?.status).not.toBe("adopted");
      } finally {
        releaseAdopt();
        (
          server.gitWorktree as {
            adoptWorktreeBranch: typeof server.gitWorktree.adoptWorktreeBranch;
          }
        ).adoptWorktreeBranch = origAdoptWorktreeBranch;
      }
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-adopt");

      // Wait for loser REMOVE_WORKTREE outbox to remove loser worktree from disk
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some((op) => op.op === "worktree.removed" && op.threadId === loserId),
      );

      expect(existsSync(loserWorktreePath)).toBe(false);
      expect(server.commandQueue.getState().arenas[arenaId]?.status).toBe("adopted");
      expect(server.commandQueue.getState().arenas[arenaId]?.winnerThreadId).toBe(winnerId);
      expect(server.commandQueue.getState().threads[loserId]?.status).toBe("archived");

      // Verify winner's file is now merged into main repository checkout!
      expect(existsSync(join(repoPath, "impl-codex.txt"))).toBe(true);
      expect(readFileSync(join(repoPath, "impl-codex.txt"), "utf8").trim()).toBe("winner-codex");

      // Re-sending the SAME commandId MUST return an idempotent command.ack (dropped-ACK retry safety)
      const prevAdoptResponses = client.frames.filter(
        (f) => (f.t === "command.ack" || f.t === "command.error") && f.commandId === "cmd-adopt",
      ).length;
      client.send({
        t: "command",
        commandId: "cmd-adopt",
        payload: {
          type: "AdoptArenaWinner",
          projectId: "proj-arena",
          arenaGroupId: arenaId,
          winnerThreadId: winnerId,
          strategy: "merge",
        },
      });
      await client.waitFor(
        (_f, all) =>
          all.filter(
            (x) =>
              (x.t === "command.ack" || x.t === "command.error") && x.commandId === "cmd-adopt",
          ).length > prevAdoptResponses,
      );
      const latestAdoptResponse = client.frames
        .filter(
          (x) => (x.t === "command.ack" || x.t === "command.error") && x.commandId === "cmd-adopt",
        )
        .at(-1);
      expect(latestAdoptResponse?.t).toBe("command.ack");

      // Double adoption with a NEW commandId MUST be rejected with INVALID_STATE
      client.send({
        t: "command",
        commandId: "cmd-adopt-twice",
        payload: {
          type: "AdoptArenaWinner",
          projectId: "proj-arena",
          arenaGroupId: arenaId,
          winnerThreadId: loserId,
        },
      });
      const dupErr = await client.waitFor(
        (f) => f.t === "command.error" && f.commandId === "cmd-adopt-twice",
      );
      expect(dupErr.t === "command.error" && dupErr.code).toBe("INVALID_STATE");

      // Cross-engine /fork (codex winner -> grok, which has caps.fork === false -> deterministic Rehydration)
      client.send({
        t: "command",
        commandId: "cmd-fork-grok",
        payload: {
          type: "ForkThread",
          projectId: "proj-arena",
          sourceThreadId: winnerId,
          engine: "grok",
          title: "Forked to Grok",
        },
      });
      let forkedId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (op.op === "thread.upserted" && op.thread.origin === "fork") {
            forkedId = op.thread.id;
            return true;
          }
        }
        return false;
      });
      expect(forkedId.length).toBeGreaterThan(0);

      client.send({
        t: "command",
        commandId: "cmd-fork-prompt",
        payload: {
          type: "SendPrompt",
          projectId: "proj-arena",
          threadId: forkedId,
          userMessageId: "fork-u1",
          text: "Continue from fork",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === forkedId &&
              op.turn.status === "completed",
          ),
      );
      const forkPromptLog = readLog(logPath).find(
        (e) => e.event === "session/prompt" && e.engine === "grok",
      );
      expect(forkPromptLog?.prompt).toContain("[Rehydration Handoff Packet");
      expect(forkPromptLog?.prompt).toContain("reason=fork");
      expect(forkPromptLog?.prompt).toContain("Build cache layer");
      const forkWt = server.mainDb.getThreadWorktree(forkedId);
      expect(forkWt).not.toBeNull();
      expect(existsSync(join(forkWt?.worktreePath ?? "", "impl-grok.txt"))).toBe(false);

      // Same-engine /fork (claude -> claude) MUST fall back to Rehydration when session/load echoes parent sessionId (F12)
      client.send({
        t: "command",
        commandId: "cmd-fork-same-engine",
        payload: {
          type: "ForkThread",
          projectId: "proj-arena",
          sourceThreadId: winnerId,
          engine: "codex",
          title: "Fork Same Engine Fallback",
        },
      });
      let sameForkId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (
            op.op === "thread.upserted" &&
            op.thread.origin === "fork" &&
            op.thread.title === "Fork Same Engine Fallback"
          ) {
            sameForkId = op.thread.id;
            return true;
          }
        }
        return false;
      });
      client.send({
        t: "command",
        commandId: "cmd-fork-same-prompt",
        payload: {
          type: "SendPrompt",
          projectId: "proj-arena",
          threadId: sameForkId,
          userMessageId: "fork-same-u1",
          text: "Verify isolated child session",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === sameForkId &&
              op.turn.status === "completed",
          ),
      );
      const parentDbSess = server.mainDb.getLatestEngineSession(winnerId);
      const childDbSess = server.mainDb.getLatestEngineSession(sameForkId);
      expect(childDbSess?.acpSessionId).toBeTruthy();
      expect(childDbSess?.acpSessionId).not.toBe(parentDbSess?.acpSessionId);
      const sameEngineLogs = readLog(logPath);
      expect(
        sameEngineLogs.some(
          (e) => e.event === "session/load" && e.sessionId === parentDbSess?.acpSessionId,
        ),
      ).toBe(true);
      expect(
        sameEngineLogs.some(
          (e) =>
            e.event === "session/prompt" &&
            e.sessionId === childDbSess?.acpSessionId &&
            e.prompt?.includes("Verify isolated child session"),
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  }, 20_000);

  it("E2E 3: Reminders survive daemon restart and fire immediately on wall-clock boot evaluation", async () => {
    const dir = makeTempDir("anyprojects-p4-e2e-rem-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);

    // Boot 1: schedule a reminder slightly in the future, then shut down cleanly
    const srv1 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      reminderPollIntervalMs: 60_000,
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });

    try {
      await srv1.commandQueue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-rem",
          repoId: "repo-rem",
          primaryThreadId: "coord-rem",
          name: "RemE2E",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await srv1.commandQueue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-rem",
          threadId: "w-rem",
          role: "worker",
          origin: "spawned",
          title: "Sleepy Worker",
          preferredEngine: "codex",
        },
      });
      // Schedule reminder in the past (simulating sleep/restart past due time)
      const pastDueAt = Date.now() - 1_000;
      await srv1.commandQueue.enqueue({
        source: "external",
        command: {
          type: "ScheduleReminder",
          projectId: "proj-rem",
          threadId: "w-rem",
          remindAt: pastDueAt,
          note: "Wake after restart",
        },
      });
      expect(srv1.commandQueue.getState().threads["w-rem"]?.status).toBe("reminded");
    } finally {
      await srv1.shutdown();
    }

    // Boot 2: ReminderScheduler evaluates wall-clock on startup and triggers the overdue reminder!
    const srv2 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      reminderPollIntervalMs: 60_000,
      inboxDebounceMs: 60_000, // Keep inbox item pending so we can assert wakes=true cleanly
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(srv2);

    // Wait briefly for startup evaluateDueReminders() to commit
    const deadline = Date.now() + 5_000;
    while (
      srv2.commandQueue.getState().threads["w-rem"]?.status === "reminded" &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(srv2.commandQueue.getState().threads["w-rem"]?.status).toBe("idle");
    expect(srv2.commandQueue.getState().threads["w-rem"]?.remindAt).toBeNull();
    const remInbox = Object.values(srv2.commandQueue.getState().inboxItems).find(
      (i) => i.kind === "reminder" && i.refId === "w-rem",
    );
    expect(remInbox).toBeDefined();
    expect(remInbox?.wakes).toBe(true);
  });

  it("E2E 4: QuotaExceededError opens circuit breaker, suggests one-click AcceptFailover Handoff preserving worktree, and supports opt-in autoFailoverEnabled", async () => {
    const dir = makeTempDir("anyprojects-p4-e2e-failover-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-fo",
          repoId: "repo-fo",
          primaryThreadId: "coord-fo",
          name: "FailoverE2E",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "claude",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-proj");

      client.send({
        t: "command",
        commandId: "cmd-w1",
        payload: {
          type: "CreateThread",
          projectId: "proj-fo",
          threadId: "w-fo",
          role: "worker",
          origin: "spawned",
          title: "Quota Worker",
          preferredEngine: "claude",
          createWorktree: true,
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some((op) => op.op === "worktree.created" && op.worktree.threadId === "w-fo"),
      );

      const originalWorktree = server.mainDb.getThreadWorktree("w-fo");
      expect(originalWorktree).not.toBeNull();

      // Trigger QuotaExceededError on claude (default autoFailoverEnabled === false)
      client.send({
        t: "command",
        commandId: "cmd-p1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-fo",
          threadId: "w-fo",
          userMessageId: "u-fo-1",
          text: "QUOTA_429_ON:claude Implement billing",
        },
      });

      let suggestionId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (op.op === "failover.upserted" && op.suggestion.status === "pending") {
            suggestionId = op.suggestion.id;
            return true;
          }
        }
        return false;
      });

      expect(server.commandQueue.getState().engineCircuits.claude?.state).toBe("open");
      expect(
        server.commandQueue.getState().failoverSuggestions[suggestionId]?.suggestedEngine,
      ).toBe("codex");
      // Partial file written before 429 exists in the worktree!
      expect(existsSync(join(originalWorktree?.worktreePath ?? "", "progress-claude.txt"))).toBe(
        true,
      );

      // One-click AcceptFailover -> switches to codex, preserves exact worktree, injects Handoff Packet!
      client.send({
        t: "command",
        commandId: "cmd-accept-fo",
        payload: {
          type: "AcceptFailover",
          projectId: "proj-fo",
          suggestionId,
        },
      });

      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "w-fo" &&
              op.turn.triggerKind === "handover" &&
              op.turn.status === "completed",
          ),
      );

      expect(server.commandQueue.getState().threads["w-fo"]?.preferredEngine).toBe("codex");
      const codexLog = readLog(logPath).find(
        (e) => e.event === "session/prompt" && e.engine === "codex",
      );
      expect(realpathSync(codexLog?.cwd ?? "")).toBe(
        realpathSync(originalWorktree?.worktreePath ?? ""),
      );
      expect(codexLog?.prompt).toContain("[Rehydration Handoff Packet");
      expect(codexLog?.prompt).toContain("progress-claude.txt");

      // Opt-in autoFailoverEnabled: true -> trigger QuotaExceededError on codex -> auto-switches to antigravity!
      client.send({
        t: "command",
        commandId: "cmd-auto-on",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-fo",
          autoFailoverEnabled: true,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-auto-on");

      const seenTurnIds = new Set(Object.keys(server.commandQueue.getState().turns));

      client.send({
        t: "command",
        commandId: "cmd-p2",
        payload: {
          type: "SendPrompt",
          projectId: "proj-fo",
          threadId: "w-fo",
          userMessageId: "u-fo-2",
          text: "QUOTA_429_ON:codex Continue billing",
        },
      });

      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "thread.upserted" &&
              op.thread.id === "w-fo" &&
              op.thread.preferredEngine === "antigravity",
          ),
      );

      let handoverTurnId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (
            op.op === "turn.upserted" &&
            !seenTurnIds.has(op.turn.id) &&
            op.turn.threadId === "w-fo" &&
            op.turn.triggerKind === "handover"
          ) {
            handoverTurnId = op.turn.id;
            return op.turn.status === "completed";
          }
        }
        return false;
      });
      expect(handoverTurnId.length).toBeGreaterThan(0);

      expect(server.commandQueue.getState().engineCircuits.codex?.state).toBe("open");
      const agyLog = readLog(logPath).find(
        (e) => e.event === "session/prompt" && e.engine === "antigravity",
      );
      expect(realpathSync(agyLog?.cwd ?? "")).toBe(
        realpathSync(originalWorktree?.worktreePath ?? ""),
      );
      expect(agyLog?.prompt).toContain("[Rehydration Handoff Packet");
    } finally {
      await client.close();
    }
  }, 20_000);

  it("E2E 5: skips finish_nudge without MCP, protects circuit breaker from cancelled/stale turns, and refuses Arena fallback to main checkout", async () => {
    const dir = makeTempDir("anyprojects-p4-e2e-cr-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: true,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-proj-cr5",
        payload: {
          type: "CreateProject",
          projectId: "proj-cr5",
          repoId: "repo-cr5",
          primaryThreadId: "coord-cr5",
          name: "CR5",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-proj-cr5");

      // 1. Worker without MCP ends turn -> NO finish_nudge turn is started
      client.send({
        t: "command",
        commandId: "cmd-w-nomcp",
        payload: {
          type: "CreateThread",
          projectId: "proj-cr5",
          threadId: "w-nomcp",
          role: "worker",
          origin: "spawned",
          title: "No MCP Worker",
          preferredEngine: "codex",
          createWorktree: false,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-w-nomcp");
      client.send({
        t: "command",
        commandId: "cmd-p-nomcp",
        payload: {
          type: "SendPrompt",
          projectId: "proj-cr5",
          threadId: "w-nomcp",
          userMessageId: "u-nomcp-1",
          text: "Answer directly without MCP",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "w-nomcp" &&
              op.turn.status === "completed",
          ),
      );
      await server.sessionManager.waitForTurnSettled("w-nomcp");
      const noMcpTurns = Object.values(server.commandQueue.getState().turns).filter(
        (t) => t.threadId === "w-nomcp",
      );
      expect(noMcpTurns).toHaveLength(1);
      expect(server.commandQueue.getState().threads["w-nomcp"]?.status).toBe("idle");

      // 2. Concurrent turn dispatched while circuit is closed must NOT close circuit opened by another turn
      client.send({
        t: "command",
        commandId: "cmd-w-closed",
        payload: {
          type: "CreateThread",
          projectId: "proj-cr5",
          threadId: "w-closed",
          role: "worker",
          origin: "spawned",
          title: "Closed Dispatch Worker",
          preferredEngine: "codex",
          createWorktree: false,
        },
      });
      client.send({
        t: "command",
        commandId: "cmd-w-quota",
        payload: {
          type: "CreateThread",
          projectId: "proj-cr5",
          threadId: "w-quota",
          role: "worker",
          origin: "spawned",
          title: "Quota Trigger Worker",
          preferredEngine: "codex",
          createWorktree: false,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-w-quota");

      client.send({
        t: "command",
        commandId: "cmd-p-perm-hold",
        payload: {
          type: "SendPrompt",
          projectId: "proj-cr5",
          threadId: "w-closed",
          userMessageId: "u-closed-1",
          text: "PERM_BEFORE_END",
        },
      });
      let holdPermId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (op.op === "permission.upserted" && op.permission.threadId === "w-closed") {
            holdPermId = op.permission.id;
            return true;
          }
        }
        return false;
      });

      // Open codex circuit while w-closed is still mid-turn
      client.send({
        t: "command",
        commandId: "cmd-p-quota-open",
        payload: {
          type: "SendPrompt",
          projectId: "proj-cr5",
          threadId: "w-quota",
          userMessageId: "u-quota-1",
          text: "QUOTA_429_ON:codex Trip breaker",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "circuit.updated" &&
              op.circuit.engine === "codex" &&
              op.circuit.state === "open",
          ),
      );

      // Now unblock w-closed -> completes normally, MUST NOT close codex circuit!
      client.send({
        t: "command",
        commandId: "cmd-resolve-hold",
        payload: {
          type: "ResolvePermission",
          projectId: "proj-cr5",
          permissionId: holdPermId,
          decision: "approved",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "w-closed" &&
              op.turn.status === "completed",
          ),
      );
      expect(server.commandQueue.getState().engineCircuits.codex?.state).toBe("open");

      // 3. Cancelled half_open cooldown probe on claude must NOT close claude circuit
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "ResetCircuitBreaker",
          projectId: "proj-cr5",
          engine: "claude",
          state: "half_open",
        },
      });
      client.send({
        t: "command",
        commandId: "cmd-w-probe",
        payload: {
          type: "CreateThread",
          projectId: "proj-cr5",
          threadId: "w-probe",
          role: "worker",
          origin: "spawned",
          title: "Probe Worker",
          preferredEngine: "claude",
          createWorktree: false,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-w-probe");
      client.send({
        t: "command",
        commandId: "cmd-p-probe",
        payload: {
          type: "SendPrompt",
          projectId: "proj-cr5",
          threadId: "w-probe",
          userMessageId: "u-probe-1",
          text: "HOLD_WORKER probe turn",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "w-probe" &&
              op.turn.status === "streaming",
          ),
      );
      client.send({
        t: "command",
        commandId: "cmd-cancel-probe",
        payload: {
          type: "CancelTurn",
          projectId: "proj-cr5",
          threadId: "w-probe",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "w-probe" &&
              op.turn.status === "interrupted",
          ),
      );
      await server.sessionManager.waitForTurnSettled("w-probe");
      expect(server.commandQueue.getState().engineCircuits.claude?.state).toBe("half_open");

      // 4. Arena worker whose isolated worktree creation fails MUST FailTurn + notify Coordinator, never run on repoPath
      await server.commandQueue.enqueue({
        source: "external",
        command: {
          type: "StartArena",
          projectId: "proj-cr5",
          arenaGroupId: "arena-bad-commit",
          sourceThreadId: "coord-cr5",
          sourceSeq: 1,
          title: "Bad Base Arena",
          prompt: "SHOULD_NOT_RUN_ON_MAIN",
          baseCommit: "000000000000000000000000000000000000dead",
          contextVersion: 0,
          engines: ["antigravity"],
          workerThreadIds: ["aw-bad-wt"],
          initialTurnIds: ["at-bad-wt"],
          initialUserMessageIds: ["am-bad-wt"],
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "aw-bad-wt" &&
              op.turn.status === "failed",
          ),
      );
      await vi.waitFor(() =>
        expect(Object.values(server.commandQueue.getState().inboxItems)).toContainEqual(
          expect.objectContaining({
            refId: "aw-bad-wt",
            wakes: true,
            summary: "worktree_creation_failed workerThreadId=aw-bad-wt",
          }),
        ),
      );
      const ranOnMain = readLog(logPath).some((e) => e.prompt?.includes("SHOULD_NOT_RUN_ON_MAIN"));
      expect(ranOnMain).toBe(false);
    } finally {
      await client.close();
    }
  }, 25_000);

  it("E2E 6: pins Shared Context snapshot across queued Arena workers and respects explicit baseBranch over Coordinator checkpoint", async () => {
    const dir = makeTempDir("ap-e2e6-");
    const repoPath = createTempGitRepo(dir);
    const mainCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    runGitSync(["-C", repoPath, "checkout", "-q", "-b", "release-base"]);
    writeFileSync(join(repoPath, "release-base.txt"), "release branch base\n", "utf8");
    runGitSync(["-C", repoPath, "add", "release-base.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "release branch commit"]);
    const releaseBaseCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    expect(releaseBaseCommit).not.toBe(mainCommit);
    runGitSync(["-C", repoPath, "checkout", "-q", "main"]);

    const dataDir = join(dir, "d");
    const logPath = join(dir, "acp.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: true,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(server);
    expect(server.udsMcpServer).not.toBeNull();

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-proj-e2e6",
        payload: {
          type: "CreateProject",
          projectId: "proj-e2e6",
          repoId: "repo-e2e6",
          primaryThreadId: "coord-e2e6",
          name: "E2E6",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-proj-e2e6");

      // Coordinator completes a turn so it holds latestCheckpointRef on `main` (mainCommit)
      client.send({
        t: "command",
        commandId: "cmd-coord-e2e6",
        payload: {
          type: "SendPrompt",
          projectId: "proj-e2e6",
          threadId: "coord-e2e6",
          turnId: "turn-coord-e2e6",
          userMessageId: "u-coord-e2e6",
          text: "Checkpoint main",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.id === "turn-coord-e2e6" &&
              op.turn.status === "completed",
          ),
      );
      const coordE2e6CheckpointRef =
        server.commandQueue.getState().threads["coord-e2e6"]?.latestCheckpointRef;
      expect(
        typeof coordE2e6CheckpointRef === "string" && coordE2e6CheckpointRef.trim().length > 0,
      ).toBe(true);

      // 1. fork_arena with explicit baseBranch="release-base" MUST beat Coordinator's `main` checkpoint!
      const coordGrant = server.udsMcpServer?.issueCapabilityToken({
        projectId: "proj-e2e6",
        threadId: "coord-e2e6",
        role: "coordinator",
        trustLevel: "trusted",
        turnId: "turn-coord-e2e6",
      });
      expect(coordGrant).toBeDefined();
      const forkResp = await server.udsMcpServer?.handleRequest({
        id: "mcp-fork-arena-branch",
        token: coordGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
            newWorkRequestTitle: "比較",
            taskTitle: "Branch Precedence",
            prompt: "Verify base branch precedence",
            engines: ["claude", "codex"],
            baseBranch: "refs/heads/release-base",
          },
        },
      });
      expect(forkResp?.error).toBeUndefined();

      let branchArenaId = "";
      let branchWorkerIds: readonly string[] = [];
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (
            op.op === "arena.upserted" &&
            op.arena.title === "Branch Precedence" &&
            op.arena.status === "ready"
          ) {
            branchArenaId = op.arena.id;
            branchWorkerIds = op.arena.workerThreadIds;
            return true;
          }
        }
        return false;
      });
      expect(branchWorkerIds).toHaveLength(2);
      for (const wid of branchWorkerIds) {
        const wt = server.mainDb.getThreadWorktree(wid);
        expect(wt?.baseBranch).toBe("release-base");
        expect(wt?.baseCommit).toBe(releaseBaseCommit);
        expect(existsSync(join(wt?.worktreePath ?? "", "release-base.txt"))).toBe(true);
      }

      // F14: Adopting winner onto normalized `release-base` succeeds without refs/heads/refs/heads/... failure
      const mainHeadBeforeAdopt = runGitSync([
        "-C",
        repoPath,
        "rev-parse",
        "refs/heads/main",
      ]).trim();
      const adoptReleaseWinnerId = branchWorkerIds[0] ?? "";
      const wtAdoptRelease = server.mainDb.getThreadWorktree(adoptReleaseWinnerId);
      writeFileSync(
        join(wtAdoptRelease?.worktreePath ?? "", "adopted-on-release.txt"),
        "ok\n",
        "utf8",
      );
      client.send({
        t: "command",
        commandId: "cmd-adopt-release-base",
        payload: {
          type: "AdoptArenaWinner",
          projectId: "proj-e2e6",
          arenaGroupId: branchArenaId,
          winnerThreadId: adoptReleaseWinnerId,
          strategy: "merge",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "arena.upserted" &&
              op.arena.id === branchArenaId &&
              op.arena.status === "adopted",
          ),
      );
      const releaseBaseFilesAfterAdopt = runGitSync([
        "-C",
        repoPath,
        "ls-tree",
        "-r",
        "--name-only",
        "refs/heads/release-base",
      ]);
      expect(releaseBaseFilesAfterAdopt).toContain("adopted-on-release.txt");
      expect(runGitSync(["-C", repoPath, "rev-parse", "refs/heads/main"]).trim()).toBe(
        mainHeadBeforeAdopt,
      );

      // F5: Deleting `release-base` then resending the identical fork_arena MUST return deduplicated existing Arena instead of INVALID_STATE
      runGitSync(["-C", repoPath, "branch", "-D", "release-base"]);
      const forkRespRetry = await server.udsMcpServer?.handleRequest({
        id: "mcp-fork-arena-branch-retry",
        token: coordGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
            newWorkRequestTitle: "比較",
            taskTitle: "Branch Precedence",
            prompt: "Verify base branch precedence",
            engines: ["claude", "codex"],
            baseBranch: "refs/heads/release-base",
          },
        },
      });
      expect(forkRespRetry?.error).toBeUndefined();
      const retryContent = (
        forkRespRetry?.result as { content?: Array<{ text?: string }> } | undefined
      )?.content?.[0]?.text;
      expect(JSON.parse(retryContent ?? "{}")).toMatchObject({
        deduplicated: true,
        workerThreadIds: [...branchWorkerIds],
      });

      // F1: Omitted baseBranch vs explicit baseBranch="main" MUST NOT collide on dedup key
      const forkOmitResp = await server.udsMcpServer?.handleRequest({
        id: "mcp-fork-arena-omit",
        token: coordGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
            newWorkRequestTitle: "比較",
            taskTitle: "Default vs Explicit",
            prompt: "Check branch key",
            engines: ["claude", "codex"],
          },
        },
      });
      const forkExplicitMainResp = await server.udsMcpServer?.handleRequest({
        id: "mcp-fork-arena-explicit-main",
        token: coordGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
            newWorkRequestTitle: "比較",
            taskTitle: "Default vs Explicit",
            prompt: "Check branch key",
            engines: ["claude", "codex"],
            baseBranch: "main",
          },
        },
      });
      const omitText = (forkOmitResp?.result as { content?: Array<{ text?: string }> } | undefined)
        ?.content?.[0]?.text;
      const explicitText = (
        forkExplicitMainResp?.result as { content?: Array<{ text?: string }> } | undefined
      )?.content?.[0]?.text;
      const omitPayload = JSON.parse(omitText ?? "{}") as {
        arenaGroupId?: string;
        deduplicated?: boolean;
      };
      const explicitPayload = JSON.parse(explicitText ?? "{}") as {
        arenaGroupId?: string;
        deduplicated?: boolean;
      };
      expect(omitPayload.deduplicated).toBe(false);
      expect(explicitPayload.deduplicated).toBe(false);
      expect(omitPayload.arenaGroupId).not.toBe(explicitPayload.arenaGroupId);
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        const aOmit = server.commandQueue.getState().arenas[omitPayload.arenaGroupId ?? ""];
        const aExp = server.commandQueue.getState().arenas[explicitPayload.arenaGroupId ?? ""];
        return aOmit?.status === "ready" && aExp?.status === "ready";
      });

      // 2. Pinned Shared Context v1 survives Context updates between queued Arena workers (maxConcurrentWorkers = 1)
      client.send({
        t: "command",
        commandId: "cmd-e2e6-limit",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-e2e6",
          maxConcurrentWorkers: 1,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e6-limit");

      client.send({
        t: "command",
        commandId: "cmd-e2e6-ctx1",
        payload: {
          type: "AppendContextEntry",
          projectId: "proj-e2e6",
          entryId: "ctx-e2e6-v1",
          docName: "decisions",
          title: "Pin V1",
          body: "PINNED_CTX_V1",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e6-ctx1");

      client.send({
        t: "command",
        commandId: "cmd-e2e6-arena-ctx",
        payload: {
          type: "StartArena",
          projectId: "proj-e2e6",
          sourceThreadId: "coord-e2e6",
          title: "Pinned Context Queue",
          prompt: "HOLD_WORKER Pinned ctx test",
          engines: ["claude", "codex"],
        },
      });

      let pinnedArenaId = "";
      let pinnedWorkers: readonly string[] = [];
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (op.op === "arena.upserted" && op.arena.title === "Pinned Context Queue") {
            pinnedArenaId = op.arena.id;
            pinnedWorkers = op.arena.workerThreadIds;
            return true;
          }
        }
        return false;
      });
      expect(pinnedWorkers).toHaveLength(2);
      const [w1 = "", w2 = ""] = pinnedWorkers;
      expect(
        server.commandQueue.getState().arenas[pinnedArenaId]?.contextSnapshotSha256,
      ).toBeTruthy();

      // Wait until w1 is actively streaming (prompt already logged) while w2 remains queued
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === w1 &&
              op.turn.status === "streaming",
          ),
      );
      expect(server.commandQueue.getState().threads[w2]?.status).toBe("queued");

      // Advance Shared Context to v2 BEFORE w2 starts!
      client.send({
        t: "command",
        commandId: "cmd-e2e6-ctx2",
        payload: {
          type: "AppendContextEntry",
          projectId: "proj-e2e6",
          entryId: "ctx-e2e6-v2",
          docName: "decisions",
          title: "Mutate V2",
          body: "MUTATED_CTX_V2",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e6-ctx2");

      // Cancel w1 so queued w2 promotes and receives its initial prompt
      client.send({
        t: "command",
        commandId: "cmd-e2e6-cancel-w1",
        payload: {
          type: "CancelTurn",
          projectId: "proj-e2e6",
          threadId: w1,
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === w2 &&
              op.turn.status === "streaming",
          ),
      );
      client.send({
        t: "command",
        commandId: "cmd-e2e6-cancel-w2",
        payload: {
          type: "CancelTurn",
          projectId: "proj-e2e6",
          threadId: w2,
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "arena.upserted" &&
              op.arena.id === pinnedArenaId &&
              op.arena.status === "ready",
          ),
      );

      const pinnedPrompts = readLog(logPath).filter(
        (e) => e.event === "session/prompt" && e.prompt?.includes("HOLD_WORKER Pinned ctx test"),
      );
      expect(pinnedPrompts).toHaveLength(2);
      for (const entry of pinnedPrompts) {
        expect(entry.prompt).toContain("[Shared Context v1]");
        expect(entry.prompt).toContain("PINNED_CTX_V1");
        expect(entry.prompt).not.toContain("MUTATED_CTX_V2");
        expect(entry.prompt).not.toContain("[Shared Context v2]");
      }

      // 3. F4: Arena started when Shared Context has `discoveries`-only (`version: 1`, `snapshotText: null`) stays pinned empty even after `decisions` v2 arrives
      client.send({
        t: "command",
        commandId: "cmd-proj-e2e6-disc",
        payload: {
          type: "CreateProject",
          projectId: "proj-e2e6-disc",
          repoId: "repo-e2e6-disc",
          primaryThreadId: "coord-e2e6-disc",
          name: "E2E6-Disc",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-proj-e2e6-disc");
      client.send({ t: "subscribe", projectId: "proj-e2e6-disc", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot" && f.state.projectId === "proj-e2e6-disc");
      client.send({
        t: "command",
        commandId: "cmd-disc-limit",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-e2e6-disc",
          maxConcurrentWorkers: 1,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-disc-limit");
      client.send({
        t: "command",
        commandId: "cmd-disc-v1",
        payload: {
          type: "AppendContextEntry",
          projectId: "proj-e2e6-disc",
          entryId: "ctx-disc-v1",
          docName: "discoveries",
          title: "Discovery Only",
          body: "DISC_ONLY_V1",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-disc-v1");
      client.send({
        t: "command",
        commandId: "cmd-disc-arena",
        payload: {
          type: "StartArena",
          projectId: "proj-e2e6-disc",
          sourceThreadId: "coord-e2e6-disc",
          title: "Discovery Empty Snapshot Arena",
          prompt: "HOLD_WORKER Empty snapshot test",
          engines: ["claude", "codex"],
        },
      });
      let discArenaId = "";
      let discWorkers: readonly string[] = [];
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (op.op === "arena.upserted" && op.arena.title === "Discovery Empty Snapshot Arena") {
            discArenaId = op.arena.id;
            discWorkers = op.arena.workerThreadIds;
            return true;
          }
        }
        return false;
      });
      const [dw1 = "", dw2 = ""] = discWorkers;
      expect(server.commandQueue.getState().arenas[discArenaId]?.contextVersion).toBe(1);
      expect(
        server.commandQueue.getState().arenas[discArenaId]?.contextSnapshotSha256 ?? null,
      ).toBeNull();

      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === dw1 &&
              op.turn.status === "streaming",
          ),
      );
      client.send({
        t: "command",
        commandId: "cmd-disc-decisions-v2",
        payload: {
          type: "AppendContextEntry",
          projectId: "proj-e2e6-disc",
          entryId: "ctx-dec-v2",
          docName: "decisions",
          title: "Decision V2",
          body: "DECISION_V2_LEAK",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-disc-decisions-v2");
      client.send({
        t: "command",
        commandId: "cmd-disc-cancel-w1",
        payload: { type: "CancelTurn", projectId: "proj-e2e6-disc", threadId: dw1 },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === dw2 &&
              op.turn.status === "streaming",
          ),
      );
      client.send({
        t: "command",
        commandId: "cmd-disc-cancel-w2",
        payload: { type: "CancelTurn", projectId: "proj-e2e6-disc", threadId: dw2 },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "arena.upserted" &&
              op.arena.id === discArenaId &&
              op.arena.status === "ready",
          ),
      );
      const discPrompts = readLog(logPath).filter(
        (e) =>
          e.event === "session/prompt" && e.prompt?.includes("HOLD_WORKER Empty snapshot test"),
      );
      expect(discPrompts).toHaveLength(2);
      for (const entry of discPrompts) {
        expect(entry.prompt).not.toContain("DECISION_V2_LEAK");
        expect(entry.prompt).not.toContain("[Shared Context v2]");
      }
    } finally {
      await client.close();
    }
  }, 25_000);

  it("E2E 7: resolves refs/heads before same-named tags & remote-tracking branches in fork_arena, and denies both untrusted workers cleanly", async () => {
    const dir = makeTempDir("ap-e2e7-");
    const repoPath = createTempGitRepo(dir);
    // Create branch `release` and conflicting tag `release` at different commits
    runGitSync(["-C", repoPath, "checkout", "-q", "-b", "release"]);
    writeFileSync(join(repoPath, "branch-release.txt"), "branch commit\n", "utf8");
    runGitSync(["-C", repoPath, "add", "branch-release.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "branch release commit"]);
    const releaseBranchCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();

    runGitSync(["-C", repoPath, "checkout", "-q", "main"]);
    writeFileSync(join(repoPath, "tag-release.txt"), "tag commit\n", "utf8");
    runGitSync(["-C", repoPath, "add", "tag-release.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "tag release commit"]);
    runGitSync(["-C", repoPath, "tag", "release"]);
    const mainTagCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    expect(releaseBranchCommit).not.toBe(mainTagCommit);

    // Create remote-only branch `refs/remotes/origin/remote-only`
    const remoteRepo = join(dir, "remote.git");
    runGitSync(["init", "--bare", remoteRepo]);
    runGitSync(["-C", repoPath, "checkout", "-q", "-b", "remote-only"]);
    writeFileSync(join(repoPath, "remote-only.txt"), "remote only\n", "utf8");
    runGitSync(["-C", repoPath, "add", "remote-only.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "remote only commit"]);
    const remoteOnlyCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    runGitSync(["-C", repoPath, "remote", "add", "origin", remoteRepo]);
    runGitSync(["-C", repoPath, "push", "origin", "remote-only"]);
    runGitSync(["-C", repoPath, "checkout", "-q", "main"]);
    runGitSync(["-C", repoPath, "branch", "-D", "remote-only"]);
    runGitSync(["-C", repoPath, "fetch", "origin"]);

    const dataDir = join(dir, "d");
    const logPath = join(dir, "acp.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: true,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-proj-e2e7",
        payload: {
          type: "CreateProject",
          projectId: "proj-e2e7",
          repoId: "repo-e2e7",
          primaryThreadId: "coord-e2e7",
          name: "E2E7",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-proj-e2e7");

      // Active coordinator turn for gating untrusted Arena
      client.send({
        t: "command",
        commandId: "cmd-coord-e2e7",
        payload: {
          type: "SendPrompt",
          projectId: "proj-e2e7",
          threadId: "coord-e2e7",
          turnId: "turn-coord-e2e7",
          userMessageId: "u-coord-e2e7",
          text: "HOLD_WORKER Coordinate e2e7",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.id === "turn-coord-e2e7" &&
              op.turn.status === "streaming",
          ),
      );

      const trustedGrant = server.udsMcpServer?.issueCapabilityToken({
        projectId: "proj-e2e7",
        threadId: "coord-e2e7",
        role: "coordinator",
        trustLevel: "trusted",
        turnId: "turn-coord-e2e7",
      });
      expect(trustedGrant).toBeDefined();

      // 1. fork_arena with baseBranch="release" resolves refs/heads/release over refs/tags/release
      const relArenaResp = await server.udsMcpServer?.handleRequest({
        id: "mcp-e2e7-release",
        token: trustedGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
            newWorkRequestTitle: "比較",
            taskTitle: "Branch Over Tag",
            prompt: "Verify branch priority",
            engines: ["claude", "codex"],
            baseBranch: "release",
          },
        },
      });
      expect(relArenaResp?.error).toBeUndefined();
      const relResult = JSON.parse(
        (relArenaResp?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]
          ?.text ?? "{}",
      ) as { baseCommit: string };
      expect(relResult.baseCommit).toBe(releaseBranchCommit);

      // 2. fork_arena with baseBranch="origin/remote-only" resolves refs/remotes/origin/remote-only
      const remoteArenaResp = await server.udsMcpServer?.handleRequest({
        id: "mcp-e2e7-remote",
        token: trustedGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
            newWorkRequestTitle: "比較",
            taskTitle: "Remote Tracking Base",
            prompt: "Verify origin/ branch resolution",
            engines: ["claude", "codex"],
            baseBranch: "origin/remote-only",
          },
        },
      });
      expect(remoteArenaResp?.error).toBeUndefined();
      const remoteResult = JSON.parse(
        (remoteArenaResp?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]
          ?.text ?? "{}",
      ) as { arenaGroupId: string; workerThreadIds: [string, string]; baseCommit: string };
      expect(remoteResult.baseCommit).toBe(remoteOnlyCommit);

      // Explicit refs/heads/origin/remote-only MUST NOT deduplicate against remote-tracking origin/remote-only;
      // since local branch `origin/remote-only` does not exist, it rejects instead of returning remoteResult.
      const localRefResp = await server.udsMcpServer?.handleRequest({
        id: "mcp-e2e7-local-prefix",
        token: trustedGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
            newWorkRequestTitle: "比較",
            taskTitle: "Remote Tracking Base",
            prompt: "Verify origin/ branch resolution",
            engines: ["claude", "codex"],
            baseBranch: "refs/heads/origin/remote-only",
          },
        },
      });
      const localRefResult = localRefResp?.result as
        | { isError?: boolean; content?: Array<{ text: string }> }
        | undefined;
      expect(localRefResult?.isError).toBe(true);
      expect(localRefResult?.content?.[0]?.text).toContain("Failed to resolve explicit baseBranch");

      // Adopting the remote-tracking Arena winner locally MUST materialize refs/heads/remote-only cleanly!
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "arena.upserted" &&
              op.arena.id === remoteResult.arenaGroupId &&
              op.arena.status === "ready",
          ),
      );
      const remoteWinnerId = remoteResult.workerThreadIds[0];
      expect(server.mainDb.getThreadWorktree(remoteWinnerId)?.baseBranch).toBe("remote-only");
      client.send({
        t: "command",
        commandId: "cmd-adopt-remote-only",
        payload: {
          type: "AdoptArenaWinner",
          projectId: "proj-e2e7",
          arenaGroupId: remoteResult.arenaGroupId,
          winnerThreadId: remoteWinnerId,
          strategy: "merge",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-adopt-remote-only");
      expect(
        runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", "refs/heads/remote-only"]),
      ).toContain("remote-only.txt");

      // 3. Untrusted fork_arena creates 2 awaiting_permission workers sharing one permissionId;
      //    denying that permission clears awaiting_permission on BOTH workers
      const untrustedGrant = server.udsMcpServer?.issueCapabilityToken({
        projectId: "proj-e2e7",
        threadId: "coord-e2e7",
        role: "coordinator",
        trustLevel: "untrusted",
        turnId: "turn-coord-e2e7",
      });
      const untrustedArenaResp = await server.udsMcpServer?.handleRequest({
        id: "mcp-e2e7-untrusted",
        token: untrustedGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
            newWorkRequestTitle: "比較",
            taskTitle: "Untrusted Arena Deny",
            prompt: "Requires approval",
            engines: ["claude", "codex"],
          },
        },
      });
      expect(untrustedArenaResp?.error).toBeUndefined();
      const untrustedPayload = JSON.parse(
        (untrustedArenaResp?.result as { content?: Array<{ text: string }> } | undefined)
          ?.content?.[0]?.text ?? "{}",
      ) as {
        arenaGroupId: string;
        workerThreadIds: [string, string];
        tasks: Array<{ status: string }>;
      };
      expect(untrustedPayload.tasks.map((t) => t.status)).toEqual([
        "awaiting_permission",
        "awaiting_permission",
      ]);

      const permEntry = Object.values(server.commandQueue.getState().permissions).find(
        (p) =>
          p.acpRequestId === `mcp:fork_arena:${untrustedPayload.arenaGroupId}` &&
          p.status === "pending",
      );
      expect(permEntry).toBeDefined();
      client.send({
        t: "command",
        commandId: "cmd-deny-untrusted-arena",
        payload: {
          type: "ResolvePermission",
          projectId: "proj-e2e7",
          permissionId: permEntry?.id ?? "",
          decision: "denied",
        },
      });
      await client.waitFor(
        (f) => f.t === "command.ack" && f.commandId === "cmd-deny-untrusted-arena",
      );
      await client.waitFor(() => {
        const st = server.commandQueue.getState();
        return untrustedPayload.workerThreadIds.every((id) => st.threads[id]?.status === "failed");
      });

      // 4. Cancelling the Coordinator turn while an untrusted fork_arena permission is pending
      //    MUST also fail the waiting Arena participants via PermissionCancelled (never leaving them stuck in awaiting_permission)
      const cancelUntrustedResp = await server.udsMcpServer?.handleRequest({
        id: "mcp-e2e7-untrusted-cancel",
        token: untrustedGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
            newWorkRequestTitle: "比較",
            taskTitle: "Untrusted Arena CancelTurn",
            prompt: "Cancel waiting permission",
            engines: ["claude", "codex"],
          },
        },
      });
      expect(cancelUntrustedResp?.error).toBeUndefined();
      const cancelUntrustedPayload = JSON.parse(
        (cancelUntrustedResp?.result as { content?: Array<{ text: string }> } | undefined)
          ?.content?.[0]?.text ?? "{}",
      ) as {
        workerThreadIds: string[];
      };
      expect(cancelUntrustedPayload.workerThreadIds).toHaveLength(2);
      const untrustedW1 = cancelUntrustedPayload.workerThreadIds[0] ?? "";
      const untrustedW2 = cancelUntrustedPayload.workerThreadIds[1] ?? "";
      expect(untrustedW1.length).toBeGreaterThan(0);
      expect(untrustedW2.length).toBeGreaterThan(0);
      expect(untrustedW1).not.toBe(untrustedW2);
      await client.waitFor(() => {
        const st = server.commandQueue.getState();
        return (
          st.threads[untrustedW1]?.status === "awaiting_permission" &&
          st.threads[untrustedW2]?.status === "awaiting_permission"
        );
      });
      client.send({
        t: "command",
        commandId: "cmd-cancel-coord-untrusted-arena",
        payload: {
          type: "CancelTurn",
          projectId: "proj-e2e7",
          threadId: "coord-e2e7",
          turnId: "turn-coord-e2e7",
          reason: "user_cancelled",
        },
      });
      await client.waitFor(
        (f) => f.t === "command.ack" && f.commandId === "cmd-cancel-coord-untrusted-arena",
      );
      await client.waitFor(() => {
        const st = server.commandQueue.getState();
        return (
          st.threads[untrustedW1]?.status === "failed" &&
          st.threads[untrustedW2]?.status === "failed"
        );
      });
    } finally {
      await client.close();
    }
  }, 25_000);

  it("E2E 8: resolves historical StartArena.fromSeq & stale checkpoints, preserves pending permissions across engine switch, and disables fast /fork past forkFromSeq", async () => {
    const dir = makeTempDir("anyprojects-p4-e2e-cr5-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-cr5.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-p8-create",
        payload: {
          type: "CreateProject",
          projectId: "proj-e2e8",
          repoId: "repo-e2e8",
          primaryThreadId: "coord-e2e8",
          name: "E2E8",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-p8-create");

      client.send({
        t: "command",
        commandId: "p8-invalid",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-e2e8",
          worktreeCopyPaths: ["cache/.GiT/HEAD"],
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "command.error" && f.commandId === "p8-invalid" && f.code === "INVALID_COMMAND",
      );
      writeFileSync(join(repoPath, ".env.local"), "local only");
      client.send({
        t: "command",
        commandId: "p8-copy",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-e2e8",
          worktreeCopyPaths: [" .env.local ", ".env.local", ""],
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "p8-copy");
      expect(
        server.mainDb.readOrchestratorState().projects["proj-e2e8"]?.worktreeCopyPaths,
      ).toEqual([".env.local"]);
      // 1. Run 2 sequential turns on a worker so we have 2 distinct checkpoints at different seqs
      client.send({
        t: "command",
        commandId: "cmd-p8-th",
        payload: {
          type: "CreateThread",
          projectId: "proj-e2e8",
          threadId: "w-src-8",
          title: "Source Worker",
          preferredEngine: "claude",
          role: "worker",
          origin: "fork",
          createWorktree: true,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-p8-th");

      client.send({
        t: "command",
        commandId: "cmd-p8-t1",
        payload: {
          type: "SendPrompt",
          projectId: "proj-e2e8",
          threadId: "w-src-8",
          turnId: "turn-p8-1",
          userMessageId: "msg-p8-1",
          text: "WRITE_FILE:step1.txt:one",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-p8-t1");
      client.send({
        t: "command",
        commandId: "p8-busy",
        payload: {
          type: "ForkThread",
          projectId: "proj-e2e8",
          sourceThreadId: "w-src-8",
          fromTurnId: "turn-p8-1",
        },
      });
      await client.waitFor(
        (f) => f.t === "command.error" && f.commandId === "p8-busy" && f.code === "INVALID_STATE",
      );
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "w-src-8" &&
              op.turn.status === "completed",
          ),
      );
      const seqAfterT1 = server.mainDb.readLatestSeq("proj-e2e8");
      const cp1 = server.commandQueue.getState().threads["w-src-8"]?.latestCheckpointRef ?? "";
      expect(cp1).toContain("refs/anyprojects/checkpoints/w-src-8/");

      client.send({
        t: "command",
        commandId: "cmd-p8-t2",
        payload: {
          type: "SendPrompt",
          projectId: "proj-e2e8",
          threadId: "w-src-8",
          turnId: "turn-p8-2",
          userMessageId: "msg-p8-2",
          text: "WRITE_FILE:step2.txt:two",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "w-src-8" &&
              op.turn.status === "completed" &&
              op.turn.endCheckpointRef !== cp1,
          ),
      );
      const cp2 = server.commandQueue.getState().threads["w-src-8"]?.latestCheckpointRef ?? "";
      expect(cp2).not.toBe(cp1);

      // StartArena with historical fromSeq = seqAfterT1 MUST start from cp1 SHA (not cp2)!
      const cp1Sha = runGitSync([
        "-C",
        repoPath,
        "rev-parse",
        "--verify",
        `${cp1}^{commit}`,
      ]).trim();
      client.send({
        t: "command",
        commandId: "cmd-p8-arena-hist",
        payload: {
          type: "StartArena",
          projectId: "proj-e2e8",
          sourceThreadId: "w-src-8",
          fromSeq: seqAfterT1,
          title: "Historical Arena",
          prompt: "Verify checkpoint 1",
          engines: ["codex"],
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-p8-arena-hist");
      const histArena = Object.values(server.commandQueue.getState().arenas).find(
        (a) => a.title === "Historical Arena",
      );
      expect(histArena?.baseCommit).toBe(cp1Sha);

      const headTree = runGitSync(["-C", repoPath, "rev-parse", `${cp2}^{tree}`]).trim();
      server.mainDb.writer
        .prepare(
          "INSERT INTO verification_runs(id,project_id,repo_id,thread_id,turn_id,checkpoint_ref,base_sha,head_tree_hash,spec_hash,requested_scope,status,started_at) VALUES ('p8-proof','proj-e2e8','repo-e2e8','w-src-8','turn-p8-2',?,?,?,'spec','contract_partial','passed',1)",
        )
        .run(cp2, cp1Sha, headTree);
      const proof = server.mainDb.getVerificationRun("p8-proof");
      expect(proof?.headTreeHash).toBe(headTree);
      // Fast /fork at seqAfterT1 MUST fall back to Rehydration (reason=fork) because parentSession.syncedThroughSeq > seqAfterT1!
      client.send({
        t: "command",
        commandId: "cmd-p8-fork-hist",
        payload: {
          type: "ForkThread",
          projectId: "proj-e2e8",
          sourceThreadId: "w-src-8",
          fromTurnId: "turn-p8-1",
          engine: "claude",
          title: "Hist Fork No FastPath",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-p8-fork-hist");
      const histForkThread = Object.values(server.commandQueue.getState().threads).find(
        (t) => t.origin === "fork" && t.title === "Hist Fork No FastPath",
      );
      expect(histForkThread?.latestCheckpointRef).toBe(cp1);
      expect(histForkThread?.forkFromSeq).toBe(
        server.mainDb
          .readEventsSince("proj-e2e8")
          .find((e) => e.aggregateId === "turn-p8-1" && e.eventType === "TurnCompleted")?.seq,
      );
      expect(server.commandQueue.getState().threads["w-src-8"]?.latestCheckpointRef).toBe(cp2);
      expect(server.mainDb.getVerificationRun("p8-proof")).toEqual(proof);
      client.send({
        t: "command",
        commandId: "cmd-p8-fork-prompt",
        payload: {
          type: "SendPrompt",
          projectId: "proj-e2e8",
          threadId: histForkThread?.id ?? "",
          turnId: "turn-p8-fork-1",
          userMessageId: "msg-p8-fork-1",
          text: "Continue from historical seq",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === histForkThread?.id &&
              op.turn.status === "completed",
          ),
      );
      const histWt = server.mainDb.getThreadWorktree(histForkThread?.id ?? "");
      expect(histWt?.baseCommit).toBe(cp1Sha);
      expect(existsSync(join(histWt?.worktreePath ?? "", "step1.txt"))).toBe(true);
      expect(existsSync(join(histWt?.worktreePath ?? "", "step2.txt"))).toBe(false);
      expect(existsSync(join(histWt?.worktreePath ?? "", ".env.local"))).toBe(true);
      const forkLogs = readLog(logPath);
      const packet = forkLogs.find(
        (l) => l.event === "session/prompt" && l.prompt?.includes("reason=fork"),
      )?.prompt;
      expect(packet).toContain("step1.txt");
      expect(packet).not.toContain("step2.txt");
      expect(forkLogs.some((l) => l.event === "session/load" && l.meta?.fork === true)).toBe(false);
      expect(
        forkLogs.some(
          (l) =>
            l.event === "session/prompt" &&
            l.prompt?.includes("[Rehydration Handoff Packet") &&
            l.prompt?.includes("reason=fork"),
        ),
      ).toBe(true);

      // Unresolvable deleted latestCheckpointRef on source thread falls back cleanly to main HEAD instead of failing worktree creation
      runGitSync(["-C", repoPath, "update-ref", "-d", cp2]);
      const mainHeadSha = runGitSync(["-C", repoPath, "rev-parse", "--verify", "main"]).trim();
      client.send({
        t: "command",
        commandId: "cmd-p8-arena-stale-cp",
        payload: {
          type: "StartArena",
          projectId: "proj-e2e8",
          sourceThreadId: "w-src-8",
          title: "Fallback After Deleted Checkpoint",
          prompt: "Fallback to main",
          engines: ["codex"],
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-p8-arena-stale-cp");
      const staleArena = Object.values(server.commandQueue.getState().arenas).find(
        (a) => a.title === "Fallback After Deleted Checkpoint",
      );
      expect(staleArena?.baseCommit).toBe(mainHeadSha);

      // 2. Engine switch during pending permission: ResolvePermission still reaches the old deferred session handle!
      client.send({
        t: "command",
        commandId: "cmd-p8-perm-th",
        payload: {
          type: "CreateThread",
          projectId: "proj-e2e8",
          threadId: "w-perm-switch",
          title: "Perm Switch Worker",
          preferredEngine: "claude",
          role: "worker",
          origin: "fork",
          createWorktree: true,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-p8-perm-th");

      client.send({
        t: "command",
        commandId: "cmd-p8-perm-prompt",
        payload: {
          type: "SendPrompt",
          projectId: "proj-e2e8",
          threadId: "w-perm-switch",
          turnId: "turn-p8-perm-1",
          userMessageId: "msg-p8-perm-1",
          text: "PERM_BEFORE_END",
        },
      });
      let pendingPermId = "";
      await client.waitFor((f) => {
        if (f.t !== "delta") return false;
        for (const op of f.ops) {
          if (
            op.op === "permission.upserted" &&
            op.permission.threadId === "w-perm-switch" &&
            op.permission.status === "pending"
          ) {
            pendingPermId = op.permission.id;
            return true;
          }
        }
        return false;
      });

      // Trigger engine switch while turn + permission are active -> old claude session moves out of sessions map into deferredSessionDisposals
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordQuotaFailure",
          projectId: "proj-e2e8",
          threadId: "w-perm-switch",
          engine: "claude",
          errorDetail: "429 mid-permission",
          suggestionId: "sug-perm-switch",
        },
      });
      client.send({
        t: "command",
        commandId: "cmd-p8-accept-switch",
        payload: {
          type: "AcceptFailover",
          projectId: "proj-e2e8",
          suggestionId: "sug-perm-switch",
          targetEngine: "grok",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-p8-accept-switch");
      expect(server.commandQueue.getState().threads["w-perm-switch"]?.preferredEngine).toBe("grok");

      const oldClaudeSessionId =
        server.mainDb.listEngineSessions("w-perm-switch").find((s) => s.engine === "claude")
          ?.acpSessionId ?? "";
      expect(oldClaudeSessionId.length).toBeGreaterThan(0);

      // Now approve the pending permission -> MUST still route to the old claude handle so the active turn completes cleanly!
      client.send({
        t: "command",
        commandId: "cmd-p8-resolve-perm",
        payload: {
          type: "ResolvePermission",
          projectId: "proj-e2e8",
          permissionId: pendingPermId,
          decision: "approved",
        },
      });
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "w-perm-switch" &&
              op.turn.triggerKind === "handover" &&
              op.turn.status === "completed",
          ),
      );
      expect(
        readLog(logPath).some((l) => {
          const dec = l.decision as { outcome?: { optionId?: string } } | undefined;
          return (
            l.event === "permission_outcome" &&
            l.engine === "claude" &&
            l.sessionId === oldClaudeSessionId &&
            dec?.outcome?.optionId === "allow_once"
          );
        }),
      ).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("E2E 9: keeps queued promotion retry timer alive when sibling worker launches in the same pass", async () => {
    const dir = makeTempDir("anyprojects-p4-e2e-retry-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-retry.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      worktreesRoot: join(dir, "wt-rem"),
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    const origEnqueue = server.commandQueue.enqueue.bind(server.commandQueue);
    let releaseWorkerBComplete: (() => void) | undefined;
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-e2e9-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-e2e9",
          repoId: "repo-e2e9",
          primaryThreadId: "coord-e2e9",
          name: "Retry Preserve",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e9-proj");

      client.send({
        t: "command",
        commandId: "cmd-e2e9-cap1",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-e2e9",
          maxConcurrentWorkers: 1,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e9-cap1");

      // Hold the single slot via a worker whose user prompt triggers HOLD_WORKER without polluting sibling titles
      const blkThreadId = "w-e2e9-blk";
      const blkTurnId = "turn-e2e9-blk";
      client.send({
        t: "command",
        commandId: "cmd-e2e9-blk-thread",
        payload: {
          type: "CreateThread",
          projectId: "proj-e2e9",
          threadId: blkThreadId,
          title: "Blocker Worker",
          preferredEngine: "codex",
          role: "worker",
          origin: "fork",
          createWorktree: false,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e9-blk-thread");
      client.send({
        t: "command",
        commandId: "cmd-e2e9-blocker",
        payload: {
          type: "SendPrompt",
          projectId: "proj-e2e9",
          threadId: blkThreadId,
          turnId: blkTurnId,
          userMessageId: "msg-e2e9-blk",
          text: "HOLD_WORKER",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e9-blocker");
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === blkThreadId &&
              op.turn.status === "streaming",
          ),
      );

      // Queue two workers behind the single occupied slot
      client.send({
        t: "command",
        commandId: "cmd-e2e9-q-a",
        payload: {
          type: "BtwRequested",
          projectId: "proj-e2e9",
          coordinatorThreadId: "coord-e2e9",
          text: "Worker A transient failure then retry",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e9-q-a");
      client.send({
        t: "command",
        commandId: "cmd-e2e9-q-b",
        payload: {
          type: "BtwRequested",
          projectId: "proj-e2e9",
          coordinatorThreadId: "coord-e2e9",
          text: "Worker B succeeds in same pass",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e9-q-b");
      const workerThreads = Object.values(server.commandQueue.getState().threads).filter(
        (t) => t.projectId === "proj-e2e9" && t.role === "worker" && t.id !== blkThreadId,
      );
      const workerAId = workerThreads[0]?.id ?? "";
      const workerBId = workerThreads[1]?.id ?? "";
      expect(workerAId.length).toBeGreaterThan(0);
      expect(workerBId.length).toBeGreaterThan(0);
      expect(server.commandQueue.getState().threads[workerAId]?.status).toBe("queued");
      expect(server.commandQueue.getState().threads[workerBId]?.status).toBe("queued");

      // Inject a single transient failure for workerAId while holding Worker B's CompleteTurn BEFORE raising cap
      // so ProjectSettingsUpdated itself promotes both workers and A promotes strictly via the preserved retry timer.
      let injectedFailure = false;
      let workerBPromoted = false;
      let workerBPromotedBeforeARetry = false;
      let workerAPromotedBeforeBCompleted = false;
      const workerBCompleteGate = new Promise<void>((resolve) => {
        releaseWorkerBComplete = resolve;
      });
      (server.commandQueue as { enqueue: typeof server.commandQueue.enqueue }).enqueue = async (
        input,
      ) => {
        if (
          input.command.type === "SendPrompt" &&
          input.command.threadId === workerAId &&
          input.command.promoteQueued === true
        ) {
          if (!injectedFailure) {
            injectedFailure = true;
            throw new OrchestratorError("THREAD_BUSY", "simulated transient promotion error");
          }
          const res = await origEnqueue(input);
          workerBPromotedBeforeARetry = workerBPromoted;
          workerAPromotedBeforeBCompleted = true;
          releaseWorkerBComplete?.();
          return res;
        }
        if (
          input.command.type === "SendPrompt" &&
          input.command.threadId === workerBId &&
          input.command.promoteQueued === true
        ) {
          const res = await origEnqueue(input);
          workerBPromoted = true;
          return res;
        }
        if (input.command.type === "CompleteTurn" && input.command.threadId === workerBId) {
          await workerBCompleteGate;
        }
        return origEnqueue(input);
      };

      // Raise concurrency cap from 1 to 3 so ProjectSettingsUpdated opens two free slots while blocker runs
      client.send({
        t: "command",
        commandId: "cmd-e2e9-cap3",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-e2e9",
          maxConcurrentWorkers: 3,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e9-cap3");

      // Both Worker B AND Worker A MUST complete via ProjectSettingsUpdated, with Worker A promoted before Worker B finishes!
      await client.waitFor(() => {
        const st = server.commandQueue.getState();
        const turnA = Object.values(st.turns).find((t) => t.threadId === workerAId);
        const turnB = Object.values(st.turns).find((t) => t.threadId === workerBId);
        return turnA?.status === "completed" && turnB?.status === "completed";
      }, 15_000);
      // Cleanly cancel the held blocker turn AFTER verifying ProjectSettingsUpdated promotion
      client.send({
        t: "command",
        commandId: "cmd-e2e9-cancel-blk",
        payload: {
          type: "CancelTurn",
          projectId: "proj-e2e9",
          threadId: blkThreadId,
          turnId: blkTurnId ?? "",
          reason: "cleanup after promotion test",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-e2e9-cancel-blk");
      expect(injectedFailure).toBe(true);
      expect(workerBPromoted).toBe(true);
      expect(workerBPromotedBeforeARetry).toBe(true);
      expect(workerAPromotedBeforeBCompleted).toBe(true);

      // #5 Run-11 & Run-16 Finding #12 + #6: failed adoptArenaWinner releases in-flight reservation so retry with same commandId succeeds,
      // and committed merge adoption rejects same commandId reused with strategy: "pr"
      const failRetryWt = await server.gitWorktree.createWorktree({
        repoPath,
        repoId: "repo-e2e9",
        worktreesRoot: join(dir, "wt-nocache"),
        projectId: "proj-e2e9",
        threadId: "w-e2e9-nocache-1",
        slug: "nocache-1",
        baseBranch: "main",
      });
      await server.commandQueue.enqueue({
        source: "external",
        command: {
          type: "StartArena",
          projectId: "proj-e2e9",
          arenaGroupId: "arena-e2e9-nocache",
          sourceThreadId: "coord-e2e9",
          sourceSeq: 0,
          title: "No cache arena",
          prompt: "Implement feature",
          baseCommit: failRetryWt.baseCommit,
          contextVersion: 0,
          engines: ["codex", "claude"],
          workerThreadIds: ["w-e2e9-nocache-1", "w-e2e9-nocache-2"],
          initialTurnIds: ["t-e2e9-nocache-1", "t-e2e9-nocache-2"],
          initialUserMessageIds: ["m-e2e9-nocache-1", "m-e2e9-nocache-2"],
        },
      });
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorktreeCreated",
          projectId: "proj-e2e9",
          worktree: {
            threadId: "w-e2e9-nocache-1",
            repoId: "repo-e2e9",
            worktreePath: failRetryWt.worktreePath,
            branchName: failRetryWt.branchName,
            baseBranch: failRetryWt.baseBranch,
            baseCommit: failRetryWt.baseCommit,
          },
        },
      });
      // First complete turn or mark idle so adoptArenaWinner reaches Git adoption, while keeping base repo dirty on tracked file to fail inside reserveCommandId
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "InterruptTurn",
          projectId: "proj-e2e9",
          threadId: "w-e2e9-nocache-1",
          turnId: "t-e2e9-nocache-1",
          reason: "ready_for_adopt",
        },
      });
      writeFileSync(join(failRetryWt.worktreePath, "nocache-win.txt"), "winner change\n", "utf8");
      const dirtyTracked =
        runGitSync(["-C", repoPath, "ls-files"])
          .split("\n")
          .find((l) => l.trim().length > 0)
          ?.trim() ?? "README.md";
      const origTrackedContent = existsSync(join(repoPath, dirtyTracked))
        ? readFileSync(join(repoPath, dirtyTracked), "utf8")
        : "";
      if (origTrackedContent.length > 0) {
        writeFileSync(
          join(repoPath, dirtyTracked),
          `${origTrackedContent}\n// dirty-block\n`,
          "utf8",
        );
      } else {
        writeFileSync(join(repoPath, "README.md"), "uncommitted conflict\n", "utf8");
      }
      await expect(
        server.sessionManager.adoptArenaWinner("cmd-e2e9-nocache", {
          type: "AdoptArenaWinner",
          projectId: "proj-e2e9",
          arenaGroupId: "arena-e2e9-nocache",
          winnerThreadId: "w-e2e9-nocache-1",
          strategy: "merge",
        }),
      ).rejects.toThrow();
      runGitSync(["-C", repoPath, "checkout", "--", dirtyTracked]);

      // Retrying with the SAME commandId and strategy now succeeds!
      const retriedAdopt = await server.sessionManager.adoptArenaWinner("cmd-e2e9-nocache", {
        type: "AdoptArenaWinner",
        projectId: "proj-e2e9",
        arenaGroupId: "arena-e2e9-nocache",
        winnerThreadId: "w-e2e9-nocache-1",
        strategy: "merge",
      });
      expect(retriedAdopt.duplicate).toBe(false);
      expect(retriedAdopt.state.arenas["arena-e2e9-nocache"]?.status).toBe("adopted");

      // Reusing same commandId with a DIFFERENT strategy ("pr" vs committed "merge") MUST reject
      await expect(
        server.sessionManager.adoptArenaWinner("cmd-e2e9-nocache", {
          type: "AdoptArenaWinner",
          projectId: "proj-e2e9",
          arenaGroupId: "arena-e2e9-nocache",
          winnerThreadId: "w-e2e9-nocache-1",
          strategy: "pr",
        }),
      ).rejects.toThrow(/already used/i);

      // Reusing same commandId & strategy returns idempotent duplicate
      await expect(
        server.sessionManager.adoptArenaWinner("cmd-e2e9-nocache", {
          type: "AdoptArenaWinner",
          projectId: "proj-e2e9",
          arenaGroupId: "arena-e2e9-nocache",
          winnerThreadId: "w-e2e9-nocache-1",
          strategy: "merge",
        }),
      ).resolves.toMatchObject({ duplicate: true });

      // Still create w-e2e9-after-fail for outbox cleanup check below
      await server.commandQueue.enqueue({
        commandId: "cmd-e2e9-after-fail-create",
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-e2e9",
          threadId: "w-e2e9-after-fail",
          role: "worker",
          origin: "spawned",
          title: "Retry commandId unlocked",
          preferredEngine: "codex",
          createWorktree: false,
        },
      });

      // #2 Run-12: WorktreeBranchDeleteError preserves lingering branch cleanup in pending outbox across DB worktree removal
      const remWt = await server.gitWorktree.createWorktree({
        repoPath,
        repoId: "repo-e2e9",
        worktreesRoot: join(dir, "wt-rem"),
        projectId: "proj-e2e9",
        threadId: "w-e2e9-after-fail",
        slug: "branch-retry",
        baseBranch: "main",
      });
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorktreeCreated",
          projectId: "proj-e2e9",
          worktree: {
            threadId: "w-e2e9-after-fail",
            repoId: "repo-e2e9",
            worktreePath: remWt.worktreePath,
            branchName: remWt.branchName,
            baseBranch: remWt.baseBranch,
            baseCommit: remWt.baseCommit,
          },
        },
      });
      writeFileSync(join(remWt.worktreePath, "unmerged-retry.txt"), "keep branch alive\n", "utf8");
      runGitSync(["-C", remWt.worktreePath, "add", "unmerged-retry.txt"]);
      runGitSync(["-C", remWt.worktreePath, "commit", "-m", "unmerged commit"]);

      const outboxId = "outbox-rem-retry-1";
      server.mainDb.writer
        .prepare(
          `INSERT INTO outbox (id, project_id, effect_type, idempotency_class, payload_json, status, attempts, created_seq, updated_at)
           VALUES (?, ?, 'REMOVE_WORKTREE', 'idempotent', ?, 'pending', 0, ?, ?)`,
        )
        .run(
          outboxId,
          "proj-e2e9",
          JSON.stringify({
            threadId: "w-e2e9-after-fail",
            repoId: "repo-e2e9",
            force: false,
          }),
          server.mainDb.readLatestSeq("proj-e2e9"),
          Date.now(),
        );
      server.sessionManager.resumePendingOutboxEffects(
        server.mainDb.listResumableIdempotentOutbox().filter((r) => r.id === outboxId),
      );
      const waitForDbCondition = async (cond: () => boolean, timeoutMs = 5_000): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (cond()) {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`Timed out waiting for outbox cleanup condition for ${outboxId}`);
      };
      await waitForDbCondition(() => {
        const row = server.mainDb.listAllOutbox().find((r) => r.id === outboxId);
        return (
          row?.status === "pending" &&
          row.attempts >= 1 &&
          server.mainDb.getThreadWorktree("w-e2e9-after-fail", "repo-e2e9") === null
        );
      });
      expect(existsSync(remWt.worktreePath)).toBe(false);
      const pendingRow = server.mainDb.listAllOutbox().find((r) => r.id === outboxId);
      expect(pendingRow?.payloadJson).toContain(remWt.branchName);

      // 再試行までにカスタムルート配下に生成物が残った場合も回収する。
      mkdirSync(remWt.worktreePath, { recursive: true });
      writeFileSync(join(remWt.worktreePath, "build.log"), "residual");
      // Re-running the same outbox effect with force=true deletes the lingering branch and marks done
      server.mainDb.updateOutboxPayloadAndStatus(
        outboxId,
        JSON.stringify({
          threadId: "w-e2e9-after-fail",
          repoId: "repo-e2e9",
          force: true,
          branchName: remWt.branchName,
          worktreePath: remWt.worktreePath,
        }),
        "pending",
        null,
        Date.now(),
      );
      server.sessionManager.resumePendingOutboxEffects(
        server.mainDb.listResumableIdempotentOutbox().filter((r) => r.id === outboxId),
      );
      await waitForDbCondition(
        () => server.mainDb.listAllOutbox().find((r) => r.id === outboxId)?.status === "done",
      );
      expect(existsSync(remWt.worktreePath)).toBe(false);
      expect(runGitSync(["-C", repoPath, "branch", "--list", remWt.branchName]).trim()).toBe("");

      // Run-17 Finding #6: StartArena committed receipt resend succeeds even after explicit baseBranch is deleted
      runGitSync(["-C", repoPath, "branch", "ephemeral-r17-base", "main"]);
      const firstR17Arena = await server.sessionManager.startArena("cmd-r17-arena-resend", {
        type: "StartArena",
        projectId: "proj-e2e9",
        sourceThreadId: "coord-e2e9",
        title: "Ephemeral Base Arena",
        prompt: "Implement feature",
        engines: ["codex", "claude"],
        baseBranch: "ephemeral-r17-base",
      });
      expect(firstR17Arena.duplicate).toBe(false);
      runGitSync(["-C", repoPath, "branch", "-D", "ephemeral-r17-base"]);
      const resendR17Arena = await server.sessionManager.startArena("cmd-r17-arena-resend", {
        type: "StartArena",
        projectId: "proj-e2e9",
        sourceThreadId: "coord-e2e9",
        title: "Ephemeral Base Arena",
        prompt: "Implement feature",
        engines: ["codex", "claude"],
        baseBranch: "ephemeral-r17-base",
      });
      expect(resendR17Arena.duplicate).toBe(true);
      expect(resendR17Arena.seq).toBe(firstR17Arena.seq);

      // Mismatched command type reusing StartArena commandId rejects cleanly
      await expect(
        server.sessionManager.startArena("cmd-e2e9-after-fail-create", {
          type: "StartArena",
          projectId: "proj-e2e9",
          sourceThreadId: "coord-e2e9",
          title: "Wrong type",
          prompt: "Implement feature",
          engines: ["codex", "claude"],
        }),
      ).rejects.toThrow(/already used/i);

      // Run-17 Finding #5: cancelling one untrusted Arena participant before permission approval skips worktree creation & setup script for that participant
      writeFileSync(join(repoPath, ".env.local"), "private");
      writeFileSync(join(repoPath, "public-cache"), "cached");
      const setupMarkerFile = join(dir, "r17-setup-marker.log");
      await server.commandQueue.enqueue({
        source: "external",
        command: {
          type: "UpdateProjectSettings",
          projectId: "proj-e2e9",
          worktreeCopyPaths: [".env.local", "public-cache"],
          worktreeSetupScript:
            process.platform === "win32"
              ? `echo %ANYPROJECTS_WORKTREE_PATH%>>"${setupMarkerFile}"`
              : `printf '%s\\n' "$ANYPROJECTS_WORKTREE_PATH" >> "${setupMarkerFile}"`,
        },
      });
      await server.commandQueue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: "proj-e2e9",
          threadId: "coord-e2e9",
          turnId: "t-r17-untrusted-coord",
          userMessageId: "m-r17-untrusted-coord",
          text: "HOLD_COORDINATOR Trigger untrusted arena",
          trustLevel: "untrusted",
        },
      });
      await client.waitFor(
        () => server.commandQueue.getState().turns["t-r17-untrusted-coord"]?.status === "streaming",
      );
      await server.sessionManager.startArena("cmd-r17-perm-cancel", {
        type: "StartArena",
        projectId: "proj-e2e9",
        sourceThreadId: "coord-e2e9",
        title: "Untrusted Partial Cancel Arena",
        prompt: "Work safely",
        engines: ["codex", "claude"],
      });
      const r17Arena = Object.values(server.commandQueue.getState().arenas).find(
        (a) => a.projectId === "proj-e2e9" && a.title === "Untrusted Partial Cancel Arena",
      );
      expect(r17Arena).toBeDefined();
      const cancelledWorkerId = r17Arena?.workerThreadIds[0] ?? "";
      const keptWorkerId = r17Arena?.workerThreadIds[1] ?? "";
      const cancelledTask = Object.values(server.commandQueue.getState().tasks).find(
        (t) => t.assignedThreadId === cancelledWorkerId,
      );
      const pendingPerm = Object.values(server.commandQueue.getState().permissions).find(
        (p) => p.threadId === "coord-e2e9" && p.status === "pending",
      );
      expect(cancelledTask).toBeDefined();
      expect(pendingPerm).toBeDefined();
      if (cancelledTask && pendingPerm) {
        await server.commandQueue.enqueue({
          source: "external",
          command: {
            type: "UpdateTaskStatus",
            projectId: "proj-e2e9",
            taskId: cancelledTask.id,
            status: "cancelled",
          },
        });
        await server.commandQueue.enqueue({
          source: "external",
          command: {
            type: "ResolvePermission",
            projectId: "proj-e2e9",
            permissionId: pendingPerm.id,
            decision: "approved",
          },
        });
        await waitForDbCondition(
          () => server.mainDb.getThreadWorktree(keptWorkerId, "repo-e2e9") !== null,
        );
        const wt = server.mainDb.getThreadWorktree(keptWorkerId, "repo-e2e9")?.worktreePath ?? "";
        expect(readFileSync(join(wt, "public-cache"), "utf8")).toBe("cached");
        expect(existsSync(join(wt, ".env.local"))).toBe(false);
        expect(server.mainDb.getThreadWorktree(cancelledWorkerId, "repo-e2e9")).toBeNull();
        const markerLines = existsSync(setupMarkerFile)
          ? readFileSync(setupMarkerFile, "utf8")
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
          : [];
        expect(markerLines.length).toBe(1);
        expect(markerLines.some((l) => l.includes(cancelledWorkerId))).toBe(false);
        expect(markerLines.some((l) => l.includes(keptWorkerId))).toBe(true);
      }
      client.send({
        t: "command",
        commandId: "cmd-r17-coord-cancel",
        payload: {
          type: "CancelTurn",
          projectId: "proj-e2e9",
          threadId: "coord-e2e9",
          turnId: "t-r17-untrusted-coord",
          reason: "cleanup held coordinator turn",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-r17-coord-cancel");
    } finally {
      releaseWorkerBComplete?.();
      (server.commandQueue as { enqueue: typeof server.commandQueue.enqueue }).enqueue =
        origEnqueue;
      await client.close();
    }
  }, 25_000);

  it("Run-19 #5: UpdateProjectSettings increasing maxConcurrentWorkers promotes queued worker immediately", async () => {
    const dir = makeTempDir("anyprojects-p4-r19-cap-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const logPath = join(dir, "acp-r19-cap.log.jsonl");
    const scriptPath = writePhase4MockAcp(dir, logPath);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      enableWorkerFinishNudge: false,
      scanThreadMarkersOnStartup: false,
      spawnStagger: new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 }),
      engineSpecFactory: buildEngineSpecFactory(scriptPath),
    });
    activeServers.push(server);

    const client = await TestWsClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-r19-cap-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-r19-cap",
          repoId: "repo-r19-cap",
          primaryThreadId: "coord-r19-cap",
          name: "Cap Promote",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-r19-cap-proj");

      client.send({
        t: "command",
        commandId: "cmd-r19-cap-1",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-r19-cap",
          maxConcurrentWorkers: 1,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-r19-cap-1");

      // Occupy slot 1 with HOLD_WORKER
      client.send({
        t: "command",
        commandId: "cmd-r19-blk-th",
        payload: {
          type: "CreateThread",
          projectId: "proj-r19-cap",
          threadId: "w-r19-blk",
          title: "Blocker",
          preferredEngine: "codex",
          role: "worker",
          origin: "fork",
          createWorktree: false,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-r19-blk-th");
      client.send({
        t: "command",
        commandId: "cmd-r19-blk-send",
        payload: {
          type: "SendPrompt",
          projectId: "proj-r19-cap",
          threadId: "w-r19-blk",
          turnId: "turn-r19-blk",
          userMessageId: "msg-r19-blk",
          text: "HOLD_WORKER",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-r19-blk-send");
      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === "w-r19-blk" &&
              op.turn.status === "streaming",
          ),
      );

      // Enqueue a queued worker via BtwRequested while slot 1 is still held
      client.send({
        t: "command",
        commandId: "cmd-r19-q",
        payload: {
          type: "BtwRequested",
          projectId: "proj-r19-cap",
          coordinatorThreadId: "coord-r19-cap",
          text: "Promote me when maxConcurrentWorkers rises",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-r19-q");
      const queuedWorker = Object.values(server.commandQueue.getState().threads).find(
        (t) => t.projectId === "proj-r19-cap" && t.role === "worker" && t.id !== "w-r19-blk",
      );
      expect(queuedWorker?.status).toBe("queued");
      const queuedId = queuedWorker?.id ?? "";
      expect(queuedId.length).toBeGreaterThan(0);

      // Increase maxConcurrentWorkers to 2 while blocker is still streaming -> queued worker promotes immediately
      client.send({
        t: "command",
        commandId: "cmd-r19-cap-2",
        payload: {
          type: "UpdateProjectSettings",
          projectId: "proj-r19-cap",
          maxConcurrentWorkers: 2,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-r19-cap-2");

      await client.waitFor(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "turn.upserted" &&
              op.turn.threadId === queuedId &&
              op.turn.status === "completed",
          ),
      );
      expect(server.commandQueue.getState().turns["turn-r19-blk"]?.status).toBe("streaming");
      expect(server.commandQueue.getState().threads["w-r19-blk"]?.status).not.toBe("completed");
      expect(server.commandQueue.getState().threads[queuedId]?.status).not.toBe("queued");

      // Cleanly cancel held blocker before shutdown
      client.send({
        t: "command",
        commandId: "cmd-r19-blk-cancel",
        payload: {
          type: "CancelTurn",
          projectId: "proj-r19-cap",
          threadId: "w-r19-blk",
          turnId: "turn-r19-blk",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-r19-blk-cancel");
    } finally {
      await client.close();
    }
  }, 20_000);
});
