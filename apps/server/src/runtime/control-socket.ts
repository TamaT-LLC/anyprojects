import { existsSync } from "node:fs";
import { chmod, rm } from "node:fs/promises";
import { createServer as createNetServer, type Server, type Socket } from "node:net";
import {
  type ControlSocketErrorCode,
  type ControlSocketMethod,
  type ControlSocketRequest,
  type ControlSocketServerMessage,
  type DaemonStatusSnapshot,
  type DesktopNotificationEvent,
  type DrainBeginParams,
  encodeControlSocketLine,
  type ForceInterruptParams,
  isControlSocketMethod,
  isDaemonDrainReady,
  isWindowsNamedPipePath,
  type NotificationsPollParams,
  type NotificationsPollResult,
  parseControlSocketRequest,
} from "@anyprojects/contracts";
import { AUTH_LINE_BYTES, ServerHandshake } from "@anyprojects/contracts/ipc-auth";
import { monotonicFactory } from "ulid";
import { validateUdsSocketPathLength } from "../mcp/uds-mcp-server.js";

const DEFAULT_NOTIFICATION_CAPACITY = 200;
const DEFAULT_POLL_LIMIT = 100;
const SOCKET_FILE_MODE = 0o600;
/** Drops a client whose single NDJSON line grows beyond this many bytes without a newline. */
const MAX_LINE_BYTES = 1024 * 1024;
/** Upper bound for `socket.destroySoon()` to flush responses to a slow peer before forced destroy. */
const DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS = 5_000;

export class ControlSocketMethodError extends Error {
  constructor(
    readonly code: ControlSocketErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ControlSocketMethodError";
  }
}

/** Daemon operations behind `control.sock`. Methods may throw `ControlSocketMethodError`. */
export interface ControlSocketDaemonController {
  getStatus(): DaemonStatusSnapshot;
  beginDrain(params: DrainBeginParams): Promise<DaemonStatusSnapshot>;
  cancelDrain(): Promise<DaemonStatusSnapshot>;
  forceInterruptAndDrain(params: ForceInterruptParams): Promise<DaemonStatusSnapshot>;
  markShuttingDown?(): void;
  requestShutdown(params: { readonly force: boolean }): void;
}

export type DesktopNotificationInput = Omit<DesktopNotificationEvent, "id" | "createdAt"> & {
  readonly createdAt?: number;
};

export interface DesktopNotificationHubOptions {
  readonly capacity?: number;
  readonly now?: () => number;
  /** Must be monotonic and lexicographically sortable (default: ulid `monotonicFactory`). */
  readonly nextId?: () => string;
}

/** Bounded ring buffer of desktop notifications with cursor polling and live subscribers. */
export class DesktopNotificationHub {
  private readonly capacity: number;
  private readonly now: () => number;
  private readonly nextId: () => string;
  private readonly events: DesktopNotificationEvent[] = [];
  private readonly listeners = new Set<(event: DesktopNotificationEvent) => void>();
  private isMonotonic = true;

  constructor(options: DesktopNotificationHubOptions = {}) {
    const capacity = options.capacity ?? DEFAULT_NOTIFICATION_CAPACITY;
    this.capacity = Number.isInteger(capacity) && capacity > 0 ? capacity : 1;
    this.now = options.now ?? Date.now;
    if (options.nextId) {
      this.nextId = options.nextId;
    } else {
      const factory = monotonicFactory();
      this.nextId = () => factory();
    }
  }

  publish(input: DesktopNotificationInput): DesktopNotificationEvent {
    const { createdAt, ...rest } = input;
    const event: DesktopNotificationEvent = {
      ...rest,
      id: this.nextId(),
      createdAt: createdAt ?? this.now(),
    };
    const prev = this.events.at(-1);
    if (prev !== undefined && event.id <= prev.id) {
      this.isMonotonic = false;
    }
    this.events.push(event);
    if (this.events.length > this.capacity) {
      this.events.splice(0, this.events.length - this.capacity);
    }
    if (this.listeners.size === 1) {
      const onlyListener = this.listeners.values().next().value;
      if (onlyListener) {
        try {
          onlyListener(event);
        } catch {
          // A failing subscriber must not block the others or the publisher.
        }
      }
    } else if (this.listeners.size > 1) {
      for (const listener of [...this.listeners]) {
        try {
          listener(event);
        } catch {
          // A failing subscriber must not block the others or the publisher.
        }
      }
    }
    return event;
  }

