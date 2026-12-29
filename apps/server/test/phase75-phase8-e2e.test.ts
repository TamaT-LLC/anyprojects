import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type ServerFrame,
} from "@anyprojects/contracts";
import { COORDINATOR_TOOLS, resolveMcpBridgeCliPath } from "@anyprojects/mcp-bridge";
import { forwardUdsRequest } from "@anyprojects/mcp-bridge/cli";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createIsolatedGitEnv } from "../src/git/index.js";
import {
  type CommandRunner,
  type CommandRunnerOptions,
  type CommandRunnerResult,
  defaultExecFileRunner,
} from "../src/git/pr.js";
import { ensureWorkspace, evaluatePermissionPolicy } from "../src/runtime/session-manager.js";
import { type AnyProjectsServerHandle, startAnyProjectsServer } from "../src/server.js";
import { resolveSandboxBackend } from "../src/verification/sandbox.js";
import { computeTestDeltaSummary } from "../src/verification/test-delta.js";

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

function createRepoWithBareRemote(
  prefix = "ap78-git-",
  initialFiles: Record<string, string> = {},
): {
  readonly baseDir: string;
  readonly repoPath: string;
  readonly remotePath: string;
  readonly baseSha: string;
} {
  const baseDir = makeShortTempDir(prefix);
  const remotePath = join(baseDir, "remote.git");
  const repoPath = join(baseDir, "repo");
  const env = createIsolatedGitEnv();
  const emptyExcludes = join(baseDir, "empty-excludes");
  writeFileSync(emptyExcludes, "", "utf8");

  execFileSync("git", ["init", "--bare", "-b", "main", remotePath], { env });
  execFileSync("git", ["init", "-b", "main", repoPath], { env });
  execFileSync("git", ["-C", repoPath, "config", "core.excludesFile", emptyExcludes], { env });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Phase78 E2E"], { env });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "p78@anyprojects.local"], { env });

  const files: Record<string, string> = {
    "README.md": "phase75/phase8 e2e\n",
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

function writePhase78MockAcpScript(
  dir: string,
  auditMode?: "silent" | "approve_on_nudge" | "approve_without_finish",
): string {
  const scriptPath = join(dir, "mock-p78-acp.mjs");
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
let auditTarget = null;
const auditMode = ${JSON.stringify(auditMode)};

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

async function requestPermission(sessionId, toolName, kind, rawInput) {
  return new Promise((resolve) => {
    const permId = 9000 + rpcCounter++;
    const onLine = (raw) => {
      const resp = JSON.parse(raw);
      if (resp.id === permId) {
        rl.off("line", onLine);
        resolve(resp.result);
      }
    };
    rl.on("line", onLine);
    send({
      jsonrpc: "2.0",
      id: permId,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "tc-" + permId, title: toolName, kind, rawInput },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
        ],
      },
    });
  });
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
        agentInfo: { name: "mock-p78", version: "1.0.0" },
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
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "p78-sess-" + process.pid } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = (msg.params?.prompt ?? []).map((b) => b.text ?? "").join("");

    // 合成監査では実装用の EDIT_FILE 指示を再実行しない。
    if (auditMode && (auditTarget || promptText.includes("[Audit Target]"))) {
      const nudged = auditTarget !== null;
      auditTarget ??= {
        targetThreadId: promptText.match(/Target Thread ID: (\\S+)/)?.[1],
        targetTreeHash: promptText.match(/Target Tree Hash: (\\S+)/)?.[1],
      };
      if (auditMode === "approve_without_finish" || (nudged && auditMode === "approve_on_nudge")) {
        await callMcpTool("submit_review", { ...auditTarget, verdict: "approve", summary: "監査承認" });
        if (nudged) await callMcpTool("finish", { status: "done", summary: "監査完了" });
      }
      send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: msg.params.sessionId,
        update: {sessionUpdate:"agent_message_chunk", content:{type:"text", text:"監査の応答"}},
      }});
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    // Record prompt history for assertions
    const logMatch = promptText.match(/LOG_PROMPT:([^\\s]+)/);
    if (logMatch) {
      writeFileSync(logMatch[1], promptText, "utf8");
    }
    if (promptText.includes("Cross-Repo Contract Barrier")) {
      writeFileSync(join(sessionCwd, "cross-repo-preamble.txt"), promptText, "utf8");
    }
    if (promptText.includes("[Decision Answer]")) {
      writeFileSync(join(sessionCwd, "decision-answer.txt"), promptText, "utf8");
    }

    // Wait for hold file before editing/finishing if requested
    const waitMatch = promptText.match(/WAIT_FILE:([^\\s]+)/);
    if (waitMatch) {
      await waitForFile(waitMatch[1]);
    }

    // Only apply EDIT_FILE directives on the initial task turn (not Decision Answer turns unless explicit)
    if (!promptText.includes("[Decision Answer]")) {
      for (const match of promptText.matchAll(/EDIT_FILE:([^=\\s]+)=([^\\n]+)/g)) {
        const relPath = match[1];
        const content = match[2].replace(/\\\\n/g, "\\n");
        const absPath = join(sessionCwd, relPath);
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, "utf8");
      }
    }

    // Directive: EXEC_RAW_CMD:<json>
    for (const match of promptText.matchAll(/EXEC_RAW_CMD:([^\\n]+)/g)) {
      const rawInput = JSON.parse(match[1]);
      await requestPermission(msg.params.sessionId, "bash", "execute", rawInput);
    }

    // Auto-approve audit review when prompt instructs or when detached review thread runs on a plan
    const reviewMatch = promptText.match(/AUTO_REVIEW_THREAD:([^:]+):([^\\s]+)/);
    if (reviewMatch) {
      await callMcpTool("submit_review", {
        targetThreadId: reviewMatch[1],
        targetTreeHash: reviewMatch[2],
        verdict: "approve",
        summary: "Plan audit approved",
      });
    } else if (promptText.includes("[Audit Verification]") && promptText.includes("AUTO_SUBMIT_AUDIT")) {
      const treeMatch = promptText.match(/tree=([0-9a-f]{40})/i);
      const targetMatch = promptText.match(/targetThread=([^\\s,)]+)/i);
      const resolvedTarget = targetMatch ? targetMatch[1] : null;
      const resolvedTree = treeMatch ? treeMatch[1] : null;
      if (resolvedTarget && resolvedTree) {
        await callMcpTool("submit_review", {
          targetThreadId: resolvedTarget,
          targetTreeHash: resolvedTree,
          verdict: "approve",
          summary: "Audit verified",
        });
      }
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Completed Phase 7.5/8 mock turn." },
        },
      },
    });

    if (promptText.includes("FINISH_NEEDS_INPUT") && !promptText.includes("[Decision Answer]")) {
      await callMcpTool("finish", {
        status: "needs_input",
        summary: "Need architectural choice",
        nextSteps: "Await human decision",
      });
    } else if (!promptText.includes("SKIP_FINISH")) {
      await callMcpTool("finish", { status: "done", summary: "Task done" });
    }

    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.id !== undefined && typeof msg.method === "string") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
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
    timeoutMs = 15_000,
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
  timeoutMs = 15_000,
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
      const commandId = `cmd-auto-approve-unsandboxed-${projectId}-${++seq}`;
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
    if (
      committed.command.type === "RequestVerificationApproval" ||
      committed.command.type === "RequestIntegrationTrainApproval" ||
      committed.command.type === "RequestWorkspaceVerificationApproval"
    ) {
      approvePending();
    }
  });
  approvePending();

  return () => {
    stopped = true;
    unsubscribe();
  };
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

