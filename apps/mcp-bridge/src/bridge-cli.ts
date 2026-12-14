#!/usr/bin/env node
import { realpathSync } from "node:fs";
import net from "node:net";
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

/**
 * Lightweight UTF-8-safe NDJSON line scanner operating directly on `Buffer` chunks
 * (`0x0A` never appears inside multi-byte UTF-8 sequences) with `string` fallback.
 */
class LineFrameReader {
  private pendingBuffers: Buffer[] = [];
  private pendingBufferBytes = 0;
  private pendingStrings: string[] = [];
  private readonly onLine: (line: string) => void;

  constructor(onLine: (line: string) => void) {
    this.onLine = onLine;
  }

  push(chunk: Buffer | string): void {
    if (typeof chunk === "string") {
      this.pushString(chunk);
      return;
    }
    if (chunk.length === 0) {
      return;
    }
    if (this.pendingStrings.length > 0) {
      this.pushString(chunk.toString("utf8"));
      return;
    }
    let start = 0;
    const len = chunk.length;
    let nl = chunk.indexOf(0x0a, start);
    while (nl !== -1) {
      if (this.pendingBufferBytes > 0) {
        if (nl > start) {
          this.pendingBuffers.push(chunk.subarray(start, nl));
          this.pendingBufferBytes += nl - start;
        }
        const combined =
          this.pendingBuffers.length === 1
            ? this.pendingBuffers[0]
            : Buffer.concat(this.pendingBuffers, this.pendingBufferBytes);
        this.pendingBuffers = [];
        this.pendingBufferBytes = 0;
        if (combined && combined.length > 0) {
          const end =
            combined[combined.length - 1] === 0x0d ? combined.length - 1 : combined.length;
          this.onLine(combined.toString("utf8", 0, end));
        } else {
          this.onLine("");
        }
      } else {
        const end = nl > start && chunk[nl - 1] === 0x0d ? nl - 1 : nl;
        this.onLine(end > start ? chunk.toString("utf8", start, end) : "");
      }
      start = nl + 1;
      nl = start < len ? chunk.indexOf(0x0a, start) : -1;
    }
    if (start < len) {
      const tailLen = len - start;
      const tail =
        start === 0
          ? chunk
          : tailLen * 4 < len
            ? Buffer.from(chunk.subarray(start))
            : chunk.subarray(start);
      this.pendingBuffers.push(tail);
      this.pendingBufferBytes += tailLen;
    }
  }

  flush(): void {
    if (this.pendingBufferBytes > 0) {
      const combined =
        this.pendingBuffers.length === 1
          ? this.pendingBuffers[0]
          : Buffer.concat(this.pendingBuffers, this.pendingBufferBytes);
      this.pendingBuffers = [];
      this.pendingBufferBytes = 0;
      if (combined && combined.length > 0) {
        const end = combined[combined.length - 1] === 0x0d ? combined.length - 1 : combined.length;
        this.onLine(combined.toString("utf8", 0, end));
      }
      return;
    }
    if (this.pendingStrings.length > 0) {
      const combined =
        this.pendingStrings.length === 1
          ? (this.pendingStrings[0] ?? "")
          : this.pendingStrings.join("");
      this.pendingStrings = [];
      if (combined.length > 0) {
        const line =
          combined.charCodeAt(combined.length - 1) === 0x0d ? combined.slice(0, -1) : combined;
        this.onLine(line);
      }
    }
  }

  private pushString(chunk: string): void {
    if (chunk.length === 0) {
      return;
    }
    if (this.pendingBufferBytes > 0) {
      const combined =
        this.pendingBuffers.length === 1
          ? this.pendingBuffers[0]
          : Buffer.concat(this.pendingBuffers, this.pendingBufferBytes);
      this.pendingBuffers = [];
      this.pendingBufferBytes = 0;
      if (combined && combined.length > 0) {
        this.pendingStrings.push(combined.toString("utf8"));
      }
    }
    let start = 0;
    const len = chunk.length;
    let nl = chunk.indexOf("\n", start);
    while (nl !== -1) {
      if (this.pendingStrings.length > 0) {
        if (nl > start) {
          this.pendingStrings.push(chunk.slice(start, nl));
        }
        const combined =
          this.pendingStrings.length === 1
            ? (this.pendingStrings[0] ?? "")
            : this.pendingStrings.join("");
        this.pendingStrings = [];
        const line =
          combined.length > 0 && combined.charCodeAt(combined.length - 1) === 0x0d
            ? combined.slice(0, -1)
            : combined;
        this.onLine(line);
      } else {
        const end = nl > start && chunk.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
        this.onLine(end > start ? chunk.slice(start, end) : "");
      }
      start = nl + 1;
      nl = start < len ? chunk.indexOf("\n", start) : -1;
    }
    if (start < len) {
      this.pendingStrings.push(start === 0 ? chunk : chunk.slice(start));
    }
  }
}