  poll(params: NotificationsPollParams = {}): NotificationsPollResult {
    const afterId = params.afterId ?? null;
    const limit = normalizePollLimit(params.limit);
    const total = this.events.length;
    if (total === 0) {
      return { events: [], cursor: afterId };
    }
    if (afterId === null) {
      const events = this.events.slice(0, limit);
      const last = events.at(-1);
      const cursor = last
        ? last.id
        : ((this.events[total - 1] as DesktopNotificationEvent).id ?? null);
      return { events, cursor };
    }
    if (this.isMonotonic) {
      const tail = this.events[total - 1] as DesktopNotificationEvent;
      if (tail.id <= afterId) {
        return { events: [], cursor: afterId };
      }
      let lo = 0;
      let hi = total;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((this.events[mid] as DesktopNotificationEvent).id <= afterId) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      const events = this.events.slice(lo, lo + limit);
      const last = events.at(-1);
      return { events, cursor: last ? last.id : afterId };
    }
    const pending = this.events.filter((event) => event.id > afterId);
    const events = pending.slice(0, limit);
    const last = events.at(-1);
    return { events, cursor: last ? last.id : afterId };
  }

  subscribe(listener: (event: DesktopNotificationEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

function normalizePollLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_POLL_LIMIT;
  }
  return Math.max(1, Math.floor(limit));
}

export interface ControlSocketSession {
  handleLine(line: string): Promise<void>;
  close(): void;
}

export interface ControlSocketTransport {
  readonly destroyed: boolean;
  readonly writable: boolean;
  setEncoding(encoding: BufferEncoding): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "error", listener: () => void): unknown;
  on(event: "close", listener: () => void): unknown;
  write(chunk: string): unknown;
  pause?(): unknown;
  destroySoon?(): unknown;
  destroy(): unknown;
}

export interface ControlSocketServerOptions {
  readonly secret?: Buffer;
  readonly allowPosixV1Fallback?: boolean;
  readonly authTimeoutMs?: number;
  readonly controller: ControlSocketDaemonController;
  readonly notifications: DesktopNotificationHub;
  readonly platform?: NodeJS.Platform;
  readonly gracefulCloseTimeoutMs?: number;
}

type MethodOutcome =
  | { readonly ok: true; readonly result: unknown; readonly after?: () => void }
  | { readonly ok: false; readonly code: ControlSocketErrorCode; readonly message: string };

interface RejectedLine {
  readonly id: string;
  readonly code: ControlSocketErrorCode;
  readonly message: string;
}

/** Classifies a line `parseControlSocketRequest` rejected: unknown method vs malformed. */
function classifyRejectedLine(line: string): RejectedLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { id: "", code: "BAD_REQUEST", message: "control socket line is not valid JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { id: "", code: "BAD_REQUEST", message: "control socket line must be a JSON object" };
  }
  const obj = value as Readonly<Record<string, unknown>>;
  const id = typeof obj["id"] === "string" ? obj["id"] : "";
  const method = obj["method"];
  const params = obj["params"];
  const paramsValid =
    params === undefined ||
    (typeof params === "object" && params !== null && !Array.isArray(params));
  if (
    obj["kind"] === "request" &&
    typeof obj["id"] === "string" &&
    typeof method === "string" &&
    !isControlSocketMethod(method) &&
    paramsValid
  ) {
    return { id, code: "UNKNOWN_METHOD", message: `unknown method: ${method}` };
  }
  return { id, code: "BAD_REQUEST", message: "malformed control socket request" };
}

function requestParams(request: ControlSocketRequest): Readonly<Record<string, unknown>> {
  const params: unknown = "params" in request ? request.params : undefined;
  return typeof params === "object" && params !== null && !Array.isArray(params)
    ? (params as Readonly<Record<string, unknown>>)
    : {};
}

