import { execFileSync } from "node:child_process";
import {
  existsSync,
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
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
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
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Phase4 Test"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "phase4@anyprojects.local"]);
  writeFileSync(join(repoPath, "README.md"), "phase4 baseline\n", "utf8");
  writeFileSync(join(repoPath, ".env.example"), "API_MODE=test\n", "utf8");
  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"]);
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

    const writeMatch = promptText.match(/WRITE_FILE:([A-Za-z0-9._-]+):([A-Za-z0-9._-]+)/);
    if (writeMatch) {
      const fileName = writeMatch[1].replace("ENGINE", ENGINE);
      const body = writeMatch[2].replace("ENGINE", ENGINE);
      writeFileSync(join(process.cwd(), fileName), body + "\\n", "utf8");
    }

    if (promptText.includes("READONLY_PROBE") || promptText.includes("PERM_BEFORE_END")) {
      const reqId = "perm-" + (permSeq++);
      pendingPerms.set(reqId, (res) => {
        log({ event: "permission_outcome", decision: res });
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
          toolCall: { toolCallId: "tc-edit-1", title: "Edit file", kind: "edit", rawInput: { path: "README.md" } },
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
      expect(
        server.commandQueue.getState().threads[roWorkerId]?.latestCheckpointRef,
      ).not.toBeNull();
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

      // Adopt codex while simultaneously sending a competing adoption before the first completes -> second MUST fail with INVALID_STATE!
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
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-adopt");
      const concurrentErr = await client.waitFor(
        (f) => f.t === "command.error" && f.commandId === "cmd-adopt-concurrent",
      );
      expect(concurrentErr.t === "command.error" && concurrentErr.code).toBe("INVALID_STATE");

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

      // Double adoption MUST be rejected with INVALID_STATE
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
      const ranOnMain = readLog(logPath).some((e) => e.prompt?.includes("SHOULD_NOT_RUN_ON_MAIN"));
      expect(ranOnMain).toBe(false);
    } finally {
      await client.close();
    }
  }, 25_000);

  it("E2E 6: pins Shared Context snapshot across queued Arena workers and respects explicit baseBranch over Coordinator checkpoint", async () => {
    const dir = makeTempDir("ap-e2e6-");
    const repoPath = createTempGitRepo(dir);
    const mainCommit = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["-C", repoPath, "checkout", "-q", "-b", "release-base"]);
    writeFileSync(join(repoPath, "release-base.txt"), "release branch base\n", "utf8");
    execFileSync("git", ["-C", repoPath, "add", "release-base.txt"]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "release branch commit"]);
    const releaseBaseCommit = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    expect(releaseBaseCommit).not.toBe(mainCommit);
    execFileSync("git", ["-C", repoPath, "checkout", "-q", "main"]);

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
      expect(
        server.commandQueue.getState().threads["coord-e2e6"]?.latestCheckpointRef,
      ).not.toBeNull();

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

      // F5: Deleting `release-base` then resending the identical fork_arena MUST return deduplicated existing Arena instead of INVALID_STATE
      execFileSync("git", ["-C", repoPath, "branch", "-D", "release-base"]);
      const forkRespRetry = await server.udsMcpServer?.handleRequest({
        id: "mcp-fork-arena-branch-retry",
        token: coordGrant?.token ?? "",
        method: "tools/call",
        params: {
          name: "fork_arena",
          arguments: {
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
});
