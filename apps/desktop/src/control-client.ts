import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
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
  isWindowsNamedPipePath,
  type NotificationsPollParams,
  type NotificationsPollResult,
  parseControlSocketServerMessage,
  type ShutdownParams,
} from "@anyprojects/contracts";
import { authenticateClient, readControlSecret } from "@anyprojects/contracts/ipc-auth";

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

/** null はデーモンが接続先をまだ公開していない場合。次の接続で再解決する。 */
export type SocketFactory = (socketPath: string) => Socket | null;

export interface ControlClientOptions {
  readonly dataDir?: string;
  readonly secretKeyPath?: string;
  readonly secret?: Buffer;
  readonly loadSecret?: () => Promise<Buffer | null> | Buffer | null;
  readonly platform?: NodeJS.Platform;
  readonly allowPosixV1Fallback?: boolean;
  readonly socketPath: string;
  readonly requestTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly createSocket?: SocketFactory;
  readonly createRequestId?: () => string;
}

type ConnectionOptions = Required<
  Pick<
    ControlClientOptions,
    | "socketPath"
    | "requestTimeoutMs"
    | "connectTimeoutMs"
    | "createRequestId"
    | "loadSecret"
    | "allowPosixV1Fallback"
  >
>;
interface PendingRequest {
  readonly method: ControlSocketMethod;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: ControlClientError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type PushListener = (message: Extract<ControlSocketServerMessage, { kind: "push" }>) => void;

/** One socket with line framing, request/response correlation and push fan-out. */
class ControlConnection {
  private pendingChunks: string[] = [];
  private pendingChars = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly pushListeners = new Set<PushListener>();
  private readonly closeListeners = new Set<(error: ControlClientError | null) => void>();
  private closedWith: ControlClientError | null | undefined;

  private constructor(
    private readonly socket: Socket,
    private readonly options: ConnectionOptions,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.handleData(chunk));
    socket.on("error", (error) => {
      this.finish(new ControlClientError("DISCONNECTED", `control socket error: ${error.message}`));
    });
    socket.on("close", () => this.finish(null));
  }

