import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import {
  COORDINATOR_TOOL_NAMES,
  getToolsForRole,
  resolveMcpBridgeLaunchSpec,
  WORKER_TOOL_NAMES,
} from "@anyprojects/mcp-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventSink } from "../src/db/index.js";
import { GitWorktreeService, resolveLocalFolderRoot } from "../src/git/worktree.js";
import { resolveReviewTarget } from "../src/runtime/review-target.js";
import { isSecretRepositoryPath } from "../src/security/secret-paths.js";
import { type AnyProjectsServerHandle, startAnyProjectsServer } from "../src/server.js";

const tempDirs: string[] = [];
const activeServers: AnyProjectsServerHandle[] = [];
const activeBridges: McpStdioClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempGitRepo(baseDir: string): string {
  const repoPath = join(baseDir, "repo");
  execFileSync("git", ["init", "-b", "main", repoPath]);
  execFileSync("git", ["-C", repoPath, "config", "user.name", "MCP E2E"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "mcp@anyprojects.local"]);
  writeFileSync(join(repoPath, "README.md"), "initial readme\n", "utf8");
  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "initial commit"]);
  return repoPath;
}

function writeSilentMockAcp(dir: string): string {
  const scriptPath = join(dir, "mock-silent-acp.mjs");
  const script = `
import { existsSync,readFileSync,writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let activePromptId = null;
let touchTarget;
let reviewSession;
let hasBridge = false;
const approvals = [];

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method && (msg.id === 904 || msg.id === 905)) {
    if (msg.error) {
      writeFileSync("error-" + msg.id + ".txt", String(msg.error.code));
      return;
    }
    const result = msg.result.outcome;
    if (touchTarget && result.optionId === "allow_once") {
      writeFileSync(touchTarget, "Chat");
      touchTarget = undefined;
    }
    writeFileSync("outcome-" + msg.id + ".txt", result.optionId ?? result.outcome);
    return;
  }
  if (!msg.method && reviewSession && [901,902,903].includes(msg.id)) {
    approvals[msg.id - 901] = msg.result?.outcome?.optionId;
    if (approvals[0] && approvals[1] && approvals[2]) {
      send({jsonrpc:"2.0",method:"session/update",params:{sessionId:reviewSession,
        update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:approvals.join(",")}}}});
      send({jsonrpc:"2.0",id:activePromptId,result:{stopReason:"end_turn"}});
      activePromptId = null;
    }
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-silent", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    hasBridge = msg.params.mcpServers?.length === 1 && msg.params.mcpServers[0].name === "anyprojects";
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "silent-" + process.pid } });
    return;
  }
  if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt ?? []).map((b) => b.text ?? "").join("");
    if (text.includes("REQUEST_FOLDER_WRITE")) {
      activePromptId = msg.id;
      writeFileSync("ready.txt", "ready");
      if (text.includes("FINISH_AFTER_WRITE")) {
        const finish = setInterval(() => {
          if (!existsSync("finish.txt")) return;
          clearInterval(finish);
          send({jsonrpc:"2.0",id:msg.id,result:{stopReason:"end_turn"}});
          activePromptId = null;
        }, 20);
      }
      let id = 904;
      const interval = setInterval(() => {
        const path = "request-" + id + ".txt";
        if (!existsSync(path)) return;
        const {kind, rawInput, cancelPrevious} = JSON.parse(readFileSync(path, "utf8"));
        if (text.includes("FINISH_AFTER_WRITE")) {
          touchTarget = rawInput.command.match(/^touch "([^"]+)"$/)?.[1];
        }
        if (cancelPrevious) {
          send({jsonrpc:"2.0",method:"$/cancel_request",params:{requestId:904}});
        }
        send({jsonrpc:"2.0",id:cancelPrevious ? 904 : id,method:"session/request_permission",params:{
          sessionId:msg.params.sessionId,
          toolCall:{toolCallId:"folder-" + id,title:kind,kind,rawInput},
          options:[{optionId:"allow_once",name:"Allow",kind:"allow_once"},
                   {optionId:"reject_once",name:"Reject",kind:"reject_once"}],
        }});
        if (++id > 905 || !text.includes("TWO_REQUESTS")) clearInterval(interval);
      }, 20);
      return;
    }
    if (text.includes("FIRST_FOLDER_WRITE")) {
      writeFileSync("first.txt",process.cwd());
      const interval=setInterval(()=>{
        if(!existsSync("release.txt"))return;
        clearInterval(interval);
        send({jsonrpc:"2.0",id:msg.id,result:{stopReason:"end_turn"}});
      },20);
      return;
    }
    if (text.includes("SECOND_FOLDER_WRITE")) writeFileSync("second.txt",process.cwd());
    if (text.includes("MAKE_REVIEW_CHANGE")) writeFileSync("review-change.txt", "checkpoint content");
    const review = text.match(/READ_REVIEW_FILES (\\[.*?\\])/);
    const chat = text.includes("CHECK_CHAT_PATHS");
    if (review) {
      activePromptId = msg.id;
      reviewSession = msg.params.sessionId;
      JSON.parse(review[1]).forEach((file_path, i) => {
        const edit = chat && i !== 1;
        send({jsonrpc:"2.0",id:901+i,method:"session/request_permission",params:{
          sessionId:reviewSession,
          toolCall:{toolCallId:"file-"+i,title:edit?"Edit":"Read",kind:edit?"edit":"read",rawInput:{file_path}},
          options:[{optionId:"allow_once",name:"Allow",kind:"allow_once"},
                   {optionId:"reject_once",name:"Reject",kind:"reject_once"}],
        }});
      });
      return;
    }
    if (text.includes("HTML_CHAT_BRIDGE") && hasBridge) {
      for (const status of ["in_progress", "completed"]) {
        send({jsonrpc:"2.0",method:"session/update",params:{sessionId:msg.params.sessionId,
          update:{sessionUpdate:status === "completed" ? "tool_call_update" : "tool_call",
            toolCallId:"html-test",name:"mcp__anyprojects__present_html",kind:"other",
            title:"present_html",status,rawInput:{title:"Chart",html:"<p>private source</p>"}}}});
      }
    }
    if (text.includes("STAY_RUNNING")) {
      activePromptId = msg.id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Running..." } },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.includes("SHOW_FOLDER_CWD") ? process.cwd() : "Done" } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: number | string | null;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

class McpStdioClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<
    number,
    { resolve: (res: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();
  private nextId = 1;

  private constructor(child: ChildProcess) {
    this.child = child;
    if (!child.stdout) {
      throw new Error("Expected piped stdout on bridge child process");
    }
    const rl = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    rl.on("line", (line) => {
      if (!line.trim()) {
        return;
      }
      const parsed = JSON.parse(line) as JsonRpcResponse;
      if (typeof parsed.id === "number") {
        const entry = this.pending.get(parsed.id);
        if (entry) {
          this.pending.delete(parsed.id);
          entry.resolve(parsed);
        }
      }
    });
  }

  static spawn(controlSockPath: string, capabilityToken: string): McpStdioClient {
    const spec = resolveMcpBridgeLaunchSpec({ controlSockPath, capabilityToken });
    const child = spawn(spec.command, [...spec.args], {
      cwd: tmpdir(),
      env: { ...process.env, ...spec.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new McpStdioClient(child);
    activeBridges.push(client);
    return client;
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP bridge request ${method} timed out`));
      }, 2_000);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      if (!this.child.stdin) {
        reject(new Error("Expected piped stdin on bridge child process"));
        return;
      }
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`,
      );
    });
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{
    readonly raw: JsonRpcResponse;
    readonly isError: boolean;
    readonly payload: Record<string, unknown>;
    readonly elapsedMs: number;
  }> {
    const startedAt = Date.now();
    const raw = await this.request("tools/call", { name, arguments: args });
    const elapsedMs = Date.now() - startedAt;
    if (raw.error) {
      return { raw, isError: true, payload: { rpcError: raw.error }, elapsedMs };
    }
    const result = raw.result ?? {};
    const structured = (result["structuredContent"] ?? {}) as Record<string, unknown>;
    return {
      raw,
      isError: result["isError"] === true,
      payload: structured,
      elapsedMs,
    };
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.killed) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.child.once("close", () => resolve());
      this.child.stdin?.end();
    });
  }
}

afterEach(async () => {
  while (activeBridges.length > 0) {
    const bridge = activeBridges.pop();
    if (bridge) {
      await bridge.close().catch(() => undefined);
    }
  }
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

describe("Phase 3 Built-in UDS (0600) MCP Server & bridge-cli E2E", () => {
  async function setupProject(enableWorkerFinishNudge = false) {
    const dir = makeTempDir("anyprojects-p3-mcp-e2e-");
    const repoPath = createTempGitRepo(dir);
    const dataDir = join(dir, "data");
    const mockScript = writeSilentMockAcp(dir);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      inboxDebounceMs: 60_000, // keep inbox pending so we can assert _pendingNotifications piggybacking!
      enableWorkerFinishNudge,
      engineSpecs: {
        claude: { engine: "claude", command: process.execPath, args: [mockScript] },
        codex: { engine: "codex", command: process.execPath, args: [mockScript] },
        antigravity: { engine: "antigravity", command: process.execPath, args: [mockScript] },
        grok: { engine: "grok", command: process.execPath, args: [mockScript] },
      },
    });
    activeServers.push(server);

    // 1. Verify mcp.sock and control.sock are separate and both have strict chmod 0600
    const sockPath = server.mcpSockPath;
    const controlSockPath = server.controlSockPath;
    const udsMcpServer = server.udsMcpServer;
    expect(sockPath).not.toBeNull();
    expect(controlSockPath).not.toBeNull();
    expect(sockPath).not.toBe(controlSockPath);
    expect(udsMcpServer).not.toBeNull();
    if (!sockPath || !controlSockPath || !udsMcpServer) {
      throw new Error("Expected mcpSockPath, controlSockPath, and udsMcpServer");
    }
    const mode = statSync(sockPath).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(statSync(controlSockPath).mode & 0o777).toBe(0o600);

    // Create Project + initial goal document
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "CreateProject",
        projectId: "proj-mcp",
        repoId: "repo-mcp",
        primaryThreadId: "th-coord",
        name: "MCP E2E Project",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
    });

    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "UpdateGoalDocument",
        projectId: "proj-mcp",
        sections: [{ sectionId: "g1", heading: "Goal", body: "Ship Phase 3 MCP cleanly" }],
      },
    });

    // 3. Issue server-side 256-bit capability token for Coordinator
    const coordGrant = udsMcpServer.issueCapabilityToken({
      projectId: "proj-mcp",
      threadId: "th-coord",
      role: "coordinator",
      trustLevel: "trusted",
      turnId: "coord-turn-1",
    });
    expect(coordGrant.token).toMatch(/^[a-f0-9]{32}\.[a-f0-9]{64}$/);

    const coordBridge = McpStdioClient.spawn(sockPath, coordGrant.token);

    return { dir, repoPath, server, sockPath, udsMcpServer, coordBridge };
  }

  it.each([false, true])(
    "旧cronの改名は省略設定を保ち、競合を検知する (競合=%s)",
    async (conflict) => {
      const { server, coordBridge } = await setupProject();
      const q = server.commandQueue,
        projectId = "proj-mcp",
        subscriptionId = "legacy";
      const config = { source: "cron" as const, schedule: "0 1 * * *", prompt: "check" };
      await q.enqueue({
        source: "external",
        command: {
          type: "CreateSubscription",
          projectId,
          subscriptionId,
          name: "old",
          config,
          enabled: true,
        },
      });
      const proposal = await coordBridge.callTool("propose_subscription", {
        action: "update",
        subscriptionId,
        name: "new",
      });
      if (conflict)
        await q.enqueue({
          source: "external",
          command: {
            type: "UpdateSubscription",
            projectId,
            subscriptionId,
            config: { ...config, schedule: "0 2 * * *" },
          },
        });
      const approval = q.enqueue({
        source: "external",
        command: {
          type: "ResolveDecision",
          projectId,
          decisionId: String(proposal.payload["decisionId"]),
          optionId: "approve",
        },
      });
      if (conflict) await expect(approval).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      else await approval;
      expect(q.getState().subscriptions[subscriptionId]?.config).toEqual(
        conflict ? { ...config, schedule: "0 2 * * *" } : config,
      );
      await coordBridge.close();
    },
  );
  it("Coordinator の提案は承認まで未適用で、外部入力からの操作を拒否する", async () => {
    const { server, coordBridge, udsMcpServer, sockPath } = await setupProject();
    const projectId = "proj-mcp",
      threadId = "th-coord",
      q = server.commandQueue;
    const token = udsMcpServer.issueCapabilityToken({
      projectId,
      threadId,
      role: "coordinator",
      trustLevel: "untrusted",
    });
    const blocked = McpStdioClient.spawn(sockPath, token.token);
    for (const tool of ["propose_goal", "propose_subscription", "schedule_followup"])
      expect((await blocked.callTool(tool)).raw.error?.code).toBe(-32004);
    await blocked.close();
    for (const args of [
      { action: "delete" },
      {
        action: "create",
        kind: "cron",
        name: "test",
        config: { schedule: "bad", prompt: "check" },
      },
      { action: "create", kind: "github_ci", name: "bad", config: { repo: "bad" } },
    ])
      expect((await coordBridge.callTool("propose_subscription", args)).raw.error?.code).toBe(
        -32602,
      );
    const approve = async (id: unknown) =>
      q.enqueue({
        source: "external",
        command: {
          type: "ResolveDecision",
          decisionId: String(id),
          optionId: "approve",
          projectId,
        },
      });
    const sub = await coordBridge.callTool("propose_subscription", {
      action: "create",
      kind: "cron",
      name: "watch",
      config: { schedule: "0 1 * * *", prompt: "check" },
    });
    expect(sub.isError).toBe(false);
    expect(Object.values(q.getState().subscriptions)).toHaveLength(0);
    expect(
      q.getState().decisions[String(sub.payload["decisionId"])]?.recommendedOptionId,
    ).toBeNull();
    await approve(sub.payload["decisionId"]);
    expect(Object.values(q.getState().subscriptions)[0]?.config).toMatchObject({
      onlyWhenChanged: true,
    });
    const goal = await coordBridge.callTool("propose_goal", {
      expectedVersion: 1,
      sections: [{ heading: "Goal", body: "Next" }],
    });
    expect(q.getState().sharedContextByProject[projectId]?.docs.goal?.version).toBe(1);
    await approve(goal.payload["decisionId"]);
    const shared = q.getState().sharedContextByProject[projectId];
    expect(shared?.docs.goal?.version).toBe(2);
    expect(shared?.lastRewriteVersion).toBe(shared?.overallVersion);
    await q.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        threadId,
        projectId,
        turnId: "coord-turn-1",
        userMessageId: "msg",
        triggerKind: "user",
        text: "STAY_RUNNING",
      },
    });
    await vi.waitFor(
      () => expect(q.getState().turns["coord-turn-1"]?.status).toMatch(/streaming|dispatched/),
      { timeout: 10000 },
    );
    expect(
      (
        await coordBridge.callTool("schedule_followup", {
          action: "schedule",
          delayMinutes: 1,
          note: "follow",
        })
      ).isError,
    ).toBe(false);
    const thread = q.getState().threads[threadId];
    expect(thread?.status).toBe("running");
    expect(thread?.remindNote).toBe("follow");
    await q.enqueue({
      source: "runtime",
      command: { type: "CompleteTurn", projectId, threadId, turnId: "coord-turn-1" },
    });
    await q.enqueue({
      source: "runtime",
      command: { type: "TriggerDueReminder", projectId, threadId, triggeredAt: Date.now() + 70000 },
    });
    expect(q.getPendingInboxItemsForThread(threadId)[0]).toMatchObject({
      kind: "reminder",
      wakes: true,
      trustLevel: "trusted",
    });
  });
  it.each(["silent", "briefing"] as const)(
    "resolve_turn は %s を宣言しても実行を継続する",
    async (outcome) => {
      const { server, coordBridge } = await setupProject();
      const target = { projectId: "proj-mcp", threadId: "th-coord", turnId: "coord-turn-1" };
      await server.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "SendPrompt",
          ...target,
          triggerKind: "inbox",
          userMessageId: "msg",
          text: "STAY_RUNNING",
        },
      });
      await vi.waitFor(
        () =>
          expect(server.commandQueue.getState().turns[target.turnId]?.status).toMatch(
            /streaming|dispatched/,
          ),
        { timeout: 10000 },
      );
      const result = await coordBridge.callTool("resolve_turn", { outcome, headline: "Checked" });
      expect(result.isError).toBe(false);
      expect(server.commandQueue.getActiveTurnForThread(target.threadId)?.declaredDisposition).toBe(
        outcome,
      );
      await server.commandQueue.enqueue({
        source: "runtime",
        command: { type: "CompleteTurn", ...target },
      });
      expect(server.commandQueue.getState().turns[target.turnId]?.disposition).toBe(outcome);
    },
  );
  it("未所属 Chat に注入したブリッジでは present_html と present_interactive のみ列挙・実行できる", async () => {
    const { server, sockPath, udsMcpServer } = await setupProject();
    const grants = vi.spyOn(udsMcpServer, "issueCapabilityToken");
    await server.commandQueue.enqueueClientCommand(randomUUID(), {
      type: "StartChat",
      threadId: "html-chat",
      turnId: "html-turn",
      userMessageId: "html-msg",
      engine: "codex",
      text: "STAY_RUNNING HTML_CHAT_BRIDGE",
    });
    await vi.waitFor(
      () =>
        expect(server.mainDb.listToolCallsForThread("html-chat")).toMatchObject([
          { toolName: "present_html", inputSummary: "Chart (21 B)", status: "completed" },
        ]),
      { timeout: 8000 },
    );
    const grant = grants.mock.results.find((r) => r.value?.threadId === "html-chat")?.value;
    expect(grant).toMatchObject({ role: "chat", projectId: "@chats" });
    const bridge = McpStdioClient.spawn(sockPath, grant.token);
    expect((await bridge.request("initialize")).result).toBeDefined();
    expect((await bridge.request("tools/list")).result?.tools).toEqual([
      expect.objectContaining({ name: "present_html" }),
      expect.objectContaining({ name: "present_interactive" }),
    ]);
    for (const name of new Set([
      ...COORDINATOR_TOOL_NAMES,
      ...WORKER_TOOL_NAMES,
      "submit_review",
      "other_server",
    ])) {
      if (name === "present_html" || name === "present_interactive") continue;
      expect((await bridge.callTool(name)).raw.error?.code).toBe(-32004);
    }
    const result = await bridge.callTool("present_html", {
      title: "Chart",
      html: "<p>private source</p>",
    });
    expect(result.payload).toMatchObject({
      title: "Chart",
      byteLength: 21,
      artifactId: expect.any(String),
    });
    expect(
      (
        await bridge.callTool("present_interactive", {
          title: "Plan",
          html: "<p>private source</p>",
          fieldsJson: JSON.stringify({ type: "object", properties: { x: { type: "string" } } }),
        })
      ).payload,
    ).toMatchObject({ surfaceId: expect.any(String), revision: 1 });
    expect(JSON.stringify(new EventSink(server.mainDb).readUpcastedEvents(null))).not.toContain(
      "private source",
    );
    await server.commandQueue.enqueueClientCommand(randomUUID(), {
      type: "CancelTurn",
      projectId: "@chats",
      threadId: "html-chat",
    });
  });

  it("接続後に同名のフォルダへ差し替えても MCP 読み取り権限が移らない", async () => {
    const { server, coordBridge } = await setupProject();
    const parent = makeTempDir("ap-swap-");
    const path = join(parent, "docs");
    mkdirSync(path);
    const { rootPath, checkoutIdentity } = await resolveLocalFolderRoot(path);
    await server.commandQueue.enqueueClientCommand(
      "attach",
      {
        type: "AttachRepository",
        projectId: "proj-mcp",
        repoId: "local",
        rootPath,
        kind: "folder",
      },
      undefined,
      checkoutIdentity,
    );
    const list = () => coordBridge.callTool("list_files", { repoId: "local" });
    expect((await list()).isError).toBe(false);
    const scope = { projectId: "proj-mcp", threadId: "folder-worker" };
    await server.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "CreateThread",
        ...scope,
        repoId: "local",
        role: "worker",
        origin: "spawned",
        title: "Worker",
        preferredEngine: "codex",
      },
    });
    renameSync(path, join(parent, "previous"));
    mkdirSync(path);
    expect((await list()).isError).toBe(true);
    await server.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        ...scope,
        turnId: "folder-turn",
        userMessageId: "folder-user",
        text: "確認",
      },
    });
    await expect
      .poll(() => server.commandQueue.getState().turns["folder-turn"]?.errorKind)
      .toBe("LocalFolderUnavailableError");
    expect(server.commandQueue.getState().engineCircuits.codex?.state).not.toBe("open");
  });

  it("Project Chat は専用領域の編集と接続フォルダの参照を自動許可し、担当外の編集だけ確認する", async () => {
    const { server, dir } = await setupProject();
    const queue = server.commandQueue;
    const projectId = "proj-mcp";
    const { rootPath, checkoutIdentity } = await resolveLocalFolderRoot(makeTempDir("ap-chat-"));
    await queue.enqueueClientCommand(
      "attach",
      { type: "AttachRepository", projectId, repoId: "local", rootPath, kind: "folder" },
      undefined,
      checkoutIdentity,
    );
    for (const permissionMode of ["standard", "auto_worktree", "auto_trusted"] as const) {
      const threadId = `chat-${permissionMode}`;
      const files = [
        join(realpathSync(dir), "data", "chats", threadId, "workspace", "own.md"),
        join(rootPath, "read.md"),
        join(rootPath, "other.md"),
      ];
      await queue.enqueueClientCommand(randomUUID(), {
        type: "UpdateProjectSettings",
        projectId,
        permissionMode,
      });
      await queue.enqueueClientCommand(randomUUID(), {
        type: "StartChat",
        projectId,
        threadId,
        userMessageId: randomUUID(),
        text: `CHECK_CHAT_PATHS READ_REVIEW_FILES ${JSON.stringify(files)}`,
      });
      const approval = await vi.waitFor(
        () => {
          const pending = Object.values(queue.getState().permissions).filter(
            (p) => p.threadId === threadId && p.status === "pending",
          );
          expect(pending.map((p) => p.inputSummary)).toEqual([expect.stringContaining("other.md")]);
          return pending[0];
        },
        { timeout: 5000 },
      );
      if (!approval) throw new Error("編集の承認要求がありません");
      const escalationReason = {
        code: "unassigned_local_folder",
        folderRepoId: "local",
        folderName: basename(rootPath),
      };
      expect(approval.escalationReason).toEqual(escalationReason);
      const stored = server.mainDb.readWorkspaceSnapshot(projectId).state;
      expect(stored.permissions[approval.id]?.escalationReason).toEqual(escalationReason);
      expect(stored.decisions?.[`decision:perm:${approval.id}`]?.evidence).toMatchObject({
        escalationReason,
      });
      await queue.enqueueClientCommand(randomUUID(), {
        type: "ResolvePermission",
        projectId,
        permissionId: approval.id,
        decision: "denied",
      });
      await vi.waitFor(
        () =>
          expect(Object.values(queue.getState().messages)).toContainEqual(
            expect.objectContaining({
              threadId,
              role: "assistant",
              text: "allow_once,allow_once,reject_once",
            }),
          ),
        { timeout: 5000 },
      );
    }
  });

  async function setupFolderProject(mode: "standard" | "auto_trusted") {
    const { server, dir, coordBridge } = await setupProject();
    const { commandQueue: queue, sessionManager } = server;
    const projectId = "proj-mcp";
    const threadId = "folder-chat";
    const repoId = "local";
    const attach = async (id: string) => {
      const { rootPath, checkoutIdentity } = await resolveLocalFolderRoot(makeTempDir(`ap-${id}-`));
      await queue.enqueueClientCommand(
        randomUUID(),
        { type: "AttachRepository", projectId, repoId: id, rootPath, kind: "folder" },
        undefined,
        checkoutIdentity,
      );
      return rootPath;
    };
    const rootPath = await attach(repoId);
    await queue.enqueueClientCommand("mode", {
      type: "UpdateProjectSettings",
      projectId,
      permissionMode: mode,
    });
    const share = (sharedWrite: boolean, id = repoId) =>
      queue.enqueueClientCommand(randomUUID(), {
        type: "SetFolderSharedWrite",
        projectId,
        repoId: id,
        sharedWrite,
      });
    const startWriter = async () => {
      const result = await coordBridge.callTool("spawn_worker", {
        taskTitle: "writer",
        prompt: "FIRST_FOLDER_WRITE",
        repoId,
      });
      expect(result.isError, JSON.stringify(result.raw)).toBe(false);
      await vi.waitFor(() => expect(existsSync(join(rootPath, "first.txt"))).toBe(true), {
        timeout: 8000,
      });
      return () => writeFileSync(join(rootPath, "release.txt"), "ok");
    };
    const workspaceFor = (id: string) => join(dir, "data", "chats", id, "workspace");
    const workspace = workspaceFor(threadId);
    const waitForReady = (chatId = threadId) =>
      vi.waitFor(() => expect(existsSync(join(workspaceFor(chatId), "ready.txt"))).toBe(true), {
        timeout: 8000,
      });
    const startWaitingWorker = async (id: string, repoId: string) => {
      await queue.enqueueClientCommand("worker", {
        type: "CreateThread",
        projectId,
        threadId: id,
        repoId,
        title: "Worker",
        createWorktree: true,
      });
      await queue.enqueueClientCommand("start", {
        type: "SendPrompt",
        projectId,
        threadId: id,
        userMessageId: randomUUID(),
        text: "STAY_RUNNING",
      });
      const turn = sessionManager["activeTurns"].get(id);
      if (!turn) throw new Error("待機中のターンがありません");
      expect(queue.getState().turns[turn.turnId]?.status).toBe("requested");
      expect(locks.snapshot().get(rootPath)?.waitingThreadIds).toEqual([id]);
      return turn;
    };
    const request = ({
      chatId = threadId,
      id = 904,
      kind = "execute",
      command = `touch "${rootPath}/edit.md"`,
      cancelPrevious = false,
    }: {
      chatId?: string;
      id?: number;
      kind?: "execute" | "read" | "search";
      command?: string;
      cancelPrevious?: boolean;
    } = {}) => {
      const path = join(workspaceFor(chatId), `request-${id}.txt`);
      const rawInput = kind === "execute" ? { command } : { file_path: join(rootPath, "edit.md") };
      writeFileSync(`${path}.tmp`, JSON.stringify({ kind, rawInput, cancelPrevious }));
      renameSync(`${path}.tmp`, path);
    };
    const outcome = (id = 904) =>
      existsSync(join(workspace, `outcome-${id}.txt`))
        ? readFileSync(join(workspace, `outcome-${id}.txt`), "utf8")
        : null;
    const permissions = () =>
      Object.values(queue.getState().permissions).filter((p) => p.threadId === threadId);
    const pending = () =>
      vi.waitFor(
        () => {
          const approval = permissions().find((p) => p.status === "pending");
          if (!approval) throw new Error("承認要求がありません");
          return approval;
        },
        { timeout: 5000 },
      );
    const waiting = () => sessionManager["activeTurns"].get(threadId)?.waitingFolderLockCount;
    const locks = sessionManager["folderWriters"];
    const approve = (permissionId: string) =>
      queue.enqueueClientCommand(randomUUID(), {
        type: "ResolvePermission",
        projectId,
        permissionId,
        decision: "approved",
      });
    return {
      workspace,
      mainDb: server.mainDb,
      queue,
      sessionManager,
      projectId,
      threadId,
      repoId,
      rootPath,
      attach,
      approve,
      share,
      startWriter,
      startWaitingWorker,
      waitForReady,
      request,
      outcome,
      cancellationCode: () => readFileSync(join(workspace, "error-904.txt"), "utf8"),
      permissions,
      pending,
      waiting,
      locks,
    };
  }

  async function setupFolderPermission(
    mode: "standard" | "auto_trusted" = "auto_trusted",
    twice = false,
  ) {
    const ctx = await setupFolderProject(mode);
    // Chat 起動後に共有設定を切り替え、ターン途中の権限要求を再現する。
    await ctx.queue.enqueueClientCommand("chat", {
      type: "StartChat",
      projectId: ctx.projectId,
      threadId: ctx.threadId,
      userMessageId: randomUUID(),
      text: twice ? "REQUEST_FOLDER_WRITE TWO_REQUESTS" : "REQUEST_FOLDER_WRITE",
    });
    await ctx.waitForReady();
    return ctx;
  }

  it.each([
    ["claude", "auto_trusted"],
    ["codex", "standard"],
    ["antigravity", "auto_trusted"],
    ["grok", "standard"],
  ] as const)(
    "共有済みフォルダで Worker が動作中でも Project Chat は会話を完了し、書き込みだけ待つ (%s, %s)",
    async (engine, mode) => {
      const ctx = await setupFolderProject(mode);
      const { queue, projectId, threadId, repoId, rootPath, workspace, locks } = ctx;
      await queue.enqueueClientCommand("primary", {
        type: "SetPrimaryRepository",
        projectId,
        repoId,
      });
      await ctx.share(true);
      const release = await ctx.startWriter();
      const lock = () => locks.snapshot().get(rootPath);
      const worker = lock()?.holderThreadId;
      if (!worker) throw new Error("Worker がロックを取得していません");
      await queue.enqueueClientCommand("chat", {
        type: "StartChat",
        engine,
        projectId,
        threadId,
        turnId: "conversation",
        userMessageId: randomUUID(),
        text: "SHOW_FOLDER_CWD",
      });
      expect(queue.getState().threads[threadId]).toMatchObject({ role: "chat", repoId: null });
      await vi.waitFor(
        () => expect(queue.getState().turns.conversation?.status).toBe("completed"),
        {
          timeout: 5000,
        },
      );
      expect(Object.values(queue.getState().messages)).toContainEqual(
        expect.objectContaining({ threadId, role: "assistant", text: realpathSync(workspace) }),
      );
      expect(lock()).toMatchObject({ holderThreadId: worker, waitingThreadIds: [] });
      expect(queue.getActiveTurnForThread(worker)).toBeDefined();

      await queue.enqueueClientCommand("write", {
        type: "SendPrompt",
        projectId,
        threadId,
        turnId: "write",
        userMessageId: randomUUID(),
        text: "REQUEST_FOLDER_WRITE FINISH_AFTER_WRITE",
      });
      await ctx.waitForReady();
      ctx.request();
      if (mode === "standard") await ctx.approve((await ctx.pending()).id);
      await vi.waitFor(() => expect(lock()?.waitingThreadIds).toEqual([threadId]));
      expect(lock()?.holderThreadId).toBe(worker);
      expect(ctx.outcome()).toBeNull();
      expect(existsSync(join(rootPath, "edit.md"))).toBe(false);
      release();
      await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"), { timeout: 5000 });
      expect(readFileSync(join(rootPath, "edit.md"), "utf8")).toBe("Chat");
      expect(lock()?.holderThreadId).toBe(threadId);
      writeFileSync(join(workspace, "finish.txt"), "ok");
      await vi.waitFor(() => {
        expect(queue.getState().turns.write?.status).toBe("completed");
        expect(lock()).toBeUndefined();
      });
    },
  );

  it("フォルダロック待ちの dispatch 前キャンセルを Outbox に記録する", async () => {
    const { queue, projectId, repoId, locks, rootPath, startWaitingWorker, mainDb } =
      await setupFolderProject("standard");
    const threadId = "waiting-worker";
    expect(locks.tryAcquire("holder", rootPath)).toBe(true);
    try {
      const turn = await startWaitingWorker(threadId, repoId);
      await queue.enqueueClientCommand("cancel", { type: "CancelTurn", projectId, threadId });
      await turn.completionPromise;
      expect(
        mainDb.reader
          .prepare("SELECT status, last_error FROM outbox WHERE id = ?")
          .get(turn.outboxId),
      ).toEqual({ status: "abandoned", last_error: "turn_cancelled_before_dispatch" });
    } finally {
      locks.release("holder");
    }
  });

  it.each(["ResolvePermission", "BatchResolvePermissions", "ResolveDecision"] as const)(
    "%s は Worker の書き込み中にも承認を確定し、ACP への許可だけを直列化する",
    async (type) => {
      const ctx = await setupFolderPermission();
      const { queue, projectId, threadId, rootPath, locks } = ctx;
      const release = await ctx.startWriter();
      ctx.request();
      const { id, escalationReason } = await ctx.pending();
      expect(escalationReason).toMatchObject({ code: "unassigned_local_folder" });
      await ctx.share(true);
      await queue.enqueueClientCommand(
        "approve",
        type === "ResolveDecision"
          ? { type, projectId, decisionId: `decision:perm:${id}`, optionId: "approve" }
          : type === "BatchResolvePermissions"
            ? { type, projectId, permissionIds: [id], decision: "approved" }
            : { type, projectId, permissionId: id, decision: "approved" },
      );
      expect(queue.getState().permissions[id]?.status).toBe("approved");
      expect(ctx.waiting()).toBe(1);
      expect(ctx.outcome()).toBeNull();
      if (type === "BatchResolvePermissions") {
        await queue.enqueueClientCommand("cancel", { type: "CancelTurn", projectId, threadId });
        await vi.waitFor(() => expect(ctx.outcome()).toBe("cancelled"));
      }
      release();
      if (type === "BatchResolvePermissions") {
        await vi.waitFor(() => expect(locks.tryAcquire("probe", rootPath)).toBe(true));
        locks.release("probe");
        return;
      }
      await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"), { timeout: 5000 });
      expect(ctx.waiting()).toBe(0);
      expect(locks.tryAcquire("probe", rootPath)).toBe(false);
    },
  );

  it("複数フォルダの承認後に接続を解除した場合、ACP に拒否を返し全対象のロックを解放する", async () => {
    const ctx = await setupFolderPermission();
    const { queue, projectId, repoId, rootPath, locks } = ctx;
    // 担当 Worker がいると切断自体が禁止されるので、別の Chat で共有ロックを保持する。
    await ctx.share(true);
    await queue.enqueueClientCommand("owner", {
      type: "StartChat",
      projectId,
      threadId: "owner",
      userMessageId: randomUUID(),
      text: "REQUEST_FOLDER_WRITE",
    });
    await ctx.waitForReady("owner");
    ctx.request({ chatId: "owner" });
    await vi.waitFor(() => expect(locks.snapshot().get(rootPath)?.holderThreadId).toBe("owner"), {
      timeout: 5000,
    });
    await ctx.share(false);
    const free = await ctx.attach("extra");
    ctx.request({ command: `cp "${free}/x" "${rootPath}/y"` });
    await ctx.approve((await ctx.pending()).id);
    expect(ctx.waiting()).toBe(1);
    await queue.enqueueClientCommand("detach", { type: "DetachRepository", projectId, repoId });
    await queue.enqueueClientCommand("cancel", {
      type: "CancelTurn",
      projectId,
      threadId: "owner",
    });
    await vi.waitFor(() => expect(ctx.outcome()).toBe("reject_once"), { timeout: 5000 });
    expect(ctx.waiting()).toBe(0);
    expect(locks.tryAcquireAll("probe", [free, rootPath])).toBe(true);
    locks.release("probe");
  });

  it("循環を閉じる複数フォルダの承認を取り消しても、先に許可した操作のロックは維持する", async () => {
    const ctx = await setupFolderPermission("auto_trusted", true);
    const { locks, rootPath } = ctx;
    ctx.request();
    await ctx.approve((await ctx.pending()).id);
    await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"));
    const free = await ctx.attach("extra");
    const busy = await ctx.attach("other");
    locks.tryAcquire("writer", busy);
    const waiting = locks.acquire("writer", [rootPath]);
    ctx.request({ id: 905, command: `cp "${free}/x" "${busy}/y"` });
    await ctx.approve((await ctx.pending()).id);
    await vi.waitFor(() => expect(ctx.outcome(905)).toBe("cancelled"));
    expect(locks.tryAcquire("probe", free)).toBe(true);
    expect(locks.tryAcquire("probe", rootPath)).toBe(false);
    locks.release("probe");
    await ctx.queue.enqueueClientCommand("cancel", {
      type: "CancelTurn",
      projectId: ctx.projectId,
      threadId: ctx.threadId,
    });
    expect(await waiting).toBe(true);
    locks.release("writer");
  });

  it.each(["standard", "unassigned"] as const)(
    "人手承認時に有効だった共通許可が待機中に取り消された場合は拒否する (%s)",
    async (scenario) => {
      const ctx = await setupFolderPermission(
        scenario === "standard" ? "standard" : "auto_trusted",
      );
      const release = await ctx.startWriter();
      if (scenario === "standard") await ctx.share(true);
      ctx.request();
      const { id, escalationReason } = await ctx.pending();
      expect(escalationReason?.code).toBe(
        scenario === "standard" ? "standard_mode" : "unassigned_local_folder",
      );
      if (scenario === "unassigned") await ctx.share(true);
      await ctx.approve(id);
      expect(ctx.waiting()).toBe(1);
      await ctx.share(false);
      release();
      await vi.waitFor(() => expect(ctx.outcome()).toBe("reject_once"), { timeout: 5000 });
      expect(ctx.locks.tryAcquire("probe", ctx.rootPath)).toBe(true);
      ctx.locks.release("probe");
    },
  );

  it("今回限りの承認は共有を有効にしなくてもロック解放後に配信する", async () => {
    const ctx = await setupFolderPermission();
    const release = await ctx.startWriter();
    ctx.request();
    const { id, escalationReason } = await ctx.pending();
    expect(escalationReason?.code).toBe("unassigned_local_folder");
    await ctx.approve(id);
    expect(ctx.waiting()).toBe(1);
    release();
    await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"), { timeout: 5000 });
  });

  it.each(["sh script.sh", "python3 -c 'run()'"])(
    "auto_trusted でも対象を特定できないコマンドは共通許可先の全ロックを待つ (%s)",
    async (command) => {
      const ctx = await setupFolderPermission();
      const release = await ctx.startWriter();
      const free = await ctx.attach("extra");
      await ctx.share(true);
      await ctx.share(true, "extra");
      ctx.request({ command });
      await vi.waitFor(() => expect(ctx.waiting()).toBe(1));
      expect(ctx.outcome()).toBeNull();
      expect(ctx.permissions()).toEqual([]);
      expect(ctx.locks.tryAcquire("probe", free)).toBe(true);
      ctx.locks.release("probe");
      release();
      await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"), { timeout: 5000 });
      expect(ctx.locks.tryAcquire("probe", free)).toBe(false);
      expect(ctx.locks.tryAcquire("probe", ctx.rootPath)).toBe(false);
    },
  );

  it("対象を特定できないコマンドの人手承認は消失したフォルダを除き、共通許可先と未割り当ての両方を直列化する", async () => {
    const ctx = await setupFolderPermission("standard");
    const release = await ctx.startWriter();
    const shared = await ctx.attach("extra");
    await ctx.share(true, "extra");
    const missing = await ctx.attach("missing");
    rmSync(missing, { recursive: true });
    ctx.request({ command: "sh script.sh" });
    const { id } = await ctx.pending();
    await ctx.approve(id);
    expect(ctx.queue.getState().permissions[id]?.status).toBe("approved");
    expect(ctx.waiting()).toBe(1);
    expect(ctx.outcome()).toBeNull();
    release();
    await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"), { timeout: 5000 });
    expect(ctx.locks.tryAcquire("probe", shared)).toBe(false);
    expect(ctx.locks.tryAcquire("probe", ctx.rootPath)).toBe(false);
    expect(ctx.locks.tryAcquire("probe", missing)).toBe(true);
    ctx.locks.release("probe");
  });

  it("パスを持たない内蔵 MCP の権限要求は共通許可先のロックを待たない", async () => {
    const ctx = await setupFolderPermission();
    const release = await ctx.startWriter();
    await ctx.share(true);
    const turn = ctx.sessionManager["activeTurns"].get(ctx.threadId);
    const session = turn?.sessionHandle;
    if (!turn || !session?.acpSessionId) throw new Error("Chat セッションがありません");
    // アダプターの即時許可を経ずに SessionManager へ届いた場合を再現する。
    const resolve = vi.spyOn(session.client, "resolvePermission");
    const request = ctx.sessionManager["handleAcpEvent"](turn, session, {
      type: "PermissionRequested",
      requestSignal: new AbortController().signal,
      sessionId: session.acpSessionId,
      requestId: "checkpoint-request",
      toolCallId: "checkpoint-call",
      toolName: "mcp__anyprojects__checkpoint",
      title: "checkpoint",
      toolKind: "edit",
      mcpServer: "anyprojects",
      rawInput: { summary: "作業中", nextSteps: "検証" },
      options: [],
    });
    try {
      expect(ctx.waiting()).toBe(0);
      expect(resolve).toHaveBeenCalledWith("checkpoint-request", { decision: "approved" });
    } finally {
      release();
      await request;
      resolve.mockRestore();
    }
  });

  it("共通許可先が使用中でも読み取りや検索を待たせない", async () => {
    const ctx = await setupFolderPermission("auto_trusted", true);
    const release = await ctx.startWriter();
    await ctx.share(true);
    ctx.request({ kind: "read" });
    ctx.request({ id: 905, kind: "search" });
    await vi.waitFor(() =>
      expect([ctx.outcome(), ctx.outcome(905)]).toEqual(["allow_once", "allow_once"]),
    );
    expect(ctx.waiting()).toBe(0);
    release();
  });

  it.each(["read", "search"] as const)(
    "自動許可の書き込みがロック待ちでも同じターンの後続の %s を許可する",
    async (kind) => {
      const ctx = await setupFolderPermission("auto_trusted", true);
      const release = await ctx.startWriter();
      await ctx.share(true);
      ctx.request();
      await vi.waitFor(() => expect(ctx.waiting()).toBe(1));
      ctx.request({ id: 905, kind });
      await vi.waitFor(() => expect(ctx.outcome(905)).toBe("allow_once"));
      expect(ctx.outcome()).toBeNull();
      expect(ctx.waiting()).toBe(1);
      release();
      await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"), { timeout: 5000 });
    },
  );

  it.each(["auto_trusted", "standard"] as const)(
    "ロック待ちを個別に取り消し、同じ RPC ID の次の要求に旧許可を渡さない (%s)",
    async (mode) => {
      const ctx = await setupFolderPermission(mode, true);
      const release = await ctx.startWriter();
      const other = await ctx.attach("other");
      await ctx.share(true);
      ctx.request();
      if (mode === "standard") await ctx.approve((await ctx.pending()).id);
      await vi.waitFor(() => expect(ctx.waiting()).toBe(1));
      ctx.request({ id: 905, command: `touch "${other}/other.md"`, cancelPrevious: true });
      await vi.waitFor(() => expect(ctx.cancellationCode()).toBe("-32800"));
      await vi.waitFor(() => expect(ctx.waiting()).toBe(0));
      const next = await ctx.pending();
      expect(next.acpRequestId).toBe("904");
      expect(next.inputSummary).toContain("other.md");
      release();
      await vi.waitFor(() => expect(ctx.locks.tryAcquire("probe", ctx.rootPath)).toBe(true), {
        timeout: 5000,
      });
      ctx.locks.release("probe");
      expect(ctx.outcome()).toBeNull();
      await ctx.queue.enqueueClientCommand("deny", {
        type: "ResolvePermission",
        projectId: ctx.projectId,
        permissionId: next.id,
        decision: "denied",
      });
      await vi.waitFor(() => expect(ctx.outcome()).toBe("reject_once"));
    },
  );

  it("自動許可のロック待ち中も別の承認カードを登録し、ターン取消で両方を終了する", async () => {
    const ctx = await setupFolderPermission("auto_trusted", true);
    const release = await ctx.startWriter();
    const other = await ctx.attach("other");
    await ctx.share(true);
    ctx.request();
    await vi.waitFor(() => expect(ctx.waiting()).toBe(1));
    ctx.request({ id: 905, command: `touch "${other}/other.md"` });
    const { id } = await ctx.pending();
    expect(ctx.outcome()).toBeNull();
    const turn = ctx.sessionManager["activeTurns"].get(ctx.threadId);
    expect(turn?.folderPermissionTasks.size).toBe(1);
    await ctx.queue.enqueueClientCommand("cancel", {
      type: "CancelTurn",
      projectId: ctx.projectId,
      threadId: ctx.threadId,
    });
    await turn?.completionPromise;
    expect(turn?.folderPermissionTasks.size).toBe(0);
    expect(ctx.queue.getState().permissions[id]?.status).toBe("cancelled");
    expect([ctx.outcome(), ctx.outcome(905)]).toEqual(["cancelled", "cancelled"]);
    release();
  });

  it("自動許可のロック取得で例外が起きても要求を取り消し後続の許可を処理する", async () => {
    const ctx = await setupFolderPermission("auto_trusted", true);
    const release = await ctx.startWriter();
    await ctx.share(true);
    const acquire = vi.spyOn(ctx.locks, "acquire").mockRejectedValueOnce(new Error("取得失敗"));
    try {
      ctx.request();
      await vi.waitFor(() => expect(ctx.outcome()).toBe("cancelled"));
      expect(ctx.waiting()).toBe(0);
      ctx.request({ id: 905, kind: "read" });
      await vi.waitFor(() => expect(ctx.outcome(905)).toBe("allow_once"));
    } finally {
      acquire.mockRestore();
      release();
    }
  });

  it.each(["initial", "after_wait"])(
    "承認カードの登録が失敗したら ACP の要求を取り消し、保留状態を残さない (%s)",
    async (phase) => {
      const ctx = await setupFolderPermission();
      const enqueue = ctx.queue.enqueue.bind(ctx.queue);
      const dispatch = vi.spyOn(ctx.queue, "enqueue").mockImplementation(async (input) => {
        if (input.command.type === "RequestPermission") throw new Error("登録失敗");
        return enqueue(input);
      });
      try {
        if (phase === "after_wait") {
          await ctx.share(true);
          ctx.locks.tryAcquire("writer", ctx.rootPath);
        }
        ctx.request();
        if (phase === "after_wait") {
          await vi.waitFor(() => expect(ctx.waiting()).toBe(1));
          await ctx.share(false);
          ctx.locks.release("writer");
        }
        await vi.waitFor(() => expect(ctx.outcome()).toBe("cancelled"));
        expect(ctx.waiting()).toBe(0);
        expect(ctx.sessionManager["pendingPermissions"].size).toBe(0);
        expect(ctx.locks.tryAcquire("probe", ctx.rootPath)).toBe(true);
        ctx.locks.release("probe");
      } finally {
        dispatch.mockRestore();
        ctx.locks.release("writer");
      }
    },
  );

  it("承認後のロック待ちにリンク先が別の接続フォルダへ変わったら拒否する", async () => {
    const ctx = await setupFolderPermission("standard");
    const release = await ctx.startWriter();
    const other = await ctx.attach("other");
    const link = join(ctx.rootPath, "link");
    mkdirSync(link);
    ctx.request({ command: `touch "${link}/edit.md"` });
    await ctx.approve((await ctx.pending()).id);
    expect(ctx.waiting()).toBe(1);
    renameSync(link, join(ctx.rootPath, "old"));
    symlinkSync(other, link, "junction");
    expect(ctx.locks.tryAcquire("other-writer", other)).toBe(true);
    release();
    await vi.waitFor(() => expect(ctx.outcome()).toBe("reject_once"), { timeout: 5000 });
    expect(ctx.locks.tryAcquire("probe", ctx.rootPath)).toBe(true);
    ctx.locks.release("probe");
    ctx.locks.release("other-writer");
  });

  it("起動待ちの Worker は、先行ターンが追加で承認を受けるフォルダを占有しない", async () => {
    const ctx = await setupFolderPermission("standard", true);
    const { queue, projectId, threadId, rootPath, locks } = ctx;
    const extra = await ctx.attach("extra");
    ctx.request();
    await ctx.approve((await ctx.pending()).id);
    await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"));
    await ctx.share(true);
    await ctx.share(true, "extra");
    const { turnId } = await ctx.startWaitingWorker("starting", "extra");
    ctx.request({ id: 905, command: `touch "${extra}/edit.md"` });
    await ctx.approve((await ctx.pending()).id);
    await vi.waitFor(() => expect(ctx.outcome(905)).toBe("allow_once"));
    await queue.enqueueClientCommand("cancel", { type: "CancelTurn", projectId, threadId });
    await vi.waitFor(() => expect(locks.ownsAll(turnId, [rootPath, extra])).toBe(true));
  });

  it.each([true, false])(
    "共通許可済みの競合は承認を求めず待機し、解放時の共有設定 (%s) を確認する",
    async (shared) => {
      const ctx = await setupFolderPermission();
      const release = await ctx.startWriter();
      await ctx.share(true);
      ctx.request();
      await vi.waitFor(() => expect(ctx.waiting()).toBe(1));
      expect(ctx.permissions()).toEqual([]);
      expect(ctx.outcome()).toBeNull();
      if (!shared) await ctx.share(false);
      release();
      if (shared) {
        await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"), { timeout: 5000 });
        expect(ctx.permissions()).toEqual([]);
      } else {
        expect((await ctx.pending()).escalationReason).toMatchObject({
          code: "unassigned_local_folder",
        });
        expect(ctx.outcome()).toBeNull();
        expect(ctx.locks.tryAcquire("probe", ctx.rootPath)).toBe(true);
        ctx.locks.release("probe");
      }
      expect(ctx.waiting()).toBe(0);
    },
  );

  it("同じターンの自動許可が取り消されても、並行して承認された操作のロックを維持する", async () => {
    const ctx = await setupFolderPermission("auto_trusted", true);
    const release = await ctx.startWriter();
    ctx.request();
    const { id } = await ctx.pending();
    await ctx.approve(id);
    await ctx.share(true);
    ctx.request({ id: 905 });
    await vi.waitFor(() => expect(ctx.waiting()).toBe(2));
    await ctx.share(false);
    release();
    await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"), { timeout: 5000 });
    expect((await ctx.pending()).escalationReason?.code).toBe("unassigned_local_folder");
    expect(ctx.outcome(905)).toBeNull();
    expect(ctx.locks.tryAcquire("probe", ctx.rootPath)).toBe(false);
  });

  it.each(["approved", "denied"] as const)(
    "standard では新しく共有したフォルダを承認時だけ確保する (%s)",
    async (decision) => {
      const ctx = await setupFolderPermission("standard");
      await ctx.share(true);
      ctx.request();
      const { id, escalationReason } = await ctx.pending();
      expect(escalationReason).toEqual({ code: "standard_mode" });
      const release = await ctx.startWriter();
      await ctx.queue.enqueueClientCommand("resolve", {
        type: "ResolvePermission",
        projectId: ctx.projectId,
        permissionId: id,
        decision,
      });
      if (decision === "approved") {
        expect(ctx.waiting()).toBe(1);
        expect(ctx.outcome()).toBeNull();
        release();
        await vi.waitFor(() => expect(ctx.outcome()).toBe("allow_once"), { timeout: 5000 });
        return;
      }
      await vi.waitFor(() => expect(ctx.outcome()).toBe("reject_once"));
      release();
      await vi.waitFor(() => expect(ctx.locks.tryAcquire("probe", ctx.rootPath)).toBe(true));
      ctx.locks.release("probe");
    },
  );

  it("別の書き込み Worker が先に起動した場合は finish の再通知を終了まで保留する", async () => {
    const { server, coordBridge } = await setupProject(true);
    const queue = server.commandQueue;
    const projectId = "proj-mcp";
    const { rootPath, checkoutIdentity } = await resolveLocalFolderRoot(makeTempDir("ap-nudge-"));
    await queue.enqueueClientCommand(
      "attach",
      { type: "AttachRepository", projectId, repoId: "local", rootPath, kind: "folder" },
      undefined,
      checkoutIdentity,
    );
    const start = async (prompt: string) => {
      const result = await coordBridge.callTool("spawn_worker", {
        taskTitle: prompt,
        prompt,
        repoId: "local",
      });
      expect(result.isError, JSON.stringify(result.raw)).toBe(false);
      return String(result.payload.workerThreadId);
    };
    const first = await start("FIRST_FOLDER_WRITE");
    await vi.waitFor(() => expect(existsSync(join(rootPath, "first.txt"))).toBe(true), {
      timeout: 10000,
    });
    const second = await start("STAY_RUNNING");
    expect(queue.getState().threads[second]?.status).toBe("queued");
    writeFileSync(join(rootPath, "release.txt"), "ok");
    await vi.waitFor(() => expect(queue.getActiveTurnForThread(second)?.status).toBe("streaming"), {
      timeout: 10000,
    });
    const nudges = () =>
      Object.values(queue.getState().turns).filter(
        (turn) => turn.threadId === first && turn.triggerKind === "finish_nudge",
      );
    expect(nudges()).toHaveLength(0);
    await queue.enqueueClientCommand("stop", { type: "CancelTurn", projectId, threadId: second });
    await vi.waitFor(() => expect(nudges().map((turn) => turn.status)).toEqual(["completed"]), {
      timeout: 10000,
    });
  });

  it("ローカルフォルダで書き込みを直列化し、読み取りは並列に実行して Coordinator を隔離する", async () => {
    const { dir, server, coordBridge } = await setupProject();
    const queue = server.commandQueue,
      projectId = "proj-mcp";
    const { rootPath, checkoutIdentity } = await resolveLocalFolderRoot(makeTempDir("ap-local-"));
    await queue.enqueueClientCommand(
      "attach",
      { type: "AttachRepository", projectId, repoId: "local", rootPath, kind: "folder" },
      undefined,
      checkoutIdentity,
    );
    await queue.enqueueClientCommand("primary", {
      type: "SetPrimaryRepository",
      projectId,
      repoId: "local",
    });
    writeFileSync(join(rootPath, "keep.txt"), "keep");
    expect((await coordBridge.callTool("list_files")).payload["files"]).toEqual(["keep.txt"]);
    const showCwd = (threadId: string) =>
      queue.enqueueClientCommand(`cwd-${threadId}`, {
        type: "SendPrompt",
        projectId,
        threadId,
        text: "SHOW_FOLDER_CWD",
        userMessageId: `message-${threadId}`,
      });
    const waitForCwd = async (threadId: string, cwd: string) =>
      vi.waitFor(
        () => {
          const messages = Object.values(queue.getState().messages).filter(
            (m) => m.threadId === threadId && m.role === "assistant",
          );
          expect(messages.map((m) => m.text)).toContain(cwd);
          expect(queue.getActiveTurnForThread(threadId)).toBeUndefined();
        },
        { timeout: 10000 },
      );
    await showCwd("th-coord");
    await waitForCwd(
      "th-coord",
      join(realpathSync(dir), "data", "projects", projectId, "workspace"),
    );
    const spawn = async (prompt: string, role = "implement") => {
      const result = await coordBridge.callTool("spawn_worker", {
        newWorkRequestTitle: prompt,
        taskTitle: prompt,
        prompt,
        role,
      });
      expect(result.isError, JSON.stringify(result.raw)).toBe(false);
      return result.payload;
    };
    const first = await spawn("FIRST_FOLDER_WRITE");
    expect(first).toMatchObject({ status: "running", repoId: "local" });
    await vi.waitFor(
      () => expect(readFileSync(join(rootPath, "first.txt"), "utf8")).toBe(rootPath),
      { timeout: 10000 },
    );
    const second = await spawn("SECOND_FOLDER_WRITE");
    expect(second).toMatchObject({ status: "queued", repoId: "local" });
    expect(server.mainDb.listPendingWorkerLaunches()).toContainEqual(
      expect.objectContaining({ workerThreadId: second.workerThreadId, reason: "queued" }),
    );
    const reader = await spawn("SHOW_FOLDER_CWD", "explore");
    expect(reader).toMatchObject({ readOnly: true, status: "running" });
    await waitForCwd(String(reader.workerThreadId), rootPath);
    expect(existsSync(join(rootPath, "second.txt"))).toBe(false);
    await queue.enqueueClientCommand("manual", {
      type: "CreateThread",
      projectId,
      threadId: "manual",
      title: "Manual",
      createWorktree: true,
    });
    await expect(showCwd("manual")).rejects.toMatchObject({ code: "THREAD_BUSY" });
    writeFileSync(join(rootPath, "release.txt"), "ok");
    await vi.waitFor(
      () => expect(readFileSync(join(rootPath, "second.txt"), "utf8")).toBe(rootPath),
      { timeout: 10000 },
    );
    expect(server.mainDb.listPendingWorkerLaunches()).toHaveLength(0);
    expect(readFileSync(join(rootPath, "keep.txt"), "utf8")).toBe("keep");
    expect(queue.getState().worktrees).toEqual({});
    for (const thread of Object.values(queue.getState().threads)) {
      expect(thread.requiresWorktree).toBeFalsy();
      expect(thread.requiresDetachedWorktree).toBeFalsy();
      expect(thread.latestCheckpointRef).toBeNull();
    }
  });

  it("Subscription 後の同じ Coordinator でユーザーターンの Context 操作を再開できる", async () => {
    const { server, coordBridge } = await setupProject();
    const queue = server.commandQueue;
    const projectId = "proj-mcp";
    const threadId = "th-coord";
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        projectId,
        threadId,
        turnId: "hook",
        userMessageId: "u-hook",
        text: "hook",
        triggerKind: "subscription",
        trustLevel: "untrusted",
      },
    });
    await vi.waitFor(() => expect(queue.getState().turns["hook"]?.status).toBe("completed"), {
      timeout: 5000,
    });
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        projectId,
        threadId,
        turnId: "human",
        userMessageId: "u-human",
        text: "STAY_RUNNING",
        triggerKind: "user",
        trustLevel: "trusted",
      },
    });
    expect(queue.getActiveTurnForThread(threadId)?.trustLevel).toBe("trusted");
    const appended = await coordBridge.callTool("append_context_entry", {
      docName: "decisions",
      title: "Test",
      body: "Rule",
    });
    expect(appended.isError).toBe(false);
    const section = { sectionId: "s", heading: "Heading", body: "Rule" };
    const first = await coordBridge.callTool("replace_context_section", {
      docName: "architecture",
      ...section,
      expectedVersion: 0,
    });
    expect(first.payload["status"]).toBe("pending");
    const revised = await coordBridge.callTool("curate_shared_context", {
      summary: "Revised",
      sectionUpserts: [section],
      entryRetirements: [{ entryId: appended.payload["entryId"], reason: "absorbed" }],
    });
    expect(revised.payload["status"]).toBe("pending");
    expect(server.mainDb.readSharedContext(projectId).curationProposals).toMatchObject([
      { id: first.payload["proposalId"], status: "rejected" },
      { id: revised.payload["proposalId"], status: "pending" },
    ]);
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "CreateThread",
        projectId,
        threadId: "worker",
        role: "worker",
        origin: "spawned",
        title: "Worker",
        preferredEngine: "codex",
      },
    });
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "ProposeContextUpdate",
        projectId,
        workerThreadId: "worker",
        proposalId: "worker-proposal",
        targetDoc: "decisions",
        title: "Test",
        body: "Text",
      },
    });
    const reviewed = await coordBridge.callTool("review_context_proposals", {
      proposalId: "worker-proposal",
      decision: "accept",
    });
    expect(reviewed.payload["status"]).toBe("accepted");
  });

  it("Coordinator の次ターンで detached HEAD と保存済みベースを更新する", async () => {
    const { server, repoPath } = await setupProject();
    const q = server.commandQueue,
      projectId = "proj-mcp",
      threadId = "th-coord";
    const turn = async () => {
      const turnId = randomUUID();
      await q.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId,
          threadId,
          turnId,
          userMessageId: randomUUID(),
          text: "check",
        },
      });
      await vi.waitFor(() => expect(q.getState().turns[turnId]?.status).toBe("completed"), {
        timeout: 10000,
      });
      return q.getState().worktrees[threadId];
    };
    const before = await turn();
    if (!before) throw new Error("隔離先なし");
    writeFileSync(join(before.worktreePath, ".DS_Store"), "local");
    writeFileSync(join(before.worktreePath, ".gitignore"), "cache.tmp");
    writeFileSync(join(before.worktreePath, "cache.tmp"), "ignored");
    writeFileSync(join(repoPath, "README.md"), "advanced");
    execFileSync("git", ["-C", repoPath, "commit", "-am", "advance"]);
    const after = await turn();
    expect(after?.worktreePath).toBe(before?.worktreePath);
    expect(after?.baseCommit).toBe(
      execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    );
    if (!after) throw new Error("作業ツリーなし");
    expect(readFileSync(join(after.worktreePath, "README.md"), "utf8")).toBe("advanced");
    writeFileSync(join(repoPath, "cache.tmp"), "tracked");
    execFileSync("git", ["-C", repoPath, "add", "cache.tmp"]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "collision"]);
    expect((await turn())?.baseCommit).toBe(after.baseCommit);
    expect(readFileSync(join(after.worktreePath, "cache.tmp"), "utf8")).toBe("ignored");
    execFileSync("git", ["-C", repoPath, "branch", "-m", "other"]);
    expect((await turn())?.baseCommit).toBe(after.baseCommit);
    execFileSync("git", ["-C", after.worktreePath, "switch", "-c", "attached"]);
    const invalid = randomUUID();
    await q.enqueue({
      source: "external",
      command: {
        type: "SendPrompt",
        projectId,
        threadId,
        turnId: invalid,
        userMessageId: randomUUID(),
        text: "invalid",
      },
    });
    await vi.waitFor(() => expect(q.getState().turns[invalid]?.status).toBe("failed"), {
      timeout: 5000,
    });
  });
  it.each([
    "coordinator",
    "explore",
    "review",
    "implement",
    "chore",
    "chat",
    "unfiled_chat",
  ] as const)("%s の実セッションでカタログ、トークン、調査権限が一致する", async (role) => {
    const { server, udsMcpServer, coordBridge } = await setupProject();
    const issue = vi.spyOn(udsMcpServer, "issueCapabilityToken");
    const projectId = "proj-mcp";
    let threadId: string;
    if (role === "chat" || role === "unfiled_chat") {
      threadId = "inspect-chat";
      await server.commandQueue.enqueueClientCommand(randomUUID(), {
        type: "StartChat",
        ...(role === "chat" ? { projectId } : {}),
        threadId,
        userMessageId: randomUUID(),
        text: "STAY_RUNNING",
      });
    } else if (role === "coordinator") {
      threadId = "th-coord";
      await server.commandQueue.enqueueClientCommand(randomUUID(), {
        type: "SendPrompt",
        projectId,
        threadId,
        turnId: randomUUID(),
        userMessageId: randomUUID(),
        text: "STAY_RUNNING",
      });
    } else {
      const result = await coordBridge.callTool("spawn_worker", {
        taskTitle: "inspect",
        role,
        prompt: "STAY_RUNNING",
      });
      expect(result.isError).toBe(false);
      threadId = String(result.payload.workerThreadId);
    }
    await vi.waitFor(
      () =>
        expect(issue).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId,
            ...(role === "explore" || role === "review" ? { workerIntentRole: role } : {}),
          }),
        ),
      { timeout: 10000 },
    );
    const token =
      issue.mock.results[issue.mock.calls.findIndex(([a]) => a.threadId === threadId)]?.value.token;
    const listed = await udsMcpServer.handleRequest({ token, id: 1, method: "tools/list" });
    const names = (listed.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    for (const name of [
      "list_files",
      "search_files",
      "read_repo_file",
      "git_summary",
      "git_diff",
    ]) {
      const allowed =
        ["coordinator", "explore", "review"].includes(role) ||
        (role === "chat" && name === "git_summary");
      expect(names.includes(name)).toBe(allowed);
      expect(getToolsForRole(role).some((t) => t.name === name)).toBe(allowed);
      const r = await udsMcpServer.handleRequest({
        token,
        id: 2,
        method: "tools/call",
        params: {
          name,
          arguments:
            name === "read_repo_file"
              ? { path: "README.md" }
              : name === "git_diff"
                ? { baseRef: "main", targetRef: "HEAD" }
                : name === "search_files"
                  ? { query: "initial" }
                  : {},
        },
      });
      if (allowed) {
        expect(r.error).toBeUndefined();
        expect(r.result).not.toMatchObject({ isError: true });
      } else expect(r.error?.code).toBe(-32004);
    }
    expect(names.includes("submit_review")).toBe(role === "review");
    if (role === "explore" || role === "review")
      for (const name of ["request_privileged_command", "get_privileged_command_result"])
        expect(names).not.toContain(name);
  });
  it("調査境界で秘密ファイルの検索と列挙を拒否する", async () => {
    const { server, coordBridge } = await setupProject();
    const { rootPath, checkoutIdentity } = await resolveLocalFolderRoot(makeTempDir("protected-"));
    await server.commandQueue.enqueueClientCommand(
      randomUUID(),
      {
        type: "AttachRepository",
        projectId: "proj-mcp",
        repoId: "folder",
        rootPath,
        kind: "folder",
      },
      undefined,
      checkoutIdentity,
    );
    writeFileSync(join(rootPath, ".env"), "dummy-value");
    const args = { repoId: "folder", includeHidden: true };
    const search = { ...args, query: "dummy" };
    expect((await coordBridge.callTool("search_files", { ...search, path: ".env" })).isError).toBe(
      true,
    );
    expect((await coordBridge.callTool("search_files", search)).payload.matches).toEqual([]);
    expect((await coordBridge.callTool("list_files", args)).payload.files).toEqual([]);
  });
  it("調査境界で Workspace の Git 既定参照を拒否する", async () => {
    const { coordBridge, udsMcpServer, sockPath } = await setupProject();
    const worker = await coordBridge.callTool("spawn_worker", {
      taskTitle: "workspace",
      prompt: "STAY_RUNNING",
      workspace: true,
      role: "explore",
    });
    const grant = udsMcpServer.issueCapabilityToken({
      threadId: String(worker.payload.workerThreadId),
      projectId: "proj-mcp",
      role: "worker",
      workerIntentRole: "explore",
    });
    const bridge = McpStdioClient.spawn(sockPath, grant.token);
    expect(
      (await bridge.callTool("read_repo_file", { path: "README.md", ref: "main" })).isError,
    ).toBe(true);
    expect((await bridge.callTool("git_summary")).isError).toBe(true);
  });
  it("調査境界で別 Project の差分と秘密パスを除外する", async () => {
    const { repoPath, coordBridge } = await setupProject();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8" }).trim();
    const baseRef = git("rev-parse", "HEAD"),
      foreign = "refs/anyprojects/checkpoints/foreign/x";
    git("update-ref", foreign, baseRef);
    writeFileSync(join(repoPath, ".env"), "dummy-value");
    writeFileSync(join(repoPath, "public"), "visible");
    git("add", "-f", ".");
    git("commit", "-m", "update");
    for (const args of [
      { baseRef: foreign, targetRef: "main" },
      { baseRef, targetRef: foreign },
    ])
      expect((await coordBridge.callTool("git_diff", args)).isError).toBe(true);
    const diff = await coordBridge.callTool("git_diff", { baseRef, targetRef: "main" });
    expect(diff.payload.diff).toContain("visible");
    expect(diff.payload.diff).not.toContain("dummy-value");
  });
  it("秘密ファイルと通常のソース名を区別する", () => {
    expect(isSecretRepositoryPath("apps/server/src/security/secret-paths.ts")).toBe(false);
    for (const path of [
      ".env",
      ".env.local",
      "id_ed25519",
      ".pypirc",
      ".kube/config",
      ".aws/credentials",
      "cert.pem",
      "cert.key",
      ".npmrc",
      ".netrc",
      "id_rsa",
    ])
      expect(isSecretRepositoryPath(path)).toBe(true);
  });
  it("SHA-256 のコミット、ツリー、blob を解決する", async () => {
    const dir = makeTempDir("sha256-");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
    git("init", "--object-format=sha256", "-b", "main");
    writeFileSync(join(dir, "file"), "ok");
    git("add", "file");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "init");
    const service = new GitWorktreeService();
    expect(await service.resolveTreeHash(dir, "HEAD")).toHaveLength(64);
    for (const revision of [git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}")]) {
      expect(await service.resolveInspectionRevision(dir, revision, [], () => false)).toBe(
        revision,
      );
    }
    await expect(
      service.resolveInspectionRevision(dir, "a".repeat(64), [], () => false),
    ).rejects.toThrow("not allowed");
    const { server } = await setupProject();
    const q = server.commandQueue;
    const state = q.getState();
    const caller = state.threads["th-coord"],
      repo = state.repositories["repo-mcp"];
    if (!caller || !repo) throw new Error("テスト対象なし");
    const target = {
      ...caller,
      id: "target",
      role: "worker" as const,
      repoId: repo.id,
      latestCheckpointRef: git("rev-parse", "HEAD"),
    };
    const spy = vi
      .spyOn(q, "getState")
      .mockReturnValue({ ...state, threads: { ...state.threads, target } });
    try {
      expect(await resolveReviewTarget(q, service, { ...repo, rootPath: dir }, target.id)).toEqual({
        reviewTargetSha: target.latestCheckpointRef,
        reviewTargetTreeHash: git("rev-parse", "HEAD^{tree}"),
        reviewTargetTurnId: null,
      });
    } finally {
      spy.mockRestore();
    }

    expect(await service.readRepositoryBlob(dir, "file", "main", [], () => false)).toMatchObject({
      resolvedCommitSha: git("rev-parse", "HEAD"),
      blobOid: git("rev-parse", "HEAD:file"),
    });
  });
  it("担当リポジトリを全調査ツールの既定にする", async () => {
    const { server, coordBridge, udsMcpServer, sockPath } = await setupProject();
    const rootPath = createTempGitRepo(makeTempDir("second-"));
    writeFileSync(join(rootPath, "second.txt"), "secondary");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", rootPath, ...args], { encoding: "utf8" }).trim();
    git("add", ".");
    git("commit", "-m", "secondary");
    await server.commandQueue.enqueueClientCommand(randomUUID(), {
      type: "AttachRepository",
      projectId: "proj-mcp",
      repoId: "second",
      rootPath,
    });
    const result = await coordBridge.callTool("spawn_worker", {
      taskTitle: "second",
      prompt: "STAY_RUNNING",
      role: "explore",
      repoId: "second",
    });
    const threadId = String(result.payload.workerThreadId);
    await vi.waitFor(
      () => expect(server.commandQueue.getState().worktrees[threadId]).toBeDefined(),
      { timeout: 10000 },
    );
    const bridge = McpStdioClient.spawn(
      sockPath,
      udsMcpServer.issueCapabilityToken({
        threadId,
        projectId: "proj-mcp",
        role: "worker",
        trustLevel: "trusted",
      }).token,
    );
    for (const [name, args] of [
      ["list_files", {}],
      ["search_files", { query: "secondary" }],
      ["git_summary", {}],
      ["git_diff", { baseRef: git("rev-parse", "HEAD~1"), targetRef: "main" }],
      ["read_repo_file", { path: "second.txt", ref: "HEAD" }],
    ] as const) {
      const r = await bridge.callTool(name, args);
      expect(JSON.stringify(r.payload)).toMatch(/second.txt|secondary/);
    }
  });
  it("Git blob のモード、履歴、秘密パスとバイト境界を検査する", async () => {
    const { repoPath, coordBridge } = await setupProject();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8" }).trim();
    const original = git("rev-parse", "HEAD");
    git("update-ref", "refs/anyprojects/checkpoints/foreign/x", original);
    writeFileSync(join(repoPath, "binary"), "a\0b");
    writeFileSync(join(repoPath, ".env"), "hidden");
    writeFileSync(join(repoPath, "large"), "字".repeat(50000));
    writeFileSync(join(repoPath, "many"), "a\n".repeat(801));
    symlinkSync("README.md", join(repoPath, "link"));
    const source = "apps/server/src/security/secret-paths.ts";
    mkdirSync(join(repoPath, "apps/server/src/security"), { recursive: true });
    writeFileSync(join(repoPath, source), "code");
    mkdirSync(join(repoPath, ".kube"));
    for (const name of [".env.local", "id_ed25519", ".pypirc", ".kube/config"])
      writeFileSync(join(repoPath, name), "private");
    git("add", "-f", ".");
    git("update-index", "--add", "--cacheinfo", `160000,${original},module`);
    git("commit", "-m", "fixtures");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-b", "user");
    writeFileSync(join(repoPath, "README.md"), "private");
    git("commit", "-am", "private");
    const read = (path: string, ref?: string) =>
      coordBridge.callTool("read_repo_file", { path, ref });
    expect((await read(source, "HEAD")).payload).toMatchObject({
      content: "code",
      resolvedCommitSha: base,
      ref: "HEAD",
      blobOid: git("rev-parse", `main:${source}`),
    });
    for (const path of [
      ".env.local",
      "id_ed25519",
      ".pypirc",
      ".kube/config",
      "binary",
      "link",
      "module",
      ".env",
      "../outside",
      "/tmp/file",
    ])
      expect((await read(path, "HEAD")).isError).toBe(true);
    expect((await read("README.md", "refs/anyprojects/checkpoints/foreign/x")).isError).toBe(true);
    for (const ref of [undefined, "main", original]) {
      const r = await read("README.md", ref);
      expect(r.payload.content, JSON.stringify([ref, r.raw])).toBe("initial readme");
    }
    expect((await read("many", "HEAD")).payload).toMatchObject({
      totalLines: 801,
      endLine: 800,
      truncated: true,
    });
    expect((await read("large", "HEAD")).payload).toMatchObject({
      truncated: true,
      content: "字".repeat(43690),
    });
  });
  it("待機したレビューは昇格時の作業ツリーに固定し、実行中の対象を拒否する", async () => {
    const { server, coordBridge } = await setupProject();
    const q = server.commandQueue,
      projectId = "proj-mcp";
    await q.enqueue({
      source: "external",
      command: { type: "UpdateProjectSettings", projectId, maxConcurrentWorkers: 1 },
    });
    const spawnWorker = async (prompt: string, reviewOf?: string) => {
      const res = await coordBridge.callTool("spawn_worker", {
        taskTitle: prompt,
        prompt,
        role: reviewOf ? "review" : "implement",
        reviewOf,
      });
      expect(res.isError, JSON.stringify(res.raw)).toBe(false);
      return String(res.payload.workerThreadId);
    };
    const author = await spawnWorker("MAKE_REVIEW_CHANGE");
    await vi.waitFor(() => expect(q.getState().threads[author]?.latestCheckpointRef).toBeTruthy(), {
      timeout: 10000,
    });
    expect(
      (
        await coordBridge.callTool("spawn_worker", {
          taskTitle: "bad",
          prompt: "bad",
          role: "implement",
          reviewOf: author,
        })
      ).isError,
    ).toBe(true);
    const busy = await spawnWorker("STAY_RUNNING");
    await vi.waitFor(() => expect(q.getActiveTurnForThread(busy)?.status).toBe("streaming"), {
      timeout: 10000,
    });
    expect(
      (
        await coordBridge.callTool("spawn_worker", {
          taskTitle: "active",
          prompt: "active",
          role: "review",
          reviewOf: busy,
        })
      ).isError,
    ).toBe(true);
    const review = await spawnWorker("inspect", author);
    const route = () => q.getState().threads[review]?.routing;
    expect(q.getState().threads[review]?.status).toBe("queued");
    expect(route()?.reviewTargetTurnId).toBe(q.getLatestTurnForThread(author)?.id);
    const first = route()?.reviewTargetSha;
    expect(first).toMatch(/^[a-f0-9]{40}$/);
    const wt = q.getState().worktrees[author];
    if (!wt) throw new Error("作業ツリーなし");
    const capacity = q.enqueue({
      source: "external",
      command: { type: "UpdateProjectSettings", projectId, maxConcurrentWorkers: 3 },
    });
    await q.enqueue({
      source: "external",
      command: {
        type: "SendPrompt",
        projectId,
        threadId: author,
        turnId: randomUUID(),
        userMessageId: randomUUID(),
        text: "STAY_RUNNING",
      },
    });
    await vi.waitFor(() => expect(q.getActiveTurnForThread(author)?.status).toBe("streaming"), {
      timeout: 10000,
    });
    await capacity;
    await server.sessionManager["tryPromoteQueuedWorkers"](projectId);
    expect(q.getState().threads[review]?.status).toBe("queued");
    writeFileSync(join(wt.worktreePath, "review-change.txt"), "new tree");
    const enqueue = q.enqueue.bind(q);
    let injected = false;
    const spy = vi.spyOn(q, "enqueue").mockImplementation(async (input) => {
      const cmd = input.command;
      if (!injected && cmd.type === "SendPrompt" && cmd.threadId === review && cmd.promoteQueued) {
        injected = true;
        await enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            threadId: author,
            projectId,
            turnId: randomUUID(),
            userMessageId: randomUUID(),
            text: "STAY_RUNNING",
          },
        });
      }
      return enqueue(input);
    });
    await q.enqueueClientCommand("stop-author", {
      type: "CancelTurn",
      projectId,
      threadId: author,
    });
    await q.enqueueClientCommand("stop", { type: "CancelTurn", projectId, threadId: busy });
    await vi.waitFor(
      () => expect(injected && q.getActiveTurnForThread(author)?.status).toBe("streaming"),
      { timeout: 10000 },
    );
    spy.mockRestore();
    expect(q.getState().threads[review]?.status).toBe("queued");
    writeFileSync(join(wt.worktreePath, "review-change.txt"), "final tree");
    await q.enqueueClientCommand("stop-again", { type: "CancelTurn", projectId, threadId: author });
    await vi.waitFor(() => expect(q.getState().threads[review]?.status).not.toBe("queued"), {
      timeout: 10000,
    });
    await vi.waitFor(() => expect(route()?.reviewTargetSha).not.toBe(first), { timeout: 10000 });
    const updated = q.getState().worktrees[review];
    expect(updated?.baseCommit).toBe(route()?.reviewTargetSha);
    expect(route()?.reviewTargetTurnId).toBe(q.getLatestTurnForThread(author)?.id);
    if (!updated) throw new Error("レビュー作業ツリーなし");
    expect(readFileSync(join(updated.worktreePath, "review-change.txt"), "utf8")).toBe(
      "final tree",
    );
  });
  it("レビュー対象の最新チェックポイントを暗黙に選び、tree SHA で同じ差分を再取得できる", async () => {
    const { repoPath, server, sockPath, udsMcpServer, coordBridge } = await setupProject();
    const author = await coordBridge.callTool("spawn_worker", {
      taskTitle: "Checkpoint author",
      prompt: "MAKE_REVIEW_CHANGE",
      role: "implement",
    });
    expect(author.isError).toBe(false);
    const authorId = String(author.payload["workerThreadId"]);
    const checkpoint = await vi.waitFor(
      () => {
        const ref = server.commandQueue.getState().threads[authorId]?.latestCheckpointRef;
        if (!ref) throw new Error("チェックポイント作成待ち");
        return ref;
      },
      { timeout: 10000 },
    );
    const sibling = server.commandQueue.getState().worktrees[authorId]?.worktreePath;
    if (!sibling) throw new Error("レビュー対象の作業ツリーがありません");
    const mainEnv = join(repoPath, ".env");
    writeFileSync(mainEnv, "TEST_ONLY=1");
    const { rootPath: ref } = await resolveLocalFolderRoot(makeTempDir("ap-reference-"));
    writeFileSync(join(ref, "notes.md"), "folder example");
    await server.commandQueue.enqueueClientCommand("attach-ref", {
      type: "AttachRepository",
      projectId: "proj-mcp",
      rootPath: ref,
      kind: "folder",
      repoId: "ref",
    });
    const files = [join(sibling, "review-change.txt"), join(ref, "notes.md"), mainEnv];
    const review = await coordBridge.callTool("spawn_worker", {
      taskTitle: "Review checkpoint",
      prompt: `READ_REVIEW_FILES ${JSON.stringify(files)}`,
      role: "review",
      reviewOf: authorId,
    });
    expect(review.isError).toBe(false);
    const reviewer = udsMcpServer.issueCapabilityToken({
      projectId: "proj-mcp",
      threadId: String(review.payload["workerThreadId"]),
      role: "worker",
      workerIntentRole: "review",
      trustLevel: "trusted",
    });
    const reviewBridge = McpStdioClient.spawn(sockPath, reviewer.token);
    for (const bridge of [coordBridge, reviewBridge]) {
      expect((await bridge.callTool("list_files", { repoId: "ref" })).payload["files"]).toEqual([
        "notes.md",
      ]);
      const search = await bridge.callTool("search_files", { repoId: "ref", query: "folder" });
      expect(search.isError).toBe(false);
      expect(JSON.stringify(search.payload)).toContain("notes.md");
      for (const tool of ["git_summary", "git_diff"])
        expect((await bridge.callTool(tool, { repoId: "ref", baseRef: "main" })).isError).toBe(
          true,
        );
    }
    const head = await reviewBridge.callTool("read_repo_file", {
      path: "review-change.txt",
      ref: "HEAD",
    });
    expect(head.payload.resolvedCommitSha).toBe(
      server.commandQueue.getState().threads[String(review.payload.workerThreadId)]?.routing
        ?.reviewTargetSha,
    );
    const read = await reviewBridge.callTool("read_repo_file", { path: "review-change.txt" });
    expect(read.payload).toMatchObject({
      content: "checkpoint content",
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
    });
    const verdict = { targetThreadId: authorId, verdict: "approve", summary: "checked" };
    for (const change of [
      { targetThreadId: String(review.payload["workerThreadId"]) },
      { targetTreeHash: "0".repeat(40) },
    ])
      expect(
        (await reviewBridge.callTool("submit_review", { ...verdict, ...change })).isError,
      ).toBe(true);
    for (const params of [
      { path: ".env" },
      { path: ".env", ref: "HEAD" },
      { path: "notes.md", repoId: "ref", ref: "HEAD" },
      { path: "review-change.txt", ref: "refs/anyprojects/checkpoints/foreign/x" },
    ])
      expect((await reviewBridge.callTool("read_repo_file", params)).isError).toBe(true);
    writeFileSync(join(ref, "lines"), "one\ntwo\nthree\n");
    expect(
      (
        await reviewBridge.callTool("read_repo_file", {
          repoId: "ref",
          path: "lines",
          startLine: 2,
          endLine: 2,
        })
      ).payload,
    ).toMatchObject({ content: "two", totalLines: 3 });
    const diff = await reviewBridge.callTool("git_diff", { baseRef: "main" });
    expect(diff.isError).toBe(false);
    expect(diff.payload["targetSha"]).toBe(
      execFileSync("git", ["-C", repoPath, "rev-parse", checkpoint], { encoding: "utf8" }).trim(),
    );
    expect(diff.payload["diff"]).toContain("+checkpoint content");
    expect((await reviewBridge.callTool("submit_review", verdict)).payload.targetTreeHash).toBe(
      diff.payload.targetTreeHash,
    );
    const pinned = await reviewBridge.callTool("git_diff", {
      baseRef: "main",
      targetRef: diff.payload["targetTreeHash"],
    });
    expect(pinned.payload["diff"]).toBe(diff.payload["diff"]);
    const pending = await vi.waitFor(
      () => {
        const permission = Object.values(server.commandQueue.getState().permissions).find(
          (item) => item.threadId === review.payload["workerThreadId"] && item.status === "pending",
        );
        if (!permission) throw new Error("メインチェックアウトの読み取り承認待ち");
        return permission;
      },
      { timeout: 10000 },
    );
    expect(pending.inputSummary).toContain(".env");
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ResolvePermission",
        projectId: "proj-mcp",
        permissionId: pending.id,
        decision: "denied",
      },
    });
    await vi.waitFor(
      () => {
        const replies = Object.values(server.commandQueue.getState().messages)
          .filter(
            (message) =>
              message.threadId === review.payload["workerThreadId"] && message.role === "assistant",
          )
          .map((message) => message.text);
        expect(replies).toContain("allow_once,allow_once,reject_once");
      },
      { timeout: 10000 },
    );
  });

  it("通常起動時の実装 Worker に macOS だけ特権ツールと利用規約を公開する", async () => {
    const { server, udsMcpServer, coordBridge } = await setupProject();
    await server.commandQueue.enqueueClientCommand(randomUUID(), {
      type: "CreateThread",
      projectId: "proj-mcp",
      threadId: "privileged-worker",
      title: "Worker",
    });
    const { token } = udsMcpServer.issueCapabilityToken({
      projectId: "proj-mcp",
      threadId: "privileged-worker",
      role: "worker",
    });
    for (const method of ["initialize", "tools/list"] as const) {
      const text = JSON.stringify(
        (await udsMcpServer.handleRequest({ token, id: 1, method })).result,
      );
      for (const name of ["request_privileged_command", "get_privileged_command_result"])
        expect(text.includes(name)).toBe(process.platform === "darwin");
    }
    expect(JSON.stringify(await coordBridge.request("initialize"))).not.toContain(
      "request_privileged_command",
    );
  });
  it("exercises Coordinator and Worker tools over real mcp.sock (0600) + bridge-cli with capability auth and <2s latency", async () => {
    const { dir, repoPath, server, sockPath, udsMcpServer, coordBridge } = await setupProject();
    // 2. Invalid capability token is rejected with -32003 Unauthorized
    const invalidBridge = McpStdioClient.spawn(sockPath, "0".repeat(64));
    const invalidInit = await invalidBridge.request("initialize");
    expect(invalidInit.error?.code).toBe(-32003);
    expect(invalidInit.error?.message).toMatch(/unauthorized/i);

    // Initialize + tools/list -> must expose all Coordinator tools & instructions
    const coordInit = await coordBridge.request("initialize");
    expect(coordInit.error).toBeUndefined();
    expect(String(coordInit.result?.["instructions"] ?? "")).toContain("COORDINATOR");

    const coordList = await coordBridge.request("tools/list");
    const coordTools = (coordList.result?.["tools"] as Array<{ name: string }>) ?? [];
    expect(coordTools.map((t) => t.name)).toEqual([...COORDINATOR_TOOL_NAMES]);
    expect(coordTools).toHaveLength(COORDINATOR_TOOL_NAMES.length);

    // Coordinator Tool 1: git_summary
    const gitSum = await coordBridge.callTool("git_summary", { maxCommits: 5 });
    expect(gitSum.isError).toBe(false);
    expect(gitSum.elapsedMs).toBeLessThan(2_000);
    expect(String(gitSum.payload["log"])).toContain("initial commit");

    // Coordinator Tools: list_files & search_files (bounded, symlink-safe Bash alternatives)
    mkdirSync(join(repoPath, "docs", "nested", "deep"), { recursive: true });
    writeFileSync(join(repoPath, "docs", "guide.md"), "# Guide\nPriority: Ship MCP safely\n");
    writeFileSync(join(repoPath, "docs", "nested", "deep", "notes.md"), "deep priority note\n");
    writeFileSync(join(repoPath, "docs", ".hidden.md"), "hidden priority secret\n");
    writeFileSync(join(repoPath, "docs", "blob.bin"), Buffer.from([0x70, 0x00, 0x71, 0x00]));
    const outsideFile = join(dir, "outside.txt");
    writeFileSync(outsideFile, "outside secret priority\n");
    symlinkSync(outsideFile, join(repoPath, "docs", "escape-link.txt"));

    const listed = await coordBridge.callTool("list_files", { path: "docs" });
    expect(listed.isError).toBe(false);
    expect(listed.elapsedMs).toBeLessThan(2_000);
    expect(listed.payload["files"]).toEqual([
      "docs/blob.bin",
      "docs/guide.md",
      "docs/nested/deep/notes.md",
    ]);
    expect(listed.payload["truncated"]).toBe(false);

    const listedHidden = await coordBridge.callTool("list_files", {
      path: "docs/",
      includeHidden: true,
      maxDepth: 1,
    });
    expect(listedHidden.isError).toBe(false);
    expect(listedHidden.payload["files"]).toEqual([
      "docs/.hidden.md",
      "docs/blob.bin",
      "docs/guide.md",
    ]);
    expect(listedHidden.payload["truncated"]).toBe(true);

    const listedCapped = await coordBridge.callTool("list_files", {
      path: "docs",
      maxEntries: 1,
    });
    expect(listedCapped.isError).toBe(false);
    expect(listedCapped.payload["files"]).toHaveLength(1);
    expect(listedCapped.payload["truncated"]).toBe(true);

    expect((await coordBridge.callTool("list_files", { path: "../outside.txt" })).isError).toBe(
      true,
    );
    expect((await coordBridge.callTool("list_files", { path: ".git" })).isError).toBe(true);
    expect(
      (await coordBridge.callTool("list_files", { path: "docs/escape-link.txt" })).isError,
    ).toBe(true);
    expect((await coordBridge.callTool("list_files", { path: "docs/guide.md" })).isError).toBe(
      true,
    );

    const searched = await coordBridge.callTool("search_files", {
      path: "docs",
      query: "priority",
    });
    expect(searched.isError).toBe(false);
    expect(searched.elapsedMs).toBeLessThan(2_000);
    expect(searched.payload["matches"]).toEqual([
      { file: "docs/guide.md", line: 2, text: "Priority: Ship MCP safely" },
      { file: "docs/nested/deep/notes.md", line: 1, text: "deep priority note" },
    ]);

    mkdirSync(join(repoPath, "large"));
    writeFileSync(join(repoPath, "large/source.ts"), `${"x".repeat(600 * 1024)}\nneedle`);
    writeFileSync(join(repoPath, "large/oversized"), Buffer.alloc(4 * 1024 * 1024 + 1));
    writeFileSync(join(repoPath, "large/binary"), Buffer.from([1, 0]));
    const large = await coordBridge.callTool("search_files", { path: "large", query: "needle" });
    expect(large.payload).toMatchObject({
      matches: [{ file: "large/source.ts", line: 2, text: "needle" }],
      searchedFiles: 1,
      skippedFiles: 2,
      skippedFileDetails: [
        { file: "large/binary", reason: "binary" },
        { file: "large/oversized", reason: "too_large" },
      ],
    });

    const searchedCase = await coordBridge.callTool("search_files", {
      path: "docs/guide.md",
      query: "priority",
      caseSensitive: true,
    });
    expect(searchedCase.isError).toBe(false);
    expect(searchedCase.payload["matches"]).toEqual([]);

    const searchedHidden = await coordBridge.callTool("search_files", {
      path: "docs",
      query: "hidden",
      includeHidden: true,
    });
    expect(searchedHidden.isError).toBe(false);
    expect(searchedHidden.payload["matches"]).toHaveLength(1);

    expect((await coordBridge.callTool("search_files", { query: "   " })).isError).toBe(true);
    expect(
      (
        await coordBridge.callTool("search_files", {
          path: "docs/escape-link.txt",
          query: "secret",
        })
      ).isError,
    ).toBe(true);
    // Explicit hidden path requires `includeHidden: true`
    expect(
      (
        await coordBridge.callTool("search_files", {
          path: "docs/.hidden.md",
          query: "hidden",
        })
      ).isError,
    ).toBe(true);
    mkdirSync(join(repoPath, "docs", ".secretdir"), { recursive: true });
    writeFileSync(join(repoPath, "docs", ".secretdir", "a.txt"), "topsecret\n");
    expect((await coordBridge.callTool("list_files", { path: "docs/.secretdir" })).isError).toBe(
      true,
    );
    // Linked worktree-style `.git` regular file is excluded even with `includeHidden: true`
    mkdirSync(join(repoPath, "docs", "subwt"), { recursive: true });
    writeFileSync(join(repoPath, "docs", "subwt", ".git"), "gitdir: /internal/path\n");
    const listedWithDotGitFile = await coordBridge.callTool("list_files", {
      path: "docs/subwt",
      includeHidden: true,
    });
    expect(listedWithDotGitFile.isError).toBe(false);
    expect(listedWithDotGitFile.payload["files"]).toEqual([]);
    const searchedDotGitFile = await coordBridge.callTool("search_files", {
      path: "docs/subwt",
      query: "gitdir:",
      includeHidden: true,
    });
    expect(searchedDotGitFile.isError).toBe(false);
    expect(searchedDotGitFile.payload["matches"]).toEqual([]);
    const deniedKeySearch = await coordBridge.callTool("search_files", {
      path: "docs/control.key",
      query: "test",
    });
    expect(deniedKeySearch.isError).toBe(true);
    expect(deniedKeySearch.payload).toMatchObject({
      error: "FORBIDDEN",
      message: expect.stringContaining("control.key"),
    });
    const literal = await coordBridge.callTool("search_files", {
      path: "docs",
      query: "control.key",
    });
    expect(literal.isError).toBe(false);

    // Deep directory exceeding maxDepth=8 marks search_files `truncated: true`
    const deepDir = join(repoPath, "docs", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9");
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, "leaf.txt"), "deepneedle\n");
    const searchedDeep = await coordBridge.callTool("search_files", {
      path: "docs",
      query: "deepneedle",
    });
    expect(searchedDeep.isError).toBe(false);
    expect(searchedDeep.payload["truncated"]).toBe(true);
    rmSync(join(repoPath, "docs"), { recursive: true, force: true });

    // Coordinator Tool 2: read_shared_context
    const readGoal = await coordBridge.callTool("read_shared_context", { docName: "goal" });
    expect(readGoal.isError).toBe(false);
    expect(readGoal.payload["version"]).toBe(1);
    expect((readGoal.payload["sections"] as Array<{ body: string }>)[0]?.body).toBe(
      "Ship Phase 3 MCP cleanly",
    );

    // Coordinator Tool 3: append_context_entry
    const appendDec = await coordBridge.callTool("append_context_entry", {
      docName: "decisions",
      title: "Use UDS 0600",
      body: "Capability token over control.sock",
    });
    expect(appendDec.isError).toBe(false);
    expect(appendDec.elapsedMs).toBeLessThan(2_000);
    expect(Number(appendDec.payload["contextVersion"])).toBeGreaterThanOrEqual(2);

    // Coordinator Tool 4: replace_context_section (success + optimistic lock conflict + user-only goal)
    const archOk = await coordBridge.callTool("replace_context_section", {
      docName: "architecture",
      sectionId: "sec-1",
      heading: "MCP Bridge",
      body: "stdio <-> UDS 0600",
      expectedVersion: 0,
    });
    expect(archOk.isError).toBe(false);
    expect(archOk.payload["version"]).toBe(0);
    expect(archOk.payload["status"]).toBe("pending");
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ReviewContextCuration",
        projectId: "proj-mcp",
        proposalId: String(archOk.payload["proposalId"]),
        decision: "accept",
      },
    });

    const archConflict = await coordBridge.callTool("replace_context_section", {
      docName: "architecture",
      sectionId: "sec-1",
      heading: "MCP Bridge",
      body: "stale write",
      expectedVersion: 0,
    });
    expect(archConflict.isError).toBe(true);
    expect(archConflict.payload["error"]).toBe("VERSION_CONFLICT");
    expect(archConflict.payload["currentVersion"]).toBe(1);
    expect(archConflict.payload["currentDoc"]).toMatchObject({
      version: 1,
      docName: "architecture",
    });

    const goalForbidden = await coordBridge.callTool("replace_context_section", {
      docName: "goal",
      sectionId: "g1",
      heading: "Hijack",
      body: "Not allowed",
      expectedVersion: 1,
    });
    expect(goalForbidden.isError).toBe(true);
    expect(goalForbidden.payload["error"]).toBe("FORBIDDEN");

    const retirement = await coordBridge.callTool("curate_shared_context", {
      summary: "Shipped",
      entryRetirements: [{ entryId: appendDec.payload["entryId"], reason: "implemented" }],
    });
    expect(retirement.payload["status"]).toBe("pending");
    expect(
      server.commandQueue.getState().sharedContextByProject["proj-mcp"]?.entries[0]?.status,
    ).not.toBe("retired");
    // Coordinator Tool 5: spawn_worker (normal + idempotent dedup)
    const spawn1 = await coordBridge.callTool("spawn_worker", {
      taskTitle: "Implement Feature X",
      prompt: "STAY_RUNNING Feature X",
      role: "implement",
    });
    expect(spawn1.isError).toBe(false);
    expect(spawn1.elapsedMs).toBeLessThan(2_000);
    const worker1Id = String(spawn1.payload["workerThreadId"]);
    expect(worker1Id.length).toBeGreaterThan(0);
    expect(spawn1.payload["status"]).toBe("running");
    expect((spawn1.payload["routing"] as { engine?: string } | undefined)?.engine).toBe("codex");

    const spawn1Dup = await coordBridge.callTool("spawn_worker", {
      taskTitle: "Implement Feature X",
      prompt: "STAY_RUNNING Feature X",
      role: "implement",
    });
    expect(spawn1Dup.isError).toBe(false);
    expect(spawn1Dup.payload["workerThreadId"]).toBe(worker1Id);
    expect(spawn1Dup.payload["deduplicated"]).toBe(true);

    // Coordinator Tool 6: fork_arena
    const arena = await coordBridge.callTool("fork_arena", {
      taskTitle: "Compare Algorithms",
      prompt: "Quick benchmark",
      engines: ["claude", "grok"],
    });
    expect(arena.isError).toBe(false);
    expect(arena.elapsedMs).toBeLessThan(2_000);
    const arenaWorkers = arena.payload["workerThreadIds"] as string[];
    expect(arenaWorkers).toHaveLength(2);

    // Coordinator Tool 7: list_workers
    const listWorkers = await coordBridge.callTool("list_workers", {});
    expect(listWorkers.isError).toBe(false);
    const workers = listWorkers.payload["workers"] as Array<{ workerThreadId: string }>;
    expect(workers.some((w) => w.workerThreadId === worker1Id)).toBe(true);
    expect(workers.length).toBeGreaterThanOrEqual(3);

    // 4. Issue Worker capability token bound strictly to `worker1Id`
    const workerGrant = udsMcpServer.issueCapabilityToken({
      projectId: "proj-mcp",
      threadId: worker1Id,
      role: "worker",
      trustLevel: "trusted",
      turnId: "worker-turn-1",
    });
    const workerBridge = McpStdioClient.spawn(sockPath, workerGrant.token);

    // Worker tools/list -> MUST expose only the Worker tools
    const workerInit = await workerBridge.request("initialize");
    expect(String(workerInit.result?.["instructions"] ?? "")).toContain("WORKER");

    const workerList = await workerBridge.request("tools/list");
    const workerTools = (workerList.result?.["tools"] as Array<{ name: string }>) ?? [];
    expect(workerTools.map((t) => t.name)).toEqual(
      WORKER_TOOL_NAMES.filter((name) => !name.includes("privileged_command")),
    );
    expect(workerTools).toHaveLength(8);
    const guide = "get_verification_playbook";
    for (const args of [
      {},
      { phase: "unknown" },
      { phase: "implement" },
      { phase: "implement", layer: "other" },
      { phase: "assess", layer: null },
      { phase: "assess", extra: true },
    ]) {
      expect((await workerBridge.callTool(guide, args)).raw.error?.code).toBe(-32602);
    }
    expect(
      (await workerBridge.callTool(guide, { phase: "implement", layer: "ui" })).payload["playbook"],
    ).toContain("Chromium");

    // Worker attempting a Coordinator tool (`spawn_worker`) -> forbidden (-32004)!
    const workerSpawnAttempt = await workerBridge.callTool("spawn_worker", {
      taskTitle: "Illegal sub-worker",
      prompt: "Should be denied",
    });
    expect(workerSpawnAttempt.raw.error?.code).toBe(-32004);

    // Worker Tool 1: read_shared_context
    const workerReadArch = await workerBridge.callTool("read_shared_context", {
      docName: "architecture",
    });
    expect(workerReadArch.isError).toBe(false);
    expect(workerReadArch.payload["version"]).toBe(1);

    // Worker Tool 2: checkpoint (also pass spoofed threadId to prove server ignores it!)
    const workerCp = await workerBridge.callTool("checkpoint", {
      summary: "Parsed input schema",
      nextSteps: "Write unit tests",
      threadId: "th-coord",
    });
    expect(workerCp.isError).toBe(false);
    expect(workerCp.payload["workerThreadId"]).toBe(worker1Id);
    expect(server.commandQueue.getState().threads[worker1Id]?.latestCheckpointSummary).toBe(
      "Parsed input schema",
    );

    // Worker Tool 3: propose_context_update -> creates proposal + enqueues coordinator inbox item!
    const proposalRes = await workerBridge.callTool("propose_context_update", {
      targetDoc: "discoveries",
      title: "Bridge Latency",
      body: "Sub-10ms roundtrip over UDS 0600",
    });
    expect(proposalRes.isError).toBe(false);
    const proposalId = String(proposalRes.payload["proposalId"]);
    expect(proposalRes.payload["status"]).toBe("pending");

    const unsafeWorker = udsMcpServer.issueCapabilityToken({
      projectId: "proj-mcp",
      threadId: worker1Id,
      role: "worker",
      turnId: "worker-turn-1",
      trustLevel: "untrusted",
    });
    const unsafeBridge = McpStdioClient.spawn(sockPath, unsafeWorker.token);
    const suggestion = await unsafeBridge.callTool("propose_context_update", {
      targetDoc: "decisions",
      title: "Unsafe",
      body: "External input",
    });
    expect(suggestion.isError).toBe(false);
    expect(
      Object.values(server.commandQueue.getState().inboxItems).find(
        (i) => i.refId === suggestion.payload["proposalId"],
      )?.trustLevel,
    ).toBe("untrusted");
    const unsafeId = String(suggestion.payload["proposalId"]);
    const denied = await coordBridge.callTool("review_context_proposals", {
      proposalId: unsafeId,
      decision: "accept",
    });
    expect(denied.isError).toBe(true);
    expect(denied.payload["error"]).toBe("FORBIDDEN");
    const readContext = () => server.mainDb.readSharedContext("proj-mcp");
    expect(readContext().proposals.find((p) => p.id === unsafeId)?.status).toBe("pending");
    expect(readContext().entries.some((e) => e.body === "External input")).toBe(false);
    await server.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ReviewContextProposal",
        projectId: "proj-mcp",
        proposalId: unsafeId,
        decision: "accept",
        reviewerRole: "user",
      },
    });
    expect(readContext().entries).toContainEqual(
      expect.objectContaining({ docName: "decisions", body: "External input", authorRole: "user" }),
    );

    // Worker Tool 4: finish -> sets status=completed + enqueues worker_finished inbox item!
    const finishRes = await workerBridge.callTool("finish", {
      status: "done",
      summary: "Implemented Feature X with tests",
      nextSteps: "Ready for Coordinator review",
    });
    expect(finishRes.isError).toBe(false);
    expect(finishRes.payload["workerThreadId"]).toBe(worker1Id);
    expect(server.notificationHub.poll().events).toContainEqual(
      expect.objectContaining({ kind: "worker_finished", threadId: worker1Id, repoId: "repo-mcp" }),
    );
    expect(server.commandQueue.getState().threads[worker1Id]?.status).toBe("completed");

    // Coordinator Tool 8: inspect_worker (with includeDiffStat) + verify `_pendingNotifications` piggyback!
    const inspectRes = await coordBridge.callTool("inspect_worker", {
      workerThreadId: worker1Id,
      includeDiffStat: true,
    });
    expect(inspectRes.isError).toBe(false);
    expect(inspectRes.payload["finishSummary"]).toBe("Implemented Feature X with tests");
    expect(inspectRes.payload["latestCheckpointSummary"]).toBe("Parsed input schema");
    const piggybacked = inspectRes.payload["_pendingNotifications"] as Array<{
      kind: string;
      refId: string;
    }>;
    expect(Array.isArray(piggybacked)).toBe(true);
    expect(piggybacked.some((n) => n.kind === "worker_finished" && n.refId === worker1Id)).toBe(
      true,
    );
    expect(piggybacked.some((n) => n.kind === "context_proposal" && n.refId === proposalId)).toBe(
      true,
    );

    const assessment = await coordBridge.callTool(guide, { phase: "assess" });
    expect(assessment.payload["_pendingNotifications"]).toEqual(piggybacked);

    // Coordinator Tool 9: review_context_proposals (accept Worker proposal -> lands in Shared Context!)
    const reviewRes = await coordBridge.callTool("review_context_proposals", {
      proposalId,
      decision: "accept",
    });
    expect(reviewRes.isError).toBe(false);
    expect(reviewRes.payload["status"]).toBe("accepted");

    const readDiscoveries = await coordBridge.callTool("read_shared_context", {
      docName: "discoveries",
    });
    expect(
      (readDiscoveries.payload["entries"] as Array<{ title: string }>).some(
        (e) => e.title === "Bridge Latency",
      ),
    ).toBe(true);

    // Coordinator Tool 10: cancel_worker (cancel the STAY_RUNNING turn on worker1Id)
    const cancelRes = await coordBridge.callTool("cancel_worker", {
      workerThreadId: worker1Id,
      reason: "Switching direction",
    });
    expect(cancelRes.isError).toBe(false);
    expect(cancelRes.payload["cancelled"]).toBe(true);

    // Wait briefly for worker1Id turn to settle before steering
    await server.sessionManager.waitForTurnSettled(worker1Id, 1_500);

    // Coordinator Tool 11: steer_worker (send follow-up feedback turn)
    const steerRes = await coordBridge.callTool("steer_worker", {
      workerThreadId: worker1Id,
      feedbackPrompt: "Please add edge-case coverage",
    });
    expect(steerRes.isError).toBe(false);
    expect(steerRes.payload["status"]).toBe("running");
    expect(String(steerRes.payload["turnId"]).length).toBeGreaterThan(0);

    // Verify untrusted Coordinator turn triggers approval gate instead of auto-starting worker
    await server.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "SendPrompt",
        projectId: "proj-mcp",
        threadId: "th-coord",
        turnId: "coord-untrusted-turn",
        userMessageId: "u-coord-untrusted",
        text: "STAY_RUNNING untrusted webhook prompt",
        triggerKind: "subscription",
        trustLevel: "untrusted",
      },
    });
    const untrustedGrant = udsMcpServer.issueCapabilityToken({
      projectId: "proj-mcp",
      threadId: "th-coord",
      role: "coordinator",
      trustLevel: "untrusted",
      turnId: "coord-untrusted-turn",
    });
    const untrustedBridge = McpStdioClient.spawn(sockPath, untrustedGrant.token);
    for (const tool of [
      "append_context_entry",
      "replace_context_section",
      "review_context_proposals",
      "curate_shared_context",
    ]) {
      expect((await untrustedBridge.callTool(tool, {})).payload["error"]).toBe("FORBIDDEN");
      expect((await coordBridge.callTool(tool, {})).payload["error"]).toBe("FORBIDDEN");
    }
    expect(
      (await untrustedBridge.callTool(guide, { phase: "assess" })).payload["playbook"],
    ).toContain("Phase 0");
    const untrustedSpawn = await untrustedBridge.callTool("spawn_worker", {
      newWorkRequestTitle: "Untrusted Webhook Worker",
      taskTitle: "Untrusted Webhook Worker",
      prompt: "Run from external event",
    });
    expect(untrustedSpawn.isError).toBe(false);
    expect(untrustedSpawn.payload["status"]).toBe("awaiting_permission");
    expect(String(untrustedSpawn.payload["permissionId"] ?? "").length).toBeGreaterThan(0);
  });
});
