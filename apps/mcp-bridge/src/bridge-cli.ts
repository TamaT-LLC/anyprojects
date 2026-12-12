#!/usr/bin/env node
import { realpathSync } from "node:fs";
import net from "node:net";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type {
  McpJsonRpcId,
  McpUdsMethod,
  McpUdsRequest,
  McpUdsResponse,
} from "@anyprojects/contracts";

const CONTROL_SOCKET_ENV = "ANYPROJECTS_CONTROL_SOCK";
const CAPABILITY_TOKEN_ENV = "ANYPROJECTS_CAP_TOKEN";
const TIMEOUT_ENV = "ANYPROJECTS_MCP_TIMEOUT_MS";
const DEFAULT_UDS_TIMEOUT_MS = 10_000;

const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_BRIDGE_CONFIG_ERROR = -32001;
const JSONRPC_BRIDGE_TRANSPORT_ERROR = -32002;

const FORWARDED_METHODS: ReadonlySet<string> = new Set<McpUdsMethod>([
  "initialize",
  "tools/list",
  "tools/call",
]);

interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: McpJsonRpcId;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is McpJsonRpcId {
  return value === null || typeof value === "string" || typeof value === "number";
}

function isForwardedMethod(method: string): method is McpUdsMethod {
  return FORWARDED_METHODS.has(method);
}

function writeJsonRpc(out: NodeJS.WritableStream, message: JsonRpcResponse): void {
  out.write(`${JSON.stringify(message)}\n`);
}

function writeError(
  out: NodeJS.WritableStream,
  id: McpJsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): void {
  writeJsonRpc(out, {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  });
}

function parseTimeoutMs(raw: string | undefined): number {
  if (!raw) {
    return DEFAULT_UDS_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_UDS_TIMEOUT_MS;
}

export async function forwardUdsRequest(
  controlSockPath: string,
  request: McpUdsRequest,
  timeoutMs = DEFAULT_UDS_TIMEOUT_MS,
): Promise<McpUdsResponse> {
  return await new Promise<McpUdsResponse>((resolve, reject) => {
    let settled = false;
    let buffer = "";

    const socket = net.createConnection({ path: controlSockPath });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`MCP UDS request timed out after ${String(timeoutMs)}ms`));
      }
    }, timeoutMs);
    timer.unref();

    const finishResolve = (value: McpUdsResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.end();
      socket.destroy();
      resolve(value);
    };

    const finishReject = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    socket.setEncoding("utf8");

    socket.once("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      const line = buffer.slice(0, newlineIndex).trim();
      if (line.length === 0) {
        buffer = buffer.slice(newlineIndex + 1);
        return;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isPlainRecord(parsed) || !("id" in parsed) || !isJsonRpcId(parsed["id"])) {
          finishReject(new Error("Invalid MCP UDS response envelope"));
          return;
        }
        const response: McpUdsResponse = {
          id: parsed["id"],
          ...(parsed["result"] !== undefined ? { result: parsed["result"] } : {}),
          ...(isPlainRecord(parsed["error"]) &&
          typeof parsed["error"]["code"] === "number" &&
          typeof parsed["error"]["message"] === "string"
            ? {
                error: {
                  code: parsed["error"]["code"],
                  message: parsed["error"]["message"],
                  ...(parsed["error"]["data"] !== undefined
                    ? { data: parsed["error"]["data"] }
                    : {}),
                },
              }
            : {}),
        };
        finishResolve(response);
      } catch (err) {
        finishReject(
          new Error(
            `Failed to parse MCP UDS response: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });

    socket.once("error", (err) => {
      finishReject(err);
    });

    socket.once("end", () => {
      if (!settled) {
        const trimmed = buffer.trim();
        if (trimmed.length > 0) {
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (isPlainRecord(parsed) && "id" in parsed && isJsonRpcId(parsed["id"])) {
              finishResolve(parsed as unknown as McpUdsResponse);
              return;
            }
          } catch {
            // Fall through to EOF error
          }
        }
        finishReject(new Error("MCP UDS server closed connection before responding"));
      }
    });
  });
}

export interface RunBridgeCliOptions {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly env?: NodeJS.ProcessEnv;
}

export async function runBridgeCli(options: RunBridgeCliOptions = {}): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;

  const controlSockPath = env[CONTROL_SOCKET_ENV]?.trim() ?? "";
  const capabilityToken = env[CAPABILITY_TOKEN_ENV]?.trim() ?? "";
  const timeoutMs = parseTimeoutMs(env[TIMEOUT_ENV]);

  const inFlight = new Set<Promise<void>>();

  const handleLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeError(stdout, null, JSONRPC_PARSE_ERROR, "Parse error: invalid JSON");
      return;
    }

    if (!isPlainRecord(parsed) || typeof parsed["method"] !== "string") {
      const id = isPlainRecord(parsed) && isJsonRpcId(parsed["id"]) ? parsed["id"] : null;
      writeError(stdout, id, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC 2.0 request");
      return;
    }

    const method = parsed["method"];
    const hasId = "id" in parsed && parsed["id"] !== undefined;

    // Notifications (no id), including notifications/initialized, produce no response.
    if (!hasId || method === "notifications/initialized") {
      return;
    }

    if (!isJsonRpcId(parsed["id"])) {
      writeError(stdout, null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request id");
      return;
    }

    const id: McpJsonRpcId = parsed["id"];

    if (!isForwardedMethod(method)) {
      writeError(stdout, id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
      return;
    }

    if (controlSockPath.length === 0 || capabilityToken.length === 0) {
      writeError(
        stdout,
        id,
        JSONRPC_BRIDGE_CONFIG_ERROR,
        `Missing required MCP bridge environment variables (${CONTROL_SOCKET_ENV} / ${CAPABILITY_TOKEN_ENV})`,
      );
      return;
    }

    const rawParams = parsed["params"];
    const udsRequest: McpUdsRequest = {
      id,
      token: capabilityToken,
      method,
      ...(isPlainRecord(rawParams) ? { params: rawParams } : {}),
    };

    try {
      const response = await forwardUdsRequest(controlSockPath, udsRequest, timeoutMs);
      if (response.error !== undefined) {
        writeError(stdout, id, response.error.code, response.error.message, response.error.data);
        return;
      }
      writeJsonRpc(stdout, {
        jsonrpc: "2.0",
        id,
        result: response.result ?? {},
      });
    } catch (err) {
      writeError(
        stdout,
        id,
        JSONRPC_BRIDGE_TRANSPORT_ERROR,
        `MCP bridge transport error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  await new Promise<void>((resolve) => {
    const rl = readline.createInterface({
      input: stdin,
      crlfDelay: Number.POSITIVE_INFINITY,
    });

    rl.on("line", (line) => {
      const task = handleLine(line).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
    });

    rl.once("close", () => {
      void Promise.allSettled([...inFlight]).then(() => {
        resolve();
      });
    });
  });
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  void runBridgeCli().then(
    () => {
      process.exitCode = 0;
    },
    (err) => {
      process.stderr.write(
        `[anyprojects-mcp-bridge] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
