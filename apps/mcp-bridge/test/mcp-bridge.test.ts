import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { McpUdsRequest, McpUdsResponse, ThreadRole } from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANYPROJECTS_MCP_PROTOCOL_VERSION,
  ANYPROJECTS_MCP_SERVER_NAME,
  CAPABILITY_TOKEN_ENV,
  CONTROL_SOCKET_ENV,
  COORDINATOR_TOOL_NAMES,
  getServerInstructionsForRole,
  getToolsForRole,
  isToolAllowedForRole,
  resolveMcpBridgeLaunchSpec,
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

  const server = net.createServer((socket) => {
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
              version: "0.1.0",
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

describe("MCP tool catalog", () => {
  it("defines 11 Coordinator tools and 4 Worker tools with strictly flat schemas", () => {
    const coordTools = getToolsForRole("coordinator");
    const workerTools = getToolsForRole("worker");

    expect(coordTools).toHaveLength(11);
    expect(COORDINATOR_TOOL_NAMES).toEqual([
      "spawn_worker",
      "fork_arena",
      "list_workers",
      "inspect_worker",
      "steer_worker",
      "cancel_worker",
      "git_summary",
      "read_shared_context",
      "append_context_entry",
      "replace_context_section",
      "review_context_proposals",
    ]);

    expect(workerTools).toHaveLength(4);
    expect(WORKER_TOOL_NAMES).toEqual([
      "finish",
      "checkpoint",
      "read_shared_context",
      "propose_context_update",
    ]);

    for (const tool of [...coordTools, ...workerTools]) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const prop of Object.values(tool.inputSchema.properties)) {
        expect(["string", "number", "integer", "boolean", "array"]).toContain(prop.type);
        if (prop.type === "array") {
          expect(prop.items?.type).toBe("string");
        }
      }
    }

    expect(getServerInstructionsForRole("coordinator")).toContain("READ-ONLY");
    expect(getServerInstructionsForRole("worker")).toContain("finish(");
    expect(isToolAllowedForRole("coordinator", "spawn_worker")).toBe(true);
    expect(isToolAllowedForRole("worker", "spawn_worker")).toBe(false);
    expect(isToolAllowedForRole("worker", "finish")).toBe(true);
    expect(isToolAllowedForRole("coordinator", "finish")).toBe(false);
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
});

describe("stdio <-> UDS (0600) MCP bridge CLI", () => {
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
    expect(coordTools).toHaveLength(11);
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
    expect(workerTools).toHaveLength(4);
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
});