  static async open(
    options: ConnectionOptions,
    createSocket: SocketFactory,
  ): Promise<ControlConnection> {
    let secret: Buffer | null;
    try {
      secret = await options.loadSecret();
    } catch {
      throw new ControlClientError("UNAUTHORIZED", "Invalid control key");
    }
    if (!secret && !options.allowPosixV1Fallback)
      throw new ControlClientError("UNAUTHORIZED", "Missing control key");
    const socket = await new Promise<Socket>((resolve, reject) => {
      const socket = createSocket(options.socketPath);
      if (!socket) {
        reject(
          new ControlClientError("CONNECT_FAILED", "ENOENT: daemon endpoint not published yet"),
        );
        return;
      }
      const fail = (message: string) => {
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.destroy();
        reject(new ControlClientError("CONNECT_FAILED", message));
      };
      const timer = setTimeout(
        () => fail(`connect to ${options.socketPath} timed out`),
        options.connectTimeoutMs,
      ).unref();
      socket.once("error", (error) => fail(`connect to ${options.socketPath}: ${error.message}`));
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.removeAllListeners("error");
        resolve(socket);
      });
    });
    if (secret) {
      await authenticateClient(socket, "control", { keyId: "control", secret }).catch(() => {
        socket.destroy();
        throw new ControlClientError("UNAUTHORIZED", "Control authentication failed");
      });
    }
    return new ControlConnection(socket, options);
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
      // Half-closed peers that never close their side must not keep us waiting.
      const destroyTimer = setTimeout(() => this.socket.destroy(), 1_000).unref();
      this.onClose(() => {
        clearTimeout(destroyTimer);
        resolve();
      });
      this.socket.end();
    });
  }

  private handleData(chunk: string): void {
    if (chunk.length === 0) {
      return;
    }
    let start = 0;
    const len = chunk.length;
    let newline = chunk.indexOf("\n", start);
    if (newline === -1) {
      this.pendingChars += len;
      if (this.pendingChars > MAX_CONTROL_LINE_LENGTH) {
        this.pendingChunks = [];
        this.pendingChars = 0;
        this.finish(new ControlClientError("PROTOCOL", "control socket line exceeds size limit"));
        this.socket.destroy();
        return;
      }
      this.pendingChunks.push(chunk);
      return;
    }

    while (newline !== -1) {
      let rawLine: string;
      if (this.pendingChars > 0) {
        const lineLen = this.pendingChars + (newline - start);
        if (lineLen > MAX_CONTROL_LINE_LENGTH) {
          this.pendingChunks = [];
          this.pendingChars = 0;
          this.finish(new ControlClientError("PROTOCOL", "control socket line exceeds size limit"));
          this.socket.destroy();
          return;
        }
        if (newline > start) {
          this.pendingChunks.push(chunk.slice(start, newline));
        }
        rawLine =
          this.pendingChunks.length === 1
            ? (this.pendingChunks[0] ?? "")
            : this.pendingChunks.join("");
        this.pendingChunks = [];
        this.pendingChars = 0;
      } else {
        if (newline - start > MAX_CONTROL_LINE_LENGTH) {
          this.finish(new ControlClientError("PROTOCOL", "control socket line exceeds size limit"));
          this.socket.destroy();
          return;
        }
        rawLine = chunk.slice(start, newline);
      }

      const line = rawLine.trim();
      if (line.length > 0) {
        this.handleLine(line);
      }
      start = newline + 1;
      newline = start < len ? chunk.indexOf("\n", start) : -1;
    }

    if (start < len) {
      const remainderLen = len - start;
      if (remainderLen > MAX_CONTROL_LINE_LENGTH) {
        this.finish(new ControlClientError("PROTOCOL", "control socket line exceeds size limit"));
        this.socket.destroy();
        return;
      }
      this.pendingChunks.push(start === 0 ? chunk : chunk.slice(start));
      this.pendingChars = remainderLen;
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
  private readonly options: ConnectionOptions;
  private readonly createSocket: SocketFactory;
  private connection: Promise<ControlConnection> | null = null;
  private readonly subscriptions = new Set<NotificationSubscription>();

  constructor(options: ControlClientOptions) {
    let nextRequestSeq = 0;
    const keyPath =
      options.secretKeyPath ??
      (options.dataDir !== undefined ? join(options.dataDir, "secrets", "control.key") : undefined);
    this.options = {
      socketPath: options.socketPath,
      allowPosixV1Fallback:
        process.platform !== "win32" &&
        options.platform !== "win32" &&
        !isWindowsNamedPipePath(options.socketPath) &&
        options.allowPosixV1Fallback !== false,
      // 接続先は XDG_RUNTIME_DIR や一時ディレクトリにも移る。鍵は毎回 dataDir から読む。
      loadSecret: async () => {
        if (options.secret !== undefined) return options.secret;
        if (keyPath !== undefined) return readControlSecret(keyPath);
        return options.loadSecret?.() ?? null;
      },
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_CONTROL_REQUEST_TIMEOUT_MS,
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONTROL_CONNECT_TIMEOUT_MS,
      createRequestId:
        options.createRequestId ??
        (() => {
          nextRequestSeq += 1;
          return `r${nextRequestSeq}`;
        }),
    };
    this.createSocket = options.createSocket ?? ((socketPath) => createConnection(socketPath));
  }

  get socketPath(): string {
    return this.options.socketPath;
  }

  private sharedConnection(): Promise<ControlConnection> {
    const current = this.connection;
    if (current) {
      return current.then((conn) => {
        if (conn.isOpen) {
          return conn;
        }
        if (this.connection && this.connection !== current) {
          return this.sharedConnection();
        }
        return this.reconnect();
      });
    }
    return this.reconnect();
  }

  private reconnect(): Promise<ControlConnection> {
    const next = ControlConnection.open(this.options, this.createSocket);
    this.connection = next;
    next.then(
      (conn) => {
        conn.onClose(() => {
          if (this.connection === next) {
            this.connection = null;
          }
        });
      },
      () => {
        if (this.connection === next) {
          this.connection = null;
        }
      },
    );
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
