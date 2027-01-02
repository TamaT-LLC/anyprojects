import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  ALL_ROUTING_SLOTS,
  type McpUdsRequest,
  type McpUdsResponse,
  type ThreadRole,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersistentUdsTransport, runBridgeCli, type TimeoutScheduler } from "../src/bridge-cli.js";
import {
  ANYPROJECTS_MCP_PROTOCOL_VERSION,
  ANYPROJECTS_MCP_SERVER_NAME,
  ARCHIVE_WORKER_TOOL,
  ATTACH_ARTIFACT_TOOL,
  CAPABILITY_TOKEN_ENV,
  CONTROL_SOCKET_ENV,
  COORDINATOR_TOOL_NAMES,
  GIT_DIFF_TOOL,
  getServerInstructionsForRole,
  getToolsForRole,
  isToolAllowedForRole,
  REVIEW_WORKER_TOOL_NAMES,
  resolveMcpBridgeLaunchSpec,
  SUBMIT_REVIEW_TOOL,
  WORKER_TOOL_NAMES,
} from "../src/index.js";

interface TokenPrincipal {
  readonly projectId: string;
  readonly threadId: string;
  readonly role: ThreadRole;
}

interface JsonRpcReply {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: Record<string, unknown>;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

interface TestUdsServer {
  readonly socketPath: string;
  readonly receivedRequests: McpUdsRequest[];
  close(): Promise<void>;
}

const tempDirs: string[] = [];
const activeServers: TestUdsServer[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockUdsServer(
  tokens: ReadonlyMap<string, TokenPrincipal>,
): Promise<TestUdsServer> {
  const dir = createTempDir("ap-mcp-uds-");
  const socketPath = path.join(dir, "control.sock");
  const receivedRequests: McpUdsRequest[] = [];
  const activeSockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
    const rl = readline.createInterface({
      input: socket,
      crlfDelay: Number.POSITIVE_INFINITY,
    });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        return;
      }
      const req = JSON.parse(trimmed) as McpUdsRequest;
      receivedRequests.push(req);

      const principal = tokens.get(req.token);
      if (!principal) {
        const unauthorized: McpUdsResponse = {
          id: req.id,
          error: {
            code: -32003,
            message: "Invalid or expired capability token",
          },
        };
        socket.write(`${JSON.stringify(unauthorized)}\n`);
        return;
      }

      if (req.method === "initialize") {
        const response: McpUdsResponse = {
          id: req.id,
          result: {
            protocolVersion: ANYPROJECTS_MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: {
              name: ANYPROJECTS_MCP_SERVER_NAME,
              version: "0.6.3",
            },
            instructions: getServerInstructionsForRole(principal.role),
          },
        };
        socket.write(`${JSON.stringify(response)}\n`);
        return;
      }

      if (req.method === "tools/list") {
        const response: McpUdsResponse = {
          id: req.id,
          result: {
            tools: getToolsForRole(principal.role),
          },
        };
        socket.write(`${JSON.stringify(response)}\n`);
        return;
      }

      if (req.method === "tools/call") {
        const toolName = typeof req.params?.["name"] === "string" ? req.params["name"] : "";
        if (!isToolAllowedForRole(principal.role, toolName)) {
          const forbidden: McpUdsResponse = {
            id: req.id,
            error: {
              code: -32004,
              message: `Tool "${toolName}" is not permitted for role "${principal.role}"`,
            },
          };
          socket.write(`${JSON.stringify(forbidden)}\n`);
          return;
        }

        const payload = {
          ok: true,
          tool: toolName,
          authenticatedThreadId: principal.threadId,
          authenticatedRole: principal.role,
          arguments: req.params?.["arguments"] ?? {},
        };
        const response: McpUdsResponse = {
          id: req.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        };
        socket.write(`${JSON.stringify(response)}\n`);
        return;
      }

      const unknown: McpUdsResponse = {
        id: req.id,
        error: {
          code: -32601,
          message: `Unsupported UDS method: ${String(req.method)}`,
        },
      };
      socket.write(`${JSON.stringify(unknown)}\n`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      resolve();
    });
  });

  const handle: TestUdsServer = {
    socketPath,
    receivedRequests,
    close: async () => {
      await new Promise<void>((resolve) => {
        for (const s of activeSockets) {
          s.destroy();
        }
        server.close(() => resolve());
      });
    },
  };
  activeServers.push(handle);
  return handle;
}

class StdioJsonRpcClient {
  private readonly child: ReturnType<typeof spawn>;
  private readonly queue: JsonRpcReply[] = [];
  private readonly waiters: Array<(reply: JsonRpcReply) => void> = [];
  readonly stderrLines: string[] = [];
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;

  constructor(spec: ReturnType<typeof resolveMcpBridgeLaunchSpec>, cwd = os.tmpdir()) {
    this.child = spawn(spec.command, [...spec.args], {
      cwd,
      env: { ...process.env, ...spec.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    if (!this.child.stdout || !this.child.stderr || !this.child.stdin) {
      throw new Error("Bridge CLI stdio pipes unavailable");
    }

    const rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        return;
      }
      const parsed = JSON.parse(trimmed) as JsonRpcReply;
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        this.queue.push(parsed);
      }
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrLines.push(chunk);
    });

