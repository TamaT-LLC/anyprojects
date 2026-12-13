import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import {
  type ControlSocketErrorCode,
  type ControlSocketMethod,
  type ControlSocketParamsMap,
  type ControlSocketRequest,
  type ControlSocketResultMap,
  type ControlSocketServerMessage,
  type DaemonStatusSnapshot,
  type DesktopNotificationEvent,
  type DrainBeginParams,
  encodeControlSocketLine,
  type ForceInterruptParams,
  type NotificationsPollParams,
  type NotificationsPollResult,
  parseControlSocketServerMessage,
  type ShutdownParams,
} from "@anyprojects/contracts";

/**
 * NDJSON client for the daemon `control.sock` (docs/02-backend-and-data-spec.md §1). This is the
 * ONLY channel between Electron main and `apps/server`; the two processes share no parentage.
 */

export const DEFAULT_CONTROL_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_CONTROL_CONNECT_TIMEOUT_MS = 3_000;
/** Guards against an unbounded buffer when the peer never sends a newline. */
export const MAX_CONTROL_LINE_LENGTH = 8 * 1024 * 1024;

export type ControlClientErrorCode =
  | ControlSocketErrorCode
  | "CONNECT_FAILED"
  | "TIMEOUT"
  | "DISCONNECTED"
  | "PROTOCOL";

export class ControlClientError extends Error {
  override readonly name = "ControlClientError";
  constructor(
    readonly code: ControlClientErrorCode,
    message: string,
    readonly method: ControlSocketMethod | null = null,
  ) {
    super(message);
  }
}

export type SocketFactory = (socketPath: string) => Socket;

export interface ControlClientOptions {
  readonly socketPath: string;
  readonly requestTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly createSocket?: SocketFactory;
  readonly createRequestId?: () => string;
}

interface PendingRequest {
  readonly method: ControlSocketMethod;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: ControlClientError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type PushListener = (message: Extract<ControlSocketServerMessage, { kind: "push" }>) => void;

/** One socket with line framing, request/response correlation and push fan-out. */
class ControlConnection {
  private buffer = "";
  private readonly pending = new Map<string, PendingRequest>();
  private readonly pushListeners = new Set<PushListener>();
  private readonly closeListeners = new Set<(error: ControlClientError | null) => void>();
  private closedWith: ControlClientError | null | undefined;

  private constructor(
    private readonly socket: Socket,
    private readonly options: Required<Omit<ControlClientOptions, "createSocket">>,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.handleData(chunk));
    socket.on("error", (error) => {
      this.finish(new ControlClientError("DISCONNECTED", `control socket error: ${error.message}`));
    });
    socket.on("close", () => this.finish(null));
  }

  static open(
    options: Required<Omit<ControlClientOptions, "createSocket">>,
    createSocket: SocketFactory,
  ): Promise<ControlConnection> {
    return new Promise((resolve, reject) => {
      const socket = createSocket(options.socketPath);
      const fail = (message: string) => {
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.destroy();
        reject(new ControlClientError("CONNECT_FAILED", message));
      };
      const timer = setTimeout(
        () => fail(`connect to ${options.socketPath} timed out`),
        options.connectTimeoutMs,
      );
      socket.once("error", (error) => fail(`connect to ${options.socketPath}: ${error.message}`));
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.removeAllListeners("error");
        resolve(new ControlConnection(socket, options));
      });
    });
  }

  get isOpen(): boolean {
    return this.closedWith === undefined;
  }

  onPush(listener: PushListener): () => void {
    this.pushListeners.add(listener);
    return () => this.pushListeners.delete(listener);
  }

  onClose(listener: (error: ControlClientError | null) => void): () => void {
    if (this.closedWith !== undefined) {
      listener(this.closedWith);
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  request<M extends ControlSocketMethod>(
    method: M,
    params?: ControlSocketParamsMap[M],
  ): Promise<ControlSocketResultMap[M]> {
    if (this.closedWith !== undefined) {
      return Promise.reject(
        this.closedWith ?? new ControlClientError("DISCONNECTED", "control socket closed", method),
      );
    }
    const id = this.options.createRequestId();
    const request = {
      kind: "request",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    } as ControlSocketRequest;
    return new Promise<ControlSocketResultMap[M]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new ControlClientError(
            "TIMEOUT",
            `${method} timed out after ${this.options.requestTimeoutMs}ms`,
            method,
          ),
        );
      }, this.options.requestTimeoutMs);
      this.pending.set(id, {
        method,
        resolve: (result) => resolve(result as ControlSocketResultMap[M]),
        reject,
        timer,
      });
      this.socket.write(encodeControlSocketLine(request));
    });
  }

  close(): Promise<void> {
    if (this.closedWith !== undefined) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.onClose(() => resolve());
      this.socket.end();
      // Half-closed peers that never close their side must not keep us waiting.
      setTimeout(() => this.socket.destroy(), 1_000).unref();
    });
  }

  private handleData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 0) {
        this.handleLine(line);
      }
      newline = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > MAX_CONTROL_LINE_LENGTH) {
      this.finish(new ControlClientError("PROTOCOL", "control socket line exceeds size limit"));
      this.socket.destroy();
    }
  }

  private handleLine(line: string): void {
    const message = parseControlSocketServerMessage(line);
    if (!message) {
      return;
    }
    if (message.kind === "push") {
      for (const listener of this.pushListeners) {
        listener(message);
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(
        new ControlClientError(message.error.code, message.error.message, pending.method),
      );
    }
  }

  private finish(error: ControlClientError | null): void {
    if (this.closedWith !== undefined) {
      return;
    }
    this.closedWith = error;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(
        error ??
          new ControlClientError(
            "DISCONNECTED",
            `control socket closed before ${pending.method} completed`,
            pending.method,
          ),
      );
      this.pending.delete(id);
    }
    for (const listener of this.closeListeners) {
      listener(error);
    }
    this.closeListeners.clear();
    this.pushListeners.clear();
  }
}