function parseUdsResponseLine(line: string): McpUdsResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new Error(
      `Failed to parse MCP UDS response: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainRecord(parsed) || !("id" in parsed) || !isJsonRpcId(parsed["id"])) {
    throw new Error("Invalid MCP UDS response envelope");
  }
  const rawError = parsed["error"];
  return {
    id: parsed["id"],
    ...(parsed["result"] !== undefined ? { result: parsed["result"] } : {}),
    ...(isPlainRecord(rawError) &&
    typeof rawError["code"] === "number" &&
    typeof rawError["message"] === "string"
      ? {
          error: {
            code: rawError["code"],
            message: rawError["message"],
            ...(rawError["data"] !== undefined ? { data: rawError["data"] } : {}),
          },
        }
      : {}),
  };
}

export async function forwardUdsRequest(
  controlSockPath: string,
  request: McpUdsRequest,
  timeoutMs = DEFAULT_UDS_TIMEOUT_MS,
): Promise<McpUdsResponse> {
  return await new Promise<McpUdsResponse>((resolve, reject) => {
    let settled = false;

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

    const reader = new LineFrameReader((rawLine) => {
      if (settled) {
        return;
      }
      const line = rawLine.trim();
      if (line.length === 0) {
        return;
      }
      try {
        finishResolve(parseUdsResponseLine(line));
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    socket.once("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });

    socket.on("data", (chunk: Buffer) => {
      reader.push(chunk);
    });

    socket.once("error", (err) => {
      finishReject(err);
    });

    socket.once("end", () => {
      if (!settled) {
        reader.flush();
      }
      if (!settled) {
        finishReject(new Error("MCP UDS server closed connection before responding"));
      }
    });
  });
}

interface QueuedConnectWrite {
  readonly wireLine: string;
  cancelled: boolean;
}

interface PendingUdsCall {
  readonly clientId: McpJsonRpcId;
  readonly resolve: (value: McpUdsResponse) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly queuedWrite: QueuedConnectWrite | null;
}

/**
 * Persistent, lazily-connected UDS transport for `runBridgeCli`.
 * Reuses a single `0600` UDS socket across pipelined and sequential MCP calls,
 * correlating responses via strictly unique monotonic wire IDs (preventing late-reply
 * ID cross-talk after timeouts and supporting duplicate concurrent client IDs), and
 * reconnecting transparently if the socket closes while idle.
 */
export class PersistentUdsTransport {
  private socket: net.Socket | null = null;
  private connected = false;
  private connectQueue: QueuedConnectWrite[] = [];
  private nextWireId = 1;
  private readonly pending = new Map<number, PendingUdsCall>();
  private readonly controlSockPath: string;
  private readonly createSocket: (sockPath: string) => net.Socket;

  constructor(
    controlSockPath: string,
    createSocket: (sockPath: string) => net.Socket = (sockPath) =>
      net.createConnection({ path: sockPath }),
  ) {
    this.controlSockPath = controlSockPath;
    this.createSocket = createSocket;
  }

  request(req: McpUdsRequest, timeoutMs: number): Promise<McpUdsResponse> {
    const wireId = this.nextWireId;
    this.nextWireId += 1;

    const socket = this.ensureSocket();
    const wireRequest: McpUdsRequest = {
      id: wireId,
      token: req.token,
      method: req.method,
      ...(req.params !== undefined ? { params: req.params } : {}),
    };
    const wireLine = `${JSON.stringify(wireRequest)}\n`;

    return new Promise<McpUdsResponse>((resolve, reject) => {
      let queuedWrite: QueuedConnectWrite | null = null;

      const timer = setTimeout(() => {
        const entry = this.pending.get(wireId);
        if (!entry) {
          return;
        }
        this.pending.delete(wireId);
        if (entry.queuedWrite !== null) {
          entry.queuedWrite.cancelled = true;
        }
        reject(new Error(`MCP UDS request timed out after ${String(timeoutMs)}ms`));
      }, timeoutMs);
      timer.unref();

      if (this.connected) {
        this.pending.set(wireId, {
          clientId: req.id,
          resolve,
          reject,
          timer,
          queuedWrite: null,
        });
        socket.write(wireLine);
      } else {
        queuedWrite = { wireLine, cancelled: false };
        this.pending.set(wireId, {
          clientId: req.id,
          resolve,
          reject,
          timer,
          queuedWrite,
        });
        this.connectQueue.push(queuedWrite);
      }
    });
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    this.connectQueue = [];
    this.failAllPending(new Error("MCP UDS bridge closed"));
    if (socket) {
      socket.end();
      socket.destroy();
    }
  }

  private ensureSocket(): net.Socket {
    if (
      this.socket &&
      !this.socket.destroyed &&
      this.socket.writable &&
      !this.socket.readableEnded
    ) {
      return this.socket;
    }

    if (this.socket) {
      this.dropSocket(this.socket, new Error("MCP UDS server closed connection before responding"));
    }

    const socket = this.createSocket(this.controlSockPath);
    this.socket = socket;
    this.connected = false;
    this.connectQueue = [];

    const reader = new LineFrameReader((rawLine) => {
      if (this.socket !== socket) {
        return;
      }
      const line =
        rawLine.length > 0 &&
        rawLine.charCodeAt(0) === 0x7b &&
        rawLine.charCodeAt(rawLine.length - 1) === 0x7d
          ? rawLine
          : rawLine.trim();
      if (line.length === 0) {
        return;
      }
      let response: McpUdsResponse;
      try {
        response = parseUdsResponseLine(line);
      } catch (err) {
        this.dropSocket(socket, err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (typeof response.id !== "number") {
        return;
      }
      const entry = this.pending.get(response.id);
      if (!entry) {
        return;
      }
      this.pending.delete(response.id);
      clearTimeout(entry.timer);
      entry.resolve({
        id: entry.clientId,
        ...(response.result !== undefined ? { result: response.result } : {}),
        ...(response.error !== undefined ? { error: response.error } : {}),
      });
    });

    socket.once("connect", () => {
      if (this.socket !== socket) {
        return;
      }
      this.connected = true;
      if (this.connectQueue.length > 0) {
        const activeLines: string[] = [];
        for (const item of this.connectQueue) {
          if (!item.cancelled) {
            activeLines.push(item.wireLine);
          }
        }
        this.connectQueue = [];
        if (activeLines.length > 0) {
          const batch = activeLines.length === 1 ? (activeLines[0] ?? "") : activeLines.join("");
          socket.write(batch);
        }
      }
    });

    socket.on("data", (chunk: Buffer) => {
      reader.push(chunk);
    });

    socket.once("error", (err) => {
      this.dropSocket(socket, err);
    });

    socket.once("end", () => {
      if (this.socket === socket) {
        reader.flush();
        this.dropSocket(socket, new Error("MCP UDS server closed connection before responding"));
      }
    });

    socket.once("close", () => {
      if (this.socket === socket) {
        this.dropSocket(socket, new Error("MCP UDS server closed connection before responding"));
      }
    });

    return socket;
  }

  private dropSocket(socket: net.Socket, err: Error): void {
    if (this.socket === socket) {
      this.socket = null;
      this.connected = false;
      for (const item of this.connectQueue) {
        item.cancelled = true;
      }
      this.connectQueue = [];
      this.failAllPending(err);
    }
    if (!socket.destroyed) {
      socket.destroy();
    }
  }

  private failAllPending(err: Error): void {
    for (const [wireId, entry] of this.pending) {
      this.pending.delete(wireId);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }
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

  const transport = controlSockPath.length > 0 ? new PersistentUdsTransport(controlSockPath) : null;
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
    const rawId = parsed["id"];
    const hasId = rawId !== undefined && Object.hasOwn(parsed, "id");

    // Notifications (no id), including notifications/initialized, produce no response.
    if (!hasId || method === "notifications/initialized") {
      return;
    }

    if (!isJsonRpcId(rawId)) {
      writeError(stdout, null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request id");
      return;
    }

    const id: McpJsonRpcId = rawId;

    if (!isForwardedMethod(method)) {
      writeError(stdout, id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
      return;
    }

    if (!transport || capabilityToken.length === 0) {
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
      const response = await transport.request(udsRequest, timeoutMs);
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

  try {
    await new Promise<void>((resolve) => {
      let finished = false;
      const dispatchLine = (line: string): void => {
        const task = handleLine(line).finally(() => {
          inFlight.delete(task);
        });
        inFlight.add(task);
      };

      const reader = new LineFrameReader(dispatchLine);
      const onData = (chunk: Buffer | string): void => {
        reader.push(chunk);
      };
      const onFinish = (): void => {
        if (finished) {
          return;
        }
        finished = true;
        stdin.off("data", onData);
        stdin.off("end", onFinish);
        stdin.off("close", onFinish);
        reader.flush();
        void Promise.allSettled([...inFlight]).then(() => {
          resolve();
        });
      };

      stdin.on("data", onData);
      stdin.once("end", onFinish);
      stdin.once("close", onFinish);
    });
  } finally {
    transport?.close();
  }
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