function requireMcp(server: AnyProjectsServerHandle): {
  readonly mcpSockPath: string;
  readonly udsMcpServer: NonNullable<AnyProjectsServerHandle["udsMcpServer"]>;
} {
  if (!server.mcpSockPath || !server.udsMcpServer) {
    throw new Error("Expected server.mcpSockPath and server.udsMcpServer to be initialized");
  }
  return { mcpSockPath: server.mcpSockPath, udsMcpServer: server.udsMcpServer };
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

describe("Phase 7.5 & Phase 8 End-to-End Acceptance (AC-751 – AC-804)", () => {
  it("AC-751: holds batched worker_question wakeup while sibling runs, compresses via escalate_decision, and atomically resumes all blocked workers + SharedContext.decisions", async () => {
    const dataDir = makeShortTempDir("ap78-751-");
    const verifyRoot = makeShortTempDir("ap78-v751-");
    const { repoPath } = createRepoWithBareRemote("ap78-g751-");
    const acpScript = writePhase78MockAcpScript(dataDir);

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
    await client.sendCommand("cmd-proj-751", {
      type: "CreateProject",
      projectId: "proj-751",
      repoId: "repo-751",
      primaryThreadId: "coord-751",
      name: "AC-751 Project",
      rootPath: repoPath,
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    });

    const { mcpSockPath, udsMcpServer } = requireMcp(server);
    const coordToken = udsMcpServer.issueCapabilityToken({
      threadId: "coord-751",
      projectId: "proj-751",
      role: "coordinator",
    }).token;
    const gateFile = join(dataDir, "release-w2.txt");

    // Spawn worker-1 (finishes needs_input immediately) and worker-2 (held until gateFile exists)
    const w1Res = await callUdsMcpTool(mcpSockPath, coordToken, "spawn_worker", {
      taskTitle: "Worker 1",
      prompt: "FINISH_NEEDS_INPUT EDIT_FILE:w1.txt=v1",
      role: "implement",
    });
    expect(w1Res.isError).toBe(false);
    const w1Id = w1Res.payload.workerThreadId as string;

    const w2Res = await callUdsMcpTool(mcpSockPath, coordToken, "spawn_worker", {
      taskTitle: "Worker 2",
      prompt: `WAIT_FILE:${gateFile} FINISH_NEEDS_INPUT EDIT_FILE:w2.txt=v2`,
      role: "implement",
    });
    expect(w2Res.isError).toBe(false);
    const w2Id = w2Res.payload.workerThreadId as string;

    // Wait for w1 to reach needs_input (and settle its turn) while w2 is still running
    await waitFor(
      () =>
        server.commandQueue.getState().threads[w1Id]?.status === "needs_input" &&
        !server.commandQueue.getActiveTurnForThread(w1Id),
      10_000,
      "w1 needs_input settled",
    );
    // InboxScheduler must hold the batched worker_question wakeup while sibling w2 is still running
    expect(
      Object.values(server.commandQueue.getState().turns).filter((t) => t.threadId === "coord-751"),
    ).toHaveLength(0);

    // Release w2 so both workers enter needs_input and settle
    writeFileSync(gateFile, "go", "utf8");
    await waitFor(
      () =>
        server.commandQueue.getState().threads[w2Id]?.status === "needs_input" &&
        !server.commandQueue.getActiveTurnForThread(w2Id),
      10_000,
      "w2 needs_input settled",
    );

    // Coordinator escalates a single compressed decision covering both blocked workers
    const escRes = await callUdsMcpTool(mcpSockPath, coordToken, "escalate_decision", {
      question: "Choose auth token storage for both workers?",
      optionsJson: JSON.stringify([
        {
          id: "opt-cookie",
          label: "HttpOnly Cookie",
          consequenceSummary: "XSS safe",
          riskLevel: "low",
        },
        {
          id: "opt-bearer",
          label: "Bearer Header",
          consequenceSummary: "Stateless",
          riskLevel: "low",
        },
      ]),
      recommendedOptionId: "opt-cookie",
      blockedThreadIds: [w1Id, w2Id],
      impactSummary: "2 workers blocked, 0 continuing",
    });
    expect(escRes.isError).toBe(false);
    const compressedDecisionId = escRes.payload.decisionId as string;
    const compressed = server.mainDb.getDecision(compressedDecisionId);
    expect(compressed).toBeTruthy();
    expect(compressed?.blockingScope.blockedThreadIds).toEqual([w1Id, w2Id]);

    // Per-worker question decisions for w1/w2 must be superseded
    const workerPendingQuestions = server.mainDb
      .listDecisions({ projectId: "proj-751", kind: "question", status: "pending" })
      .filter((d) => d.id !== compressedDecisionId && (d.threadId === w1Id || d.threadId === w2Id));
    expect(workerPendingQuestions).toHaveLength(0);

    // Resolve compressed decision -> atomically resumes BOTH workers and writes SharedContext.decisions
    const resAck = await client.sendCommand("cmd-resolve-751", {
      type: "ResolveDecision",
      projectId: "proj-751",
      decisionId: compressedDecisionId,
      optionId: "opt-cookie",
      responseNote: "Use HttpOnly cookies with SameSite=Lax",
      recordToDecisionsDoc: true,
    });
    expect(resAck.t).toBe("command.ack");

    await waitFor(
      () => {
        const wt1 = server.mainDb.getThreadWorktree(w1Id);
        const wt2 = server.mainDb.getThreadWorktree(w2Id);
        return (
          wt1 &&
          wt2 &&
          existsSync(join(wt1.worktreePath, "decision-answer.txt")) &&
          existsSync(join(wt2.worktreePath, "decision-answer.txt"))
        );
      },
      10_000,
      "both workers resumed with [Decision Answer]",
    );

    const wt1 = server.mainDb.getThreadWorktree(w1Id);
    const wt2 = server.mainDb.getThreadWorktree(w2Id);
    if (!wt1 || !wt2) {
      throw new Error("Expected worker worktrees to exist");
    }
    expect(readFileSync(join(wt1.worktreePath, "decision-answer.txt"), "utf8")).toContain(
      "Use HttpOnly cookies with SameSite=Lax",
    );
    expect(readFileSync(join(wt2.worktreePath, "decision-answer.txt"), "utf8")).toContain(
      "Use HttpOnly cookies with SameSite=Lax",
    );
    const sharedEntries =
      server.commandQueue.getState().sharedContextByProject["proj-751"]?.entries ?? [];
    expect(
      sharedEntries.some(
        (e) => e.docName === "decisions" && e.title.includes("Choose auth token storage"),
      ),
    ).toBe(true);

    await client.close();
  }, 30_000);

  it("AC-752 & AC-753: validates plan spec, auto-allows PermissionEnvelope rawInput, locks contract tests, and finishes single-repo contract -> implement -> audit flow", async () => {
    const dataDir = makeShortTempDir("ap78-752-");
    const verifyRoot = makeShortTempDir("ap78-v752-");
    const { repoPath } = createRepoWithBareRemote("ap78-g752-", {
      "tests/app.test.js": "import assert from 'node:assert'; assert.strictEqual(1, 1);\n",
    });
    const acpScript = writePhase78MockAcpScript(dataDir);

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
    const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-752");
    try {
      await client.sendCommand("cmd-proj-752", {
        type: "CreateProject",
        projectId: "proj-752",
        repoId: "repo-752",
        primaryThreadId: "coord-752",
        name: "AC-752 Project",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });

      const { mcpSockPath, udsMcpServer } = requireMcp(server);
      const coordToken = udsMcpServer.issueCapabilityToken({
        threadId: "coord-752",
        projectId: "proj-752",
        role: "coordinator",
      }).token;

      // Missing verification spec -> PLAN_REQUIRES_VERIFIABLE_REPO
      const invalidPlan = await callUdsMcpTool(mcpSockPath, coordToken, "submit_plan", {
        title: "Missing spec plan",
        goal: "Should fail",
        nodesJson: JSON.stringify([
          { nodeId: "n1", stage: "implement", repoId: "repo-752", title: "Impl", prompt: "x" },
        ]),
      });
      expect(invalidPlan.isError).toBe(true);
      expect(JSON.stringify(invalidPlan.payload)).toContain("PLAN_REQUIRES_VERIFIABLE_REPO");

      // Configure contract + implement VerificationSpec
      await client.sendCommand("cmd-spec-752", {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-752",
        repoId: "repo-752",
        commands: [
          {
            id: "test-contract",
            label: "Contract test check",
            executable: process.execPath,
            args: ["tests/app.test.js"],
            stages: ["contract", "implement"],
            networkMode: "none",
          },
          {
            id: "check-app",
            label: "Full app check",
            executable: process.execPath,
            args: ["-e", "import('./app.js').then(m => process.exit(m.value === 42 ? 0 : 1))"],
            stages: ["implement"],
            networkMode: "none",
          },
        ],
        surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
        testGlobs: DEFAULT_TEST_FILE_GLOBS,
      });

      // Submit valid contract -> implement plan; human approves extraAllowedCommands in ResolveDecision
      const rawAllowed = JSON.stringify({ argv: ["echo", "allowed-check"] });
      const rawDisallowed = JSON.stringify({ argv: ["echo", "blocked-check;rm"] });
      const submitRes = await callUdsMcpTool(mcpSockPath, coordToken, "submit_plan", {
        title: "Contract-separated feature",
        goal: "Lock contract tests then implement",
        template: "contract_separated",
        nodesJson: JSON.stringify([
          {
            nodeId: "contract-1",
            stage: "contract",
            repoId: "repo-752",
            title: "Write contract test",
            prompt:
              "EDIT_FILE:tests/app.test.js=import assert from 'node:assert'; assert.strictEqual(1, 1);\\n// contract",
          },
          {
            nodeId: "impl-1",
            stage: "implement",
            repoId: "repo-752",
            dependsOn: ["contract-1"],
            lockUpstreamTests: true,
            title: "Implement feature",
            prompt: `EDIT_FILE:app.js=export const value = 42;\nEXEC_RAW_CMD:${rawAllowed}\nEXEC_RAW_CMD:${rawDisallowed}`,
          },
        ]),
      });
      expect(submitRes.isError).toBe(false);
      const planId = submitRes.payload.planId as string;
      const approvalDecisionId = submitRes.payload.decisionId as string;

      // Approve plan with PermissionEnvelope extraAllowedCommands -> root contract node launches automatically
      const approveRes = await client.sendCommand("cmd-approve-plan-752", {
        type: "ResolveDecision",
        projectId: "proj-752",
        decisionId: approvalDecisionId,
        optionId: "approve",
        extraAllowedCommands: [{ executable: "echo", argsPrefix: ["allowed-check"] }],
      });
      expect(approveRes.t).toBe("command.ack");

      // Contract verifies, freezes lockedTestPaths, and spawns impl-1.
      // impl-1 auto-allows ["echo","allowed-check"] via PermissionEnvelope, and escalates ["echo","blocked-check;rm"]!
      const escalatedPerm = await waitFor(
        () => {
          const pending = server.mainDb.listDecisions({
            projectId: "proj-752",
            kind: "permission",
            status: "pending",
          });
          return pending.find((d) => d.reason !== "os_sandbox_unavailable") ?? null;
        },
        15_000,
        "escalated disallowed command permission",
      );

      const escalatedPermRecord =
        server.commandQueue.getState().permissions[escalatedPerm.sourceRefId];
      expect(escalatedPermRecord?.inputSummary).toContain("blocked-check;rm");

      // Only 1 permission was escalated (the allowed rawInput command was auto-allowed without creating a permission decision!)
      const allAcpPerms = Object.values(server.commandQueue.getState().permissions).filter(
        (p) => p.origin === "acp",
      );
      expect(allAcpPerms).toHaveLength(1);

      // Approve escalated permission so impl-1 completes and verifies
      const permAck = await client.sendCommand("cmd-perm-allow-752", {
        type: "ResolveDecision",
        projectId: "proj-752",
        decisionId: escalatedPerm.id,
        optionId: "approve",
      });
      expect(permAck.t).toBe("command.ack");

      const adoptDec = await waitFor(
        () =>
          server.mainDb.listDecisions({
            projectId: "proj-752",
            kind: "adopt",
            status: "pending",
          })[0] ?? null,
        15_000,
        "adopt decision after impl-1 verified",
      );

      // Adopt and verify main branch has both contract test and implementation
      const adoptAck = await client.sendCommand("cmd-adopt-752", {
        type: "ResolveDecision",
        projectId: "proj-752",
        decisionId: adoptDec.id,
        optionId: "merge",
      });
      expect(adoptAck.t).toBe("command.ack");
      expect(readFileSync(join(repoPath, "app.js"), "utf8")).toContain("42");
      expect(readFileSync(join(repoPath, "tests/app.test.js"), "utf8")).toContain("contract");

      const plan = server.mainDb.getExecutionPlan(planId);
      expect(plan?.status).toBe("completed");
    } finally {
      stopAutoApprove();
      await client.close();
    }
  }, 30_000);

  it.each(["silent", "approve_on_nudge", "approve_without_finish"] as const)(
    "合成監査の readOnly Worker が end_turn を返した後に判定を確認する (%s)",
    async (mode) => {
      const dataDir = makeShortTempDir("ap78-aud-");
      const { repoPath } = createRepoWithBareRemote();
      const acpScript = writePhase78MockAcpScript(dataDir, mode);
      const server = await startAnyProjectsServer({
        dataDir,
        verifyRoot: makeShortTempDir("ap78-va-"),
        port: 0,
        e2eeLanPort: 0,
        e2eeTunnelPort: 0,
        inboxDebounceMs: 60_000,
        engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
      });
      activeServers.push(server);
      const projectId = "audit-nudge";
      const repoId = "audit-repo";
      const primaryThreadId = "audit-coord";
      const client = await WsClient.connect(server.wsUrl);
      const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, projectId);
      try {
        const create = await client.sendCommand("create", {
          type: "CreateProject",
          projectId,
          repoId,
          primaryThreadId,
          name: "合成監査",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        });
        expect(create.t).toBe("command.ack");
        const spec = await client.sendCommand("spec", {
          type: "UpdateRepositoryVerificationSpec",
          projectId,
          repoId,
          commands: [
            {
              id: "check",
              label: "構文検査",
              executable: process.execPath,
              args: ["--check", "app.js"],
              stages: ["implement"],
              networkMode: "none",
            },
          ],
          surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
          testGlobs: DEFAULT_TEST_FILE_GLOBS,
        });
        expect(spec.t).toBe("command.ack");
        const { mcpSockPath, udsMcpServer } = requireMcp(server);
        const { token } = udsMcpServer.issueCapabilityToken({
          projectId,
          threadId: primaryThreadId,
          role: "coordinator",
        });
        const submitted = await callUdsMcpTool(mcpSockPath, token, "submit_plan", {
          title: "監査付き実装",
          goal: "実装を独立監査する",
          planVersion: 2,
          nodesJson: JSON.stringify([
            {
              nodeId: "impl",
              stage: "implement",
              repoId,
              title: "実装",
              prompt: "EDIT_FILE:app.js=export const value = 2;",
              review: {},
            },
          ]),
        });
        expect(submitted.isError).toBe(false);
        const planId = String(submitted.payload.planId);
        const approve = await client.sendCommand("approve", {
          type: "ResolveDecision",
          projectId,
          decisionId: submitted.payload.decisionId,
          optionId: "approve",
        });
        expect(approve.t).toBe("command.ack");
        const state = () => server.commandQueue.getState();
        const reviewer = await waitFor(
          () =>
            Object.values(state().threads).find(
              (t) => t.planId === planId && t.planNodeId === "impl__audit",
            ),
          15_000,
          "合成監査の担当",
        );
        expect(reviewer.readOnly).toBe(true);
        const turns = () =>
          Object.values(state().turns)
            .filter((t) => t.threadId === reviewer.id)
            .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
        const first = await waitFor(
          () => turns().find((t) => t.status === "completed"),
          10_000,
          "初回 end_turn",
        );
        expect(first.triggerKind).toBe("user");
        if (mode !== "approve_without_finish") {
          const nudge = await waitFor(
            () => turns().find((t) => t.triggerKind === "finish_nudge" && t.status === "completed"),
            6_000,
            "監査の finish_nudge",
          );
          const prompt = server.mainDb
            .listMessagesForThread(reviewer.id)
            .find((m) => m.turnId === nudge.id && m.role === "user")?.text;
          for (const name of ["submit_review", "approve", "request_changes", "finish"])
            expect(prompt).toContain(name);
        }
        const decision = await waitFor(
          () =>
            Object.values(state().decisions).find(
              (d) =>
                d.status === "pending" && (d.kind === "adopt" || d.kind === "repair_exhausted"),
            ),
          6_000,
          "監査の最終判断",
        );
        await server.sessionManager.waitForTurnSettled(reviewer.id);
        const nodes = state().executionPlanNodes[planId] ?? [];
        const parent = nodes.find((n) => n.nodeId === "impl");
        const audit = nodes.find((n) => n.nodeId === "impl__audit");
        expect(turns().map((t) => t.triggerKind)).toEqual(
          mode === "approve_without_finish" ? ["user"] : ["user", "finish_nudge"],
        );
        expect(decision.threadId).toBe(parent?.assignedThreadId);
        const inbox = Object.values(state().inboxItems).filter(
          (i) => i.threadId === primaryThreadId,
        );
        if (mode === "silent") {
          expect(state().executionPlans[planId]?.status).toBe("blocked");
          expect(parent?.status).toBe("blocked");
          expect(audit?.status).toBe("blocked");
          expect(decision).toMatchObject({
            kind: "repair_exhausted",
            reason: "review_missing_verdict",
            sourceRefId: `${planId}:impl__audit`,
          });
          expect(state().threads[reviewer.id]?.status).toBe("needs_input");
          const summary = state().threads[reviewer.id]?.finishSummary;
          expect(summary).toContain("submit_review");
          expect(summary).toContain("監査の応答");
          expect(decision.evidence?.summary).toBe(summary);
          expect(inbox).toEqual([
            expect.objectContaining({
              kind: "worker_failed",
              wakes: true,
              refId: parent?.assignedThreadId,
              summary: expect.stringContaining(summary ?? ""),
            }),
          ]);
        } else {
          expect(state().executionPlans[planId]?.status).toBe("completed");
          expect(audit?.status).toBe("verified");
          expect(decision.kind).toBe("adopt");
          expect(Object.values(state().reviewVerdicts)).toEqual([
            expect.objectContaining({
              reviewerThreadId: reviewer.id,
              verdict: "approve",
              independence: "independent",
            }),
          ]);
          if (mode === "approve_on_nudge")
            expect(state().threads[reviewer.id]?.finishSummary).toBe("監査完了");
        }
      } finally {
        stopAutoApprove();
        await client.close();
      }
    },
    40_000,
  );

  it("直列の先行変更を順に合流し、シャードで削除した範囲外パスだけを報告する", async () => {
    const { repoPath, baseSha } = createRepoWithBareRemote();
    const save = (path: string, text: string) => {
      writeFileSync(join(repoPath, path), text);
      runGit(repoPath, ["add", "-A"]);
      runGit(repoPath, ["commit", "-m", path]);
      return runGit(repoPath, ["rev-parse", "HEAD"]);
    };
    const contract = save("contract.ts", "契約");
    const parent = save("contract.ts", "親の変更");
    unlinkSync(join(repoPath, "README.md"));
    const child = save("child.ts", "実装");
    const result = await computeTestDeltaSummary({
      repoPath,
      baseSha,
      mergedTreeHash: runGit(repoPath, ["rev-parse", `${child}^{tree}`]),
      scopeParentRefs: [contract, parent],
      scopeHints: ["child.ts"],
    });
    expect(result).toMatchObject({ ok: true, testDelta: { outOfScopePaths: ["README.md"] } });
  });

  it.each(["統合", "逸脱", "再監査", "再編集"] as const)(
    "Swarm 自動合流で契約を継承しシャードの変更だけを検査する（%s）",
    async (mode) => {
      const dataDir = makeShortTempDir("ap78-swarm-");
      const { repoPath } = createRepoWithBareRemote();
      const acpScript = writePhase78MockAcpScript(dataDir, "approve_without_finish");
      const server = await startAnyProjectsServer({
        dataDir,
        verifyRoot: makeShortTempDir("ap78-sv-"),
        port: 0,
        e2eeLanPort: 0,
        e2eeTunnelPort: 0,
        inboxDebounceMs: 60_000,
        engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
      });
      activeServers.push(server);
      const projectId = "swarm-project",
        repoId = "swarm-repo",
        primaryThreadId = "swarm-coord";
      const client = await WsClient.connect(server.wsUrl);
      const stop = attachUnsandboxedAutoApprover(server, client, projectId);
      const state = () => server.commandQueue.getState();
      const pending = () =>
        Object.values(state().decisions).find(
          (d) => d.status === "pending" && (d.kind === "adopt" || d.kind === "repair_exhausted"),
        );
      try {
        expect(
          (
            await client.sendCommand("create", {
              type: "CreateProject",
              projectId,
              repoId,
              primaryThreadId,
              name: "並列実装",
              rootPath: repoPath,
              defaultBaseBranch: "main",
              defaultCoordinatorEngine: "claude",
              defaultWorkerEngine: "codex",
            })
          ).t,
        ).toBe("command.ack");
        const check =
          mode === "再監査"
            ? "const fs=require('node:fs'); if(fs.existsSync('a/x.js') && fs.existsSync('b/y.js') && !fs.existsSync('a/fix.js')) process.exit(1);"
            : "process.exit(0)";
        expect(
          (
            await client.sendCommand("spec", {
              type: "UpdateRepositoryVerificationSpec",
              projectId,
              repoId,
              commands: [
                {
                  id: "check",
                  label: "統合検証",
                  executable: process.execPath,
                  args: ["-e", check],
                  stages: ["contract", "implement"],
                  networkMode: "none",
                },
              ],
              surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
              testGlobs: DEFAULT_TEST_FILE_GLOBS,
            })
          ).t,
        ).toBe("command.ack");
        const { mcpSockPath, udsMcpServer } = requireMcp(server);
        const { token } = udsMcpServer.issueCapabilityToken({
          projectId,
          threadId: primaryThreadId,
          role: "coordinator",
        });
        const submitted = await callUdsMcpTool(mcpSockPath, token, "submit_plan", {
          title: "並列実装",
          goal: "契約を共有し統合",
          planVersion: 2,
          nodesJson: JSON.stringify([
            {
              nodeId: "contract",
              stage: "contract",
              repoId,
              title: "契約",
              prompt: "EDIT_FILE:packages/contracts/foo.ts=export const shared = true;",
            },
            {
              nodeId: "a",
              stage: "implement",
              repoId,
              title: "実装A",
              dependsOn: ["contract"],
              scopeHints: ["./a"],
              review: {},
              prompt: mode === "逸脱" ? "EDIT_FILE:outside.js=oops" : "EDIT_FILE:a/x.js=alpha",
            },
            ...(mode === "逸脱"
              ? []
              : [
                  {
                    nodeId: "b",
                    stage: "implement",
                    repoId,
                    title: "実装B",
                    dependsOn: ["contract"],
                    scopeHints: ["b/**/*.js"],
                    review: {},
                    prompt: "EDIT_FILE:b/y.js=beta",
                  },
                ]),
          ]),
        });
        expect(submitted.isError).toBe(false);
        const planId = String(submitted.payload.planId);
        expect(
          (
            await client.sendCommand("approve", {
              type: "ResolveDecision",
              projectId,
              decisionId: submitted.payload.decisionId,
              optionId: "approve",
            })
          ).t,
        ).toBe("command.ack");
        let decision = await waitFor(pending, 25_000, "契約後の検証・統合");
        const inbox = () =>
          Object.values(state().inboxItems).filter((i) => i.threadId === primaryThreadId);
        if (mode === "逸脱") {
          expect(decision).toMatchObject({
            kind: "repair_exhausted",
            reason: "scope_violation",
            evidence: { summary: "outside.js" },
          });
          expect(state().executionPlans[planId]?.status).toBe("blocked");
          expect(
            state()
              .executionPlanNodes[planId]?.filter((n) => n.status === "blocked")
              .map((n) => n.nodeId)
              .sort(),
          ).toEqual(["a", "a__audit"]);
          expect(
            server.mainDb.getVerificationRun(String(decision.evidence?.verificationRunId))
              ?.testDelta.outOfScopePaths,
          ).toEqual(["outside.js"]);
          expect(
            Object.values(state().turns).some((t) => t.triggerKind === "verification_repair"),
          ).toBe(false);
          expect(Object.values(state().threads).some((t) => t.planNodeId === "a__audit")).toBe(
            false,
          );
          expect(
            inbox()
              .filter((i) => i.refId === decision.threadId)
              .map((i) => i.kind),
          ).toEqual(["worker_failed"]);
          return;
        }
        if (mode === "再監査") {
          expect(decision).toMatchObject({
            kind: "repair_exhausted",
            reason: "integration_train_failed",
          });
          expect(state().executionPlans[planId]?.status).toBe("blocked");
          expect(
            (
              await client.sendCommand("steer", {
                type: "ResolveDecision",
                projectId,
                decisionId: decision.id,
                optionId: "steer",
                responseNote: "EDIT_FILE:a/fix.js=fixed",
              })
            ).t,
          ).toBe("command.ack");
          decision = await waitFor(pending, 20_000, "修正後の統合");
        }
        expect(decision).toMatchObject({ kind: "adopt", reason: "integration_train_passed" });
        const train = state().integrationTrains[decision.sourceRefId];
        expect(train).toMatchObject({
          planId,
          targetNodeId: null,
          status: "passed",
          members: [{ nodeId: "a" }, { nodeId: "b" }],
        });
        expect(state().executionPlans[planId]?.status).toBe("completed");
        expect(Object.values(state().decisions).filter((d) => d.kind === "adopt")).toHaveLength(1);
        expect(Object.values(state().reviewVerdicts)).toHaveLength(mode === "再監査" ? 3 : 2);
        expect(inbox().filter((i) => i.kind === "worker_finished")).toHaveLength(1);
        if (mode === "再編集") {
          const second = train?.members[1];
          if (!second) throw new Error("2番目のシャードがありません");
          expect(
            (
              await client.sendCommand("edit-b", {
                type: "SendPrompt",
                projectId,
                threadId: second.threadId,
                text: "EDIT_FILE:b/updated.js=updated",
              })
            ).t,
          ).toBe("command.ack");
          expect(state().decisions[decision.id]?.status).toBe("superseded");
          expect(state().executionPlans[planId]?.status).toBe("running");
          decision = await waitFor(pending, 20_000, "再編集後の統合");
          expect(decision.kind).toBe("adopt");
          expect(decision.sourceRefId).not.toBe(train?.id);
          expect(
            state().integrationTrains[decision.sourceRefId]?.members[1]?.checkpointRef,
          ).not.toBe(second.checkpointRef);
          expect(Object.values(state().reviewVerdicts)).toHaveLength(3);
          expect(inbox().filter((i) => i.kind === "worker_finished")).toHaveLength(2);
        }
        if (mode === "統合" && train) {
          writeFileSync(join(repoPath, "upstream.txt"), "新しい Base");
          runGit(repoPath, ["add", "upstream.txt"]);
          runGit(repoPath, ["commit", "-m", "Base 進行"]);
          const currentBaseSha = runGit(repoPath, ["rev-parse", "HEAD"]);
          await server.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "ObserveRepositoryBase",
              projectId,
              repoId,
              baseBranch: "main",
              baseRef: "refs/heads/main",
              currentBaseSha,
            },
          });
          expect(state().decisions[decision.id]?.status).toBe("superseded");
          // §2.4 に従い、OS 隔離が使えないときだけ人間が再検証を要求する。
          if (sandboxBackend === "unsandboxed") {
            for (const member of train.members)
              await client.sendCommand(`refresh-${member.threadId}`, {
                type: "RunVerification",
                projectId,
                repoId,
                threadId: member.threadId,
              });
          }
          decision = await waitFor(pending, 20_000, "新しい Base の統合");
          expect(decision).toMatchObject({ kind: "adopt", evidence: { baseSha: currentBaseSha } });
          expect(decision.sourceRefId).not.toBe(train.id);
          expect(Object.values(state().reviewVerdicts)).toHaveLength(2);
          expect(
            Object.values(state().decisions).filter(
              (d) => d.kind === "adopt" && d.status === "pending",
            ),
          ).toHaveLength(1);
        }
        expect(
          (
            await client.sendCommand("merge", {
              type: "ResolveDecision",
              projectId,
              decisionId: decision.id,
              optionId: "merge",
            })
          ).t,
        ).toBe("command.ack");
        expect(readFileSync(join(repoPath, "a/x.js"), "utf8")).toBe("alpha");
        expect(readFileSync(join(repoPath, "b/y.js"), "utf8")).toBe("beta");
        if (mode === "再編集")
          expect(readFileSync(join(repoPath, "b/updated.js"), "utf8")).toBe("updated");
        expect(readFileSync(join(repoPath, "packages/contracts/foo.ts"), "utf8")).toContain(
          "shared",
        );
        for (const member of train?.members ?? []) {
          expect(state().threads[member.threadId]?.status).toBe("completed");
          expect(
            Object.values(state().tasks).find((task) => task.assignedThreadId === member.threadId)
              ?.status,
          ).toBe("merged");
        }
      } finally {
        stop();
        await client.close();
      }
    },
    60_000,
  );

  it("AC-801: runs IntegrationTrain fan-in over parallel implement workers, audits combined tree, and merges atomically into base branch", async () => {
    const dataDir = makeShortTempDir("ap78-801-");
    const verifyRoot = makeShortTempDir("ap78-v801-");
    const { repoPath } = createRepoWithBareRemote("ap78-g801-");
    const acpScript = writePhase78MockAcpScript(dataDir);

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
    const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-801");
    try {
      await client.sendCommand("cmd-proj-801", {
        type: "CreateProject",
        projectId: "proj-801",
        repoId: "repo-801",
        primaryThreadId: "coord-801",
        name: "AC-801 Project",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });

      await client.sendCommand("cmd-spec-801", {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-801",
        repoId: "repo-801",
        commands: [
          {
            id: "check-combined",
            label: "Verify repo",
            executable: process.execPath,
            args: ["-e", "process.exit(0)"],
            stages: ["implement"],
            networkMode: "none",
          },
        ],
        surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
        testGlobs: DEFAULT_TEST_FILE_GLOBS,
      });

      const { mcpSockPath, udsMcpServer } = requireMcp(server);
      const coordToken = udsMcpServer.issueCapabilityToken({
        threadId: "coord-801",
        projectId: "proj-801",
        role: "coordinator",
      }).token;

      const submitRes = await callUdsMcpTool(mcpSockPath, coordToken, "submit_plan", {
        title: "Parallel fan-in train",
        goal: "Combine impl-a and impl-b cleanly",
        planVersion: 2,
        nodesJson: JSON.stringify([
          {
            nodeId: "impl-a",
            stage: "implement",
            repoId: "repo-801",
            title: "Feature A",
            // 従来の手動 fan-in ではスコープは助言。重複と宣言外の実変更を許容する。
            scopeHints: ["shared"],
            prompt: "EDIT_FILE:feature-a.txt=alpha",
          },
          {
            nodeId: "impl-b",
            stage: "implement",
            repoId: "repo-801",
            title: "Feature B",
            scopeHints: ["shared"],
            prompt: "EDIT_FILE:feature-b.txt=beta",
          },
          {
            nodeId: "audit-ab",
            stage: "audit",
            repoId: "repo-801",
            dependsOn: ["impl-a", "impl-b"],
            title: "Audit combined tree",
            prompt: "AUTO_SUBMIT_AUDIT",
          },
        ]),
      });
      expect(submitRes.isError).toBe(false);
      const planId = submitRes.payload.planId as string;

      await client.sendCommand("cmd-approve-801", {
        type: "ResolveDecision",
        projectId: "proj-801",
        decisionId: submitRes.payload.decisionId as string,
        optionId: "approve",
      });

      // Wait for IntegrationTrain to pass and spawn audit-ab
      const passedTrain = await waitFor(
        () => {
          const trains = server.mainDb.listIntegrationTrains("proj-801");
          return trains.find((t) => t.planId === planId && t.status === "passed") ?? null;
        },
        20_000,
        "IntegrationTrain passed",
      );
      expect(passedTrain.adoptable).toBe(true);
      expect(passedTrain.members).toHaveLength(2);
      expect(passedTrain.verifiedCommitSha).toBeTruthy();

      // Audit node may run mock ACP without AUTO_SUBMIT_AUDIT metadata if prompt uses default preamble;
      // wait for audit thread to settle and submit review if not auto-submitted
      const auditNode = await waitFor(
        () => {
          const nodes = server.commandQueue.getState().executionPlanNodes[planId] ?? [];
          const n = nodes.find((node) => node.nodeId === "audit-ab");
          return n?.assignedThreadId ? n : null;
        },
        10_000,
        "audit-ab thread assigned",
      );

      const auditThreadId = auditNode.assignedThreadId;
      if (!auditThreadId) {
        throw new Error("Expected auditNode.assignedThreadId");
      }

      await waitFor(
        () => {
          const th = server.commandQueue.getState().threads[auditThreadId];
          return th && th.status !== "running" && th.status !== "queued";
        },
        10_000,
        "audit-ab turn settled",
      );

      const existingAuditAdopt = server.mainDb.listDecisions({
        projectId: "proj-801",
        kind: "adopt",
        status: "pending",
      })[0];
      if (!existingAuditAdopt) {
        const auditToken = udsMcpServer.issueCapabilityToken({
          threadId: auditThreadId,
          projectId: "proj-801",
          role: "worker",
        }).token;
        const firstMemberId = passedTrain.members[0]?.threadId;
        const combinedHash = passedTrain.combinedTreeHash;
        if (!firstMemberId || !combinedHash) {
          throw new Error("Expected passedTrain member and combinedTreeHash");
        }
        const revRes = await callUdsMcpTool(mcpSockPath, auditToken, "submit_review", {
          targetThreadId: firstMemberId,
          targetTreeHash: combinedHash,
          verdict: "approve",
          summary: "Combined train verified",
        });
        expect(revRes.isError).toBe(false);
      }

      const trainAdoptDecision = await waitFor(
        () =>
          server.mainDb
            .listDecisions({ projectId: "proj-801", kind: "adopt", status: "pending" })
            .find((d) => d.sourceRefId === passedTrain.id) ?? null,
        10_000,
        "IntegrationTrain adopt decision",
      );

      // Resolve IntegrationTrain adopt decision with merge
      const mergeAck = await client.sendCommand("cmd-merge-train-801", {
        type: "ResolveDecision",
        projectId: "proj-801",
        decisionId: trainAdoptDecision.id,
        optionId: "merge",
      });
      expect(mergeAck.t).toBe("command.ack");

      expect(readFileSync(join(repoPath, "feature-a.txt"), "utf8")).toBe("alpha");
      expect(readFileSync(join(repoPath, "feature-b.txt"), "utf8")).toBe("beta");
      const updatedTrain = server.mainDb.getIntegrationTrain(passedTrain.id);
      expect(updatedTrain?.status).toBe("adopted");
      const outcomes = server.mainDb.listRoutingOutcomes("proj-801");
      expect(outcomes.some((o) => o.adopted === true)).toBe(true);
    } finally {
      stopAutoApprove();
      await client.close();
    }
  }, 30_000);

  it("AC-802: enforces cross-repo contract -> implement barrier and creates linked PRs across repositories", async () => {
    const dataDir = makeShortTempDir("ap78-802-");
    const verifyRoot = makeShortTempDir("ap78-v802-");
    const apiRepo = createRepoWithBareRemote("ap78-api-");
    const webRepo = createRepoWithBareRemote("ap78-web-");
    const acpScript = writePhase78MockAcpScript(dataDir);

    const prCalls: Array<{ readonly cwd: string; readonly args: readonly string[] }> = [];
    let prCounter = 100;
    const prRunner: CommandRunner = async (
      file,
      args,
      options: CommandRunnerOptions,
    ): Promise<CommandRunnerResult> => {
      if (file === "gh") {
        prCalls.push({ cwd: options.cwd, args: [...args] });
        if (args[0] === "pr" && args[1] === "list") {
          return { stdout: "[]", stderr: "", exitCode: 0 };
        }
        if (args[0] === "pr" && args[1] === "create") {
          const slug = options.cwd.includes("api") ? "org/api" : "org/web";
          return {
            stdout: `https://github.com/${slug}/pull/${++prCounter}\n`,
            stderr: "",
            exitCode: 0,
          };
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
    const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-802");
    try {
      await client.sendCommand("cmd-proj-802", {
        type: "CreateProject",
        projectId: "proj-802",
        repoId: "repo-api",
        primaryThreadId: "coord-802",
        name: "AC-802 Cross-Repo",
        rootPath: apiRepo.repoPath,
        additionalRootPaths: [webRepo.repoPath],
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });

      const webRepoRecord = Object.values(server.commandQueue.getState().repositories).find(
        (r) => r.projectId === "proj-802" && r.id !== "repo-api",
      );
      expect(webRepoRecord).toBeTruthy();
      const webRepoId = webRepoRecord?.id;
      if (!webRepoId) {
        throw new Error("Expected webRepoRecord to exist");
      }

      for (const rid of ["repo-api", webRepoId]) {
        await client.sendCommand(`cmd-spec-${rid}`, {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-802",
          repoId: rid,
          commands: [
            {
              id: "verify-repo",
              label: "Verify repo",
              executable: process.execPath,
              args: ["-e", "process.exit(0)"],
              stages: ["contract", "implement"],
              networkMode: "none",
            },
          ],
          surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
          testGlobs: DEFAULT_TEST_FILE_GLOBS,
        });
      }

      const { mcpSockPath, udsMcpServer } = requireMcp(server);
      const coordToken = udsMcpServer.issueCapabilityToken({
        threadId: "coord-802",
        projectId: "proj-802",
        role: "coordinator",
      }).token;

      const submitRes = await callUdsMcpTool(mcpSockPath, coordToken, "submit_plan", {
        title: "Cross-repo API + Web",
        goal: "Ship API contract and matching Web client",
        planVersion: 2,
        nodesJson: JSON.stringify([
          {
            nodeId: "api-contract",
            stage: "contract",
            repoId: "repo-api",
            title: "API Schema",
            prompt: 'EDIT_FILE:schema.json={"v":1}',
          },
          {
            nodeId: "api-impl",
            stage: "implement",
            repoId: "repo-api",
            dependsOn: ["api-contract"],
            title: "API Handler",
            prompt: "EDIT_FILE:handler.js=export const ok = true;",
          },
          {
            nodeId: "web-impl",
            stage: "implement",
            repoId: webRepoId,
            dependsOn: ["api-contract"],
            title: "Web Consumer",
            prompt: "EDIT_FILE:client.js=export const api = 1;",
          },
        ]),
      });
      expect(submitRes.isError).toBe(false);
      const planId = submitRes.payload.planId as string;

      await client.sendCommand("cmd-approve-802", {
        type: "ResolveDecision",
        projectId: "proj-802",
        decisionId: submitRes.payload.decisionId as string,
        optionId: "approve",
      });

      const crossRepoAdopt = await waitFor(
        () =>
          server.mainDb
            .listDecisions({ projectId: "proj-802", kind: "adopt", status: "pending" })
            .find((d) => d.reason === "cross_repo_plan_verified" && d.sourceRefId === planId) ??
          null,
        20_000,
        "cross_repo_plan_verified adopt decision",
      );

      // Verify web-impl received the Cross-Repo Contract Barrier preamble
      const webImplNode = server.commandQueue
        .getState()
        .executionPlanNodes[planId]?.find((n) => n.nodeId === "web-impl");
      const webWt = webImplNode?.assignedThreadId
        ? server.mainDb.getThreadWorktree(webImplNode.assignedThreadId, webRepoId)
        : null;
      expect(webWt && existsSync(join(webWt.worktreePath, "cross-repo-preamble.txt"))).toBe(true);

      // Resolve with create_linked_prs
      const linkedAck = await client.sendCommand("cmd-linked-pr-802", {
        type: "ResolveDecision",
        projectId: "proj-802",
        decisionId: crossRepoAdopt.id,
        optionId: "create_linked_prs",
      });
      expect(linkedAck.t).toBe("command.ack");

      const updatedPlan = server.mainDb.getExecutionPlan(planId);
      expect(Object.keys(updatedPlan?.linkedPrUrlsByRepoId ?? {})).toHaveLength(2);
      expect(updatedPlan?.linkedPrUrlsByRepoId?.["repo-api"]).toContain("https://github.com/");
      expect(updatedPlan?.linkedPrUrlsByRepoId?.[webRepoId]).toContain("https://github.com/");
      expect(prCalls.some((c) => c.args[0] === "pr" && c.args[1] === "edit")).toBe(true);
    } finally {
      stopAutoApprove();
      await client.close();
    }
  }, 30_000);

  it("AC-803: emits human-gated routing_recommendation from RoutingOutcomes, blocks supervisor, and applies slotProfileOverrides on local approval", async () => {
    const dataDir = makeShortTempDir("ap78-803-");
    const verifyRoot = makeShortTempDir("ap78-v803-");
    const { repoPath } = createRepoWithBareRemote("ap78-g803-");
    const acpScript = writePhase78MockAcpScript(dataDir);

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
    const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-803");
    try {
      await client.sendCommand("cmd-proj-803", {
        type: "CreateProject",
        projectId: "proj-803",
        repoId: "repo-803",
        primaryThreadId: "coord-803",
        name: "AC-803 Routing",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
        routingPreset: "balanced",
        maxRepairAttempts: 0,
      });

      await client.sendCommand("cmd-spec-803", {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-803",
        repoId: "repo-803",
        commands: [
          {
            id: "check-42",
            label: "Require value === 42",
            executable: process.execPath,
            args: ["-e", "import('./app.js').then(m => process.exit(m.value === 42 ? 0 : 1))"],
            networkMode: "none",
          },
        ],
      });

      const { mcpSockPath, udsMcpServer } = requireMcp(server);
      const coordToken = udsMcpServer.issueCapabilityToken({
        threadId: "coord-803",
        projectId: "proj-803",
        role: "coordinator",
      }).token;

      // Run 6 real routed worker threads in the same repo stratum: 3 impl-codex-high (fail) vs 3 impl-claude-high (pass)
      let workRequestId: string | undefined;
      for (let i = 1; i <= 3; i += 1) {
        const codexRes = await callUdsMcpTool(mcpSockPath, coordToken, "spawn_worker", {
          ...(workRequestId ? { workRequestId } : { newWorkRequestTitle: "Routing" }),
          taskTitle: `Codex worker ${i}`,
          prompt: "EDIT_FILE:app.js=export const value = 99;",
          role: "implement",
          profile: "impl-codex-high",
        });
        expect(codexRes.isError).toBe(false);
        workRequestId = String(codexRes.payload["workRequestId"]);

        const claudeRes = await callUdsMcpTool(mcpSockPath, coordToken, "spawn_worker", {
          workRequestId,
          taskTitle: `Claude worker ${i}`,
          prompt: "EDIT_FILE:app.js=export const value = 42;",
          role: "implement",
          profile: "impl-claude-high",
        });
        expect(claudeRes.isError).toBe(false);
      }

      // SessionManager automatically evaluates RoutingOutcomes and emits routing_recommendation Decision!
      const recDecision = await waitFor(
        () =>
          server.mainDb
            .listDecisions({ projectId: "proj-803", kind: "question", status: "pending" })
            .find((d) => d.reason === "routing_recommendation") ?? null,
        15_000,
        "routing_recommendation decision",
      );
      expect(recDecision.reason).toBe("routing_recommendation");
      // 実際のセッションで起動した経路が、ターンに残る。
      const { threads, turns } = server.mainDb.readOrchestratorState();
      const routes = Object.values(turns).flatMap((turn) => {
        const engine = threads[turn.threadId]?.routing?.engine;
        return engine ? [{ engine, turn }] : [];
      });
      expect(routes.length).toBeGreaterThanOrEqual(6);
      for (const { engine, turn } of routes)
        expect(turn).toMatchObject({ executionEngine: engine });

      // Supervisor remote scope MUST be forbidden from applying routing_recommendation
      client.send({
        t: "command",
        commandId: "cmd-issue-sup-803",
        payload: {
          type: "IssueDeviceToken",
          deviceName: "Supervisor",
          scope: "supervisor",
        },
      });
      const tokenFrame = await client.waitForFrame((f) => f.t === "device.tokenIssued");
      if (tokenFrame.t !== "device.tokenIssued") {
        throw new Error("Expected device.tokenIssued frame");
      }
      const supClient = await WsClient.connect(
        `${server.baseWsUrl}?token=${encodeURIComponent(tokenFrame.issued.token)}`,
      );
      try {
        const supErr = await supClient.sendCommand("cmd-sup-803", {
          type: "ResolveDecision",
          projectId: "proj-803",
          decisionId: recDecision.id,
          optionId: "apply",
        });
        expect(supErr.t).toBe("command.error");
        if (supErr.t === "command.error") {
          expect(supErr.code).toBe(REMOTE_SCOPE_FORBIDDEN_ERROR_CODE);
        }
        const supPin = await supClient.sendCommand("cmd-sup-pin-803", {
          type: "UpdateProjectSettings",
          projectId: "proj-803",
          slotRouteOverrides: { visual: { engine: "claude", model: "claude-opus-5-6" } },
        });
        expect(supPin).toMatchObject({
          t: "command.error",
          code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        });

        // Coordinator の提案も監督者は適用・却下できず、local の承認で全スロットへ反映する
        const slots = ["implement_hard", "visual", "explore"] as const;
        const target = { engine: "claude", model: "claude-opus-5-6", effort: "high" };
        const proposed = await callUdsMcpTool(mcpSockPath, coordToken, "propose_routing_update", {
          source: "user_request",
          summary: "Use Opus for hard, visual and exploration work",
          updates: slots.map((slot) => ({ slot, target })),
        });
        expect(proposed).toMatchObject({ isError: false, payload: { updatesCount: 3 } });
        const proposalId = String(proposed.payload["decisionId"]);
        for (const optionId of ["apply", "dismiss"]) {
          expect(
            await supClient.sendCommand(`cmd-sup-proposal-${optionId}`, {
              type: "ResolveDecision",
              projectId: "proj-803",
              decisionId: proposalId,
              optionId,
            }),
          ).toMatchObject({ t: "command.error", code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE });
        }
        const project = () => server.commandQueue.getState().projects["proj-803"];
        expect(project()?.slotRouteOverrides).toBeUndefined();
        expect(
          await client.sendCommand("cmd-apply-proposal", {
            type: "ResolveDecision",
            projectId: "proj-803",
            decisionId: proposalId,
            optionId: "apply",
          }),
        ).toMatchObject({ t: "command.ack" });
        for (const slot of slots)
          expect(project()?.slotRouteOverrides?.[slot]).toMatchObject({
            ...target,
            source: "user",
          });
        const spawned = await callUdsMcpTool(mcpSockPath, coordToken, "spawn_worker", {
          workRequestId,
          taskTitle: "Explore with the approved route",
          prompt: "Look around",
          role: "explore",
        });
        expect(
          server.commandQueue.getState().threads[String(spawned.payload["workerThreadId"])],
        ).toMatchObject({ preferredEngine: "claude", preferredModel: "claude-opus-5-6" });
      } finally {
        await supClient.close();
      }

      // The gateway rejects malformed slotRouteOverrides before they reach the orchestrator
      const invalidOverrides: unknown[] = [
        [],
        JSON.parse('{"__proto__":{"engine":"claude"}}'),
        { deploy: { engine: "claude" } },
        { visual: "visual-claude-high" },
        { visual: { engine: "gemini" } },
        { visual: { engine: "claude", model: "m".repeat(129) } },
        { visual: { engine: "claude", effort: "e".repeat(33) } },
        { visual: { engine: "claude", note: "n".repeat(201) } },
        { visual: { engine: "claude", model: "opus\u001b[0m" } },
        { visual: { engine: "claude", source: "admin" } },
        { visual: { engine: "claude", onUnavailable: "retry" } },
      ];
      for (const [index, slotRouteOverrides] of invalidOverrides.entries()) {
        expect(
          await client.sendCommand(`cmd-invalid-pin-${index}`, {
            type: "UpdateProjectSettings",
            projectId: "proj-803",
            slotRouteOverrides: slotRouteOverrides as never,
          }),
        ).toMatchObject({ t: "command.error", code: "INVALID_COMMAND" });
      }
      const pinAck = await client.sendCommand("cmd-pin-803", {
        type: "UpdateProjectSettings",
        projectId: "proj-803",
        slotRouteOverrides: {
          visual: { engine: "claude", model: "claude-opus-5-6", effort: "high" },
        },
      });
      expect(pinAck.t).toBe("command.ack");

      // Local operator applies recommendation -> project.slotProfileOverrides.implement = "impl-claude-high"
      const applyAck = await client.sendCommand("cmd-apply-803", {
        type: "ResolveDecision",
        projectId: "proj-803",
        decisionId: recDecision.id,
        optionId: "apply",
      });
      expect(applyAck.t).toBe("command.ack");
      expect(
        server.commandQueue.getState().projects["proj-803"]?.slotProfileOverrides?.implement,
      ).toBe("impl-claude-high");
      expect(server.commandQueue.getState().projects["proj-803"]?.slotRouteOverrides).toMatchObject(
        {
          implement: { profileId: "impl-claude-high", source: "recommendation" },
          visual: { model: "claude-opus-5-6", source: "user", onUnavailable: "fallback" },
        },
      );
    } finally {
      stopAutoApprove();
      await client.close();
    }
  }, 30_000);

  it("AC-804: enforces Red->Green proof over WS and executes Non-Git WorkspaceManifest verification without opening Git adopt/PR gates", async () => {
    const dataDir = makeShortTempDir("ap78-804-");
    const verifyRoot = makeShortTempDir("ap78-v804-");
    const { repoPath } = createRepoWithBareRemote("ap78-g804-", {
      "tests/bug.test.js": "import { value } from '../app.js'; if (value !== 1) process.exit(1);\n",
    });
    const acpScript = writePhase78MockAcpScript(dataDir);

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
    const stopGitAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-804-git");
    const stopWsAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-804-nongit");
    try {
      // Part A: Red -> Green proof on Git repo
      await client.sendCommand("cmd-proj-804-git", {
        type: "CreateProject",
        projectId: "proj-804-git",
        repoId: "repo-804",
        primaryThreadId: "coord-804-git",
        name: "AC-804 Red-Green",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });

      await client.sendCommand("cmd-spec-804", {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-804-git",
        repoId: "repo-804",
        commands: [
          {
            id: "repro-test",
            label: "Bug repro test",
            executable: process.execPath,
            args: ["tests/bug.test.js"],
            networkMode: "none",
          },
        ],
        surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
        testGlobs: DEFAULT_TEST_FILE_GLOBS,
      });

      await client.sendCommand("cmd-th-804", {
        type: "CreateThread",
        projectId: "proj-804-git",
        repoId: "repo-804",
        threadId: "worker-804",
        title: "Fix bug with regression test",
        role: "worker",
        preferredEngine: "codex",
      });

      // Run initial turn that adds regression test failing on base (expects 42) + fixes app.js = 42
      await client.sendCommand("cmd-prompt-804", {
        type: "SendPrompt",
        projectId: "proj-804-git",
        threadId: "worker-804",
        text: "EDIT_FILE:tests/bug.test.js=import { value } from '../app.js'; if (value !== 42) process.exit(1);\nEDIT_FILE:app.js=export const value = 42;",
      });

      await waitFor(
        () =>
          server.mainDb
            .listVerificationRuns({ threadId: "worker-804", repoId: "repo-804" })
            .find((r) => r.status === "passed") ?? null,
        15_000,
        "initial standard verification passed",
      );

      // Now trigger manual RunVerification with proofMode: "red_green" via WS
      const rgAck = await client.sendCommand("cmd-rg-804", {
        type: "RunVerification",
        projectId: "proj-804-git",
        repoId: "repo-804",
        threadId: "worker-804",
        proofMode: "red_green",
        reproCommandIds: ["repro-test"],
      });
      expect(rgAck.t).toBe("command.ack");

      const rgRun = await waitFor(
        () => {
          const runs = server.mainDb.listVerificationRuns({
            threadId: "worker-804",
            repoId: "repo-804",
          });
          return runs.find((r) => r.redGreenProof?.required && r.status === "passed") ?? null;
        },
        15_000,
        "red_green VerificationRun passed",
      );
      expect(rgRun.redGreenProof?.satisfied).toBe(true);
      expect(rgRun.redGreenProof?.redExitCode).toBe(1);
      expect(rgRun.redGreenProof?.greenExitCode).toBe(0);
      expect(rgRun.redGreenProof?.reproTestPaths).toContain("tests/bug.test.js");

      // Part B: Non-Git Workspace Manifest verification
      await client.sendCommand("cmd-proj-804-ng", {
        type: "CreateProject",
        projectId: "proj-804-nongit",
        primaryThreadId: "coord-804-nongit",
        name: "AC-804 Non-Git",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      await client.sendCommand("cmd-th-804-ng", {
        type: "CreateThread",
        projectId: "proj-804-nongit",
        repoId: null,
        threadId: "ws-thread-804",
        title: "Non-Git Workspace",
        role: "worker",
        preferredEngine: "codex",
      });

      const wsThread = server.commandQueue.getState().threads["ws-thread-804"];
      if (!wsThread) {
        throw new Error("Expected ws-thread-804 to exist");
      }
      const wsDir = await ensureWorkspace(dataDir, wsThread);
      writeFileSync(join(wsDir, "check.js"), "console.log('ws-ok');\n", "utf8");

      const wsAck = await client.sendCommand("cmd-ws-verify-804", {
        type: "RunWorkspaceVerification",
        projectId: "proj-804-nongit",
        threadId: "ws-thread-804",
        commands: [
          {
            id: "ws-check",
            label: "Workspace check",
            executable: process.execPath,
            args: ["check.js"],
            networkMode: "none",
          },
        ],
      });
      expect(wsAck.t).toBe("command.ack");

      const wsRun = await waitFor(
        () =>
          server.mainDb
            .listWorkspaceVerificationRuns("proj-804-nongit")
            .find((r) => r.threadId === "ws-thread-804" && r.status === "passed") ?? null,
        15_000,
        "WorkspaceVerificationRun passed",
      );
      expect(wsRun.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(wsRun.fileCount).toBe(1);
      expect(wsRun.executedCommandIds).toEqual(["ws-check"]);
      // Never creates a Git VerificationRun or Git adopt decision
      expect(server.mainDb.listVerificationRuns({ projectId: "proj-804-nongit" })).toHaveLength(0);
      expect(
        server.mainDb.listDecisions({ projectId: "proj-804-nongit", kind: "adopt" }),
      ).toHaveLength(0);
    } finally {
      stopGitAutoApprove();
      stopWsAutoApprove();
      await client.close();
    }
  }, 30_000);

  it("enforces Round 1 security & atomicity invariants: MCP planVersion schema, symlink path confinement, and cross-repo merge preflight", async () => {
    // 1. Public MCP submit_plan schema exposes planVersion: [1, 2]
    const submitPlanTool = COORDINATOR_TOOLS.find((t) => t.name === "submit_plan");
    expect(submitPlanTool).toBeDefined();
    const schemaProps = (submitPlanTool?.inputSchema as { properties?: Record<string, unknown> })
      ?.properties;
    expect(schemaProps?.planVersion).toEqual(
      expect.objectContaining({ type: "integer", enum: [1, 2] }),
    );

    // 2. Relative symlink escape inside worktree is blocked by PermissionEnvelope confinement
    const wtDir = makeShortTempDir("ap78-wt-sym-");
    const outsideDir = makeShortTempDir("ap78-out-sym-");
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret", "utf8");
    symlinkSync(outsideDir, join(wtDir, "output"));
    expect(
      evaluatePermissionPolicy({
        role: "worker",
        toolName: "shell",
        toolKind: "execute",
        rawInput: { argv: ["node", "output/secret.txt"] },
        trustLevel: "trusted",
        worktreePath: wtDir,
        extraAllowedCommands: [{ executable: "node", argsPrefix: [] }],
      }),
    ).toBe("escalate");

    // 3. Cross-repo merge preflight aborts before mutating Repo A when Repo B base worktree is dirty
    const dataDir = makeShortTempDir("ap78-xpre-");
    const verifyRoot = makeShortTempDir("ap78-vxpre-");
    const apiRepo = createRepoWithBareRemote("ap78-xapi-", { "api.js": "export const v = 1;\n" });
    const webRepo = createRepoWithBareRemote("ap78-xweb-", { "web.js": "export const v = 1;\n" });
    const acpScript = writePhase78MockAcpScript(dataDir);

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
    const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-xpre");
    try {
      await client.sendCommand("cmd-proj-xpre", {
        type: "CreateProject",
        projectId: "proj-xpre",
        repoId: "repo-api",
        primaryThreadId: "coord-xpre",
        name: "Cross-Repo Preflight",
        rootPath: apiRepo.repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      await client.sendCommand("cmd-attach-web-xpre", {
        type: "AttachRepository",
        projectId: "proj-xpre",
        name: "Web",
        rootPath: webRepo.repoPath,
        defaultBaseBranch: "main",
      });
      const webRepoRecord = Object.values(server.commandQueue.getState().repositories).find(
        (r) => r.projectId === "proj-xpre" && r.id !== "repo-api",
      );
      if (!webRepoRecord) {
        throw new Error("Expected webRepoRecord");
      }
      const webRepoId = webRepoRecord.id;
      for (const rid of ["repo-api", webRepoId]) {
        await client.sendCommand(`cmd-spec-${rid}`, {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-xpre",
          repoId: rid,
          commands: [
            {
              id: "ok",
              label: "OK",
              executable: process.execPath,
              args: ["-e", "process.exit(0)"],
              networkMode: "none",
            },
          ],
          surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
          testGlobs: DEFAULT_TEST_FILE_GLOBS,
        });
      }

      const { mcpSockPath, udsMcpServer } = requireMcp(server);
      const coordToken = udsMcpServer.issueCapabilityToken({
        threadId: "coord-xpre",
        projectId: "proj-xpre",
        role: "coordinator",
      }).token;
      const submitRes = await callUdsMcpTool(mcpSockPath, coordToken, "submit_plan", {
        title: "Atomic cross-repo",
        goal: "Verify preflight across repos",
        planVersion: 2,
        nodesJson: JSON.stringify([
          {
            nodeId: "api-impl",
            stage: "implement",
            repoId: "repo-api",
            title: "API",
            prompt: "EDIT_FILE:api.js=export const v = 2;",
          },
          {
            nodeId: "web-impl",
            stage: "implement",
            repoId: webRepoId,
            title: "Web",
            prompt: "EDIT_FILE:web.js=export const v = 2;",
          },
        ]),
      });
      expect(submitRes.isError).toBe(false);
      const planId = submitRes.payload.planId as string;
      await client.sendCommand("cmd-app-xpre", {
        type: "ResolveDecision",
        projectId: "proj-xpre",
        decisionId: submitRes.payload.decisionId as string,
        optionId: "approve",
      });

      const crossAdopt = await waitFor(
        () =>
          server.mainDb
            .listDecisions({ projectId: "proj-xpre", kind: "adopt", status: "pending" })
            .find((d) => d.reason === "cross_repo_plan_verified" && d.sourceRefId === planId) ??
          null,
        15_000,
        "cross-repo adopt decision",
      );

      // Make Repo B base worktree dirty AFTER verification -> preflight MUST fail BEFORE mutating Repo A
      writeFileSync(join(webRepo.repoPath, "dirty.txt"), "uncommitted", "utf8");
      const apiBaseBefore = runGit(apiRepo.repoPath, ["rev-parse", "refs/heads/main"]);
      const mergeErr = await client.sendCommand("cmd-merge-fail-xpre", {
        type: "ResolveDecision",
        projectId: "proj-xpre",
        decisionId: crossAdopt.id,
        optionId: "merge",
      });
      expect(mergeErr.t).toBe("command.error");
      expect(runGit(apiRepo.repoPath, ["rev-parse", "refs/heads/main"])).toBe(apiBaseBefore);

      // 4. Partial cross-repo failure after Repo A adopts -> durable partial receipt + retry succeeds
      unlinkSync(join(webRepo.repoPath, "dirty.txt"));
      const origAdoptWorktree = server.gitWorktree.adoptWorktreeBranch.bind(server.gitWorktree);
      let failWebOnce = true;
      server.gitWorktree.adoptWorktreeBranch = async (opts) => {
        if (failWebOnce && opts.repoId === webRepoId) {
          failWebOnce = false;
          throw new Error("Simulated Repo B hook failure after Repo A merge");
        }
        return origAdoptWorktree(opts);
      };
      const partialFailErr = await client.sendCommand("cmd-merge-partial-1", {
        type: "ResolveDecision",
        projectId: "proj-xpre",
        decisionId: crossAdopt.id,
        optionId: "merge",
      });
      expect(partialFailErr.t).toBe("command.error");
      const apiCommitAfterPartial = runGit(apiRepo.repoPath, ["rev-parse", "refs/heads/main"]);
      expect(apiCommitAfterPartial).not.toBe(apiBaseBefore);
      const pendingAfterPartial = server.mainDb.getDecision(crossAdopt.id);
      expect(pendingAfterPartial?.status).toBe("pending");
      expect(pendingAfterPartial?.evidence?.adoptedCommitsByRepoId?.["repo-api"]).toBe(
        apiCommitAfterPartial,
      );
      expect(pendingAfterPartial?.evidence?.summary).toContain("Already adopted:");

      // Retry with a brand-new commandId -> skips re-merging Repo A via decision:repo receipt & merges Repo B
      server.gitWorktree.adoptWorktreeBranch = origAdoptWorktree;
      const retryAck = await client.sendCommand("cmd-merge-partial-2", {
        type: "ResolveDecision",
        projectId: "proj-xpre",
        decisionId: crossAdopt.id,
        optionId: "merge",
      });
      expect(retryAck.t).toBe("command.ack");
      expect(runGit(apiRepo.repoPath, ["rev-parse", "refs/heads/main"])).toBe(
        apiCommitAfterPartial,
      );
      expect(readFileSync(join(webRepo.repoPath, "web.js"), "utf8")).toContain(
        "export const v = 2;",
      );
      expect(server.mainDb.getDecision(crossAdopt.id)?.status).toBe("resolved");

      // 5. Permission policy confines extraAllowedCommands strictly to toolKind === "execute"
      for (const nonExecuteKind of ["fetch", "other", "edit"] as const) {
        expect(
          evaluatePermissionPolicy({
            role: "worker",
            toolName: "custom_tool",
            toolKind: nonExecuteKind,
            rawInput: { argv: ["node", "app.js"] },
            trustLevel: "trusted",
            worktreePath: wtDir,
            extraAllowedCommands: [{ executable: "node", argsPrefix: [] }],
          }),
        ).toBe("escalate");
      }
    } finally {
      stopAutoApprove();
      await client.close();
    }
  }, 30_000);

  it("supports contract-only repo merge, mixed IntegrationTrain + single-thread linked PRs, and liveManifestSha256ByThread snapshots", async () => {
    // Part A: Non-Git liveManifestSha256ByThread snapshot & LiveWorkspaceManifestUpdated
    const wsDataDir = makeShortTempDir("ap78-livews-");
    const wsVerifyRoot = makeShortTempDir("ap78-vlivews-");
    const acpScript = writePhase78MockAcpScript(wsDataDir);
    const serverWs = await startAnyProjectsServer({
      dataDir: wsDataDir,
      verifyRoot: wsVerifyRoot,
      port: 0,
      e2eeLanPort: 0,
      e2eeTunnelPort: 0,
      engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
    });
    activeServers.push(serverWs);

    const wsClient = await WsClient.connect(serverWs.wsUrl);
    const stopWsApprove = attachUnsandboxedAutoApprover(serverWs, wsClient, "proj-livews");
    try {
      await wsClient.sendCommand("cmd-proj-livews", {
        type: "CreateProject",
        projectId: "proj-livews",
        primaryThreadId: "coord-livews",
        name: "Live Manifest Project",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      await wsClient.sendCommand("cmd-th-livews", {
        type: "CreateThread",
        projectId: "proj-livews",
        repoId: null,
        threadId: "th-nongit-live",
        title: "Non-Git Live Manifest",
        role: "worker",
        preferredEngine: "codex",
      });
      const prompt1Ack = await wsClient.sendCommand("cmd-edit-ng-1", {
        type: "SendPrompt",
        projectId: "proj-livews",
        threadId: "th-nongit-live",
        userMessageId: "um-nongit-1",
        text: "EDIT_FILE:hello.txt=v1",
      });
      expect(prompt1Ack.t).toBe("command.ack");
      await waitFor(
        () => {
          const done = Object.values(serverWs.commandQueue.getState().turns).find(
            (t) => t.threadId === "th-nongit-live" && t.status === "completed",
          );
          return done ?? null;
        },
        15_000,
        "non-git turn 1 completed",
      );

      const wsVerifAck = await wsClient.sendCommand("cmd-ws-verif-1", {
        type: "RunWorkspaceVerification",
        projectId: "proj-livews",
        threadId: "th-nongit-live",
        runId: "ws-run-live-1",
        commands: [
          {
            id: "check-txt",
            label: "Check txt",
            executable: process.execPath,
            args: [
              "-e",
              "const fs=require('node:fs'); if(!fs.existsSync('hello.txt')) process.exit(1);",
            ],
            networkMode: "none",
          },
        ],
      });
      expect(wsVerifAck.t).toBe("command.ack");
      const wsRun = await waitFor(
        () => {
          const runs = serverWs.mainDb.listWorkspaceVerificationRuns("proj-livews");
          const r = runs.find((x) => x.threadId === "th-nongit-live");
          if (r && r.status !== "queued" && r.status !== "running" && r.status !== "passed") {
            throw new Error(
              `Unexpected wsRun=${JSON.stringify(r)} decs=${JSON.stringify(serverWs.mainDb.listDecisions({ projectId: "proj-livews" }))}`,
            );
          }
          return r && r.status === "passed" ? r : null;
        },
        3_000,
        "ws-run-live-1 passed",
      ).catch((err) => {
        throw new Error(
          `${String(err)} | runs=${JSON.stringify(serverWs.mainDb.listWorkspaceVerificationRuns("proj-livews"))} | stateRuns=${JSON.stringify(serverWs.commandQueue.getState().workspaceVerificationRuns)}`,
        );
      });

      // Fresh client subscribes and receives liveManifestSha256ByThread matching wsRun.manifestSha256
      const readerClient = await WsClient.connect(serverWs.wsUrl);
      try {
        readerClient.send({ t: "subscribe", projectId: "proj-livews" });
        const snap = await readerClient.waitForFrame(
          (f): f is Extract<ServerFrame, { t: "snapshot" }> => f.t === "snapshot",
        );
        expect(snap.state.liveManifestSha256ByThread?.["th-nongit-live"]).toBe(
          wsRun.manifestSha256,
        );

        // Editing Non-Git workspace via another turn broadcasts LiveWorkspaceManifestUpdated with new hash
        await wsClient.sendCommand("cmd-edit-ng-2", {
          type: "SendPrompt",
          projectId: "proj-livews",
          threadId: "th-nongit-live",
          userMessageId: "um-nongit-2",
          text: "EDIT_FILE:hello.txt=v2-modified",
        });
        const liveEv = await readerClient.waitForFrame(
          (f): f is Extract<ServerFrame, { t: "system" }> =>
            f.t === "system" &&
            f.event.type === "LiveWorkspaceManifestUpdated" &&
            f.event.threadId === "th-nongit-live" &&
            f.event.manifestSha256 !== wsRun.manifestSha256,
        );
        expect(liveEv.event.type).toBe("LiveWorkspaceManifestUpdated");
      } finally {
        await readerClient.close();
      }
    } finally {
      stopWsApprove();
      await wsClient.close();
    }

    // Part B: Contract-only repo in cross-repo plan merges cleanly & mixed train+thread creates linked PRs
    const dataDir = makeShortTempDir("ap78-mix-");
    const verifyRoot = makeShortTempDir("ap78-vmix-");
    const apiRepo = createRepoWithBareRemote("ap78-mapi-", { "api.js": "export const a = 1;\n" });
    const webRepo = createRepoWithBareRemote("ap78-mweb-", { "web.js": "export const w = 1;\n" });
    const mixAcpScript = writePhase78MockAcpScript(dataDir);
    let prCounter = 300;
    const prRunner: CommandRunner = async (
      file,
      args,
      options: CommandRunnerOptions,
    ): Promise<CommandRunnerResult> => {
      if (file === "gh") {
        if (args[0] === "pr" && args[1] === "list") {
          return { stdout: "[]", stderr: "", exitCode: 0 };
        }
        if (args[0] === "pr" && args[1] === "create") {
          const slug = options.cwd.includes("mapi") ? "org/api" : "org/web";
          return {
            stdout: `https://github.com/${slug}/pull/${++prCounter}\n`,
            stderr: "",
            exitCode: 0,
          };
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
      engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [mixAcpScript] }),
    });
    activeServers.push(server);

    const client = await WsClient.connect(server.wsUrl);
    const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-mix");
    try {
      await client.sendCommand("cmd-proj-mix", {
        type: "CreateProject",
        projectId: "proj-mix",
        repoId: "repo-api",
        primaryThreadId: "coord-mix",
        name: "Mixed + Contract Only",
        rootPath: apiRepo.repoPath,
        additionalRootPaths: [webRepo.repoPath],
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      const webRepoId = Object.values(server.commandQueue.getState().repositories).find(
        (r) => r.projectId === "proj-mix" && r.id !== "repo-api",
      )?.id;
      if (!webRepoId) throw new Error("Missing webRepoId");
      for (const rid of ["repo-api", webRepoId]) {
        await client.sendCommand(`cmd-mspec-${rid}`, {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-mix",
          repoId: rid,
          commands: [
            {
              id: "ok",
              label: "OK",
              executable: process.execPath,
              args: ["-e", "process.exit(0)"],
              stages: ["contract", "implement"],
              networkMode: "none",
            },
          ],
          surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
          testGlobs: DEFAULT_TEST_FILE_GLOBS,
        });
      }

      const { mcpSockPath, udsMcpServer } = requireMcp(server);
      const coordToken = udsMcpServer.issueCapabilityToken({
        threadId: "coord-mix",
        projectId: "proj-mix",
        role: "coordinator",
      }).token;

      // B1. Contract-only repo-api + implement webRepoId -> local merge works without error
      const subContractOnly = await callUdsMcpTool(mcpSockPath, coordToken, "submit_plan", {
        newWorkRequestTitle: "Contract",
        title: "Contract-only API -> Web",
        goal: "Merge web while excluding contract-only api",
        planVersion: 2,
        nodesJson: JSON.stringify([
          {
            nodeId: "c-api",
            stage: "contract",
            repoId: "repo-api",
            title: "API Contract",
            prompt: "EDIT_FILE:contract.md=v1",
          },
          {
            nodeId: "i-web",
            stage: "implement",
            repoId: webRepoId,
            dependsOn: ["c-api"],
            title: "Web Impl",
            prompt: "EDIT_FILE:web.js=export const w = 2;",
          },
        ]),
      });
      expect(subContractOnly.isError).toBe(false);
      await client.sendCommand("cmd-app-c-only", {
        type: "ResolveDecision",
        projectId: "proj-mix",
        decisionId: subContractOnly.payload.decisionId as string,
        optionId: "approve",
      });
      const decCOnly = await waitFor(
        () =>
          server.mainDb
            .listDecisions({ projectId: "proj-mix", kind: "adopt", status: "pending" })
            .find(
              (d) =>
                d.reason === "cross_repo_plan_verified" &&
                d.sourceRefId === subContractOnly.payload.planId,
            ) ?? null,
        15_000,
        "contract-only cross-repo adopt decision",
      );
      const mergeCOnly = await client.sendCommand("cmd-merge-c-only", {
        type: "ResolveDecision",
        projectId: "proj-mix",
        decisionId: decCOnly.id,
        optionId: "merge",
      });
      expect(mergeCOnly.t).toBe("command.ack");
      expect(readFileSync(join(webRepo.repoPath, "web.js"), "utf8")).toContain(
        "export const w = 2;",
      );
      runGit(webRepo.repoPath, ["push", "origin", "main"]);

      // B2. Mixed IntegrationTrain (repo-api 2 impls + fan-in audit) + single-thread implement (webRepoId) -> linked PRs
      const subMixed = await callUdsMcpTool(mcpSockPath, coordToken, "submit_plan", {
        newWorkRequestTitle: "Mixed",
        title: "Mixed train + thread PRs",
        goal: "Create linked PRs across train and single-thread repos",
        planVersion: 2,
        nodesJson: JSON.stringify([
          {
            nodeId: "api-1",
            stage: "implement",
            repoId: "repo-api",
            title: "API 1",
            prompt: "EDIT_FILE:api1.js=export const a1 = 1;",
          },
          {
            nodeId: "api-2",
            stage: "implement",
            repoId: "repo-api",
            title: "API 2",
            prompt: "EDIT_FILE:api2.js=export const a2 = 2;",
          },
          {
            nodeId: "api-audit",
            stage: "audit",
            repoId: "repo-api",
            dependsOn: ["api-1", "api-2"],
            title: "API Audit",
            prompt: "AUTO_SUBMIT_AUDIT",
          },
          {
            nodeId: "web-1",
            stage: "implement",
            repoId: webRepoId,
            title: "Web 1",
            prompt: "EDIT_FILE:web2.js=export const w2 = 2;",
          },
        ]),
      });
      expect(subMixed.isError).toBe(false);
      const mixedPlanId = subMixed.payload.planId as string;
      await client.sendCommand("cmd-app-mixed", {
        type: "ResolveDecision",
        projectId: "proj-mix",
        decisionId: subMixed.payload.decisionId as string,
        optionId: "approve",
      });
      const mixedTrain = await waitFor(
        () =>
          server.mainDb
            .listIntegrationTrains("proj-mix")
            .find((t) => t.planId === mixedPlanId && t.status === "passed") ?? null,
        20_000,
        "mixed IntegrationTrain passed",
      );
      const mixedAuditNode = await waitFor(
        () => {
          const nodes = server.commandQueue.getState().executionPlanNodes[mixedPlanId] ?? [];
          const n = nodes.find((node) => node.nodeId === "api-audit");
          return n?.assignedThreadId ? n : null;
        },
        10_000,
        "mixed api-audit thread assigned",
      );
      const mixedAuditThreadId = mixedAuditNode.assignedThreadId;
      if (!mixedAuditThreadId) throw new Error("Expected mixedAuditThreadId");
      await waitFor(
        () => {
          const th = server.commandQueue.getState().threads[mixedAuditThreadId];
          return th && th.status !== "running" && th.status !== "queued";
        },
        10_000,
        "mixed api-audit turn settled",
      );
      const mixedAuditToken = udsMcpServer.issueCapabilityToken({
        threadId: mixedAuditThreadId,
        projectId: "proj-mix",
        role: "worker",
      }).token;
      const mixedFirstMember = mixedTrain.members[0]?.threadId;
      const mixedCombinedHash = mixedTrain.combinedTreeHash;
      if (!mixedFirstMember || !mixedCombinedHash) {
        throw new Error("Expected mixedTrain member & combinedTreeHash");
      }
      const mixedRev = await callUdsMcpTool(mcpSockPath, mixedAuditToken, "submit_review", {
        targetThreadId: mixedFirstMember,
        targetTreeHash: mixedCombinedHash,
        verdict: "approve",
        summary: "Mixed train audit approved",
      });
      expect(mixedRev.isError).toBe(false);
      const mixedAdopt = await waitFor(
        () =>
          server.mainDb
            .listDecisions({ projectId: "proj-mix", kind: "adopt", status: "pending" })
            .find(
              (d) => d.reason === "cross_repo_plan_verified" && d.sourceRefId === mixedPlanId,
            ) ?? null,
        20_000,
        "mixed cross-repo adopt decision",
      );
      const mixedPrRes = await client.sendCommand("cmd-mixed-prs", {
        type: "ResolveDecision",
        projectId: "proj-mix",
        decisionId: mixedAdopt.id,
        optionId: "create_linked_prs",
      });
      expect(mixedPrRes.t).toBe("command.ack");
      const mixedPlan = server.mainDb.getExecutionPlan(mixedPlanId);
      expect(Object.keys(mixedPlan?.linkedPrUrlsByRepoId ?? {}).sort()).toEqual(
        ["repo-api", webRepoId].sort(),
      );
    } finally {
      stopAutoApprove();
      await client.close();
    }
  }, 45_000);

  it("recovers cross-repo partial adoption across superseded Decision re-issues and handles Non-Git manifest/prep failures safely", async () => {
    const dataDir = makeShortTempDir("ap78-r4-");
    const verifyRoot = makeShortTempDir("ap78-vr4-");
    const apiRepo = createRepoWithBareRemote("r4api-", { "api.js": "export const v = 1;\n" });
    const webRepo = createRepoWithBareRemote("r4web-", { "web.js": "export const v = 1;\n" });
    const acpScript = writePhase78MockAcpScript(dataDir);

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
    const stopAutoApprove = attachUnsandboxedAutoApprover(server, client, "proj-r4-x");
    const stopAutoApproveNg = attachUnsandboxedAutoApprover(server, client, "proj-ng-r4");
    try {
      await client.sendCommand("cmd-proj-r4", {
        type: "CreateProject",
        projectId: "proj-r4-x",
        repoId: "repo-api",
        primaryThreadId: "coord-r4",
        name: "Round 4 Recovery",
        rootPath: apiRepo.repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      await client.sendCommand("cmd-attach-web-r4", {
        type: "AttachRepository",
        projectId: "proj-r4-x",
        name: "Web",
        rootPath: webRepo.repoPath,
        defaultBaseBranch: "main",
      });
      const webRepoRecord = Object.values(server.commandQueue.getState().repositories).find(
        (r) => r.projectId === "proj-r4-x" && r.id !== "repo-api",
      );
      if (!webRepoRecord) throw new Error("Expected webRepoRecord");
      const webRepoId = webRepoRecord.id;
      for (const rid of ["repo-api", webRepoId]) {
        await client.sendCommand(`cmd-spec-r4-${rid}`, {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-r4-x",
          repoId: rid,
          commands: [
            {
              id: "ok",
              label: "OK",
              executable: process.execPath,
              args: ["-e", "process.exit(0)"],
              networkMode: "none",
            },
          ],
          surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
          testGlobs: DEFAULT_TEST_FILE_GLOBS,
        });
      }

      const { mcpSockPath, udsMcpServer } = requireMcp(server);
      const coordToken = udsMcpServer.issueCapabilityToken({
        threadId: "coord-r4",
        projectId: "proj-r4-x",
        role: "coordinator",
      }).token;
      const submitRes = await callUdsMcpTool(mcpSockPath, coordToken, "submit_plan", {
        title: "Cross-repo D1 -> D2 recovery",
        goal: "Recover after Repo A adopts and Repo B is re-verified",
        planVersion: 2,
        nodesJson: JSON.stringify([
          {
            nodeId: "api-impl",
            stage: "implement",
            repoId: "repo-api",
            title: "API",
            prompt: "EDIT_FILE:api.js=export const v = 2;",
          },
          {
            nodeId: "web-impl",
            stage: "implement",
            repoId: webRepoId,
            title: "Web",
            prompt: "EDIT_FILE:web.js=export const v = 2;",
          },
        ]),
      });
      expect(submitRes.isError).toBe(false);
      const planId = submitRes.payload.planId as string;
      await client.sendCommand("cmd-app-r4", {
        type: "ResolveDecision",
        projectId: "proj-r4-x",
        decisionId: submitRes.payload.decisionId as string,
        optionId: "approve",
      });

      const d1 = await waitFor(
        () =>
          server.mainDb
            .listDecisions({ projectId: "proj-r4-x", kind: "adopt", status: "pending" })
            .find((d) => d.reason === "cross_repo_plan_verified" && d.sourceRefId === planId) ??
          null,
        20_000,
        "cross-repo adopt D1",
      );

      // Fail Repo B after Repo A adopts cleanly
      const origAdoptWorktree = server.gitWorktree.adoptWorktreeBranch.bind(server.gitWorktree);
      let failWebOnce = true;
      server.gitWorktree.adoptWorktreeBranch = async (opts) => {
        if (failWebOnce && opts.repoId === webRepoId) {
          failWebOnce = false;
          throw new Error("Simulated Repo B failure after Repo A adoption");
        }
        return origAdoptWorktree(opts);
      };
      const apiBaseBefore = runGit(apiRepo.repoPath, ["rev-parse", "refs/heads/main"]);
      const d1Fail = await client.sendCommand("cmd-d1-partial", {
        type: "ResolveDecision",
        projectId: "proj-r4-x",
        decisionId: d1.id,
        optionId: "merge",
      });
      expect(d1Fail.t).toBe("command.error");
      server.gitWorktree.adoptWorktreeBranch = origAdoptWorktree;
      const apiBaseAfterD1 = runGit(apiRepo.repoPath, ["rev-parse", "refs/heads/main"]);
      expect(apiBaseAfterD1).not.toBe(apiBaseBefore);

      // Advance Repo B's base branch & trigger ObserveRepositoryBase -> re-verifies Repo B -> supersedes D1 with D2!
      writeFileSync(join(webRepo.repoPath, "extra.txt"), "upstream\n");
      runGit(webRepo.repoPath, ["add", "extra.txt"]);
      runGit(webRepo.repoPath, ["commit", "-m", "web base advance"]);
      const webMovedSha = runGit(webRepo.repoPath, ["rev-parse", "refs/heads/main"]);
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "ObserveRepositoryBase",
          projectId: "proj-r4-x",
          repoId: webRepoId,
          baseBranch: "main",
          baseRef: "refs/heads/main",
          currentBaseSha: webMovedSha,
        },
      });
      if (sandboxBackend === "unsandboxed") {
        // Unsandboxed runs do not auto-reverify on base advance; user explicitly triggers re-verification.
        const webNode = (server.commandQueue.getState().executionPlanNodes[planId] ?? []).find(
          (n) => n.nodeId === "web-impl",
        );
        if (!webNode?.assignedThreadId) throw new Error("Expected web-impl assignedThreadId");
        await client.sendCommand("cmd-reverify-web-r4", {
          type: "RunVerification",
          projectId: "proj-r4-x",
          repoId: webRepoId,
          threadId: webNode.assignedThreadId,
        });
      }

      const d2 = await waitFor(
        () =>
          server.mainDb
            .listDecisions({ projectId: "proj-r4-x", kind: "adopt", status: "pending" })
            .find(
              (d) =>
                d.reason === "cross_repo_plan_verified" &&
                d.sourceRefId === planId &&
                d.id !== d1.id,
            ) ?? null,
        20_000,
        "superseded cross-repo adopt D2",
      );
      expect(server.mainDb.getDecision(d1.id)?.status).toBe("superseded");
      expect(d2.evidence?.adoptedCommitsByRepoId?.["repo-api"]).toBe(apiBaseAfterD1);

      // Merging D2 succeeds cleanly without STALE_BASE on already-adopted Repo A and merges Repo B!
      const d2Merge = await client.sendCommand("cmd-d2-merge", {
        type: "ResolveDecision",
        projectId: "proj-r4-x",
        decisionId: d2.id,
        optionId: "merge",
      });
      expect(d2Merge.t).toBe("command.ack");
      expect(runGit(apiRepo.repoPath, ["rev-parse", "refs/heads/main"])).toBe(apiBaseAfterD1);
      expect(readFileSync(join(webRepo.repoPath, "web.js"), "utf8")).toContain(
        "export const v = 2;",
      );
      expect(server.mainDb.getDecision(d2.id)?.status).toBe("resolved");

      // Part B: Non-Git manifest refresh failure clears liveManifestSha256ByThread to "" & symlink workspace prep errors gracefully
      await client.sendCommand("cmd-proj-ng-r4", {
        type: "CreateProject",
        projectId: "proj-ng-r4",
        repoId: null,
        primaryThreadId: "coord-ng-r4",
        name: "NonGit Errors",
        rootPath: null,
        defaultBaseBranch: null,
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      await client.sendCommand("cmd-th-ng-r4", {
        type: "CreateThread",
        projectId: "proj-ng-r4",
        threadId: "th-ng-r4",
        role: "worker",
        title: "NonGit Error Worker",
        repoId: null,
        preferredEngine: "codex",
      });
      const ngThread = server.commandQueue.getState().threads["th-ng-r4"];
      if (!ngThread) throw new Error("Expected ngThread");
      const ngDir = await ensureWorkspace(dataDir, ngThread);
      writeFileSync(join(ngDir, "app.txt"), "hello\n");

      await client.sendCommand("cmd-ws-ok-r4", {
        type: "RunWorkspaceVerification",
        projectId: "proj-ng-r4",
        threadId: "th-ng-r4",
        commands: [
          {
            id: "ws-ok",
            label: "WS OK",
            executable: process.execPath,
            args: ["-e", "process.exit(0)"],
            networkMode: "none",
          },
        ],
      });
      await waitFor(
        () =>
          server.mainDb
            .listWorkspaceVerificationRuns({ threadId: "th-ng-r4" })
            .find((r) => r.status === "passed") ?? null,
        15_000,
        "initial NG run passed",
      );
      expect(server.sessionManager.getLiveManifestSha256ByThread()["th-ng-r4"]).toBeTruthy();

      // Introduce an unreadable file in workspaceDir:
      // 1. refreshLiveWorkspaceManifest throws -> clears cached hash to "" and broadcasts LiveWorkspaceManifestUpdated("")
      // 2. RunWorkspaceVerification catches ensureWorkspace/prep error inside try -> records status: "error" without crashing daemon!
      const appFile = join(ngDir, "app.txt");
      chmodSync(appFile, 0o000);
      try {
        await server.sessionManager.refreshNonGitManifestsForProject("proj-ng-r4");
      } finally {
        chmodSync(appFile, 0o644);
      }
      expect(server.sessionManager.getLiveManifestSha256ByThread()["th-ng-r4"]).toBe("");

      // Remove workspace dir and create symlink at workspace path itself so ensureWorkspace throws inside executeWorkspaceVerificationRun
      const outsideFile = join(dataDir, "outside-secret.txt");
      writeFileSync(outsideFile, "secret");
      rmSync(ngDir, { recursive: true, force: true });
      symlinkSync(outsideFile, ngDir);
      await client.sendCommand("cmd-ws-err-r4", {
        type: "RunWorkspaceVerification",
        projectId: "proj-ng-r4",
        threadId: "th-ng-r4",
        commands: [
          {
            id: "ws-err",
            label: "WS Err",
            executable: process.execPath,
            args: ["-e", "process.exit(0)"],
            networkMode: "none",
          },
        ],
      });
      const errRun = await waitFor(
        () =>
          server.mainDb
            .listWorkspaceVerificationRuns({ threadId: "th-ng-r4" })
            .find((r) => r.status === "error") ?? null,
        15_000,
        "symlink prep error run recorded cleanly",
      );
      expect(errRun.status).toBe("error");
    } finally {
      stopAutoApproveNg();
      stopAutoApprove();
      await client.close();
    }
  }, 45_000);
});