export interface NotificationSubscription {
  /** Resolves when the subscription connection closes, with the error if it was not requested. */
  readonly closed: Promise<ControlClientError | null>;
  close(): Promise<void>;
}

export interface SubscribeOptions {
  readonly onClose?: (error: ControlClientError | null) => void;
}

/** Narrow surface consumed by the tray, updater and shell (mockable in tests). */
export interface DaemonControl {
  getStatus(): Promise<DaemonStatusSnapshot>;
  beginDrain(params?: DrainBeginParams): Promise<DaemonStatusSnapshot>;
  cancelDrain(): Promise<DaemonStatusSnapshot>;
  forceInterruptAndDrain(params?: ForceInterruptParams): Promise<DaemonStatusSnapshot>;
  shutdown(params?: ShutdownParams): Promise<{ readonly accepted: true }>;
  pollNotifications(params?: NotificationsPollParams): Promise<NotificationsPollResult>;
  subscribeNotifications(
    onEvent: (event: DesktopNotificationEvent) => void,
    onStatus?: (status: DaemonStatusSnapshot) => void,
    options?: SubscribeOptions,
  ): Promise<NotificationSubscription>;
}

/**
 * Request/response calls share one lazily (re)opened connection. Each subscription gets its own
 * connection because push lines are bound to the connection that subscribed.
 */
export class ControlClient implements DaemonControl {
  private readonly options: Required<Omit<ControlClientOptions, "createSocket">>;
  private readonly createSocket: SocketFactory;
  private connection: Promise<ControlConnection> | null = null;
  private readonly subscriptions = new Set<NotificationSubscription>();

  constructor(options: ControlClientOptions) {
    this.options = {
      socketPath: options.socketPath,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_CONTROL_REQUEST_TIMEOUT_MS,
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONTROL_CONNECT_TIMEOUT_MS,
      createRequestId: options.createRequestId ?? randomUUID,
    };
    this.createSocket = options.createSocket ?? ((socketPath) => createConnection(socketPath));
  }

  get socketPath(): string {
    return this.options.socketPath;
  }

  private sharedConnection(): Promise<ControlConnection> {
    const current = this.connection;
    if (current) {
      return current.then((conn) => (conn.isOpen ? conn : this.reconnect()));
    }
    return this.reconnect();
  }

  private reconnect(): Promise<ControlConnection> {
    const next = ControlConnection.open(this.options, this.createSocket);
    this.connection = next;
    next.catch(() => {
      if (this.connection === next) {
        this.connection = null;
      }
    });
    return next;
  }

  async request<M extends ControlSocketMethod>(
    method: M,
    params?: ControlSocketParamsMap[M],
  ): Promise<ControlSocketResultMap[M]> {
    const connection = await this.sharedConnection();
    return connection.request(method, params);
  }

  getStatus(): Promise<DaemonStatusSnapshot> {
    return this.request("status");
  }

  beginDrain(params?: DrainBeginParams): Promise<DaemonStatusSnapshot> {
    return this.request("drain.begin", params);
  }

  cancelDrain(): Promise<DaemonStatusSnapshot> {
    return this.request("drain.cancel");
  }

  forceInterruptAndDrain(params?: ForceInterruptParams): Promise<DaemonStatusSnapshot> {
    return this.request("drain.force_interrupt", params);
  }

  shutdown(params?: ShutdownParams): Promise<{ readonly accepted: true }> {
    return this.request("shutdown", params);
  }

  pollNotifications(params?: NotificationsPollParams): Promise<NotificationsPollResult> {
    return this.request("notifications.poll", params);
  }

  async subscribeNotifications(
    onEvent: (event: DesktopNotificationEvent) => void,
    onStatus?: (status: DaemonStatusSnapshot) => void,
    options: SubscribeOptions = {},
  ): Promise<NotificationSubscription> {
    const connection = await ControlConnection.open(this.options, this.createSocket);
    // Register before subscribing so pushes sent right after the ack are not lost.
    connection.onPush((message) => {
      if (message.topic === "notification") {
        onEvent(message.event);
      } else {
        onStatus?.(message.status);
      }
    });
    try {
      await connection.request("notifications.subscribe");
    } catch (error) {
      await connection.close();
      throw error;
    }
    const closed = new Promise<ControlClientError | null>((resolve) => {
      connection.onClose((error) => {
        options.onClose?.(error);
        resolve(error);
      });
    });
    const subscription: NotificationSubscription = {
      closed,
      close: () => connection.close(),
    };
    this.subscriptions.add(subscription);
    void closed.then(() => this.subscriptions.delete(subscription));
    return subscription;
  }

  /** Closes the shared connection and every subscription. */
  async close(): Promise<void> {
    const current = this.connection;
    this.connection = null;
    const closing = [...this.subscriptions].map((subscription) => subscription.close());
    if (current) {
      closing.push(current.then((conn) => conn.close()).catch(() => undefined));
    }
    await Promise.all(closing);
  }
}