function optionalString(
  params: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined | null {
  const value = params[key];
  if (value === undefined) {
    return undefined;
  }
  return typeof value === "string" ? value : null;
}

/**
 * Transport-agnostic NDJSON request handler for `control.sock`
 * (`@anyprojects/contracts` daemon.ts). `listen()` hosts it on a standalone `0600` UDS.
 */
export class ControlSocketServer {
  private readonly controller: ControlSocketDaemonController;
  private readonly notifications: DesktopNotificationHub;
  private readonly platform: NodeJS.Platform;
  private readonly gracefulCloseTimeoutMs: number;
  private readonly sessions = new Set<SessionState>();
  private readonly subscribedSessions = new Set<SessionState>();
  private readonly transports = new Map<ControlSocketTransport, () => void>();
  private unsubscribeNotifications: (() => void) | null = null;
  private server: Server | null = null;
  private sockPath: string | null = null;

  constructor(private readonly options: ControlSocketServerOptions) {
    this.controller = options.controller;
    this.notifications = options.notifications;
    this.platform = options.platform ?? process.platform;
    this.gracefulCloseTimeoutMs =
      options.gracefulCloseTimeoutMs !== undefined &&
      Number.isFinite(options.gracefulCloseTimeoutMs) &&
      options.gracefulCloseTimeoutMs > 0
        ? options.gracefulCloseTimeoutMs
        : DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS;
  }

  createSession(write: (line: string) => void): ControlSocketSession {
    return this.openSession(write).session;
  }

  private openSession(write: (line: string) => void): {
    readonly state: SessionState;
    readonly session: ControlSocketSession;
  } {
    const state = new SessionState(write);
    this.sessions.add(state);
    state.onClose(() => {
      this.sessions.delete(state);
      this.unsubscribeSession(state);
    });
    const session: ControlSocketSession = {
      handleLine: (line) => this.handleLine(state, line),
      close: () => {
        state.close();
      },
    };
    return { state, session };
  }

  private subscribeSession(state: SessionState): void {
    if (state.closed) {
      return;
    }
    state.subscribed = true;
    this.subscribedSessions.add(state);
    if (this.unsubscribeNotifications === null) {
      this.unsubscribeNotifications = this.notifications.subscribe((event) => {
        this.pushNotification(event);
      });
    }
  }

  private unsubscribeSession(state: SessionState): void {
    this.subscribedSessions.delete(state);
    if (this.subscribedSessions.size === 0 && this.unsubscribeNotifications !== null) {
      this.unsubscribeNotifications();
      this.unsubscribeNotifications = null;
    }
  }

  private pushNotification(event: DesktopNotificationEvent): void {
    if (this.subscribedSessions.size === 0) {
      return;
    }
    let encoded: string;
    try {
      encoded = encodeControlSocketLine({ kind: "push", topic: "notification", event });
    } catch {
      for (const state of [...this.subscribedSessions]) {
        state.close();
      }
      return;
    }
    if (this.subscribedSessions.size === 1) {
      const only = this.subscribedSessions.values().next().value;
      only?.sendRaw(encoded);
      return;
    }
    for (const state of [...this.subscribedSessions]) {
      state.sendRaw(encoded);
    }
  }

  pushStatus(status: DaemonStatusSnapshot): void {
    if (this.subscribedSessions.size === 0) {
      return;
    }
    let encoded: string;
    try {
      encoded = encodeControlSocketLine({ kind: "push", topic: "status", status });
    } catch {
      for (const state of [...this.subscribedSessions]) {
        state.close();
      }
      return;
    }
    if (this.subscribedSessions.size === 1) {
      const only = this.subscribedSessions.values().next().value;
      only?.sendRaw(encoded);
      return;
    }
    for (const state of [...this.subscribedSessions]) {
      state.sendRaw(encoded);
    }
  }

  async listen(sockPath: string): Promise<void> {
    if (this.server) {
      return;
    }
    validateUdsSocketPathLength(sockPath, this.platform);
    if (!isWindowsNamedPipePath(sockPath) && existsSync(sockPath)) {
      await rm(sockPath, { force: true });
    }
    const server = createNetServer((socket) => {
      this.attachSocket(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ path: sockPath, exclusive: true }, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (!isWindowsNamedPipePath(sockPath)) await chmod(sockPath, SOCKET_FILE_MODE);
    this.server = server;
    this.sockPath = sockPath;
  }

  async close(): Promise<void> {
    for (const state of [...this.sessions]) {
      state.close();
    }
    this.sessions.clear();
    this.subscribedSessions.clear();
    for (const [transport, cleanup] of [...this.transports]) {
      cleanup();
      transport.destroy();
    }
    this.transports.clear();
    this.unsubscribeNotifications?.();
    this.unsubscribeNotifications = null;
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    const sockPath = this.sockPath;
    this.sockPath = null;
    if (sockPath && !isWindowsNamedPipePath(sockPath)) {
      await rm(sockPath, { force: true });
    }
  }

  private attachSocket(socket: Socket): void {
    this.attachTransport(socket);
  }

  attachTransport(socket: ControlSocketTransport): void {
    let gracefulCloseTimer: NodeJS.Timeout | null = null;
    const clearGracefulCloseTimer = (): void => {
      if (gracefulCloseTimer !== null) {
        clearTimeout(gracefulCloseTimer);
        gracefulCloseTimer = null;
      }
    };
    this.transports.set(socket, clearGracefulCloseTimer);
    const { state, session } = this.openSession((line) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(line);
      }
    });
    let gracefulClose = false;
    state.onClose(() => {
      if (gracefulClose && typeof socket.destroySoon === "function") {
        try {
          socket.destroySoon();
        } catch {
          clearGracefulCloseTimer();
          this.transports.delete(socket);
          socket.destroy();
          return;
        }
        if (!socket.destroyed && this.transports.has(socket) && gracefulCloseTimer === null) {
          gracefulCloseTimer = setTimeout(() => {
            gracefulCloseTimer = null;
            this.transports.delete(socket);
            if (!socket.destroyed) {
              socket.destroy();
            }
          }, this.gracefulCloseTimeoutMs);
          gracefulCloseTimer.unref();
        }
        return;
      }
      clearGracefulCloseTimer();
      this.transports.delete(socket);
      socket.destroy();
    });
    const legacyAllowed =
      process.platform !== "win32" &&
      this.platform !== "win32" &&
      !isWindowsNamedPipePath(this.sockPath ?? "") &&
      this.options.allowPosixV1Fallback !== false;
    let ready = legacyAllowed && !this.options.secret;
    const auth = new ServerHandshake({
      channel: "control",
      lookup: (id) => (id === "control" ? this.options.secret : undefined),
      write: (line) => state.sendRaw(line),
      expire: () => session.close(),
      timeoutMs: this.options.authTimeoutMs,
    });
    if (ready) auth.close();
    state.onClose(() => auth.close());
    const limit = () => (ready ? MAX_LINE_BYTES : AUTH_LINE_BYTES);
    let buffer = "";
    let pendingBytes = 0;
    let rejectingInput = false;
    let chain = Promise.resolve();
    const closeAfterPendingLines = (): void => {
      rejectingInput = true;
      buffer = "";
      pendingBytes = 0;
      socket.pause?.();
      chain = chain.finally(() => {
        gracefulClose = true;
        session.close();
      });
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (socket.destroyed || rejectingInput) {
        return;
      }
      const searchFrom = buffer.length;
      buffer += chunk;
      pendingBytes += Buffer.byteLength(chunk, "utf8");
      let newline = buffer.indexOf("\n", searchFrom);
      if (newline === -1) {
        if (pendingBytes > limit()) {
          closeAfterPendingLines();
        }
        return;
      }
      let start = 0;
      while (newline >= 0) {
        const line = buffer.slice(start, newline);
        start = newline + 1;
        if (Buffer.byteLength(line, "utf8") > limit()) {
          closeAfterPendingLines();
          return;
        }
        if (line.trim().length > 0) {
          if (!ready) {
            const result = auth.receive(line);
            if (result === "denied" || (result === "legacy" && !legacyAllowed)) {
              state.send({
                kind: "response",
                id: "",
                method: null,
                ok: false,
                error: { code: "UNAUTHORIZED", message: "Unauthorized" },
              });
              closeAfterPendingLines();
              return;
            }
            if (result !== "legacy") {
              ready = result !== "pending";
              newline = buffer.indexOf("\n", start);
              continue;
            }
            if (parseControlSocketRequest(line)) {
              ready = true;
              auth.close();
            }
          }
          chain = chain.then(() => session.handleLine(line)).catch(() => session.close());
        }
        newline = buffer.indexOf("\n", start);
      }
      if (start === buffer.length) {
        buffer = "";
        pendingBytes = 0;
      } else {
        buffer = buffer.slice(start);
        pendingBytes = Buffer.byteLength(buffer, "utf8");
        if (pendingBytes > limit()) {
          closeAfterPendingLines();
        }
      }
    });
    socket.on("error", () => {
      clearGracefulCloseTimer();
      this.transports.delete(socket);
      gracefulClose = false;
      session.close();
      if (!socket.destroyed) {
        socket.destroy();
      }
    });
    socket.on("close", () => {
      clearGracefulCloseTimer();
      this.transports.delete(socket);
      session.close();
    });
  }

  private async handleLine(state: SessionState, line: string): Promise<void> {
    if (state.closed) {
      return;
    }
    const request = parseControlSocketRequest(line);
    if (!request) {
      const rejected = classifyRejectedLine(line);
      state.send({
        kind: "response",
        id: rejected.id,
        method: null,
        ok: false,
        error: { code: rejected.code, message: rejected.message },
      });
      return;
    }
    const outcome = await this.dispatch(state, request);
    if (outcome.ok) {
      state.send({
        kind: "response",
        id: request.id,
        method: request.method,
        ok: true,
        result: outcome.result,
      } as ControlSocketServerMessage);
      if (outcome.after) {
        setImmediate(outcome.after);
      }
      return;
    }
    state.send({
      kind: "response",
      id: request.id,
      method: request.method,
      ok: false,
      error: { code: outcome.code, message: outcome.message },
    });
  }

  private async dispatch(
    state: SessionState,
    request: ControlSocketRequest,
  ): Promise<MethodOutcome> {
    try {
      return await this.invoke(state, request.method, requestParams(request));
    } catch (err) {
      if (err instanceof ControlSocketMethodError) {
        return { ok: false, code: err.code, message: err.message };
      }
      return {
        ok: false,
        code: "INTERNAL",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async invoke(
    state: SessionState,
    method: ControlSocketMethod,
    params: Readonly<Record<string, unknown>>,
  ): Promise<MethodOutcome> {
    switch (method) {
      case "status":
        return { ok: true, result: this.controller.getStatus() };
      case "drain.begin": {
        const reason = optionalString(params, "reason");
        const pendingUpdateVersion = optionalString(params, "pendingUpdateVersion");
        if (reason === null || pendingUpdateVersion === null) {
          return badRequest("reason and pendingUpdateVersion must be strings");
        }
        const result = await this.controller.beginDrain({
          ...(reason !== undefined ? { reason } : {}),
          ...(pendingUpdateVersion !== undefined ? { pendingUpdateVersion } : {}),
        });
        return { ok: true, result };
      }
      case "drain.cancel":
        return { ok: true, result: await this.controller.cancelDrain() };
      case "drain.force_interrupt": {
        const reason = optionalString(params, "reason");
        if (reason === null) {
          return badRequest("reason must be a string");
        }
        const result = await this.controller.forceInterruptAndDrain(
          reason !== undefined ? { reason } : {},
        );
        return { ok: true, result };
      }
      case "shutdown":
        return this.handleShutdown(params);
      case "notifications.poll":
        return this.handlePoll(params);
      case "notifications.subscribe":
        this.subscribeSession(state);
        return { ok: true, result: { subscribed: true } };
    }
  }

  private handleShutdown(params: Readonly<Record<string, unknown>>): MethodOutcome {
    const force = params["force"];
    if (force !== undefined && typeof force !== "boolean") {
      return badRequest("force must be a boolean");
    }
    const forced = force === true;
    if (!forced && !isDaemonDrainReady(this.controller.getStatus())) {
      return {
        ok: false,
        code: "INVALID_PHASE",
        message: "shutdown requires a completed drain (or force: true)",
      };
    }
    // Transition phase to `shutting_down` synchronously before sending the response so no
    // concurrent `drain.cancel` or turn dispatch can sneak in before `setImmediate` runs.
    this.controller.markShuttingDown?.();
    return {
      ok: true,
      result: { accepted: true },
      after: () => {
        try {
          this.controller.requestShutdown({ force: forced });
        } catch {
          // The response was already sent; shutdown failures are logged by the controller.
        }
      },
    };
  }

  private handlePoll(params: Readonly<Record<string, unknown>>): MethodOutcome {
    const afterId = params["afterId"];
    const limit = params["limit"];
    if (afterId !== undefined && afterId !== null && typeof afterId !== "string") {
      return badRequest("afterId must be a string or null");
    }
    if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit))) {
      return badRequest("limit must be a finite number");
    }
    return {
      ok: true,
      result: this.notifications.poll({
        ...(afterId !== undefined ? { afterId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    };
  }
}

function badRequest(message: string): MethodOutcome {
  return { ok: false, code: "BAD_REQUEST", message };
}

class SessionState {
  closed = false;
  subscribed = false;
  private readonly closeListeners: Array<() => void> = [];

  constructor(private readonly write: (line: string) => void) {}

  send(message: ControlSocketServerMessage): void {
    if (this.closed) {
      return;
    }
    let encoded: string;
    try {
      encoded = encodeControlSocketLine(message);
    } catch {
      this.close();
      return;
    }
    this.sendRaw(encoded);
  }

  sendRaw(encodedLine: string): void {
    if (this.closed) {
      return;
    }
    try {
      this.write(encodedLine);
    } catch {
      this.close();
    }
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.subscribed = false;
    for (const listener of this.closeListeners.splice(0)) {
      listener();
    }
  }
}