    this.exited = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    });
  }

  sendRaw(payload: Record<string, unknown>): void {
    this.child.stdin?.write(`${JSON.stringify(payload)}\n`);
  }

  async nextReply(timeoutMs = 2_000): Promise<JsonRpcReply> {
    const queued = this.queue.shift();
    if (queued) {
      return queued;
    }
    return await new Promise<JsonRpcReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onReply);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for MCP bridge reply after ${String(timeoutMs)}ms`));
      }, timeoutMs);

      const onReply = (reply: JsonRpcReply): void => {
        clearTimeout(timer);
        resolve(reply);
      };
      this.waiters.push(onReply);
    });
  }

  endStdin(): void {
    this.child.stdin?.end();
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** 公開スキーマが使うキーワードだけを扱う検証。未知のキーワードは見落とさず失敗させる。 */
function matchesSchema(schema: object, value: unknown): boolean {
  const {
    type,
    properties = {},
    required = [],
    additionalProperties,
    enum: allowed,
    items,
    description: _description,
    ...rest
  } = schema as {
    type: string | string[];
    properties?: Record<string, object>;
    required?: string[];
    additionalProperties?: false;
    enum?: unknown[];
    items?: object;
    description?: string;
  };
  if (Object.keys(rest).length > 0) {
    throw new Error(`Unsupported keywords: ${Object.keys(rest).join(", ")}`);
  }
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (![type].flat().includes(actual)) return false;
  if (allowed && !allowed.includes(value)) return false;
  if (Array.isArray(value)) return value.every((item) => !items || matchesSchema(items, item));
  if (actual !== "object") return true;
  const record = value as Record<string, unknown>;
  return (
    required.every((key) => Object.hasOwn(record, key)) &&
    Object.entries(record).every(([key, child]) => {
      const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
      return property ? matchesSchema(property, child) : additionalProperties !== false;
    })
  );
}

describe("MCP tool catalog", () => {
  it("公開スキーマで target のオブジェクト、省略、null を受け入れ、不正な型を拒否する", () => {
    const tool = getToolsForRole("coordinator").find(
      ({ name }) => name === "propose_routing_update",
    );
    if (!tool) throw new Error("propose_routing_update not found");
    const accepts = (...updates: object[]) =>
      matchesSchema(tool.inputSchema, { source: "user_request", summary: "Use Opus", updates });
    const route = { engine: "claude", model: "claude-opus-5-6", onUnavailable: "strict" };

    for (const slot of ALL_ROUTING_SLOTS) expect(accepts({ slot, target: route })).toBe(true);
    expect(accepts({ slot: "errand", target: route })).toBe(false);
    expect(accepts({ slot: "visual", target: route })).toBe(true);
    expect(accepts({ slot: "visual" })).toBe(true);
    expect(accepts({ slot: "visual", target: null })).toBe(true);
    expect(
      accepts(
        { slot: "visual", target: route },
        { slot: "review" },
        { slot: "explore", target: null },
      ),
    ).toBe(true);
    for (const target of [
      "claude",
      1,
      true,
      [],
      {},
      { ...route, engine: "x" },
      { ...route, x: 1 },
    ]) {
      expect(accepts({ slot: "visual", target })).toBe(false);
    }
  });

  it("spawn_worker は perf を実装の作業区分として案内する", () => {
    const tool = getToolsForRole("coordinator").find(({ name }) => name === "spawn_worker");
    if (!tool) throw new Error("spawn_worker not found");
    expect(tool.inputSchema.properties["workClass"]?.enum).toEqual([
      "standard",
      "high_repair_cost",
      "visual",
      "perf",
    ]);
    expect(tool.inputSchema.properties["workClassReason"]?.description).toContain("'perf'");
    expect(getServerInstructionsForRole("coordinator")).toContain("workClass='perf'");
  });

  it("spawn_worker の role に chore を受け入れ、chore には実装 Worker と同じツールを渡す", () => {
    const tool = getToolsForRole("coordinator").find(({ name }) => name === "spawn_worker");
    if (!tool) throw new Error("spawn_worker not found");
    const accepts = (role: string) =>
      matchesSchema(tool.inputSchema, { taskTitle: "Check CI", prompt: "gh run list", role });
    for (const role of ["implement", "review", "explore", "chore"])
      expect(accepts(role)).toBe(true);
    expect(accepts("errand")).toBe(false);
    expect(getToolsForRole("chore")).toEqual(getToolsForRole("implement"));
    expect(getToolsForRole("worker", "chore")).toEqual(getToolsForRole("worker", "implement"));
    expect(isToolAllowedForRole("worker", "spawn_worker", "chore")).toBe(false);
    expect(isToolAllowedForRole("worker", "submit_review", "chore")).toBe(false);
    expect(getServerInstructionsForRole("coordinator")).toContain("role='chore'");
  });

  it("steer_worker は既存依頼 ID と新規タイトルをそれぞれ省略可能にする", () => {
    const tool = getToolsForRole("coordinator").find(({ name }) => name === "steer_worker");
    if (!tool) throw Error("steer_worker");
    const args = { workerThreadId: "w", feedbackPrompt: "続行" };
    for (const target of [{}, { workRequestId: "r" }, { newWorkRequestTitle: "作業" }])
      expect(matchesSchema(tool.inputSchema, { ...args, ...target })).toBe(true);
    expect(matchesSchema(tool.inputSchema, { ...args, workRequestId: 1 })).toBe(false);
  });

  it("defines Coordinator and Worker tools with structured arrays only for batch proposals", () => {
    const coordTools = getToolsForRole("coordinator");
    const workerTools = getToolsForRole("worker");

    expect(coordTools).toHaveLength(32);
    expect(COORDINATOR_TOOL_NAMES).toEqual([
      "present_html",
      "present_interactive",
      "spawn_worker",
      "fork_arena",
      "list_workers",
      "inspect_worker",
      "steer_worker",
      "cancel_worker",
      "archive_worker",
      "git_summary",
      "git_diff",
      "read_repo_file",
      "list_files",
      "search_files",
      "read_shared_context",
      "get_verification_playbook",
      "append_context_entry",
      "replace_context_section",
      "curate_shared_context",
      "review_context_proposals",
      "submit_plan",
      "propose_plan_patch",
      "escalate_decision",
      "run_integration_train",
      "get_routing_config",
      "propose_routing_update",
      "propose_goal",
      "propose_subscription",
      "schedule_followup",
      "resolve_turn",
      "update_work_requests",
      "watch_github_pr",
    ]);

    expect(workerTools).toHaveLength(10);
    expect(WORKER_TOOL_NAMES).toEqual([
      "request_privileged_command",
      "get_privileged_command_result",
      "finish",
      "checkpoint",
      "read_shared_context",
      "get_verification_playbook",
      "propose_context_update",
      "attach_artifact",
      "present_html",
      "present_interactive",
    ]);

    for (const tool of [...coordTools, ...workerTools]) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const prop of Object.values(tool.inputSchema.properties)) {
        if (prop.type === "object") expect(tool.name).toBe("propose_subscription");
        else expect(["string", "number", "integer", "boolean", "array"]).toContain(prop.type);
        if (prop.type === "array") {
          expect(prop.items?.type).toBe(
            [
              "curate_shared_context",
              "propose_routing_update",
              "propose_goal",
              "update_work_requests",
            ].includes(tool.name)
              ? "object"
              : "string",
          );
        }
      }
    }

    expect(getServerInstructionsForRole("coordinator")).toContain("READ-ONLY");
    expect(getServerInstructionsForRole("worker")).toContain("finish(");
    expect(getServerInstructionsForRole("chat")).toContain("Chat workspace");
    expect(getToolsForRole("chat").map((t) => t.name)).toEqual([
      "request_privileged_command",
      "get_privileged_command_result",
      "present_html",
      "present_interactive",
      "list_workers",
      "git_summary",
      "read_shared_context",
    ]);
    expect(getToolsForRole("unfiled_chat").map((t) => t.name)).toEqual([
      "present_html",
      "present_interactive",
    ]);
    for (const name of [
      ...COORDINATOR_TOOL_NAMES,
      ...WORKER_TOOL_NAMES,
      "submit_review",
      "external",
    ]) {
      expect(isToolAllowedForRole("unfiled_chat", name)).toBe(
        name === "present_html" || name === "present_interactive",
      );
    }
    expect(isToolAllowedForRole("worker", "present_html", "review")).toBe(false);
    expect(isToolAllowedForRole("worker", "present_html", "explore")).toBe(true);
    const guide = "get_verification_playbook";
    expect(getServerInstructionsForRole("coordinator")).toContain(guide);
    expect(isToolAllowedForRole("coordinator", guide)).toBe(true);
    expect(isToolAllowedForRole("chat", guide)).toBe(false);
    for (const intent of ["implement", "explore", "review"] as const) {
      expect(isToolAllowedForRole("worker", guide, intent)).toBe(true);
      expect(
        getToolsForRole("worker", intent).find((t) => t.name === guide)?.inputSchema,
      ).toMatchObject({
        required: ["phase"],
        properties: {
          phase: { enum: ["assess", "implement"] },
          layer: { enum: ["boundaries", "tla", "lean", "ui"] },
        },
      });
    }
    for (const name of [
      "get_routing_config",
      "propose_routing_update",
      "propose_goal",
      "propose_subscription",
      "schedule_followup",
      "resolve_turn",
      "update_work_requests",
      "watch_github_pr",
    ]) {
      expect(isToolAllowedForRole("coordinator", name)).toBe(true);
      expect(getServerInstructionsForRole("coordinator")).toContain(name);
      for (const role of [
        "worker",
        "implement",
        "review",
        "explore",
        "chat",
        "unfiled_chat",
      ] as const) {
        expect(isToolAllowedForRole(role, name)).toBe(false);
        expect(getToolsForRole(role).map((tool) => tool.name)).not.toContain(name);
        expect(getServerInstructionsForRole(role)).not.toContain(name);
      }
      for (const intent of ["implement", "review", "explore"] as const)
        expect(isToolAllowedForRole("worker", name, intent)).toBe(false);
    }
    expect(isToolAllowedForRole("coordinator", "spawn_worker")).toBe(true);
    expect(isToolAllowedForRole("worker", "spawn_worker")).toBe(false);
    expect(isToolAllowedForRole("worker", "finish")).toBe(true);
    expect(isToolAllowedForRole("coordinator", "finish")).toBe(false);
    expect(isToolAllowedForRole("chat", "list_workers")).toBe(true);
    expect(isToolAllowedForRole("chat", "git_summary")).toBe(true);
    expect(isToolAllowedForRole("chat", "read_shared_context")).toBe(true);
    expect(isToolAllowedForRole("chat", "spawn_worker")).toBe(false);
    expect(isToolAllowedForRole("chat", "finish")).toBe(false);
    expect(isToolAllowedForRole("coordinator", "list_files")).toBe(true);
    expect(isToolAllowedForRole("coordinator", "search_files")).toBe(true);
    expect(isToolAllowedForRole("worker", "list_files")).toBe(false);
    expect(isToolAllowedForRole("worker", "search_files")).toBe(false);
    expect(isToolAllowedForRole("chat", "list_files")).toBe(false);

    // Review workers receive read-only inspection tools + submit_review without attach_artifact.
    for (const intent of ["explore", "review", "implement", "chore"] as const) {
      const tools = getToolsForRole("worker", intent).map((t) => t.name);
      for (const name of [
        "list_files",
        "search_files",
        "git_summary",
        "git_diff",
        "read_repo_file",
      ]) {
        expect(tools.includes(name)).toBe(intent === "explore" || intent === "review");
        expect(isToolAllowedForRole("worker", name, intent)).toBe(tools.includes(name));
      }
      expect(tools.includes("submit_review")).toBe(intent === "review");
    }
    expect(getServerInstructionsForRole("worker", "explore")).toContain("exec_command");
    const reviewTools = getToolsForRole("review");
    const expectedReviewToolNames = [
      ...WORKER_TOOL_NAMES.filter(
        (name) =>
          !name.includes("privileged_command") &&
          name !== "attach_artifact" &&
          name !== "present_html" &&
          name !== "present_interactive",
      ),
      "list_files",
      "search_files",
      "git_summary",
      "git_diff",
      "read_repo_file",
      "submit_review",
    ];
    expect(reviewTools).toHaveLength(11);
    expect(reviewTools.map((t) => t.name)).toEqual(expectedReviewToolNames);
    expect(REVIEW_WORKER_TOOL_NAMES).toEqual(expectedReviewToolNames);
    expect(ARCHIVE_WORKER_TOOL.inputSchema.additionalProperties).toBe(false);
    expect(GIT_DIFF_TOOL.inputSchema.additionalProperties).toBe(false);
    expect(GIT_DIFF_TOOL.inputSchema.required).toEqual(["baseRef"]);
    for (const tool of [ARCHIVE_WORKER_TOOL, GIT_DIFF_TOOL]) {
      for (const prop of Object.values(tool.inputSchema.properties)) {
        expect(["string", "number", "integer", "boolean"]).toContain(prop.type);
      }
    }
    expect(isToolAllowedForRole("coordinator", "archive_worker")).toBe(true);
    expect(isToolAllowedForRole("worker", "archive_worker")).toBe(false);
    expect(isToolAllowedForRole("review", "archive_worker")).toBe(false);
    expect(isToolAllowedForRole("coordinator", "git_diff")).toBe(true);
    expect(isToolAllowedForRole("review", "git_diff")).toBe(true);
    expect(isToolAllowedForRole("review", "list_files")).toBe(true);
    expect(isToolAllowedForRole("review", "search_files")).toBe(true);
    expect(isToolAllowedForRole("review", "git_summary")).toBe(true);
    expect(isToolAllowedForRole("worker", "git_diff")).toBe(false);
    expect(getServerInstructionsForRole("worker")).toContain("NO NESTED SUBAGENTS");
    expect(getServerInstructionsForRole("review")).toContain("git_diff");
    expect(getServerInstructionsForRole("coordinator")).toContain("archive_worker");
    expect(isToolAllowedForRole("worker", "attach_artifact")).toBe(true);
    expect(isToolAllowedForRole("worker", "attach_artifact", "implement")).toBe(true);
    expect(isToolAllowedForRole("review", "attach_artifact")).toBe(false);
    expect(isToolAllowedForRole("worker", "attach_artifact", "review")).toBe(false);
    expect(ATTACH_ARTIFACT_TOOL.inputSchema.additionalProperties).toBe(false);
    expect(ATTACH_ARTIFACT_TOOL.inputSchema.required).toEqual(["path"]);
    expect(getServerInstructionsForRole("worker")).toContain("attach_artifact");
    expect(getServerInstructionsForRole("review")).not.toContain("attach_artifact");
    expect(getToolsForRole("worker", "review")).toEqual(reviewTools);
    expect(getToolsForRole("worker", "implement")).toEqual(workerTools);
    const explore = [
      ...reviewTools.filter((t) =>
        ["list_files", "search_files", "git_summary", "git_diff", "read_repo_file"].includes(
          t.name,
        ),
      ),
      ...workerTools.filter((t) => !t.name.includes("privileged_command")),
    ];
    expect(getToolsForRole("worker", "explore")).toEqual(explore);
    expect(getToolsForRole("implement")).toEqual(workerTools);
    expect(getToolsForRole("explore")).toEqual(explore);
    expect(getServerInstructionsForRole("review")).toContain("submit_review");
    expect(getServerInstructionsForRole("worker", "review")).toContain("submit_review");
    expect(getServerInstructionsForRole("worker", "implement")).not.toContain("submit_review");
    expect(isToolAllowedForRole("review", "submit_review")).toBe(true);
    expect(isToolAllowedForRole("worker", "submit_review", "review")).toBe(true);
    expect(isToolAllowedForRole("worker", "submit_review")).toBe(false);
    expect(isToolAllowedForRole("worker", "submit_review", "implement")).toBe(false);
    expect(isToolAllowedForRole("worker", "submit_review", "explore")).toBe(false);
    expect(isToolAllowedForRole("coordinator", "submit_review")).toBe(false);
    expect(isToolAllowedForRole("chat", "submit_review")).toBe(false);
    expect(SUBMIT_REVIEW_TOOL.inputSchema.additionalProperties).toBe(false);
    expect(SUBMIT_REVIEW_TOOL.inputSchema.required).toEqual([
      "targetThreadId",
      "verdict",
      "summary",
    ]);
    expect(SUBMIT_REVIEW_TOOL.inputSchema.properties["targetTreeHash"]?.type).toBe("string");
    expect(SUBMIT_REVIEW_TOOL.inputSchema.properties["verdict"]?.enum).toEqual([
      "approve",
      "request_changes",
      "comment",
    ]);
    for (const prop of Object.values(SUBMIT_REVIEW_TOOL.inputSchema.properties)) {
      expect(["string", "number", "integer", "boolean"]).toContain(prop.type);
    }
  });

  it("builds ACP stdio launch specs with capability env vars and validates inputs", () => {
    const spec = resolveMcpBridgeLaunchSpec({
      controlSockPath: "/tmp/control.sock",
      capabilityToken: "tok_abc123",
    });

    expect(spec.name).toBe(ANYPROJECTS_MCP_SERVER_NAME);
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toHaveLength(1);
    expect(spec.args[0]).toMatch(/bridge-cli\.(ts|js)$/);
    expect(spec.env[CONTROL_SOCKET_ENV]).toBe("/tmp/control.sock");
    expect(spec.env[CAPABILITY_TOKEN_ENV]).toBe("tok_abc123");

    expect(() =>
      resolveMcpBridgeLaunchSpec({ controlSockPath: " ", capabilityToken: "tok" }),
    ).toThrow(/controlSockPath/);
    expect(() =>
      resolveMcpBridgeLaunchSpec({ controlSockPath: "/tmp/s.sock", capabilityToken: "" }),
    ).toThrow(/capabilityToken/);
  });

  it("Electron ではエントリに適合する Node を優先し、探索結果を再利用する", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bridge-node-"));
    const node = path.join(dir, "node");
    const js = path.join(dir, "bridge.js");
    const ts = path.join(dir, "bridge.ts");
    const spec = (cliPath: string, nodeExecPath?: string) =>
      resolveMcpBridgeLaunchSpec({
        controlSockPath: "/tmp/s.sock",
        capabilityToken: "tok",
        cliPath,
        ...(nodeExecPath ? { nodeExecPath } : {}),
      });
    try {
      vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
      vi.stubEnv("PATH", dir);
      writeFileSync(js, "");
      writeFileSync(ts, "");
      writeFileSync(node, "#!/bin/sh\necho v22.0.0\n", { mode: 0o755 });
      expect(spec(js).command).toBe(node);
      expect(spec(js).env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(spec(ts).command).toBe(process.execPath);
      expect(spec(ts).env.ELECTRON_RUN_AS_NODE).toBe("1");
      writeFileSync(node, "#!/bin/sh\necho v24.0.0\n");
      expect(spec(ts).command).toBe(process.execPath);
      vi.stubEnv("PATH", dir + path.delimiter);
      expect(spec(ts).command).toBe(node);
      writeFileSync(node, "#!/bin/sh\necho v24.0.0\necho /opt/node24/bin/node\n");
      vi.stubEnv("PATH", dir + path.delimiter + dir);
      expect(spec(ts).command).toBe("/opt/node24/bin/node");
      writeFileSync(node, "#!/bin/sh\nexit 1\n");
      expect(spec(ts).command).toBe("/opt/node24/bin/node");
      expect(spec(ts, "/custom/node").command).toBe("/custom/node");
      expect(spec(ts, "/custom/node").env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stdio <-> UDS (0600) MCP bridge CLI", () => {
  it("親が stdout を閉じたら stdin の EOF を待たずに終了する", async () => {
    const spec = resolveMcpBridgeLaunchSpec({
      controlSockPath: "/tmp/unused.sock",
      capabilityToken: "test",
    });
    const child = spawn(spec.command, [...spec.args], {
      env: { ...process.env, ...spec.env },
      timeout: 3000,
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    child.stdout.destroy();
    child.stdin.write("invalid json\n");
    expect(await exited).toBe(0);
  });

  it("handles initialize, notifications/initialized, role-scoped tools/list, tools/call <2s, unknown methods (-32601), and clean EOF exit", async () => {
    const coordToken = randomBytes(32).toString("hex");
    const workerToken = randomBytes(32).toString("hex");

    const uds = await startMockUdsServer(
      new Map<string, TokenPrincipal>([
        [coordToken, { projectId: "proj_1", threadId: "thr_coord", role: "coordinator" }],
        [workerToken, { projectId: "proj_1", threadId: "thr_worker_1", role: "worker" }],
      ]),
    );

    const mode = statSync(uds.socketPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // 1. Coordinator session over stdio (running from os.tmpdir() to verify zero cwd coupling)
    const coordClient = new StdioJsonRpcClient(
      resolveMcpBridgeLaunchSpec({
        controlSockPath: uds.socketPath,
        capabilityToken: coordToken,
      }),
      os.tmpdir(),
    );

    coordClient.sendRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: ANYPROJECTS_MCP_PROTOCOL_VERSION },
    });
    const initReply = await coordClient.nextReply();
    expect(initReply.id).toBe(1);
    expect(initReply.error).toBeUndefined();
    expect(initReply.result?.["protocolVersion"]).toBe(ANYPROJECTS_MCP_PROTOCOL_VERSION);
    expect(initReply.result?.["instructions"]).toContain("COORDINATOR");

    // Notification must be ignored without producing any response
    coordClient.sendRaw({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });

    coordClient.sendRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const coordListReply = await coordClient.nextReply();
    expect(coordListReply.id).toBe(2);
    const coordTools = coordListReply.result?.["tools"] as Array<{ name: string }>;
    expect(coordTools).toHaveLength(COORDINATOR_TOOL_NAMES.length);
    expect(coordTools).toEqual(getToolsForRole("coordinator"));
    expect(coordTools.map((t) => t.name)).toEqual(COORDINATOR_TOOL_NAMES);

    // tools/call roundtrip must finish in < 2s and bind identity from env token, not spoofed args
    const startMs = Date.now();
    coordClient.sendRaw({
      jsonrpc: "2.0",
      id: "call-1",
      method: "tools/call",
      params: {
        name: "list_workers",
        arguments: { statusFilter: "running", threadId: "spoofed_thread_id" },
      },
    });
    const callReply = await coordClient.nextReply();
    const elapsedMs = Date.now() - startMs;
    expect(elapsedMs).toBeLessThan(2_000);
    expect(callReply.id).toBe("call-1");
    expect(callReply.error).toBeUndefined();
    const structured = callReply.result?.["structuredContent"] as Record<string, unknown>;
    expect(structured["authenticatedThreadId"]).toBe("thr_coord");
    expect(structured["authenticatedRole"]).toBe("coordinator");

    // Unknown method must return -32601 locally without hitting UDS
    const reqCountBeforeUnknown = uds.receivedRequests.length;
    coordClient.sendRaw({
      jsonrpc: "2.0",
      id: 99,
      method: "resources/list",
    });
    const unknownReply = await coordClient.nextReply();
    expect(unknownReply.id).toBe(99);
    expect(unknownReply.error?.code).toBe(-32601);
    expect(uds.receivedRequests.length).toBe(reqCountBeforeUnknown);

    // Clean exit on stdin EOF
    coordClient.endStdin();
    const coordExit = await coordClient.exited;
    expect(coordExit.code).toBe(0);
    expect(coordExit.signal).toBeNull();
    expect(coordClient.stderrLines).toHaveLength(0);

    // 2. Worker session over stdio sees only 4 Worker tools
    const workerClient = new StdioJsonRpcClient(
      resolveMcpBridgeLaunchSpec({
        controlSockPath: uds.socketPath,
        capabilityToken: workerToken,
      }),
      os.tmpdir(),
    );

    workerClient.sendRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    const workerListReply = await workerClient.nextReply();
    const workerTools = workerListReply.result?.["tools"] as Array<{ name: string }>;
    expect(workerTools).toHaveLength(10);
    expect(workerTools.map((t) => t.name)).toEqual(WORKER_TOOL_NAMES);

    workerClient.sendRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "finish",
        arguments: { status: "done", summary: "Implemented feature" },
      },
    });
    const workerCallReply = await workerClient.nextReply();
    expect(workerCallReply.error).toBeUndefined();
    const workerStructured = workerCallReply.result?.["structuredContent"] as Record<
      string,
      unknown
    >;
    expect(workerStructured["authenticatedThreadId"]).toBe("thr_worker_1");
    expect(workerStructured["authenticatedRole"]).toBe("worker");

    workerClient.endStdin();
    const workerExit = await workerClient.exited;
    expect(workerExit.code).toBe(0);
  });

  it("rejects invalid capability tokens cleanly and exits 0 on stdin EOF", async () => {
    const validToken = randomBytes(32).toString("hex");
    const uds = await startMockUdsServer(
      new Map<string, TokenPrincipal>([
        [validToken, { projectId: "proj_1", threadId: "thr_coord", role: "coordinator" }],
      ]),
    );

    const badClient = new StdioJsonRpcClient(
      resolveMcpBridgeLaunchSpec({
        controlSockPath: uds.socketPath,
        capabilityToken: "forged-invalid-token",
      }),
      os.tmpdir(),
    );

    badClient.sendRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    const reply = await badClient.nextReply();
    expect(reply.id).toBe(1);
    expect(reply.result).toBeUndefined();
    expect(reply.error?.code).toBe(-32003);
    expect(reply.error?.message).toContain("Invalid or expired capability token");

    badClient.endStdin();
    const exit = await badClient.exited;
    expect(exit.code).toBe(0);
  });

  it("reuses a single persistent UDS socket across pipelined calls and reconnects after idle drop", async () => {
    const token = randomBytes(16).toString("hex");
    const dir = createTempDir("ap-mcp-reuse-");
    const socketPath = path.join(dir, "mcp.sock");
    let connectionCount = 0;
    const active = new Set<net.Socket>();

    const server = net.createServer((socket) => {
      connectionCount += 1;
      active.add(socket);
      socket.on("close", () => active.delete(socket));
      const rl = readline.createInterface({ input: socket, crlfDelay: Number.POSITIVE_INFINITY });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }
        const req = JSON.parse(trimmed) as McpUdsRequest;
        if (req.method === "tools/list") {
          socket.write(`${JSON.stringify({ id: req.id, result: { tools: [] } })}\n`);
          return;
        }
        if (req.params?.["name"] === "null_result") {
          socket.write(`${JSON.stringify({ id: req.id, result: null })}\n`);
          return;
        }
        if (req.params?.["name"] === "extra_keys") {
          socket.write(
            `${JSON.stringify({ id: req.id, result: { ok: true }, extra: { leaked: 1 } })}\n`,
          );
          return;
        }
        socket.write(
          `${JSON.stringify({ id: req.id, result: { ok: true, name: req.params?.["name"] } })}\n`,
        );
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        chmodSync(socketPath, 0o600);
        resolve();
      });
    });
    activeServers.push({
      socketPath,
      receivedRequests: [],
      close: () =>
        new Promise<void>((resolve) => {
          for (const s of active) s.destroy();
          server.close(() => resolve());
        }),
    });

    const bridgeIn = new PassThrough();
    const bridgeOut = new PassThrough();
    const replies: JsonRpcReply[] = [];
    const rlOut = readline.createInterface({
      input: bridgeOut,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    rlOut.on("line", (l) => {
      if (l.trim()) replies.push(JSON.parse(l) as JsonRpcReply);
    });

    const runPromise = runBridgeCli({
      stdin: bridgeIn,
      stdout: bridgeOut,
      env: { [CONTROL_SOCKET_ENV]: socketPath, [CAPABILITY_TOKEN_ENV]: token },
    });

    try {
      // Pipeline 5 calls: includes duplicate concurrent client ids, null result, and extra envelope keys
      bridgeIn.write(
        `${[
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: "s-2",
            method: "tools/call",
            params: { name: "a" },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: "s-2",
            method: "tools/call",
            params: { name: "extra_keys" },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "null_result" },
          }),
          JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "b" } }),
        ].join("\n")}\n`,
      );

      await expect.poll(() => replies.length).toBe(5);
      expect(connectionCount).toBe(1);
      expect(replies.find((r) => r.id === 1)?.result).toEqual({ tools: [] });
      const dupReplies = replies.filter((r) => r.id === "s-2");
      expect(dupReplies).toHaveLength(2);
      expect(dupReplies.map((r) => r.result)).toEqual([{ ok: true, name: "a" }, { ok: true }]);
      // Extra top-level keys from UDS envelope must not leak into JSON-RPC response
      for (const r of dupReplies) {
        expect("extra" in r).toBe(false);
      }
      expect(replies.find((r) => r.id === 3)?.result).toEqual({});
      expect(replies.find((r) => r.id === 4)?.result).toEqual({ ok: true, name: "b" });

      // Drop idle socket from server side and confirm transparent reconnect on next call
      for (const s of active) s.end();
      await expect.poll(() => active.size).toBe(0);

      bridgeIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" })}\n`);
      await expect.poll(() => replies.length).toBe(6);
      expect(connectionCount).toBe(2);
      expect(replies.find((r) => r.id === 5)?.result).toEqual({ tools: [] });
    } finally {
      bridgeIn.end();
      await runPromise;
      rlOut.close();
    }
  });

  it("prevents late-reply ID cross-talk after timeout and rejects malformed UDS JSON", async () => {
    const token = randomBytes(16).toString("hex");
    const dir = createTempDir("ap-mcp-edge-");
    const socketPath = path.join(dir, "mcp.sock");
    const active = new Set<net.Socket>();
    let delayedSocket: net.Socket | null = null;
    let releaseDelayed: (() => void) | null = null;
    let staleReplySent = false;
    let resolveSlowCallReceived: (() => void) | null = null;
    const slowCallReceived = new Promise<void>((resolve) => {
      resolveSlowCallReceived = resolve;
    });

    const server = net.createServer((socket) => {
      active.add(socket);
      socket.on("close", () => active.delete(socket));
      const rl = readline.createInterface({ input: socket, crlfDelay: Number.POSITIVE_INFINITY });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }
        const req = JSON.parse(trimmed) as McpUdsRequest;
        const name = req.params?.["name"];
        if (name === "slow_call") {
          delayedSocket = socket;
          releaseDelayed = () => {
            staleReplySent = true;
            socket.write(`${JSON.stringify({ id: req.id, result: { tag: "stale-first" } })}\n`);
          };
          resolveSlowCallReceived?.();
          return;
        }
        if (name === "fast_after_timeout") {
          // Verify same persistent socket and emit the stale delayed reply strictly BEFORE the fresh reply.
          expect(socket).toBe(delayedSocket);
          expect(releaseDelayed).not.toBeNull();
          releaseDelayed?.();
          releaseDelayed = null;
          socket.write(`${JSON.stringify({ id: req.id, result: { tag: "fresh-second" } })}\n`);
          return;
        }
        if (name === "malformed_json") {
          socket.write(`{"id":${JSON.stringify(req.id)},"result":{invalid}}\n`);
          return;
        }
        socket.write(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        chmodSync(socketPath, 0o600);
        resolve();
      });
    });
    activeServers.push({
      socketPath,
      receivedRequests: [],
      close: () =>
        new Promise<void>((resolve) => {
          for (const s of active) s.destroy();
          server.close(() => resolve());
        }),
    });

    interface ControlledTimer {
      readonly delayMs: number;
      cancelled: boolean;
      trigger(): void;
    }
    const timers: ControlledTimer[] = [];
    let tearingDown = false;
    const scheduleTimeout: TimeoutScheduler = (cb, delayMs) => {
      const entry: ControlledTimer = {
        delayMs,
        cancelled: false,
        trigger() {
          if (!entry.cancelled) {
            entry.cancelled = true;
            cb();
          }
        },
      };
      timers.push(entry);
      if (tearingDown) {
        queueMicrotask(() => entry.trigger());
      }
      return () => {
        entry.cancelled = true;
      };
    };

    const bridgeIn = new PassThrough();
    const bridgeOut = new PassThrough();
    const replies: JsonRpcReply[] = [];
    const rlOut = readline.createInterface({
      input: bridgeOut,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    rlOut.on("line", (l) => {
      if (l.trim()) replies.push(JSON.parse(l) as JsonRpcReply);
    });

    const runPromise = runBridgeCli({
      stdin: bridgeIn,
      stdout: bridgeOut,
      env: {
        [CONTROL_SOCKET_ENV]: socketPath,
        [CAPABILITY_TOKEN_ENV]: token,
      },
      scheduleTimeout,
    });

    try {
      // 1. Send slow_call, wait until the server confirms receipt, THEN expire ONLY its timer.
      bridgeIn.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "same-id", method: "tools/call", params: { name: "slow_call" } })}\n`,
      );
      await slowCallReceived;
      expect(timers).toHaveLength(1);
      timers[0]?.trigger();

      await expect.poll(() => replies.length).toBe(1);
      expect(replies[0]?.id).toBe("same-id");
      expect(replies[0]?.error?.code).toBe(-32002);

      // 2. Second request reuses id="same-id" on the same socket: stale reply precedes fresh reply
      //    and must NOT resolve the new request.
      bridgeIn.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "same-id", method: "tools/call", params: { name: "fast_after_timeout" } })}\n`,
      );
      await expect.poll(() => replies.length).toBe(2);
      expect(staleReplySent).toBe(true);
      expect(timers[1]?.cancelled).toBe(true);
      expect(replies[1]).toEqual({
        jsonrpc: "2.0",
        id: "same-id",
        result: { tag: "fresh-second" },
      });

      // 3. Malformed JSON from UDS must return transport error (-32002), never raw garbage
      bridgeIn.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "bad-json", method: "tools/call", params: { name: "malformed_json" } })}\n`,
      );
      await expect.poll(() => replies.length).toBe(3);
      expect(timers[2]?.cancelled).toBe(true);
      expect(replies[2]?.id).toBe("bad-json");
      expect(replies[2]?.error?.code).toBe(-32002);
      expect(replies[2]?.error?.message).toContain("Failed to parse MCP UDS response");
    } finally {
      tearingDown = true;
      bridgeIn.end();
      for (const timer of timers) {
        timer.trigger();
      }
      releaseDelayed = null;
      try {
        await runPromise;
      } finally {
        rlOut.close();
      }
    }
  });

  it("cancels queued pre-connect and backpressured writes on timeout without auto-retrying sent writes", async () => {
    interface FakeSocket extends EventEmitter {
      destroyed: boolean;
      writable: boolean;
      readableEnded: boolean;
      writes: string[];
      nextWriteResults: boolean[];
      write(data: string): boolean;
      end(): void;
      destroy(): void;
    }
    const sockets: FakeSocket[] = [];
    const makeFakeSocket = (): FakeSocket => {
      const sock = Object.assign(new EventEmitter(), {
        destroyed: false,
        writable: true,
        readableEnded: false,
        writes: [] as string[],
        nextWriteResults: [] as boolean[],
        write(data: string) {
          sock.writes.push(data);
          return sock.nextWriteResults.shift() ?? true;
        },
        end() {
          sock.writable = false;
        },
        destroy() {
          sock.destroyed = true;
          sock.writable = false;
        },
      });
      sockets.push(sock);
      return sock;
    };

    const timers: Array<{ cancelled: boolean; trigger(): void }> = [];
    const scheduleTimeout: TimeoutScheduler = (cb) => {
      const entry = {
        cancelled: false,
        trigger() {
          if (!entry.cancelled) {
            entry.cancelled = true;
            cb();
          }
        },
      };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    };

    const transport = new PersistentUdsTransport(
      "/tmp/fake.sock",
      () => makeFakeSocket() as unknown as net.Socket,
      scheduleTimeout,
    );

    // 1. Pre-connect: first request times out before connect, second triggers backpressure on connect,
    //    third stays queued and times out before drain, fourth is flushed on drain.
    const preTimedOut = transport.request(
      { id: 1, token: "tok", method: "tools/call", params: { name: "spawn_worker" } },
      1_000,
    );
    const preBackpressured = transport.request(
      { id: 2, token: "tok", method: "tools/call", params: { name: "first_live" } },
      1_000,
    );
    const preDroppedOnDrain = transport.request(
      { id: 3, token: "tok", method: "tools/call", params: { name: "append_context_entry" } },
      1_000,
    );
    const preSurvivesDrain = transport.request(
      { id: 4, token: "tok", method: "tools/call", params: { name: "after_drain" } },
      1_000,
    );

    expect(transport.queuedWriteCount).toBe(4);
    timers[0]?.trigger();
    await expect(preTimedOut).rejects.toThrow(/timed out/);
    // Timed-out entry must be unlinked from the write queue immediately before connect/drain.
    expect(transport.queuedWriteCount).toBe(3);

    // Connect: first write (first_live) returns false -> must pause before handing later queued frames to socket.write
    sockets[0]?.nextWriteResults.push(false);
    sockets[0]?.emit("connect");
    expect(sockets[0]?.writes).toHaveLength(1);
    expect(transport.queuedWriteCount).toBe(2);
    const liveReq = JSON.parse(sockets[0]?.writes[0] ?? "{}") as McpUdsRequest;
    expect(liveReq.params?.["name"]).toBe("first_live");

    // Expire third request while waiting for drain -> immediately removed from queue and NEVER written on drain
    timers[2]?.trigger();
    await expect(preDroppedOnDrain).rejects.toThrow(/timed out/);
    expect(transport.queuedWriteCount).toBe(1);

    // Also queue a connected request while still backpressured, then expire it before drain
    const connectedBackpressuredTimedOut = transport.request(
      { id: 5, token: "tok", method: "tools/call", params: { name: "append_context_entry_2" } },
      1_000,
    );
    expect(sockets[0]?.writes).toHaveLength(1);
    expect(transport.queuedWriteCount).toBe(2);
    timers[4]?.trigger();
    await expect(connectedBackpressuredTimedOut).rejects.toThrow(/timed out/);
    expect(transport.queuedWriteCount).toBe(1);

    // Drain fires: ONLY preSurvivesDrain is written; neither timed-out entry is ever sent
    sockets[0]?.emit("drain");
    expect(transport.queuedWriteCount).toBe(0);
    expect(sockets[0]?.writes).toHaveLength(2);
    const afterDrainReq = JSON.parse(sockets[0]?.writes[1] ?? "{}") as McpUdsRequest;
    expect(afterDrainReq.params?.["name"]).toBe("after_drain");

    // Reply to both active requests
    sockets[0]?.emit(
      "data",
      Buffer.from(
        `${JSON.stringify({ id: liveReq.id, result: { ok: 1 } })}\n${JSON.stringify({ id: afterDrainReq.id, result: { ok: 2 } })}\n`,
        "utf8",
      ),
    );
    await expect(preBackpressured).resolves.toEqual({ id: 2, result: { ok: 1 } });
    await expect(preSurvivesDrain).resolves.toEqual({ id: 4, result: { ok: 2 } });

    // 2. Connected write returns false -> subsequent connected request waits for drain and is dropped if expired
    sockets[0]?.nextWriteResults.push(false);
    const inflightSent = transport.request(
      { id: 6, token: "tok", method: "tools/call", params: { name: "already_sent" } },
      1_000,
    );
    expect(sockets[0]?.writes).toHaveLength(3);
    const queuedWhileConnected = transport.request(
      { id: 7, token: "tok", method: "tools/call", params: { name: "must_not_send" } },
      1_000,
    );
    expect(sockets[0]?.writes).toHaveLength(3);
    timers[6]?.trigger();
    await expect(queuedWhileConnected).rejects.toThrow(/timed out/);

    // If the socket errors while `already_sent` is in flight, it must fail (never auto-retry on a new socket).
    sockets[0]?.emit("error", new Error("EPIPE"));
    await expect(inflightSent).rejects.toThrow(/EPIPE/);

    // 3. Reconnect on fresh socket and confirm old request was NOT re-sent; also verify half-closed reconnect.
    const freshPromise = transport.request({ id: 8, token: "tok", method: "tools/list" }, 1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]?.emit("connect");
    expect(sockets[1]?.writes).toHaveLength(1);
    const freshReq = JSON.parse(sockets[1]?.writes[0] ?? "{}") as McpUdsRequest;
    expect(freshReq.method).toBe("tools/list");
    sockets[1]?.emit(
      "data",
      Buffer.from(`${JSON.stringify({ id: freshReq.id, result: { tools: [] } })}\n`, "utf8"),
    );
    await expect(freshPromise).resolves.toEqual({ id: 8, result: { tools: [] } });

    if (sockets[1]) {
      sockets[1].readableEnded = true;
    }
    const reconnectPromise = transport.request(
      { id: 9, token: "tok", method: "tools/list" },
      1_000,
    );
    expect(sockets).toHaveLength(3);
    expect(sockets[1]?.destroyed).toBe(true);
    sockets[2]?.emit("connect");
    const reconnectReq = JSON.parse(sockets[2]?.writes[0] ?? "{}") as McpUdsRequest;
    sockets[2]?.emit(
      "data",
      Buffer.from(`${JSON.stringify({ id: reconnectReq.id, result: { tools: [] } })}\n`, "utf8"),
    );
    await expect(reconnectPromise).resolves.toEqual({ id: 9, result: { tools: [] } });

    transport.close();
  });

  it("drops expired queued writes on drain/connect based on deadline even before timeout timers fire", async () => {
    interface FakeSocket extends EventEmitter {
      destroyed: boolean;
      writable: boolean;
      readableEnded: boolean;
      writes: string[];
      nextWriteResults: boolean[];
      write(data: string): boolean;
      end(): void;
      destroy(): void;
    }
    let fakeNow = 10_000;
    const sockets: FakeSocket[] = [];
    const makeFakeSocket = (): FakeSocket => {
      const sock = Object.assign(new EventEmitter(), {
        destroyed: false,
        writable: true,
        readableEnded: false,
        writes: [] as string[],
        nextWriteResults: [] as boolean[],
        write(data: string) {
          sock.writes.push(data);
          return sock.nextWriteResults.shift() ?? true;
        },
        end() {
          sock.writable = false;
        },
        destroy() {
          sock.destroyed = true;
          sock.writable = false;
        },
      });
      sockets.push(sock);
      return sock;
    };

    const timers: Array<{ cancelled: boolean; trigger(): void }> = [];
    const scheduleTimeout: TimeoutScheduler = (cb) => {
      const entry = {
        cancelled: false,
        trigger() {
          if (!entry.cancelled) {
            entry.cancelled = true;
            cb();
          }
        },
      };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    };

    const transport = new PersistentUdsTransport(
      "/tmp/fake-deadline.sock",
      () => makeFakeSocket() as unknown as net.Socket,
      scheduleTimeout,
      () => fakeNow,
    );

    const first = transport.request(
      { id: 1, token: "tok", method: "tools/call", params: { name: "saturate" } },
      500,
    );
    sockets[0]?.nextWriteResults.push(false);
    sockets[0]?.emit("connect");
    expect(sockets[0]?.writes).toHaveLength(1);

    // Queue an entry with a 50ms deadline and a second entry with a 500ms deadline while backpressured.
    const expiredBeforeTimer = transport.request(
      { id: 2, token: "tok", method: "tools/call", params: { name: "must_not_slip_out" } },
      50,
    );
    const stillValid = transport.request(
      { id: 3, token: "tok", method: "tools/call", params: { name: "still_valid" } },
      500,
    );
    expect(transport.queuedWriteCount).toBe(2);

    // Advance monotonic clock past the 50ms deadline WITHOUT firing timers[1], then emit drain.
    fakeNow += 60;
    sockets[0]?.emit("drain");

    await expect(expiredBeforeTimer).rejects.toThrow(/timed out after 50ms/);
    expect(timers[1]?.cancelled).toBe(true);
    expect(transport.queuedWriteCount).toBe(0);
    // Only `saturate` and `still_valid` were ever written to the socket.
    expect(sockets[0]?.writes).toHaveLength(2);
    const firstReq = JSON.parse(sockets[0]?.writes[0] ?? "{}") as McpUdsRequest;
    const validReq = JSON.parse(sockets[0]?.writes[1] ?? "{}") as McpUdsRequest;
    expect(validReq.params?.["name"]).toBe("still_valid");

    sockets[0]?.emit(
      "data",
      Buffer.from(
        `${JSON.stringify({ id: firstReq.id, result: { ok: 1 } })}\n${JSON.stringify({ id: validReq.id, result: { ok: 3 } })}\n`,
        "utf8",
      ),
    );
    await expect(first).resolves.toEqual({ id: 1, result: { ok: 1 } });
    await expect(stillValid).resolves.toEqual({ id: 3, result: { ok: 3 } });

    // Direct-write path (already connected, no backpressure): if clock passes deadlineAt before
    // writeFrame runs (e.g. inside scheduleTimeout), expire immediately without writing to socket.
    let directClock = 20_000;
    const directSockets: FakeSocket[] = [];
    const directTimers: Array<{ cancelled: boolean }> = [];
    let advanceOnSchedule = false;
    const directTransport = new PersistentUdsTransport(
      "/tmp/fake-direct-deadline.sock",
      () => {
        const sock = makeFakeSocket();
        directSockets.push(sock);
        return sock as unknown as net.Socket;
      },
      (_cb, delayMs) => {
        const entry = { cancelled: false };
        directTimers.push(entry);
        if (advanceOnSchedule) {
          directClock += delayMs + 5;
        }
        return () => {
          entry.cancelled = true;
        };
      },
      () => directClock,
    );

    const warmup = directTransport.request({ id: 10, token: "tok", method: "tools/list" }, 500);
    directSockets[0]?.emit("connect");
    const warmupReq = JSON.parse(directSockets[0]?.writes[0] ?? "{}") as McpUdsRequest;
    directSockets[0]?.emit(
      "data",
      Buffer.from(`${JSON.stringify({ id: warmupReq.id, result: { tools: [] } })}\n`, "utf8"),
    );
    await expect(warmup).resolves.toEqual({ id: 10, result: { tools: [] } });

    advanceOnSchedule = true;
    const directExpired = directTransport.request(
      {
        id: 11,
        token: "tok",
        method: "tools/call",
        params: { name: "expired_before_direct_write" },
      },
      25,
    );
    await expect(directExpired).rejects.toThrow(/timed out after 25ms/);
    expect(directSockets[0]?.writes).toHaveLength(1);
    expect(directTimers[1]?.cancelled).toBe(true);

    directTransport.close();
    transport.close();
  });

  it("accepts standalone CR and cross-chunk CRLF on stdin while keeping stdin open", async () => {
    const token = randomBytes(16).toString("hex");
    const server = await startMockUdsServer(
      new Map([[token, { projectId: "proj-cr", threadId: "thr-cr", role: "worker" }]]),
    );

    const bridgeIn = new PassThrough();
    const bridgeOut = new PassThrough();
    const replies: JsonRpcReply[] = [];
    const rlOut = readline.createInterface({
      input: bridgeOut,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    rlOut.on("line", (l) => {
      if (l.trim()) replies.push(JSON.parse(l) as JsonRpcReply);
    });

    const runPromise = runBridgeCli({
      stdin: bridgeIn,
      stdout: bridgeOut,
      env: { [CONTROL_SOCKET_ENV]: server.socketPath, [CAPABILITY_TOKEN_ENV]: token },
    });

    try {
      // 1. Standalone CR while stdin remains open must dispatch immediately without waiting for LF or EOF
      bridgeIn.write(
        Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\r`, "utf8"),
      );
      await expect.poll(() => replies.length).toBe(1);
      expect(replies[0]?.id).toBe(1);
      expect(replies[0]?.error).toBeUndefined();

      // 2. Cross-chunk CRLF (\r at end of chunk 1, \n at start of chunk 2) is treated as a single delimiter
      bridgeIn.write(
        Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\r`, "utf8"),
      );
      bridgeIn.write(
        Buffer.from(
          `\n${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\r\n`,
          "utf8",
        ),
      );
      await expect.poll(() => replies.length).toBe(3);

      // 3. Two CR-delimited requests sent together while stdin stays open must both dispatch before EOF (no -32700 merge)
      bridgeIn.write(
        Buffer.from(
          `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" })}\r${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" })}\r`,
          "utf8",
        ),
      );
      await expect.poll(() => replies.length).toBe(5);
      // Verify all replies (IDs 1..5, including IDs 2..5 from split CRLF and same-chunk CR)
      // arrived and succeeded BEFORE stdin EOF, independent of response order.
      expect(replies.map((r) => r.id).sort((a, b) => Number(a) - Number(b))).toEqual([
        1, 2, 3, 4, 5,
      ]);
      for (const reply of replies) {
        expect(reply.error).toBeUndefined();
      }
    } finally {
      bridgeIn.end();
      try {
        await runPromise;
      } finally {
        rlOut.close();
      }
    }

    // 4. Also exercise the string-chunk path (setEncoding("utf8")) with standalone CR and split CRLF
    const strIn = new PassThrough();
    strIn.setEncoding("utf8");
    const strOut = new PassThrough();
    const strReplies: JsonRpcReply[] = [];
    const rlStrOut = readline.createInterface({
      input: strOut,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    rlStrOut.on("line", (l) => {
      if (l.trim()) strReplies.push(JSON.parse(l) as JsonRpcReply);
    });
    const strRun = runBridgeCli({
      stdin: strIn,
      stdout: strOut,
      env: { [CONTROL_SOCKET_ENV]: server.socketPath, [CAPABILITY_TOKEN_ENV]: token },
    });
    try {
      strIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" })}\r`);
      await expect.poll(() => strReplies.length).toBe(1);
      strIn.write(`\n${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" })}\r`);
      await expect.poll(() => strReplies.length).toBe(2);
      expect(strReplies.map((r) => r.id).sort((a, b) => Number(a) - Number(b))).toEqual([10, 11]);
      for (const reply of strReplies) {
        expect(reply.error).toBeUndefined();
      }
      strIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/list" })}`);
    } finally {
      strIn.end();
      try {
        await strRun;
      } finally {
        rlStrOut.close();
      }
    }
    expect(strReplies.map((r) => r.id).sort((a, b) => Number(a) - Number(b))).toEqual([10, 11, 12]);
    for (const reply of strReplies) {
      expect(reply.error).toBeUndefined();
    }
  });

  it("re-discovers remaining bridge CLI candidate and prefers restored primary candidate", async () => {
    vi.resetModules();
    const existing = new Set<string>();
    vi.doMock("node:fs", async () => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      return {
        ...actual,
        existsSync: (p: Parameters<typeof actual.existsSync>[0]) => existing.has(String(p)),
      };
    });

    try {
      const mod = await import("../src/mcp-bridge.js");
      const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
      const tsPath = path.join(srcDir, "bridge-cli.ts");
      const jsPath = path.join(srcDir, "bridge-cli.js");

      existing.add(tsPath);
      existing.add(jsPath);
      expect(mod.resolveMcpBridgeCliPath()).toBe(tsPath);

      // Simulate preferred candidate being deleted while fallback candidate still exists
      existing.delete(tsPath);
      expect(mod.resolveMcpBridgeCliPath()).toBe(jsPath);

      // Restore preferred candidate while fallback still exists -> must switch back to bridge-cli.ts
      existing.add(tsPath);
      expect(mod.resolveMcpBridgeCliPath()).toBe(tsPath);

      // Simulate all candidates disappearing -> must throw instead of returning stale path
      existing.delete(tsPath);
      existing.delete(jsPath);
      expect(() => mod.resolveMcpBridgeCliPath()).toThrow(/Unable to locate MCP bridge CLI entry/);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });
});
