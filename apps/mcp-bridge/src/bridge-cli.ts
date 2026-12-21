#!/usr/bin/env node
import { realpathSync } from "node:fs";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type {
  McpJsonRpcId,
  McpUdsMethod,
  McpUdsRequest,
  McpUdsResponse,
} from "@anyprojects/contracts";
import { authenticateClient, type IpcCredential } from "@anyprojects/contracts/ipc-auth";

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

interface LineFrameReaderOptions {
  readonly acceptStandaloneCr?: boolean;
}

/**
 * Lightweight UTF-8-safe NDJSON line scanner operating directly on `Buffer` chunks
 * (`0x0A` and `0x0D` never appear inside multi-byte UTF-8 sequences) with `string` fallback.
 */
class LineFrameReader {
  private pendingBuffers: Buffer[] = [];
  private pendingBufferBytes = 0;
  private pendingStrings: string[] = [];
  private skipLeadingLf = false;
  private readonly onLine: (line: string) => void;
  private readonly acceptStandaloneCr: boolean;

  constructor(onLine: (line: string) => void, options?: LineFrameReaderOptions) {
    this.onLine = onLine;
    this.acceptStandaloneCr = options?.acceptStandaloneCr === true;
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
    if (this.skipLeadingLf) {
      this.skipLeadingLf = false;
      if (chunk[0] === 0x0a) {
        start = 1;
        if (start >= len) {
          return;
        }
      }
    }
    if (this.acceptStandaloneCr) {
      let nextLf = chunk.indexOf(0x0a, start);
      let nextCr = chunk.indexOf(0x0d, start);
      while (nextLf !== -1 || nextCr !== -1) {
        const isCr = nextCr !== -1 && (nextLf === -1 || nextCr < nextLf);
        const delim = isCr ? nextCr : nextLf;
        this.emitBufferLine(chunk, start, delim, false);
        if (isCr) {
          if (delim + 1 < len) {
            start = chunk[delim + 1] === 0x0a ? delim + 2 : delim + 1;
          } else {
            this.skipLeadingLf = true;
            start = len;
          }
        } else {
          start = delim + 1;
        }
        if (nextCr !== -1 && nextCr < start) {
          nextCr = start < len ? chunk.indexOf(0x0d, start) : -1;
        }
        if (nextLf !== -1 && nextLf < start) {
          nextLf = start < len ? chunk.indexOf(0x0a, start) : -1;
        }
      }
    } else {
      let nl = chunk.indexOf(0x0a, start);
      while (nl !== -1) {
        this.emitBufferLine(chunk, start, nl, true);
        start = nl + 1;
        nl = start < len ? chunk.indexOf(0x0a, start) : -1;
      }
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
    this.skipLeadingLf = false;
    if (this.pendingBufferBytes > 0) {
      const combined =
        this.pendingBuffers.length === 1
          ? this.pendingBuffers[0]
          : Buffer.concat(this.pendingBuffers, this.pendingBufferBytes);
      this.pendingBuffers = [];
      this.pendingBufferBytes = 0;
      if (combined && combined.length > 0) {
        const end =
          !this.acceptStandaloneCr && combined[combined.length - 1] === 0x0d
            ? combined.length - 1
            : combined.length;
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
          !this.acceptStandaloneCr && combined.charCodeAt(combined.length - 1) === 0x0d
            ? combined.slice(0, -1)
            : combined;
        this.onLine(line);
      }
    }
  }

  private emitBufferLine(
    chunk: Buffer,
    start: number,
    delim: number,
    stripTrailingCr: boolean,
  ): void {
    if (this.pendingBufferBytes > 0) {
      if (delim > start) {
        this.pendingBuffers.push(chunk.subarray(start, delim));
        this.pendingBufferBytes += delim - start;
      }
      const combined =
        this.pendingBuffers.length === 1
          ? this.pendingBuffers[0]
          : Buffer.concat(this.pendingBuffers, this.pendingBufferBytes);
      this.pendingBuffers = [];
      this.pendingBufferBytes = 0;
      if (combined && combined.length > 0) {
        const end =
          stripTrailingCr && combined[combined.length - 1] === 0x0d
            ? combined.length - 1
            : combined.length;
        this.onLine(combined.toString("utf8", 0, end));
      } else {
        this.onLine("");
      }
      return;
    }
    const end = stripTrailingCr && delim > start && chunk[delim - 1] === 0x0d ? delim - 1 : delim;
    this.onLine(end > start ? chunk.toString("utf8", start, end) : "");
  }

  private emitStringLine(
    chunk: string,
    start: number,
    delim: number,
    stripTrailingCr: boolean,
  ): void {
    if (this.pendingStrings.length > 0) {
      if (delim > start) {
        this.pendingStrings.push(chunk.slice(start, delim));
      }
      const combined =
        this.pendingStrings.length === 1
          ? (this.pendingStrings[0] ?? "")
          : this.pendingStrings.join("");
      this.pendingStrings = [];
      const line =
        stripTrailingCr && combined.length > 0 && combined.charCodeAt(combined.length - 1) === 0x0d
          ? combined.slice(0, -1)
          : combined;
      this.onLine(line);
      return;
    }
    const end =
      stripTrailingCr && delim > start && chunk.charCodeAt(delim - 1) === 0x0d ? delim - 1 : delim;
    this.onLine(end > start ? chunk.slice(start, end) : "");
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
    if (this.skipLeadingLf) {
      this.skipLeadingLf = false;
      if (chunk.charCodeAt(0) === 0x0a) {
        start = 1;
        if (start >= len) {
          return;
        }
      }
    }
    if (this.acceptStandaloneCr) {
      let nextLf = chunk.indexOf("\n", start);
      let nextCr = chunk.indexOf("\r", start);
      while (nextLf !== -1 || nextCr !== -1) {
        const isCr = nextCr !== -1 && (nextLf === -1 || nextCr < nextLf);
        const delim = isCr ? nextCr : nextLf;
        this.emitStringLine(chunk, start, delim, false);
        if (isCr) {
          if (delim + 1 < len) {
            start = chunk.charCodeAt(delim + 1) === 0x0a ? delim + 2 : delim + 1;
          } else {
            this.skipLeadingLf = true;
            start = len;
          }
        } else {
          start = delim + 1;
        }
        if (nextCr !== -1 && nextCr < start) {
          nextCr = start < len ? chunk.indexOf("\r", start) : -1;
        }
        if (nextLf !== -1 && nextLf < start) {
          nextLf = start < len ? chunk.indexOf("\n", start) : -1;
        }
      }
    } else {
      let nl = chunk.indexOf("\n", start);
      while (nl !== -1) {
        this.emitStringLine(chunk, start, nl, true);
        start = nl + 1;
        nl = start < len ? chunk.indexOf("\n", start) : -1;
      }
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

function credentialFor(
  token: string,
  path: string,
  platform: NodeJS.Platform,
): IpcCredential | null {
  const match = /^([a-f0-9]{32})\.([a-f0-9]{64})$/i.exec(token);
  if (match?.[1] && match[2]) return { keyId: match[1], secret: Buffer.from(match[2], "hex") };
  if (
    !token ||
    token.includes(".") ||
    platform === "win32" ||
    process.platform === "win32" ||
    path.startsWith("\\\\.\\pipe\\")
  )
    throw new Error("UNAUTHORIZED");
  return null;
}

export async function forwardUdsRequest(
  controlSockPath: string,
  request: McpUdsRequest,
  timeoutMs = DEFAULT_UDS_TIMEOUT_MS,
  platform: NodeJS.Platform = process.platform,
): Promise<McpUdsResponse> {
  const credential = credentialFor(request.token, controlSockPath, platform);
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
      const send = () => {
        if (settled) return;
        socket.on("data", (chunk: Buffer) => reader.push(chunk));
        socket.write(
          `${JSON.stringify(
            credential
              ? { id: request.id, method: request.method, params: request.params }
              : request,
          )}\n`,
        );
      };
      if (credential) void authenticateClient(socket, "mcp", credential).then(send, finishReject);
      else send();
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

export type TimeoutScheduler = (callback: () => void, delayMs: number) => () => void;

const defaultScheduleTimeout: TimeoutScheduler = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => {
    clearTimeout(timer);
  };
};

interface QueuedWrite {
  readonly wireId: number;
  wireLine: string | null;
  readonly deadlineAt: number;
  readonly timeoutMs: number;
  cancelled: boolean;
  queued: boolean;
  prev: QueuedWrite | null;
  next: QueuedWrite | null;
}

interface PendingUdsCall {
  readonly clientId: McpJsonRpcId;
  readonly resolve: (value: McpUdsResponse) => void;
  readonly reject: (err: Error) => void;
  cancelTimer: () => void;
  readonly queuedWrite: QueuedWrite | null;
}

/**
 * Persistent, lazily-connected UDS transport for `runBridgeCli`.
 * Reuses a single `0600` UDS socket across pipelined and sequential MCP calls,
 * correlating responses via strictly unique monotonic wire IDs (preventing late-reply
 * ID cross-talk after timeouts and supporting duplicate concurrent client IDs),
 * honoring write backpressure so timed-out unsent frames are immediately unlinked/released
 * and never written after expiry, and reconnecting transparently if the socket closes while idle.
 */
export class PersistentUdsTransport {
  private socket: net.Socket | null = null;
  private connected = false;
  private socketToken: string | null = null;
  private readonly platform: NodeJS.Platform;
  private waitingForDrain = false;
  private flushingWrites = false;
  private writeQueueHead: QueuedWrite | null = null;
  private writeQueueTail: QueuedWrite | null = null;
  private writeQueueSize = 0;
  private nextWireId = 1;
  private readonly pending = new Map<number, PendingUdsCall>();
  private readonly controlSockPath: string;
  private readonly createSocket: (sockPath: string) => net.Socket;
  private readonly scheduleTimeout: TimeoutScheduler;
  private readonly now: () => number;

  constructor(
    controlSockPath: string,
    createSocket: (sockPath: string) => net.Socket = (sockPath) =>
      net.createConnection({ path: sockPath }),
    scheduleTimeout: TimeoutScheduler = defaultScheduleTimeout,
    now: () => number = () => performance.now(),
    platform: NodeJS.Platform = process.platform,
  ) {
    this.controlSockPath = controlSockPath;
    this.createSocket = createSocket;
    this.scheduleTimeout = scheduleTimeout;
    this.now = now;
    this.platform = platform;
  }

  /** Number of unsent writes currently waiting in the transport queue (for diagnostics/tests). */
  get queuedWriteCount(): number {
    return this.writeQueueSize;
  }

  async request(req: McpUdsRequest, timeoutMs: number): Promise<McpUdsResponse> {
    const wireId = this.nextWireId;
    this.nextWireId += 1;

    const credential = credentialFor(req.token, this.controlSockPath, this.platform);
    const socket = this.ensureSocket(req.token, credential);
    const wireRequest = {
      id: wireId,
      ...(credential ? {} : { token: req.token }),
      method: req.method,
      ...(req.params !== undefined ? { params: req.params } : {}),
    };
    const wireLine = `${JSON.stringify(wireRequest)}\n`;
    const deadlineAt = this.now() + timeoutMs;

    return new Promise<McpUdsResponse>((resolve, reject) => {
      let timedOut = false;
      const canWriteDirect =
        timeoutMs > 0 &&
        this.connected &&
        !this.waitingForDrain &&
        !this.flushingWrites &&
        this.writeQueueHead === null;
      const queuedWrite: QueuedWrite | null = canWriteDirect
        ? null
        : {
            wireId,
            wireLine,
            deadlineAt,
            timeoutMs,
            cancelled: false,
            queued: false,
            prev: null,
            next: null,
          };

      const entry: PendingUdsCall = {
        clientId: req.id,
        resolve,
        reject,
        cancelTimer: () => undefined,
        queuedWrite,
      };
      this.pending.set(wireId, entry);

      entry.cancelTimer = this.scheduleTimeout(() => {
        if (!this.pending.has(wireId)) {
          return;
        }
        timedOut = true;
        this.expirePendingCall(wireId, timeoutMs);
      }, timeoutMs);

      if (timedOut) {
        return;
      }

      if (queuedWrite === null) {
        if (this.now() >= deadlineAt) {
          this.expirePendingCall(wireId, timeoutMs);
          return;
        }
        this.flushingWrites = true;
        try {
          this.writeFrame(socket, wireLine);
        } finally {
          this.flushingWrites = false;
        }
        if (
          this.socket === socket &&
          this.connected &&
          !this.waitingForDrain &&
          this.writeQueueHead !== null
        ) {
          this.flushWriteQueue(socket);
        }
      } else {
        this.enqueueWrite(queuedWrite);
        if (this.connected && !this.waitingForDrain) {
          this.flushWriteQueue(socket);
        }
      }
    });
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    this.waitingForDrain = false;
    this.cancelWriteQueue();
    this.failAllPending(new Error("MCP UDS bridge closed"));
    if (socket) {
      socket.end();
      socket.destroy();
    }
  }

  private ensureSocket(token: string, credential: IpcCredential | null): net.Socket {
    if (
      this.socket &&
      !this.socket.destroyed &&
      this.socket.writable &&
      !this.socket.readableEnded
    ) {
      if (this.socketToken !== token) throw new Error("MCP token changed");
      return this.socket;
    }

    if (this.socket) {
      this.dropSocket(this.socket, new Error("MCP UDS server closed connection before responding"));
    }

    const socket = this.createSocket(this.controlSockPath);
    this.socket = socket;
    this.socketToken = token;
    this.connected = false;
    this.waitingForDrain = false;
    this.cancelWriteQueue();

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
      entry.cancelTimer();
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
      const ready = () => {
        if (this.socket !== socket) return;
        socket.on("data", (chunk: Buffer) => reader.push(chunk));
        this.connected = true;
        this.flushWriteQueue(socket);
      };
      if (credential)
        void authenticateClient(socket, "mcp", credential).then(ready, (error: Error) =>
          this.dropSocket(socket, error),
        );
      else ready();
    });

    socket.on("drain", () => {
      if (this.socket !== socket) {
        return;
      }
      this.waitingForDrain = false;
      if (!this.flushingWrites) {
        this.flushWriteQueue(socket);
      }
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

  private enqueueWrite(item: QueuedWrite): void {
    item.prev = this.writeQueueTail;
    item.next = null;
    if (this.writeQueueTail !== null) {
      this.writeQueueTail.next = item;
    } else {
      this.writeQueueHead = item;
    }
    this.writeQueueTail = item;
    item.queued = true;
    this.writeQueueSize += 1;
  }

  private dequeueWrite(): QueuedWrite | null {
    const item = this.writeQueueHead;
    if (item === null) {
      return null;
    }
    const next = item.next;
    this.writeQueueHead = next;
    if (next !== null) {
      next.prev = null;
    } else {
      this.writeQueueTail = null;
    }
    item.prev = null;
    item.next = null;
    item.queued = false;
    this.writeQueueSize -= 1;
    return item;
  }

  private cancelQueuedWrite(item: QueuedWrite): void {
    item.cancelled = true;
    item.wireLine = null;
    if (!item.queued) {
      return;
    }
    const { prev, next } = item;
    if (prev !== null) {
      prev.next = next;
    } else {
      this.writeQueueHead = next;
    }
    if (next !== null) {
      next.prev = prev;
    } else {
      this.writeQueueTail = prev;
    }
    item.prev = null;
    item.next = null;
    item.queued = false;
    this.writeQueueSize -= 1;
  }

  private expirePendingCall(wireId: number, timeoutMs: number): void {
    const entry = this.pending.get(wireId);
    if (!entry) {
      return;
    }
    this.pending.delete(wireId);
    entry.cancelTimer();
    if (entry.queuedWrite !== null) {
      this.cancelQueuedWrite(entry.queuedWrite);
    }
    entry.reject(new Error(`MCP UDS request timed out after ${String(timeoutMs)}ms`));
  }

  private writeFrame(socket: net.Socket, wireLine: string): boolean {
    if (this.socket !== socket || socket.destroyed || !socket.writable) {
      return false;
    }
    // Set waitingForDrain before socket.write so even a synchronous "drain" event cannot be missed.
    this.waitingForDrain = true;
    let canContinue: boolean;
    try {
      canContinue = socket.write(wireLine);
    } catch (err) {
      this.waitingForDrain = false;
      this.dropSocket(socket, err instanceof Error ? err : new Error(String(err)));
      return false;
    }
    if (this.socket !== socket) {
      return false;
    }
    if (canContinue) {
      this.waitingForDrain = false;
      return true;
    }
    return !this.waitingForDrain;
  }

  private flushWriteQueue(socket: net.Socket): void {
    if (this.flushingWrites || this.socket !== socket || !this.connected || this.waitingForDrain) {
      return;
    }
    this.flushingWrites = true;
    try {
      while (this.writeQueueHead !== null) {
        if (this.socket !== socket || socket.destroyed || !socket.writable) {
          return;
        }
        const item = this.dequeueWrite();
        if (!item || item.cancelled || item.wireLine === null) {
          continue;
        }
        // Check deadline directly before handing bytes to the socket so delayed timers cannot
        // allow an expired unsent request to slip out on a prior "drain" or "connect" callback.
        if (this.now() >= item.deadlineAt) {
          this.expirePendingCall(item.wireId, item.timeoutMs);
          continue;
        }
        // Release payload reference and mark consumed before writing: bytes handed to the socket
        // are never auto-retried.
        const wireLine = item.wireLine;
        item.wireLine = null;
        item.cancelled = true;
        if (!this.writeFrame(socket, wireLine)) {
          break;
        }
      }
    } finally {
      this.flushingWrites = false;
    }
  }

  private cancelWriteQueue(): void {
    let cursor = this.writeQueueHead;
    this.writeQueueHead = null;
    this.writeQueueTail = null;
    this.writeQueueSize = 0;
    while (cursor !== null) {
      const next = cursor.next;
      cursor.cancelled = true;
      cursor.wireLine = null;
      cursor.queued = false;
      cursor.prev = null;
      cursor.next = null;
      cursor = next;
    }
  }

  private dropSocket(socket: net.Socket, err: Error): void {
    if (this.socket === socket) {
      this.socket = null;
      this.connected = false;
      this.waitingForDrain = false;
      this.cancelWriteQueue();
      this.failAllPending(err);
    }
    if (!socket.destroyed) {
      socket.destroy();
    }
  }

  private failAllPending(err: Error): void {
    for (const [wireId, entry] of this.pending) {
      this.pending.delete(wireId);
      entry.cancelTimer();
      entry.reject(err);
    }
  }
}

export interface RunBridgeCliOptions {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly env?: NodeJS.ProcessEnv;
  readonly scheduleTimeout?: TimeoutScheduler;
}

export async function runBridgeCli(options: RunBridgeCliOptions = {}): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;

  const controlSockPath = env[CONTROL_SOCKET_ENV]?.trim() ?? "";
  const capabilityToken =
    env[CAPABILITY_TOKEN_ENV]?.trim() || env["ANYPROJECTS_MCP_TOKEN"]?.trim() || "";
  const timeoutMs = parseTimeoutMs(env[TIMEOUT_ENV]);

  const transport =
    controlSockPath.length > 0
      ? new PersistentUdsTransport(controlSockPath, undefined, options.scheduleTimeout)
      : null;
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

      const reader = new LineFrameReader(dispatchLine, { acceptStandaloneCr: true });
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
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    process.exit(error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED" ? 0 : 1);
  });
  void runBridgeCli().then(
    () => {
      process.stdout.end(() => process.exit(0));
    },
    (err) => {
      process.stderr.write(
        `[anyprojects-mcp-bridge] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    },
  );
}
