import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CHAT_SCOPE,
  type Decision,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type ServerFrame,
} from "@anyprojects/contracts";
import { resolveMcpBridgeCliPath } from "@anyprojects/mcp-bridge";
import { forwardUdsRequest } from "@anyprojects/mcp-bridge/cli";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createIsolatedGitEnv } from "../src/git/index.js";
import {
  type CommandRunner,
  type CommandRunnerOptions,
  type CommandRunnerResult,
  defaultExecFileRunner,
} from "../src/git/pr.js";
import { hasInflightVerificationForThread } from "../src/orchestrator/evidence.js";
import { ensureWorkspace } from "../src/runtime/session-manager.js";
import { type AnyProjectsServerHandle, startAnyProjectsServer } from "../src/server.js";
import { buildVerifyScopeRoot, resolveSandboxBackend } from "../src/verification/sandbox.js";
import { indexLandings } from "../src/ws/gateway/intake-results.js";

const sandboxBackend = await resolveSandboxBackend();
const tempDirs: string[] = [];
const activeServers: AnyProjectsServerHandle[] = [];

function makeShortTempDir(prefix: string): string {
  // Keep dataDir short so macOS sun_path (< 104 bytes) accommodates control.sock & mcp.sock
  const dir = mkdtempSync(join("/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: readonly string[], env = createIsolatedGitEnv()): string {
  return execFileSync("git", [...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim();
}

function createRepoWithBareRemote(initialFiles: Record<string, string> = {}): {
  readonly baseDir: string;
  readonly repoPath: string;
  readonly remotePath: string;
  readonly baseSha: string;
} {
  const baseDir = makeShortTempDir("ap7-git-");
  const remotePath = join(baseDir, "remote.git");
  const repoPath = join(baseDir, "repo");
  const env = createIsolatedGitEnv();
  const emptyExcludes = join(baseDir, "empty-excludes");
  writeFileSync(emptyExcludes, "", "utf8");

  execFileSync("git", ["init", "--bare", "-b", "main", remotePath], { env });
  execFileSync("git", ["init", "-b", "main", repoPath], { env });
  execFileSync("git", ["-C", repoPath, "config", "core.excludesFile", emptyExcludes], { env });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Phase7 E2E"], { env });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "p7@anyprojects.local"], { env });

  const files: Record<string, string> = {
    "README.md": "phase7 e2e\n",
    "app.js": "export const value = 1;\n",
    ...initialFiles,
  };
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(repoPath, relPath);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["-C", repoPath, "add", "."], { env });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "initial commit"], { env });
  execFileSync("git", ["-C", repoPath, "remote", "add", "origin", remotePath], { env });
  execFileSync("git", ["-C", repoPath, "push", "-u", "origin", "main"], { env });

  const baseSha = runGit(repoPath, ["rev-parse", "HEAD"], env);
  return { baseDir, repoPath, remotePath, baseSha };
}

function writePhase7MockAcpScript(dir: string): string {
  const scriptPath = join(dir, "mock-p7-acp.mjs");
  const script = `
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import {forwardUdsRequest} from ${JSON.stringify(pathToFileURL(resolveMcpBridgeCliPath()).href)};
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionCwd = process.cwd();
let mcpSock = null;
let mcpToken = null;
let rpcCounter = 1;

function callMcpTool(name, args) {
  if (!mcpSock || !mcpToken) {
    return Promise.resolve(null);
  }
  return forwardUdsRequest(mcpSock,{id:rpcCounter++,token:mcpToken,method:"tools/call",params:{name,arguments:args}}).catch(()=>null);
}

async function waitForFile(filePath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-p7", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/load") {
    sessionCwd = msg.params?.cwd || sessionCwd;
    const mcp = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers[0] : null;
    if (mcp && Array.isArray(mcp.env)) {
      for (const entry of mcp.env) {
        if (entry?.name === "ANYPROJECTS_CONTROL_SOCK") mcpSock = entry.value;
        if (entry?.name === "ANYPROJECTS_CAP_TOKEN") mcpToken = entry.value;
      }
    } else if (mcp && mcp.env) {
      mcpSock = mcp.env.ANYPROJECTS_CONTROL_SOCK || null;
      mcpToken = mcp.env.ANYPROJECTS_CAP_TOKEN || null;
    }
    const sessionId = msg.method === "session/load" ? msg.params.sessionId : "p7-sess-" + process.pid;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = (msg.params?.prompt ?? []).map((b) => b.text ?? "").join("");

    // Directive: EDIT_FILE:relPath=content
    for (const match of promptText.matchAll(/EDIT_FILE:([^=\\s]+)=([^\\n]+)/g)) {
      const relPath = match[1];
      const content = match[2].replace(/\\\\n/g, "\\n");
      const absPath = join(sessionCwd, relPath);
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, content, "utf8");
    }

    // Directive: REPAIR_FIX_APP (fixes app.js when verification_repair preamble is injected)
    if (promptText.includes("Verification Repair") && promptText.includes("Attempt")) {
      writeFileSync(join(sessionCwd, "app.js"), "export const value = 42;\\n", "utf8");
    }

    // Directive: REQUEST_PERM:toolName
    const permMatch = promptText.match(/REQUEST_PERM:([^\\s]+)/);
    if (permMatch) {
      const toolName = permMatch[1];
      await new Promise((resolve) => {
        const permId = 9000 + rpcCounter++;
        const onLine = (raw) => {
          const resp = JSON.parse(raw);
          if (resp.id === permId) {
            rl.off("line", onLine);
            resolve();
          }
        };
        rl.on("line", onLine);
        send({
          jsonrpc: "2.0",
          id: permId,
          method: "session/request_permission",
          params: {
            sessionId: msg.params.sessionId,
            toolCall: { toolCallId: "tc-" + permId, title: toolName, kind: "execute" },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
              { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
            ],
          },
        });
      });
    }

    // Directive: SUBMIT_REVIEW:threadId:treeHash:verdict
    const revMatch = promptText.match(/SUBMIT_REVIEW:([^:]+):([^:]+):([^\\s]+)/);
    if (revMatch) {
      const res = await callMcpTool("submit_review", {
        targetThreadId: revMatch[1],
        targetTreeHash: revMatch[2],
        verdict: revMatch[3],
        summary: "Automated review verdict",
      });
      if (res?.result?.isError) {
        writeFileSync(join(sessionCwd, "review-error.json"), JSON.stringify(res.result), "utf8");
      }
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Worker completed task." },
        },
      },
    });

    if (!promptText.includes("SKIP_FINISH")) {
      await callMcpTool("finish", { status: "done", summary: "Completed edits" });
    }

    // Directive: HOLD_UNTIL_FILE:/abs/path:MARKER_FILE:/abs/marker
    const markerMatch = promptText.match(/MARKER_FILE:([^\\s]+)/);
    if (markerMatch) {
      writeFileSync(markerMatch[1], "finish_called", "utf8");
    }
    const holdMatch = promptText.match(/HOLD_UNTIL_FILE:([^\\s]+)/);
    if (holdMatch) {
      await waitForFile(holdMatch[1]);
    }

    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

class WsClient {
  readonly frames: ServerFrame[] = [];
  private readonly waiters: Array<() => void> = [];

  private constructor(readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      this.frames.push(JSON.parse(raw.toString("utf8")) as ServerFrame);
      for (const wake of this.waiters.splice(0)) {
        wake();
      }
    });
  }

  static async connect(url: string, headers?: Record<string, string>): Promise<WsClient> {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    const client = new WsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return client;
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  async waitForFrame<T extends ServerFrame = ServerFrame>(
    predicate: (frame: ServerFrame) => frame is T,
    timeoutMs?: number,
  ): Promise<T>;
  async waitForFrame(
    predicate: (frame: ServerFrame) => boolean,
    timeoutMs?: number,
  ): Promise<ServerFrame>;
  async waitForFrame(
    predicate: (frame: ServerFrame) => boolean,
    timeoutMs = 10_000,
  ): Promise<ServerFrame> {
    const existing = this.frames.find(predicate);
    if (existing) {
      return existing;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now())));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const hit = this.frames.find(predicate);
      if (hit) {
        return hit;
      }
    }
    throw new Error("Timed out waiting for WS frame");
  }

  async sendCommand(commandId: string, payload: unknown): Promise<ServerFrame> {
    this.send({ t: "command", commandId, payload });
    return this.waitForFrame(
      (f) => (f.t === "command.ack" || f.t === "command.error") && f.commandId === commandId,
    );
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

async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeoutMs = 10_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) {
      return val;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/**
 * OS サンドボックスが使えない場合だけ、単独の os_sandbox_unavailable を
 * ローカルの WebSocket 経由で承認する。他の承認条件は変更しない。
 */
function attachUnsandboxedAutoApprover(
  server: AnyProjectsServerHandle,
  client: WsClient,
  projectId: string,
): () => void {
  if (sandboxBackend !== "unsandboxed") {
    return () => undefined;
  }
  let stopped = false;
  let seq = 0;
  const seenDecisionIds = new Set<string>();

  const approvePending = (): void => {
    if (stopped || client.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const pending = server.mainDb.listDecisions({
      projectId,
      kind: "permission",
      status: "pending",
    });
    for (const decision of pending) {
      if (decision.reason !== "os_sandbox_unavailable" || seenDecisionIds.has(decision.id)) {
        continue;
      }
      seenDecisionIds.add(decision.id);
      const commandId = `cmd-auto-approve-unsandboxed-${++seq}`;
      queueMicrotask(() => {
        if (stopped || client.ws.readyState !== WebSocket.OPEN) {
          return;
        }
        client.send({
          t: "command",
          commandId,
          payload: {
            type: "ResolveDecision",
            projectId,
            decisionId: decision.id,
            optionId: "approve",
          },
        });
      });
    }
  };

  const unsubscribe = server.commandQueue.onCommitted((committed) => {
    if (committed.command.type === "RequestVerificationApproval") {
      approvePending();
    }
  });
  approvePending();

  return () => {
    stopped = true;
    unsubscribe();
  };
}

async function expectWsRejected(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    let settled = false;
    const finish = (code: number) => {
      if (!settled) {
        settled = true;
        resolve(code);
      }
    };
    ws.once("open", () => {
      ws.once("close", (code) => finish(code));
      setTimeout(() => {
        if (!settled) {
          ws.terminate();
          reject(new Error("Expected WebSocket to be rejected"));
        }
      }, 2_000);
    });
    ws.once("unexpected-response", (_req, res) => finish(res.statusCode ?? 401));
    ws.once("close", (code) => finish(code));
    ws.once("error", () => {
      // ignore; close or unexpected-response resolves
    });
  });
}

async function callUdsMcpTool(
  sockPath: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly isError: boolean; readonly payload: Record<string, unknown> }> {
  const { result, error } = await forwardUdsRequest(sockPath, {
    id: 1,
    token,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (error)
    return { isError: true, payload: { error: String(error.code), message: error.message } };
  const response = result as { isError?: boolean; structuredContent?: Record<string, unknown> };
  return { isError: response?.isError === true, payload: response?.structuredContent ?? {} };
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

async function startCleanupServer(dataDir: string) {
  const script = writePhase7MockAcpScript(dataDir);
  const server = await startAnyProjectsServer({
    dataDir,
    port: 0,
    e2eeLanPort: 0,
    e2eeTunnelPort: 0,
    // SKIP_FINISH の後に自動の催促ターンや Coordinator 通知を発生させない。
    enableWorkerFinishNudge: false,
    engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [script] }),
  });
  activeServers.push(server);
  return server;
}

it("archive_worker の一括処理では未採用の非 Git Worker を保護し、明示指定でのみ削除する", async () => {
  const dataDir = makeShortTempDir("ap-bulk-");
  const server = await startCleanupServer(dataDir);
  const projectId = "project";
  const queue = server.commandQueue;
  await queue.enqueueClientCommand("create", {
    type: "CreateProject",
    projectId,
    primaryThreadId: "coord",
    name: "Project",
  });
  const note = (id: string) => join(dataDir, "projects", projectId, "workers", id, "note.txt");
  for (const threadId of ["draft", "adopted"]) {
    await queue.enqueueClientCommand(`create-${threadId}`, {
      type: "CreateThread",
      projectId,
      threadId,
      repoId: null,
      role: "worker",
      title: threadId,
      preferredEngine: "codex",
    });
    await queue.enqueueClientCommand(`send-${threadId}`, {
      type: "SendPrompt",
      projectId,
      threadId,
      userMessageId: `msg-${threadId}`,
      text: "EDIT_FILE:note.txt=note",
    });
    await waitFor(
      () =>
        queue.getState().threads[threadId]?.status === "completed" &&
        !queue.hasActiveTurnForThread(threadId),
    );
    expect(existsSync(note(threadId))).toBe(true);
  }
  await queue.enqueue({
    source: "runtime",
    command: {
      type: "UpsertTask",
      projectId,
      task: {
        id: "task",
        projectId,
        title: "採用済み",
        assignedThreadId: "adopted",
        arenaGroupId: null,
        status: "merged",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    },
  });
  const socket = server.mcpSockPath;
  if (!socket || !server.udsMcpServer) throw new Error("MCP unavailable");
  const { token } = server.udsMcpServer.issueCapabilityToken({
    projectId,
    threadId: "coord",
    role: "coordinator",
  });
  const bulk = await callUdsMcpTool(socket, token, "archive_worker", { allCompleted: true });
  expect(bulk.payload).toMatchObject({
    archivedThreadIds: ["adopted"],
    skippedUnmergedThreadIds: ["draft"],
  });
  await waitFor(() => !existsSync(note("adopted")));
  expect(queue.getState().threads["draft"]?.status).toBe("completed");
  expect(readFileSync(note("draft"), "utf8")).toBe("note");
  const explicit = await callUdsMcpTool(socket, token, "archive_worker", {
    workerThreadId: "draft",
  });
  expect(explicit.payload["archivedThreadIds"]).toEqual(["draft"]);
  await waitFor(() => !existsSync(note("draft")));
});

it("非 Git Worker のアーカイブ、再起動時の残存回収と Outbox 再開、完全削除を分離する", async () => {
  const dataDir = makeShortTempDir("ap-clean-");
  const server = await startCleanupServer(dataDir);
  const queue = server.commandQueue;
  const projectId = "project";
  await queue.enqueueClientCommand("create", {
    type: "CreateProject",
    projectId,
    primaryThreadId: "coord",
    name: "Project",
  });
  const coord = await ensureWorkspace(dataDir, { role: "coordinator", projectId, id: "coord" });
  const workspace = (id: string) => join(dataDir, "projects", projectId, "workers", id);
  const arena = (id: string) => join(dataDir, "workspaces", projectId, id);
  for (const threadId of ["sweep", "resume", "live"]) {
    await queue.enqueueClientCommand(`create-${threadId}`, {
      type: "CreateThread",
      projectId,
      threadId,
      repoId: null,
      role: "worker",
      title: threadId,
      preferredEngine: "codex",
    });
    if (threadId !== "sweep") mkdirSync(workspace(threadId), { recursive: true });
    mkdirSync(arena(threadId), { recursive: true });
  }
  await queue.enqueueClientCommand("send", {
    type: "SendPrompt",
    projectId,
    threadId: "sweep",
    userMessageId: "msg",
    text: "SKIP_FINISH\nEDIT_FILE:note.txt=note",
  });
  await waitFor(
    () =>
      existsSync(join(workspace("sweep"), "note.txt")) && !queue.hasActiveTurnForThread("sweep"),
  );
  const result = await queue.enqueueClientCommand("archive", {
    type: "ArchiveWorkers",
    projectId,
    threadIds: ["sweep", "resume"],
  });
  const removals = result.outboxEffects.filter((fx) => fx.effectType === "REMOVE_WORKTREE");
  expect(removals.map((fx) => fx.payload.repoId)).toEqual([null, null]);
  await waitFor(() => !server.mainDb.hasPendingProjectWork(projectId));
  for (const { id, payload } of removals) {
    expect(server.mainDb.listAllOutbox().find((row) => row.id === id)?.status).toBe("done");
    expect(existsSync(workspace(payload.threadId))).toBe(false);
    expect(existsSync(arena(payload.threadId))).toBe(false);
    if (payload.threadId === "resume") server.mainDb.updateOutboxStatus(id, "processing");
  }
  await server.shutdown();
  activeServers.pop();
  for (const id of ["sweep", "resume"]) {
    mkdirSync(workspace(id), { recursive: true });
    mkdirSync(arena(id), { recursive: true });
  }
  const restarted = await startCleanupServer(dataDir);
  await waitFor(
    () =>
      ["sweep", "resume"].every((id) => !existsSync(workspace(id)) && !existsSync(arena(id))) &&
      !restarted.mainDb.hasPendingProjectWork(projectId),
  );
  expect(
    restarted.mainDb
      .listAllOutbox()
      .filter((row) => row.effectType === "REMOVE_WORKTREE")
      .map((row) => row.status),
  ).toEqual(["done", "done"]);
  expect(existsSync(workspace("live"))).toBe(true);
  expect(existsSync(arena("live"))).toBe(true);
  expect(existsSync(coord)).toBe(true);

  const next = restarted.commandQueue;
  await next.enqueueClientCommand("chat", {
    type: "StartChat",
    projectId,
    threadId: "chat",
    userMessageId: "chat-msg",
    text: "SKIP_FINISH",
    engine: "codex",
  });
  const chat = join(dataDir, "chats", "chat", "workspace");
  await waitFor(() => existsSync(chat) && !next.hasActiveTurnForThread("chat"));
  const { repoPath } = createRepoWithBareRemote();
  await next.enqueueClientCommand("attach", {
    type: "AttachRepository",
    projectId,
    repoId: "git",
    rootPath: repoPath,
  });
  await next.enqueueClientCommand("git-worker", {
    type: "CreateThread",
    projectId,
    repoId: "git",
    threadId: "git-worker",
    role: "worker",
    title: "Git",
    createWorktree: true,
  });
  const wt = await waitFor(
    () =>
      next.getActiveTurnCount() === 0 &&
      !restarted.mainDb.hasPendingProjectWork(projectId) &&
      restarted.mainDb.getThreadWorktree("git-worker"),
  );
  await next.enqueueClientCommand("edit-git", {
    type: "SendPrompt",
    projectId,
    threadId: "git-worker",
    userMessageId: "edit-git-msg",
    text: "SKIP_FINISH\nEDIT_FILE:unique.txt=committed",
  });
  const turn = await waitFor(() =>
    Object.values(next.getState().turns).find(
      (t) => t.threadId === "git-worker" && t.endCheckpointRef,
    ),
  );
  if (!turn.startCheckpointRef || !turn.endCheckpointRef) throw new Error("Missing checkpoints");
  runGit(wt.worktreePath, ["add", "unique.txt"]);
  runGit(wt.worktreePath, ["commit", "-m", "未マージのコミット"]);
  const tip = runGit(wt.worktreePath, ["rev-parse", "HEAD"]);
  // 終了 ref の欠損時には Worker のブランチ先端を使う。
  runGit(repoPath, ["update-ref", "-d", turn.endCheckpointRef]);
  expect(await restarted.sessionManager.getThreadDiff("git-worker")).toMatchObject({
    headRef: tip,
    files: [{ path: "unique.txt" }],
  });
  runGit(repoPath, ["update-ref", "-d", turn.startCheckpointRef]);
  writeFileSync(join(wt.worktreePath, "live.txt"), "未コミット");
  expect(await restarted.sessionManager.getThreadDiff("git-worker", "latest_turn")).toMatchObject({
    scope: "latest_turn",
    baseCommit: tip,
    files: [{ path: "live.txt" }],
  });
  runGit(repoPath, ["update-ref", turn.endCheckpointRef, tip]);
  const target = { kind: "project" } as const;
  await next.enqueueClientCommand("trash", {
    type: "ManageLibraryItem",
    projectId,
    target,
    action: { kind: "trash", chats: "trash" },
    expectedVersion: 0,
  });
  expect(existsSync(chat)).toBe(true);
  expect(existsSync(workspace("live"))).toBe(true);
  expect(existsSync(wt.worktreePath)).toBe(true);
  await next.enqueueClientCommand("delete", {
    type: "ManageLibraryItem",
    projectId,
    target,
    action: { kind: "delete" },
    expectedVersion: 1,
  });
  await waitFor(() => !restarted.mainDb.hasPendingProjectWork(projectId));
  expect(existsSync(chat)).toBe(false);
  expect(existsSync(workspace("live"))).toBe(false);
  expect(existsSync(arena("live"))).toBe(false);
  expect(existsSync(wt.worktreePath)).toBe(false);
  expect(restarted.mainDb.getThreadWorktree("git-worker")).toBeNull();
  expect(runGit(repoPath, ["rev-parse", `refs/heads/${wt.branchName}`])).toBe(tip);
  expect(runGit(repoPath, ["for-each-ref", "refs/anyprojects/checkpoints/git-worker/"])).toBe("");
  expect(existsSync(coord)).toBe(true);
});

describe("Phase 7 Evidence & Decision Plane E2E Acceptance (AC-701 – AC-705)", () => {
  it("AC-701: delays verification until CompleteTurn(endCheckpointRef), blocks adopt/PR on failed or contract_partial runs, and supports role=review submit_review", async () => {
    const dataDir = makeShortTempDir("ap7-701-");
    const verifyRoot = makeShortTempDir("ap7-v701-");
    const { repoPath } = createRepoWithBareRemote();
    const acpScript = writePhase7MockAcpScript(dataDir);
    const ghCalls: string[][] = [];

    const prRunner: CommandRunner = async (
      file,
      args,
      options: CommandRunnerOptions,
    ): Promise<CommandRunnerResult> => {
      if (file === "gh") {
        ghCalls.push([...args]);
        if (args[0] === "pr" && args[1] === "list") {
          return { stdout: "[]", stderr: "", exitCode: 0 };
        }
        if (args[0] === "pr" && args[1] === "create") {
          return { stdout: "https://github.com/org/repo/pull/701\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return defaultExecFileRunner(file, args, options);
    };

    const server = await startAnyProjectsServer({
      dataDir,
      verifyRoot,
      port: 0,
      e2eeLanPort: 0,
      e2eeTunnelPort: 0,
      prRunner,
      engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
    });
    activeServers.push(server);

    const client = await WsClient.connect(server.wsUrl);
    const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-701");
    try {
      const ackProj = await client.sendCommand("cmd-proj", {
        type: "CreateProject",
        projectId: "proj-701",
        repoId: "repo-701",
        primaryThreadId: "coord-701",
        name: "AC-701 Project",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      expect(ackProj.t).toBe("command.ack");

      await client.sendCommand("cmd-spec", {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-701",
        repoId: "repo-701",
        commands: [
          {
            id: "check-app",
            label: "Check app.js === 42",
            executable: process.execPath,
            args: [
              "-e",
              "const fs = require('fs'); process.exit(fs.readFileSync('app.js','utf8').includes('42') ? 0 : 1);",
            ],
            networkMode: "none",
          },
        ],
      });

      // 1. Spawn worker whose turn calls finish(done) WHILE streaming, then holds until releaseFile exists
      await client.sendCommand("cmd-w1", {
        type: "CreateThread",
        projectId: "proj-701",
        threadId: "w-701",
        repoId: "repo-701",
        role: "worker",
        origin: "spawned",
        title: "Worker 701",
        preferredEngine: "codex",
        createWorktree: true,
      });

      const markerFile = join(dataDir, "finish-called.flag");
      const releaseFile = join(dataDir, "release-turn.flag");

      await client.sendCommand("cmd-p1", {
        type: "SendPrompt",
        projectId: "proj-701",
        threadId: "w-701",
        userMessageId: "m-701-1",
        text: `EDIT_FILE:app.js=export const value = 999;\nMARKER_FILE:${markerFile}\nHOLD_UNTIL_FILE:${releaseFile}`,
      });

      // Wait until finish(done) was called while turn is STILL streaming
      await waitFor(() => existsSync(markerFile), 8_000, "worker finish(done) during stream");
      await waitFor(
        () => server.commandQueue.getState().threads["w-701"]?.pendingVerificationTurnId,
        8_000,
        "pendingVerificationTurnId recorded",
      );

      // INV-EVD-001: NO verification run may be queued before CompleteTurn commits!
      expect(server.mainDb.listVerificationRuns({ threadId: "w-701" })).toHaveLength(0);

      // Release the turn -> CompleteTurn(endCheckpointRef) triggers RUN_VERIFICATION -> fails (999 != 42)
      writeFileSync(releaseFile, "go", "utf8");

      const failedRun = await waitFor(
        () => server.mainDb.listVerificationRuns({ threadId: "w-701", status: "failed" })[0],
        10_000,
        "verification run failure",
      );
      expect(failedRun.adoptable).toBe(false);
      expect(failedRun.exitCode).toBe(1);

      // CreatePullRequest MUST fail when latest verification run is failed
      const prErr = await client.sendCommand("cmd-pr-fail", {
        type: "CreatePullRequest",
        projectId: "proj-701",
        threadId: "w-701",
        title: "Should fail",
        body: "Failed verification",
      });
      expect(prErr.t).toBe("command.error");
      expect(ghCalls).toHaveLength(0);

      // Direct adoptWorktreeBranch MUST also reject
      const wt = server.mainDb.getThreadWorktree("w-701");
      expect(wt).not.toBeNull();
      if (wt) {
        await expect(
          server.gitWorktree.adoptWorktreeBranch({
            repoPath,
            repoId: "repo-701",
            baseBranch: "main",
            winnerBranch: wt.branchName ?? "",
            winnerCheckpointRef:
              server.commandQueue.getState().threads["w-701"]?.latestCheckpointRef ?? null,
            worktreePath: wt.worktreePath,
            verificationSpec: server.mainDb.getRepositoryVerificationSpec("repo-701"),
            verificationRun: failedRun,
          }),
        ).rejects.toThrow(/UNVERIFIED_RUN/);
      }

      // 2. contract_partial passing run MUST still keep adoptable = false and block adopt/PR
      // Inject a contract_partial passed run directly and verify gate blocks it
      const contractPassSpec = server.mainDb.getRepositoryVerificationSpec("repo-701");
      const wtPath = wt?.worktreePath ?? "";
      writeFileSync(join(wtPath, "app.js"), "export const value = 42;\n", "utf8");
      const cpClean = await server.gitCheckpoint.createCheckpoint({
        repoId: "repo-701",
        worktreePath: wtPath,
        threadId: "w-701",
        turnId: "cp-contract",
      });
      // 先行する手動検証も成功させ、修正ターンの結果と取り違えないことを確認する。
      const contractRunId = "run-contract-701";
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RunVerification",
          projectId: "proj-701",
          repoId: "repo-701",
          threadId: "w-701",
          runId: contractRunId,
        },
      });
      await waitFor(() =>
        server.mainDb
          .listVerificationRuns({ threadId: "w-701", status: "passed" })
          .find((run) => run.id === contractRunId),
      );
      const partialRunId = "run-partial-701";
      await server.commandQueue
        .enqueue({
          source: "runtime",
          command: {
            type: "RecordVerificationResult",
            projectId: "proj-701",
            repoId: "repo-701",
            runId: failedRun.id,
            threadId: "w-701",
            status: "passed",
          },
        })
        .catch(() => undefined);
      // 直近ターンの開始時点とリポジトリの基点を異なる内容にする。
      writeFileSync(join(wtPath, "app.js"), "export const value = 999;\n");
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "SendPrompt",
          projectId: "proj-701",
          threadId: "w-701",
          turnId: "t-fix-701",
          userMessageId: "m-fix-701",
          text: "EDIT_FILE:app.js=export const value = 42;",
        },
      });
      const passedRun = await waitFor(
        () =>
          server.mainDb
            .listVerificationRuns({ threadId: "w-701", status: "passed" })
            .find((run) => run.turnId === "t-fix-701"),
        10_000,
        "t-fix-701 passed verification run",
      );
      expect(passedRun.adoptable).toBe(true);

      // Verify contract_partial run directly via gitWorktree gate
      const contractPartialRun = {
        ...passedRun,
        id: partialRunId,
        requestedScope: "contract_partial" as const,
        adoptable: false,
      };
      if (wt) {
        await expect(
          server.gitWorktree.adoptWorktreeBranch({
            repoPath,
            repoId: "repo-701",
            baseBranch: "main",
            winnerBranch: wt.branchName ?? "",
            winnerCheckpointRef: cpClean.refName,
            worktreePath: wt.worktreePath,
            verificationSpec: contractPassSpec,
            verificationRun: contractPartialRun,
          }),
        ).rejects.toThrow(/NOT_ADOPTABLE/);
      }

      // 3. Test submit_review MCP authorization: non-review rejected, review accepted
      const mcpSock = server.mcpSockPath;
      expect(mcpSock).not.toBeNull();
      if (mcpSock && server.udsMcpServer) {
        const implGrant = server.udsMcpServer.issueCapabilityToken({
          projectId: "proj-701",
          threadId: "w-701",
          role: "worker",
        });
        const nonReviewCall = await callUdsMcpTool(mcpSock, implGrant.token, "submit_review", {
          targetThreadId: "w-701",
          targetTreeHash: passedRun.mergedTreeHash ?? "",
          verdict: "approve",
          summary: "Should fail",
        });
        expect(nonReviewCall.isError).toBe(true);

        await client.sendCommand("cmd-rev-create", {
          type: "CreateThread",
          projectId: "proj-701",
          threadId: "rev-701",
          repoId: "repo-701",
          role: "worker",
          origin: "spawned",
          title: "Reviewer 701",
          preferredEngine: "claude",
        });
        const revGrant = server.udsMcpServer.issueCapabilityToken({
          projectId: "proj-701",
          threadId: "rev-701",
          role: "worker",
          workerIntentRole: "review",
        });
        const reviewCall = await callUdsMcpTool(mcpSock, revGrant.token, "submit_review", {
          targetThreadId: "w-701",
          targetTreeHash: passedRun.mergedTreeHash ?? "tree",
          verdict: "approve",
          summary: "Independent review passed",
        });
        expect(reviewCall.isError).toBe(false);
        expect(reviewCall.payload["independence"]).toBe("independent");
        expect(server.mainDb.listReviewVerdicts("proj-701")).toHaveLength(1);
        const checkpoint = server.commandQueue.getState().threads["w-701"]?.latestCheckpointRef;
        expect(checkpoint).toBe(passedRun.checkpointRef);
        const commit = runGit(repoPath, ["rev-parse", `${checkpoint}^{commit}`]);
        const tree = runGit(repoPath, ["rev-parse", `${commit}^{tree}`]);
        const coordinator = server.udsMcpServer.issueCapabilityToken({
          projectId: "proj-701",
          threadId: "coord-701",
          role: "coordinator",
        });
        const inspection = await callUdsMcpTool(mcpSock, coordinator.token, "inspect_worker", {
          workerThreadId: "w-701",
        });
        expect(inspection.payload["targetTreeHash"]).toBe(tree);
        const diff = await callUdsMcpTool(mcpSock, revGrant.token, "git_diff", {
          baseRef: "HEAD",
          targetRef: checkpoint,
        });
        expect(diff.payload["targetTreeHash"]).toBe(tree);
        for (const args of [{}, { targetTreeHash: commit }]) {
          const submitted = await callUdsMcpTool(mcpSock, revGrant.token, "submit_review", {
            targetThreadId: "w-701",
            verdict: "comment",
            summary: "確認済み",
            ...args,
          });
          expect(submitted.payload["targetTreeHash"]).toBe(tree);
        }
        await waitFor(
          () =>
            hasInflightVerificationForThread(server.commandQueue.getState(), "w-701")
              ? undefined
              : true,
          10000,
          "w-701 verification settled before archive",
        );
        writeFileSync(join(wtPath, "after.txt"), "追記");
        const archived = await callUdsMcpTool(mcpSock, coordinator.token, "archive_worker", {
          workerThreadId: "w-701",
        });
        expect(archived.payload).toMatchObject({
          archivedThreadIds: ["w-701"],
          preservedBranchThreadIds: ["w-701"],
        });
        await waitFor(
          () => server.mainDb.getThreadWorktree("w-701") === null,
          10000,
          "w-701 worktree removed",
        );
        expect(wt?.branchName).toMatch(/^ap\//);
        expect(runGit(repoPath, ["branch", "--list", wt?.branchName ?? ""])).toBe("");
        const checkpointRefs = (id: string) =>
          runGit(repoPath, [
            "for-each-ref",
            "--format=%(refname)",
            `refs/anyprojects/checkpoints/${id}/`,
          ]);
        const retained = checkpointRefs("w-701").split("\n");
        expect(retained).toHaveLength(2);
        expect(retained).toContain(checkpoint);
        const archiveRef = retained.find((ref) => ref.includes("/archive-"));
        expect(runGit(repoPath, ["show", `${archiveRef}:after.txt`])).toBe("追記");
        for (const scope of ["all", "latest_turn"] as const) {
          const result = await server.sessionManager.getThreadDiff("w-701", scope);
          expect(result.headRef).toBe(checkpoint);
          expect(result.files.map((entry) => entry.path)).toEqual(["app.js"]);
          expect(result.files[0]?.patch).toContain(
            `-export const value = ${scope === "all" ? 1 : 999};`,
          );
          expect(result.files[0]?.patch).toContain("+export const value = 42;");
        }
        // Worktree の DB 行を撤去済みでも、完全削除では残りの ref を回収する。
        for (const kind of ["trash", "delete"] as const) {
          await server.commandQueue.enqueueClientCommand(`${kind}-701`, {
            type: "ManageLibraryItem",
            projectId: "proj-701",
            target: { kind: "worker", threadId: "w-701" },
            action: { kind },
            expectedVersion: kind === "trash" ? 0 : 1,
          });
          if (kind === "trash") expect(checkpointRefs("w-701").split("\n")).toEqual(retained);
        }
        await waitFor(() => !server.mainDb.hasPendingProjectWork("proj-701"));
        expect(checkpointRefs("w-701")).toBe("");
        expect(
          await server.sessionManager.getThreadDiff("w-701", "since_last_review"),
        ).toMatchObject({
          scopeUnavailableReason: "baseline_missing",
          files: [],
        });

        // UI と同じコマンド経由でも、独自コミットがあるブランチは先端ごと保持する。
        const threadId = "w-701-unmerged";
        await client.sendCommand("cmd-unmerged-701", {
          type: "CreateThread",
          projectId: "proj-701",
          threadId,
          repoId: "repo-701",
          role: "worker",
          origin: "spawned",
          title: "未マージの Worker",
          preferredEngine: "codex",
          createWorktree: true,
        });
        const unique = await waitFor(
          () => server.mainDb.getThreadWorktree(threadId),
          10000,
          "unmerged worktree created",
        );
        expect(unique.branchName).toMatch(/^ap\//);
        runGit(unique.worktreePath, ["commit", "--allow-empty", "-m", "未マージのコミット"]);
        const tip = runGit(unique.worktreePath, ["rev-parse", "HEAD"]);
        await client.sendCommand("cmd-edit-unmerged", {
          type: "SendPrompt",
          projectId: "proj-701",
          threadId,
          userMessageId: "edit-unmerged",
          text: "EDIT_FILE:app.js=export const value = 42;",
        });
        const verified = await waitFor(
          () => server.mainDb.listVerificationRuns({ threadId, status: "passed" })[0],
        );
        const prefix = `refs/anyprojects/checkpoints/${threadId}/`;
        runGit(repoPath, ["update-ref", `${prefix}old`, tip]);
        writeFileSync(join(unique.worktreePath, "extra.txt"), "追記");
        const workspace = await ensureWorkspace(dataDir, {
          id: threadId,
          role: "worker",
          projectId: "proj-701",
        });
        await client.sendCommand("cmd-archive-701", {
          type: "ArchiveWorkers",
          projectId: "proj-701",
          threadIds: [threadId],
        });
        await waitFor(
          () => server.mainDb.getThreadWorktree(threadId) === null,
          10000,
          "unmerged worktree removed",
        );
        expect(runGit(repoPath, ["rev-parse", "--verify", `refs/heads/${unique.branchName}`])).toBe(
          tip,
        );
        expect(existsSync(workspace)).toBe(false);
        const kept = checkpointRefs(threadId).split("\n");
        expect(kept).toHaveLength(2);
        expect(kept).toContain(verified.checkpointRef);
        const safety = kept.find((ref) => ref.startsWith(`${prefix}archive-`));
        expect(safety).toBeDefined();
        expect(runGit(repoPath, ["show", `${safety}:extra.txt`])).toBe("追記");
        const diffAfterArchive = await server.sessionManager.getThreadDiff(threadId);
        expect(diffAfterArchive.headRef).toBe(verified.checkpointRef);
        expect(diffAfterArchive.files.map((f) => f.path)).toContain("app.js");
        const lastTurn = await server.sessionManager.getThreadDiff(threadId, "latest_turn");
        expect(lastTurn.scopeUnavailableReason).toBeUndefined();
        expect(lastTurn.files.map((f) => f.path)).toEqual(["app.js"]);
      }
    } finally {
      stopAutoApprove();
      await client.close();
    }
  }, 45_000);

  it("AC-702: enforces live-tree stale detection, manual RunVerification, checked-out updateInstead adopt + ObserveRepositoryBase sibling re-verify, and invisible pr-heads PR updates", async () => {
    const dataDir = makeShortTempDir("ap7-702-");
    const verifyRoot = makeShortTempDir("ap7-v702-");
    const { repoPath } = createRepoWithBareRemote({
      "sibling.js": "export const sib = 1;\n",
    });
    const acpScript = writePhase7MockAcpScript(dataDir);
    const ghCalls: string[][] = [];
    let openPrUrl: string | null = null;

    const prRunner: CommandRunner = async (
      file,
      args,
      options: CommandRunnerOptions,
    ): Promise<CommandRunnerResult> => {
      if (file === "gh") {
        ghCalls.push([...args]);
        if (args[0] === "pr" && args[1] === "list") {
          const stateIdx = args.indexOf("--state");
          const requestedState = stateIdx >= 0 ? args[stateIdx + 1] : "open";
          if (openPrUrl && requestedState === "open") {
            return { stdout: JSON.stringify([{ url: openPrUrl }]), stderr: "", exitCode: 0 };
          }
          return { stdout: "[]", stderr: "", exitCode: 0 };
        }
        if (args[0] === "pr" && args[1] === "create") {
          openPrUrl = "https://github.com/org/repo/pull/702";
          return { stdout: `${openPrUrl}\n`, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return defaultExecFileRunner(file, args, options);
    };

    const server = await startAnyProjectsServer({
      dataDir,
      verifyRoot,
      port: 0,
      e2eeLanPort: 0,
      e2eeTunnelPort: 0,
      // 初回の完了順に左右されず、PR 更新時に Worker B の session/load を通す。
      maxIdleSessions: 0,
      prRunner,
      engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
    });
    activeServers.push(server);

    const client = await WsClient.connect(server.wsUrl);
    const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-702");
    try {
      await client.sendCommand("cmd-proj", {
        type: "CreateProject",
        projectId: "proj-702",
        repoId: "repo-702",
        primaryThreadId: "coord-702",
        name: "AC-702 Project",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      await client.sendCommand("cmd-spec", {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-702",
        repoId: "repo-702",
        commands: [
          {
            id: "check",
            label: "Check JS files",
            executable: process.execPath,
            args: ["-e", "process.exit(0);"],
            networkMode: "none",
          },
        ],
      });

      // Spawn Worker A and Sibling B
      await client.sendCommand("cmd-wa", {
        type: "CreateThread",
        projectId: "proj-702",
        threadId: "wa-702",
        repoId: "repo-702",
        role: "worker",
        origin: "spawned",
        title: "Worker A",
        preferredEngine: "codex",
        createWorktree: true,
      });
      await client.sendCommand("cmd-wb", {
        type: "CreateThread",
        projectId: "proj-702",
        threadId: "wb-702",
        repoId: "repo-702",
        role: "worker",
        origin: "spawned",
        title: "Worker B",
        preferredEngine: "claude",
        createWorktree: true,
      });

      await client.sendCommand("cmd-pa", {
        type: "SendPrompt",
        projectId: "proj-702",
        threadId: "wa-702",
        userMessageId: "ma-1",
        text: "EDIT_FILE:app.js=export const value = 2;",
      });
      await client.sendCommand("cmd-pb", {
        type: "SendPrompt",
        projectId: "proj-702",
        threadId: "wb-702",
        userMessageId: "mb-1",
        text: "EDIT_FILE:sibling.js=export const sib = 2;",
      });

      const runA1 = await waitFor(
        () => server.mainDb.listVerificationRuns({ threadId: "wa-702", status: "passed" })[0],
        10_000,
        "Worker A initial pass",
      );
      const runB1 = await waitFor(
        () => server.mainDb.listVerificationRuns({ threadId: "wb-702", status: "passed" })[0],
        10_000,
        "Worker B initial pass",
      );
      expect(runA1.adoptable).toBe(true);
      expect(runB1.adoptable).toBe(true);
      expect(runB1.sandboxMode).toBe(
        sandboxBackend === "unsandboxed" ? "human_approved_unsandboxed" : "os_sandbox",
      );

      const adoptDecA = await waitFor(
        () =>
          server.mainDb.listDecisions({
            projectId: "proj-702",
            threadId: "wa-702",
            kind: "adopt",
            status: "pending",
          })[0],
        5_000,
        "Worker A adopt decision",
      );

      // 1-char live edit on Worker A's worktree invalidates adopt with STALE_HEAD_TREE
      const wtA = server.mainDb.getThreadWorktree("wa-702");
      expect(wtA).not.toBeNull();
      if (!wtA) throw new Error("missing wtA");
      writeFileSync(join(wtA.worktreePath, "app.js"), "export const value = 3;\n", "utf8");

      const staleAdoptErr = await client.sendCommand("cmd-stale-adopt", {
        type: "ResolveDecision",
        projectId: "proj-702",
        decisionId: adoptDecA.id,
        optionId: "merge",
      });
      expect(staleAdoptErr.t).toBe("command.error");
      expect((staleAdoptErr as { message?: string }).message).toContain("STALE_HEAD_TREE");

      // Manual RunVerification captures manual-<runId> checkpoint and passes
      const manualAck = await client.sendCommand("cmd-manual-run", {
        type: "RunVerification",
        projectId: "proj-702",
        threadId: "wa-702",
      });
      expect(manualAck.t).toBe("command.ack");

      const runA2 = await waitFor(
        () =>
          server.mainDb
            .listVerificationRuns({ threadId: "wa-702", status: "passed" })
            .find((r) => r.id !== runA1.id),
        10_000,
        "Worker A manual run pass",
      );
      expect(runA2.checkpointRef).toMatch(/^refs\/anyprojects\/checkpoints\/wa-702\/manual-/);

      const adoptDecA2 = await waitFor(
        () =>
          server.mainDb.listDecisions({
            projectId: "proj-702",
            threadId: "wa-702",
            kind: "adopt",
            status: "pending",
          })[0],
        5_000,
        "Worker A second adopt decision",
      );

      // Adopt Worker A into checked-out `main` (updateInstead) -> triggers ObserveRepositoryBase -> auto-reverifies Worker B!
      const adoptAck = await client.sendCommand("cmd-adopt-a", {
        type: "ResolveDecision",
        projectId: "proj-702",
        decisionId: adoptDecA2.id,
        optionId: "merge",
      });
      expect(adoptAck.t).toBe("command.ack");

      // Checked-out main worktree is atomically synced and clean
      expect(readFileSync(join(repoPath, "app.js"), "utf8")).toBe("export const value = 3;\n");
      expect(runGit(repoPath, ["status", "--porcelain"])).toBe("");
      const newMainSha = runGit(repoPath, ["rev-parse", "refs/heads/main"]);
      expect(newMainSha).not.toBe(runA2.baseSha);
      expect(runA2.verifiedCommitSha).toBeTruthy();
      expect(newMainSha).not.toBe(runA2.verifiedCommitSha);
      for (const state of [server.commandQueue.getState(), server.mainDb.readOrchestratorState()]) {
        const landings = indexLandings(state);
        expect(landings.get("wa-702")).toEqual(new Set([newMainSha]));
        expect(landings.has("wb-702")).toBe(false);
      }

      // ObserveRepositoryBase は前回の sandboxMode が os_sandbox なら自動で再検証する。
      if (runB1.sandboxMode === "human_approved_unsandboxed") {
        const reverifyAck = await client.sendCommand("cmd-reverify-b-unsandboxed", {
          type: "RunVerification",
          projectId: "proj-702",
          threadId: "wb-702",
        });
        expect(reverifyAck.t).toBe("command.ack");
      }
      const runB2 = await waitFor(
        () =>
          server.mainDb
            .listVerificationRuns({ threadId: "wb-702", status: "passed" })
            .find((r) => r.baseSha === newMainSha),
        10_000,
        "Worker B re-verification against advanced main",
      );
      expect(runB2.adoptable).toBe(true);
      // 合格済みだけを数えると、重複してキューに入った手動検証を見落とす。
      expect(
        server.mainDb.listVerificationRuns({ threadId: "wb-702" }).map((run) => run.id),
      ).toEqual([runB1.id, runB2.id]);

      // Push `main` to bare `origin` so remote base matches Worker B's verified baseSha, then create & update PR
      runGit(repoPath, ["push", "origin", "main"]);
      const wtB = server.mainDb.getThreadWorktree("wb-702");
      expect(wtB?.branchName).toBeTruthy();
      const workerBBranchBefore = runGit(repoPath, ["rev-parse", `refs/heads/${wtB?.branchName}`]);

      const prAck1 = await client.sendCommand("cmd-pr-b1", {
        type: "CreatePullRequest",
        projectId: "proj-702",
        threadId: "wb-702",
        title: "Worker B PR",
        body: "First PR push",
      });
      expect(prAck1.t, JSON.stringify(prAck1)).toBe("command.ack");
      expect(ghCalls.filter((c) => c[0] === "pr" && c[1] === "create")).toHaveLength(1);
      // Local worker branch ref was NOT moved!
      expect(runGit(repoPath, ["rev-parse", `refs/heads/${wtB?.branchName}`])).toBe(
        workerBBranchBefore,
      );
      const prHead1 = runGit(repoPath, ["rev-parse", "refs/anyprojects/pr-heads/wb-702"]);
      expect(runGit(repoPath, ["show", `${prHead1}:app.js`])).toBe("export const value = 3;");

      // Subsequent turn on Worker B + re-verification + PR update preserves Worker A's app.js and skips `gh pr create`
      const promptAck = await client.sendCommand("cmd-pb2", {
        type: "SendPrompt",
        projectId: "proj-702",
        threadId: "wb-702",
        userMessageId: "mb-2",
        text: "EDIT_FILE:sibling.js=export const sib = 3;",
      });
      expect(promptAck.t, JSON.stringify(promptAck)).toBe("command.ack");
      await waitFor(
        () =>
          server.mainDb
            .listVerificationRuns({ threadId: "wb-702", status: "passed" })
            .find((r) => r.id !== runB1.id && r.id !== runB2.id),
        10_000,
        "Worker B post-PR turn verification",
      );

      const prAck2 = await client.sendCommand("cmd-pr-b2", {
        type: "CreatePullRequest",
        projectId: "proj-702",
        threadId: "wb-702",
        title: "Worker B PR",
        body: "Second PR push",
      });
      expect(prAck2.t, JSON.stringify(prAck2)).toBe("command.ack");
      expect(ghCalls.filter((c) => c[0] === "pr" && c[1] === "create")).toHaveLength(1);
      const prHead2 = runGit(repoPath, ["rev-parse", "refs/anyprojects/pr-heads/wb-702"]);
      expect(prHead2).not.toBe(prHead1);
      // Base advance (app.js = 3) is preserved across subsequent turns & PR updates!
      expect(runGit(repoPath, ["show", `${prHead2}:app.js`])).toBe("export const value = 3;");
      expect(runGit(repoPath, ["show", `${prHead2}:sibling.js`])).toBe("export const sib = 3;");

      // 採用済み Worker の ref を全削除しても、履歴からの差分取得は失敗しない。
      await server.commandQueue.enqueueClientCommand("archive-a", {
        type: "ArchiveWorkers",
        projectId: "proj-702",
        threadIds: ["wa-702"],
      });
      await waitFor(() => !server.mainDb.getThreadWorktree("wa-702"));
      expect(runGit(repoPath, ["for-each-ref", "refs/anyprojects/checkpoints/wa-702/"])).toBe("");
      expect(server.commandQueue.getState().threads["wa-702"]?.latestCheckpointRef).toBeTruthy();
      expect(await server.sessionManager.getThreadDiff("wa-702", "all")).toMatchObject({
        repoId: "repo-702",
        baseCommit: newMainSha,
        files: [],
      });
      expect(await server.sessionManager.getThreadDiff("wa-702", "latest_turn")).toMatchObject({
        scopeUnavailableReason: "baseline_missing",
        files: [],
      });
    } finally {
      stopAutoApprove();
      await client.close();
    }
  }, 45_000);

  it.skipIf(sandboxBackend !== "macos-seatbelt")(
    "AC-703: enforces sandbox-exec isolation (blocks local-ws.token & daemon WS port), monorepo surface guard, error non-repair, superseded silence, steer_worker non-reset, and human reset",
    async () => {
      const dataDir = makeShortTempDir("ap7-703-");
      const verifyRoot = makeShortTempDir("ap7-v703-");
      const { repoPath } = createRepoWithBareRemote({
        "apps/foo/package.json": JSON.stringify({ name: "foo", version: "1.0.0" }),
      });
      const acpScript = writePhase7MockAcpScript(dataDir);

      const server = await startAnyProjectsServer({
        dataDir,
        verifyRoot,
        port: 0,
        e2eeLanPort: 0,
        e2eeTunnelPort: 0,
        engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
      });
      activeServers.push(server);

      const client = await WsClient.connect(server.wsUrl);
      try {
        await client.sendCommand("cmd-proj", {
          type: "CreateProject",
          projectId: "proj-703",
          repoId: "repo-703",
          primaryThreadId: "coord-703",
          name: "AC-703 Project",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        });
        await client.sendCommand("cmd-settings", {
          type: "UpdateProjectSettings",
          projectId: "proj-703",
          autoRepairEnabled: true,
          maxRepairAttempts: 2,
        });

        const tokenPath = join(dataDir, "local-ws.token");
        const daemonPort = server.port;

        // Spec tests BOTH: (a) cannot read local-ws.token, (b) cannot connect to daemon WS port, (c) checks app.js === 42
        await client.sendCommand("cmd-spec", {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-703",
          repoId: "repo-703",
          commands: [
            {
              id: "sandbox-and-app",
              label: "Verify sandbox & app.js",
              executable: process.execPath,
              args: [
                "-e",
                `
              const fs = require('fs');
              const net = require('net');
              let readDenied = false;
              try { fs.readFileSync(${JSON.stringify(tokenPath)}, 'utf8'); } catch { readDenied = true; }
              if (!readDenied) { console.error('SECURITY_FAIL_READ_TOKEN'); process.exit(99); }
              const sock = net.createConnection({ host: '127.0.0.1', port: ${daemonPort} });
              sock.setTimeout(500);
              sock.on('connect', () => { console.error('SECURITY_FAIL_WS_CONNECT'); process.exit(98); });
              sock.on('error', () => {
                const ok = fs.readFileSync('app.js', 'utf8').includes('42');
                process.exit(ok ? 0 : 1);
              });
              sock.on('timeout', () => { sock.destroy(); process.exit(97); });
              `,
              ],
              networkMode: "loopback",
            },
          ],
        });

        await client.sendCommand("cmd-w1", {
          type: "CreateThread",
          projectId: "proj-703",
          threadId: "w-703",
          repoId: "repo-703",
          role: "worker",
          origin: "spawned",
          title: "Worker 703",
          preferredEngine: "codex",
          createWorktree: true,
        });

        // 1. Initial turn fails with exit 1 -> auto-repair turn (`verification_repair`) fixes app.js=42 -> passes!
        //    And inside sandbox-exec, reading <dataDir>/local-ws.token and connecting to daemon WS port were both denied!
        await client.sendCommand("cmd-p1", {
          type: "SendPrompt",
          projectId: "proj-703",
          threadId: "w-703",
          userMessageId: "m-703-1",
          text: "EDIT_FILE:app.js=export const value = 7;",
        });

        const passedAfterRepair = await waitFor(
          () => server.mainDb.listVerificationRuns({ threadId: "w-703", status: "passed" })[0],
          15_000,
          "self-repair verification pass",
        );
        expect(passedAfterRepair.adoptable).toBe(true);
        const w1Turns = server.mainDb.listTurnsForThread("w-703");
        expect(w1Turns.some((t) => t.triggerKind === "verification_repair")).toBe(true);
        expect(server.commandQueue.getState().threads["w-703"]?.repairAttemptsSinceUser).toBe(1);

        // 2. steer_worker MCP preserves repairAttemptsSinceUser (1) with triggerKind = "coordinator_steer"
        if (server.mcpSockPath && server.udsMcpServer) {
          const coordGrant = server.udsMcpServer.issueCapabilityToken({
            projectId: "proj-703",
            threadId: "coord-703",
            role: "coordinator",
          });
          const steerRes = await callUdsMcpTool(
            server.mcpSockPath,
            coordGrant.token,
            "steer_worker",
            {
              workerThreadId: "w-703",
              feedbackPrompt: "EDIT_FILE:app.js=export const value = 42;",
            },
          );
          expect(steerRes.isError).toBe(false);
          await waitFor(
            () =>
              server.mainDb
                .listTurnsForThread("w-703")
                .find((t) => t.triggerKind === "coordinator_steer" && t.status === "completed"),
            10_000,
            "coordinator_steer turn completion",
          );
          expect(server.commandQueue.getState().threads["w-703"]?.repairAttemptsSinceUser).toBe(1);
        }

        // 3. Human SendPrompt resets repairAttemptsSinceUser back to 0
        await client.sendCommand("cmd-human-reset", {
          type: "SendPrompt",
          projectId: "proj-703",
          threadId: "w-703",
          userMessageId: "m-703-reset",
          text: "EDIT_FILE:app.js=export const value = 42;",
        });
        await waitFor(
          () =>
            server.mainDb
              .listTurnsForThread("w-703")
              .find(
                (t) =>
                  t.status === "completed" &&
                  t.triggerKind === "user" &&
                  t.ordinal &&
                  t.ordinal > 1,
              ),
          10_000,
          "human reset turn",
        );
        expect(server.commandQueue.getState().threads["w-703"]?.repairAttemptsSinceUser).toBe(0);

        // 4. networkMode: "none" blocks loopback connect inside sandbox
        await client.sendCommand("cmd-spec-none", {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-703",
          repoId: "repo-703",
          commands: [
            {
              id: "deny-loopback",
              label: "Ensure network none blocks loopback",
              executable: process.execPath,
              args: [
                "-e",
                `
              const net = require('net');
              const srv = net.createServer().listen(0, '127.0.0.1', () => {
                const port = srv.address().port;
                const sock = net.createConnection({ host: '127.0.0.1', port });
                sock.on('connect', () => { srv.close(); process.exit(1); });
                sock.on('error', () => { srv.close(); process.exit(0); });
              });
              srv.on('error', () => process.exit(0));
              `,
              ],
              networkMode: "none",
            },
          ],
        });
        await client.sendCommand("cmd-p-none", {
          type: "SendPrompt",
          projectId: "proj-703",
          threadId: "w-703",
          userMessageId: "m-703-none",
          text: "EDIT_FILE:README.md=none-mode",
        });
        const nonePass = await waitFor(
          () =>
            server.mainDb
              .listVerificationRuns({ threadId: "w-703", status: "passed" })
              .find((r) => r.executedCommandIds.includes("deny-loopback")),
          10_000,
          "networkMode=none verification",
        );
        expect(nonePass.status).toBe("passed");

        // 5. Monorepo apps/foo/package.json edit sets verificationSurfaceTouched = true and requests human approval (no auto-repair)
        await client.sendCommand("cmd-w-surf", {
          type: "CreateThread",
          projectId: "proj-703",
          threadId: "w-surf",
          repoId: "repo-703",
          role: "worker",
          origin: "spawned",
          title: "Surface Worker",
          preferredEngine: "codex",
          createWorktree: true,
        });
        await client.sendCommand("cmd-p-surf", {
          type: "SendPrompt",
          projectId: "proj-703",
          threadId: "w-surf",
          userMessageId: "m-surf-1",
          text: 'EDIT_FILE:apps/foo/package.json={"name":"foo","version":"2.0.0"}',
        });

        const surfRun = await waitFor(
          () =>
            server.mainDb.listVerificationRuns({
              threadId: "w-surf",
              status: "awaiting_approval",
            })[0],
          10_000,
          "surface touched awaiting_approval",
        );
        expect(surfRun.testDelta.verificationSurfaceTouched).toBe(true);
        expect(surfRun.testDelta.touchedSurfacePaths).toContain("apps/foo/package.json");
        expect(
          server.mainDb
            .listTurnsForThread("w-surf")
            .some((t) => t.triggerKind === "verification_repair"),
        ).toBe(false);

        // 6. git merge-tree error (exit > 1 via corrupt checkpoint ref) yields status = 'error' without auto-repair
        await client.sendCommand("cmd-w-err", {
          type: "CreateThread",
          projectId: "proj-703",
          threadId: "w-err",
          repoId: "repo-703",
          role: "worker",
          origin: "spawned",
          title: "Error Worker",
          preferredEngine: "codex",
          createWorktree: true,
        });
        await waitFor(
          () => server.mainDb.getThreadWorktree("w-err"),
          5_000,
          "w-err worktree created",
        );
        const spec703 = server.mainDb.getRepositoryVerificationSpec("repo-703");
        if (!spec703) throw new Error("missing repo-703 verification spec");

        // Run verification directly with a missing/invalid checkpoint ref via runner & RecordVerificationResult
        const errRun = await server.verificationRunner.run({
          runId: "run-err-703",
          projectId: "proj-703",
          repoId: "repo-703",
          repoPath,
          threadId: "w-err",
          checkpointRef: "refs/anyprojects/checkpoints/w-err/does-not-exist",
          captureManualCheckpointIfChanged: false,
          baseBranch: "main",
          spec: spec703,
          dataDir,
          verifyRoot,
          processScope: "test-scope",
        });
        expect(errRun.status).toBe("error");
        expect(errRun.errorKind).toBe("checkpoint_unavailable");

        // Also verify git merge-tree exit > 1 directly (non-commit tree object vs invalid base)
        const emptyTreeOid = runGit(repoPath, ["hash-object", "-t", "tree", "/dev/null"]);
        const badCpRef = "refs/anyprojects/checkpoints/w-err/bad-tree";
        runGit(repoPath, ["update-ref", badCpRef, emptyTreeOid]);
        const mergeTreeErrRun = await server.verificationRunner.run({
          runId: "run-mt-err",
          projectId: "proj-703",
          repoId: "repo-703",
          repoPath,
          threadId: "w-err",
          checkpointRef: badCpRef,
          captureManualCheckpointIfChanged: false,
          baseBranch: "main",
          spec: spec703,
          dataDir,
          verifyRoot,
          processScope: "test-scope",
        });
        expect(mergeTreeErrRun.status).toBe("error");

        // 7. Superseded verification result stops silently without repair
        await server.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "SendPrompt",
            projectId: "proj-703",
            threadId: "w-err",
            turnId: "t-sup-1",
            userMessageId: "m-sup-1",
            text: "EDIT_FILE:app.js=export const value = 42;",
          },
        });
        const supPass = await waitFor(
          () => server.mainDb.listVerificationRuns({ threadId: "w-err", status: "passed" })[0],
          10_000,
          "w-err initial pass",
        );
        const staleRunId = "run-superseded-703";
        // Queue stale run pointing to older checkpoint ref while thread already moved or queue newer run
        await server.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RunVerification",
            projectId: "proj-703",
            repoId: "repo-703",
            threadId: "w-err",
            runId: staleRunId,
          },
        });
        // Immediately advance thread with another prompt so latestCheckpointRef moves & supersedes staleRunId
        await client.sendCommand("cmd-sup-next", {
          type: "SendPrompt",
          projectId: "proj-703",
          threadId: "w-err",
          userMessageId: "m-sup-2",
          text: "EDIT_FILE:app.js=export const value = 42;",
        });
        await waitFor(
          () =>
            server.mainDb
              .listVerificationRuns({ threadId: "w-err", status: "passed" })
              .find((r) => r.id !== supPass.id),
          10_000,
          "newer pass on w-err",
        );
        expect(
          server.mainDb.listDecisions({
            projectId: "proj-703",
            threadId: "w-err",
            kind: "repair_exhausted",
          }),
        ).toHaveLength(0);

        // 8. 2-parent merge conflict workflow: merge_conflict -> sync_and_repair (markers remain) -> merge_conflict_unresolved -> resolved clean 2-parent commit & base_commit sync
        await client.sendCommand("cmd-w-merge", {
          type: "CreateThread",
          projectId: "proj-703",
          threadId: "w-merge",
          repoId: "repo-703",
          role: "worker",
          origin: "spawned",
          title: "Merge Worker",
          preferredEngine: "codex",
          createWorktree: true,
        });
        await client.sendCommand("cmd-wm-1", {
          type: "SendPrompt",
          projectId: "proj-703",
          threadId: "w-merge",
          userMessageId: "mm-1",
          text: "EDIT_FILE:app.js=export const value = 42; // worker",
        });
        await waitFor(
          () => server.mainDb.listVerificationRuns({ threadId: "w-merge", status: "passed" })[0],
          10_000,
          "w-merge initial pass",
        );
        const wtMergeBefore = server.mainDb.getThreadWorktree("w-merge");
        expect(wtMergeBefore).not.toBeNull();

        // Advance main with conflicting edit & trigger ObserveRepositoryBase -> unmergeable (merge_conflict)
        writeFileSync(join(repoPath, "app.js"), "export const value = 200; // base\n", "utf8");
        runGit(repoPath, ["add", "app.js"]);
        runGit(repoPath, ["commit", "-m", "conflicting base"]);
        const newBaseSha = runGit(repoPath, ["rev-parse", "HEAD"]);
        await server.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "ObserveRepositoryBase",
            projectId: "proj-703",
            repoId: "repo-703",
            baseBranch: "main",
            baseRef: "refs/heads/main",
            currentBaseSha: newBaseSha,
          },
        });
        const conflictDec = await waitFor(
          () =>
            server.mainDb.listDecisions({
              projectId: "proj-703",
              threadId: "w-merge",
              kind: "repair_exhausted",
              status: "pending",
            })[0],
          10_000,
          "merge_conflict decision",
        );
        expect(conflictDec.reason).toBe("merge_conflict");

        // First sync_and_repair leaves conflict markers untouched -> merge_conflict_unresolved
        const syncAck1 = await client.sendCommand("cmd-sync-1", {
          type: "ResolveDecision",
          projectId: "proj-703",
          decisionId: conflictDec.id,
          optionId: "sync_and_repair",
        });
        expect(syncAck1.t).toBe("command.ack");
        const unresolvedDec = await waitFor(
          () =>
            server.mainDb
              .listDecisions({
                projectId: "proj-703",
                threadId: "w-merge",
                kind: "repair_exhausted",
                status: "pending",
              })
              .find((d) => d.id !== conflictDec.id),
          10_000,
          "merge_conflict_unresolved decision",
        );
        expect(unresolvedDec.reason).toBe("merge_conflict_unresolved");

        // Resolve unresolved conflict markers via steer -> clean 2-parent merge commit + base_commit updated + passes!
        const syncAck2 = await client.sendCommand("cmd-sync-2", {
          type: "ResolveDecision",
          projectId: "proj-703",
          decisionId: unresolvedDec.id,
          optionId: "steer",
          responseNote: "EDIT_FILE:app.js=export const value = 42;",
        });
        expect(syncAck2.t).toBe("command.ack");
        const mergePass = await waitFor(
          () =>
            server.mainDb
              .listVerificationRuns({ threadId: "w-merge", status: "passed" })
              .find((r) => r.baseSha === newBaseSha),
          10_000,
          "w-merge pass after clean 2-parent merge",
        );
        expect(mergePass.adoptable).toBe(true);
        const wtMergeAfter = server.mainDb.getThreadWorktree("w-merge");
        expect(wtMergeAfter?.baseCommit).toBeTruthy();
        expect(wtMergeAfter?.baseCommit).not.toBe(wtMergeBefore?.baseCommit);
      } finally {
        await client.close();
      }
    },
    45_000,
  );

  it("AC-704: handles @chats Decisions & restart expiration, supervisor REMOTE_SCOPE_FORBIDDEN, X-Forwarded-For localToken non-escalation, and NotificationHub + Step 3 sandbox cleanup", async () => {
    const dataDir = makeShortTempDir("ap7-704-");
    const verifyRoot = makeShortTempDir("ap7-v704-");
    const { repoPath } = createRepoWithBareRemote();
    const acpScript = writePhase7MockAcpScript(dataDir);

    // Pre-seed a stale sandbox directory under verifyScopeRoot to verify Step 3 cleanup
    const { createHash } = await import("node:crypto");
    const { realpathSync } = await import("node:fs");
    const canonicalDataDir = realpathSync(dataDir);
    const canonicalVerifyRoot = realpathSync(verifyRoot);
    const processScope = createHash("sha256").update(canonicalDataDir).digest("hex");
    const verifyScopeRoot = buildVerifyScopeRoot(canonicalVerifyRoot, processScope);
    const staleSandbox = join(verifyScopeRoot, "stale-run-999");
    mkdirSync(staleSandbox, { recursive: true });
    writeFileSync(join(staleSandbox, "leftover.txt"), "stale", "utf8");

    const server1 = await startAnyProjectsServer({
      dataDir,
      verifyRoot,
      port: 0,
      e2eeLanPort: 0,
      e2eeTunnelPort: 0,
      osSandboxAvailableOverride: false,
      engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
    });
    activeServers.push(server1);

    // Step 3 cleaned up stale sandbox outside dataDir
    expect(existsSync(staleSandbox)).toBe(false);
    expect(server1.recoveryReport.removedVerificationSandboxPaths).toContain(staleSandbox);

    // Proxy X-Forwarded-For + valid localToken MUST stay remote and reject with 4401
    const proxyStatus = await expectWsRejected(server1.wsUrl, {
      "x-forwarded-for": "198.51.100.42",
    });
    expect(proxyStatus).toBe(4401);

    const localClient = await WsClient.connect(server1.wsUrl);
    try {
      // 1. Issue supervisor token
      localClient.send({
        t: "command",
        commandId: "cmd-sup-token",
        payload: {
          type: "IssueDeviceToken",
          deviceName: "Watch",
          scope: "supervisor",
        },
      });
      const tokenFrame = await localClient.waitForFrame((f) => f.t === "device.tokenIssued");
      if (tokenFrame.t !== "device.tokenIssued") throw new Error("expected tokenIssued");
      const supWs = await WsClient.connect(
        `${server1.baseWsUrl}?token=${encodeURIComponent(tokenFrame.issued.token)}`,
      );

      try {
        // 2. Create project + unsandboxed verification -> emits critical Decision(kind="permission")
        await localClient.sendCommand("cmd-p704", {
          type: "CreateProject",
          projectId: "proj-704",
          repoId: "repo-704",
          primaryThreadId: "coord-704",
          name: "AC-704",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        });
        await localClient.sendCommand("cmd-spec-704", {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-704",
          repoId: "repo-704",
          commands: [
            {
              id: "echo",
              label: "echo ok",
              executable: process.execPath,
              args: ["-e", "process.exit(0);"],
              networkMode: "none",
            },
          ],
        });
        await localClient.sendCommand("cmd-w-704", {
          type: "CreateThread",
          projectId: "proj-704",
          threadId: "w-704",
          repoId: "repo-704",
          role: "worker",
          origin: "spawned",
          title: "Worker 704",
          preferredEngine: "codex",
        });
        await localClient.sendCommand("cmd-prompt-704", {
          type: "SendPrompt",
          projectId: "proj-704",
          threadId: "w-704",
          userMessageId: "m-704-1",
          text: "EDIT_FILE:app.js=export const value = 704;",
        });

        const unsandboxedDec = await waitFor(
          () =>
            server1.mainDb.listDecisions({
              projectId: "proj-704",
              threadId: "w-704",
              kind: "permission",
              status: "pending",
            })[0],
          10_000,
          "unsandboxed permission decision",
        );
        expect(unsandboxedDec.riskLevel).toBe("critical");

        // NotificationHub received decision_requested with riskLevel: "critical" and requiresInteractiveReview: true
        expect(server1.notificationHub.poll().events).toContainEqual(
          expect.objectContaining({
            kind: "decision_requested",
            decisionId: unsandboxedDec.id,
            riskLevel: "critical",
            requiresInteractiveReview: true,
          }),
        );

        // Supervisor MUST be rejected on human_approved_unsandboxed approval!
        const supUnsandboxedErr = await supWs.sendCommand("cmd-sup-unsandboxed", {
          type: "ResolveDecision",
          projectId: "proj-704",
          decisionId: unsandboxedDec.id,
          optionId: "approve",
        });
        expect(supUnsandboxedErr).toMatchObject({
          t: "command.error",
          code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        });

        // Create a pending question Decision and verify supervisor cannot supply responseNote
        const qDecId = "dec-q-704";
        const qDec: Decision = {
          id: qDecId,
          projectId: "proj-704",
          threadId: "w-704",
          kind: "question",
          status: "pending",
          trustLevel: "trusted",
          sourceRefId: "w-704",
          question: "Which format?",
          options: [{ id: "json", label: "JSON", riskLevel: "low" }],
          recommendedOptionId: "json",
          evidence: { summary: "Pick output format" },
          blockingScope: {
            blockedThreadIds: ["w-704"],
            blockedNodeIds: [],
            continuingCount: 0,
            impactSummary: "1 waiting",
          },
          defaultOnIdle: "hold_blocked_continue_others",
          chosenOptionId: null,
          responseNote: null,
          createdAt: Date.now(),
          resolvedAt: null,
        };
        server1.eventSink.commit({
          commandId: "cmd-seed-q-704",
          commandType: "ResolveDecision",
          projectId: "proj-704",
          events: [
            {
              eventId: "ev-q-704",
              projectId: "proj-704",
              repoId: null,
              aggregateKind: "decision",
              aggregateId: qDecId,
              eventType: "DecisionUpserted",
              eventVersion: 1,
              commandId: "cmd-seed-q-704",
              createdAt: Date.now(),
              payload: { decision: qDec },
            },
          ],
          outboxEffects: [],
          now: Date.now(),
        });
        server1.commandQueue.reloadStateFromDb();

        const supNoteErr = await supWs.sendCommand("cmd-sup-note", {
          type: "ResolveDecision",
          projectId: "proj-704",
          decisionId: qDecId,
          optionId: "json",
          responseNote: "Custom prompt injection",
        });
        expect(supNoteErr).toMatchObject({
          t: "command.error",
          code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        });

        // 3. @chats (project_id = NULL) permission Decision persists, resolves, and expires on crash restart
        await localClient.sendCommand("cmd-chat-1", {
          type: "StartChat",
          projectId: null,
          threadId: "chat-704-1",
          userMessageId: "mc-1",
          text: "REQUEST_PERM:bash",
        });
        const chatPermDec1 = await waitFor(
          () =>
            server1.mainDb.listDecisions({
              projectId: null,
              threadId: "chat-704-1",
              kind: "permission",
              status: "pending",
            })[0],
          10_000,
          "@chats pending permission decision 1",
        );
        expect(chatPermDec1.projectId).toBeNull();
        const resolveChatAck = await localClient.sendCommand("cmd-resolve-chat-1", {
          type: "ResolveDecision",
          projectId: CHAT_SCOPE,
          decisionId: chatPermDec1.id,
          optionId: "approve",
        });
        expect(resolveChatAck.t).toBe("command.ack");
        expect(server1.mainDb.getDecision(chatPermDec1.id)?.status).toBe("resolved");

        // Second @chats pending permission left unresolved across abrupt daemon crash
        await localClient.sendCommand("cmd-chat-2", {
          type: "StartChat",
          projectId: null,
          threadId: "chat-704-2",
          userMessageId: "mc-2",
          text: "REQUEST_PERM:bash",
        });
        const chatPermDec2 = await waitFor(
          () =>
            server1.mainDb.listDecisions({
              projectId: null,
              threadId: "chat-704-2",
              kind: "permission",
              status: "pending",
            })[0],
          10_000,
          "@chats pending permission decision 2",
        );

        await localClient.close();
        await supWs.close();
        await server1.simulateCrashForTest();
        activeServers.pop();

        // Restart daemon -> Step 4/5 atomically expires chatPermDec2 and unsandboxedDec!
        const server2 = await startAnyProjectsServer({
          dataDir,
          verifyRoot,
          port: 0,
          e2eeLanPort: 0,
          e2eeTunnelPort: 0,
          engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
        });
        activeServers.push(server2);

        expect(server2.mainDb.getDecision(chatPermDec2.id)?.status).toBe("expired");
        expect(server2.mainDb.getDecision(unsandboxedDec.id)?.status).toBe("expired");
        expect(server2.mainDb.getVerificationRun(unsandboxedDec.sourceRefId)?.status).toBe(
          "interrupted",
        );
      } finally {
        await supWs.close().catch(() => undefined);
      }
    } finally {
      await localClient.close().catch(() => undefined);
    }
  }, 45_000);

  it("AC-705: upgrades a Phase 6 main.db with zero PRAGMA foreign_key_check errors via startAnyProjectsServer", async () => {
    const dataDir = makeShortTempDir("ap7-705-");
    const verifyRoot = makeShortTempDir("ap7-v705-");
    const dbPath = join(dataDir, "main.db");

    const raw = new Database(dbPath);
    raw.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (6, 100);
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        default_coordinator_engine TEXT NOT NULL,
        default_worker_engine TEXT NOT NULL,
        auto_failover_enabled INTEGER NOT NULL DEFAULT 0,
        max_concurrent_workers INTEGER NOT NULL DEFAULT 4,
        max_autonomous_turns INTEGER NOT NULL DEFAULT 6,
        worktree_setup_script TEXT,
        routing_preset TEXT NOT NULL DEFAULT 'balanced',
        require_independent_review INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        library_status TEXT NOT NULL DEFAULT 'active',
        library_changed_at INTEGER NOT NULL DEFAULT 0,
        library_version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE project_repositories (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        root_path TEXT NOT NULL,
        default_base_branch TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 1,
        attached INTEGER NOT NULL DEFAULT 1,
        checkout_identity TEXT
      );
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        repo_id TEXT REFERENCES project_repositories(id),
        role TEXT NOT NULL,
        origin TEXT NOT NULL,
        arena_group_id TEXT,
        parent_thread_id TEXT,
        fork_from_seq INTEGER,
        title TEXT NOT NULL,
        preferred_engine TEXT NOT NULL,
        preferred_model TEXT,
        preferred_effort TEXT,
        status TEXT NOT NULL,
        read_only INTEGER NOT NULL DEFAULT 0,
        requires_worktree INTEGER NOT NULL DEFAULT 0,
        requires_detached_worktree INTEGER NOT NULL DEFAULT 0,
        routing_json TEXT,
        used_families_json TEXT,
        remind_at INTEGER,
        remind_note TEXT,
        finish_summary TEXT,
        finish_next_steps TEXT,
        latest_checkpoint_summary TEXT,
        latest_checkpoint_ref TEXT,
        conflict_thread_ids_json TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        library_status TEXT NOT NULL DEFAULT 'active',
        library_changed_at INTEGER NOT NULL DEFAULT 0,
        library_version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE engine_sessions (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        engine TEXT NOT NULL,
        model TEXT,
        acp_session_id TEXT,
        generation INTEGER NOT NULL,
        synced_through_seq INTEGER NOT NULL DEFAULT 0,
        contract_version_injected INTEGER,
        context_version_injected INTEGER,
        cli_version TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE blobs (
        sha256 TEXT PRIMARY KEY,
        byte_length INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        content BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE turns (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        engine_session_id TEXT REFERENCES engine_sessions(id),
        trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('user', 'inbox', 'handover', 'subscription', 'finish_nudge')),
        trust_level TEXT NOT NULL CHECK (trust_level IN ('trusted', 'untrusted')),
        status TEXT NOT NULL CHECK (status IN ('requested', 'dispatched', 'streaming', 'completed', 'failed', 'interrupted')),
        ordinal INTEGER,
        preamble_blob_sha256 TEXT REFERENCES blobs(sha256),
        start_checkpoint_ref TEXT,
        end_checkpoint_ref TEXT,
        error_kind TEXT,
        error_detail TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        turn_id TEXT NOT NULL REFERENCES turns(id),
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        text TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE tool_calls (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        turn_id TEXT NOT NULL REFERENCES turns(id),
        acp_tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        tool_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        input_summary TEXT NOT NULL,
        output_blob_sha256 TEXT REFERENCES blobs(sha256),
        ordinal INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE permissions (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        turn_id TEXT NOT NULL REFERENCES turns(id),
        engine_generation INTEGER NOT NULL,
        acp_request_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        tool_kind TEXT NOT NULL,
        input_summary TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE TABLE coordinator_inbox (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        kind TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        ref_rev INTEGER NOT NULL DEFAULT 0,
        wakes INTEGER NOT NULL DEFAULT 1,
        trust_level TEXT NOT NULL DEFAULT 'trusted',
        status TEXT NOT NULL,
        delivered_turn_id TEXT REFERENCES turns(id),
        created_seq INTEGER NOT NULL,
        summary TEXT
      );
      INSERT INTO projects (id, name, default_coordinator_engine, default_worker_engine, created_at, updated_at)
      VALUES ('p-v6', 'Phase 6 Proj', 'claude', 'codex', 100, 100);
      INSERT INTO project_repositories (id, project_id, root_path, default_base_branch)
      VALUES ('r-v6', 'p-v6', '/tmp/nonexistent-v6', 'main');
      INSERT INTO threads (id, project_id, repo_id, role, origin, title, preferred_engine, status, created_at, updated_at)
      VALUES ('th-v6', 'p-v6', 'r-v6', 'worker', 'spawned', 'V6 Worker', 'codex', 'completed', 100, 100);
      INSERT INTO turns (id, thread_id, trigger_kind, trust_level, status, ordinal, started_at, ended_at)
      VALUES ('turn-v6', 'th-v6', 'user', 'trusted', 'completed', 0, 100, 200);
      INSERT INTO messages (id, thread_id, turn_id, role, status, text, ordinal, created_at)
      VALUES ('msg-v6', 'th-v6', 'turn-v6', 'user', 'complete', 'legacy msg', 0, 100);
    `);
    raw.close();

    const server = await startAnyProjectsServer({
      dataDir,
      verifyRoot,
      port: 0,
      e2eeLanPort: 0,
      e2eeTunnelPort: 0,
    });
    activeServers.push(server);

    // Zero PRAGMA foreign_key_check violations
    const fkViolations = server.mainDb.writer.pragma("foreign_key_check") as unknown[];
    expect(fkViolations).toEqual([]);

    // Rebuilt turns table accepts Phase 7 trigger kinds
    server.mainDb.writer
      .prepare(
        `INSERT INTO turns (id, thread_id, trigger_kind, trust_level, status, started_at)
         VALUES ('turn-v7-repair', 'th-v6', 'verification_repair', 'trusted', 'completed', 300)`,
      )
      .run();
    server.mainDb.writer
      .prepare(
        `INSERT INTO turns (id, thread_id, trigger_kind, trust_level, status, started_at)
         VALUES ('turn-v7-steer', 'th-v6', 'coordinator_steer', 'trusted', 'completed', 301)`,
      )
      .run();
    expect(server.mainDb.writer.pragma("foreign_key_check")).toEqual([]);
  });
});
