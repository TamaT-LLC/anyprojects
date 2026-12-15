import {
  type ChildProcessSpawner,
  defaultChildSpawner,
  errorMessage,
  type ManagedChildProcess,
  terminateChildProcess,
} from "../runtime/managed-child.js";

const DEFAULT_CLOUDFLARED_BINARY = "cloudflared";
const LOOPBACK_HOST = "127.0.0.1";
const LOG_BUFFER_MAX_CHARS = 4_096;
const TRYCLOUDFLARE_URL_RE =
  /https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)(?![a-z0-9.-])/i;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i;

export type CloudflaredMode =
  | { readonly kind: "quick" }
  | {
      readonly kind: "named";
      readonly tunnelTokenOrName: string;
      readonly publicHostname: string;
    };

export interface CloudflaredStatus {
  readonly enabled: boolean;
  readonly mode: CloudflaredMode;
  readonly running: boolean;
  readonly publicUrl: string | null;
  readonly wsUrl: string | null;
  readonly error?: string;
}

export interface CloudflaredReconfigureConfig {
  readonly enabled: boolean;
  readonly port: number;
  readonly mode: CloudflaredMode;
}

export type CloudflaredRouteChangeListener = (status: CloudflaredStatus) => void;

export interface CloudflaredServiceOptions {
  readonly binary?: string;
  readonly spawner?: ChildProcessSpawner;
  readonly onRouteChange?: CloudflaredRouteChangeListener;
  readonly stopTimeoutMs?: number;
}

/** Extracts a safe `*.trycloudflare.com` hostname from cloudflared output, rejecting suffix spoofing. */
export function extractQuickTunnelHost(text: string): string | null {
  const match = TRYCLOUDFLARE_URL_RE.exec(text);
  const host = match?.[1];
  return host ? host.toLowerCase() : null;
}

/** Validates and normalizes a configured public hostname (e.g. `ws.example.com`). */
export function normalizeCloudflaredHostname(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/^(?:https?|wss?):\/\//i, "")
    .replace(/\/+$/, "");
  if (trimmed.length === 0 || trimmed.includes("..") || !HOSTNAME_RE.test(trimmed)) {
    return null;
  }
  return trimmed.toLowerCase();
}

function modesEqual(a: CloudflaredMode, b: CloudflaredMode): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "quick" || b.kind === "quick") {
    return a.kind === "quick" && b.kind === "quick";
  }
  return (
    a.tunnelTokenOrName === b.tunnelTokenOrName &&
    normalizeCloudflaredHostname(a.publicHostname) ===
      normalizeCloudflaredHostname(b.publicHostname)
  );
}

function statusEquals(a: CloudflaredStatus, b: CloudflaredStatus): boolean {
  return (
    a.enabled === b.enabled &&
    modesEqual(a.mode, b.mode) &&
    a.running === b.running &&
    a.publicUrl === b.publicUrl &&
    a.wsUrl === b.wsUrl &&
    a.error === b.error
  );
}

/**
 * Manages a `cloudflared` tunnel child process in `quick` (`trycloudflare.com`) or `named` mode.
 * Never throws from public lifecycle methods; errors are reported via `CloudflaredStatus.error`.
 */
export class CloudflaredService {
  private readonly binary: string;
  private readonly spawner: ChildProcessSpawner;
  private readonly stopTimeoutMs: number | undefined;
  private readonly listeners = new Set<CloudflaredRouteChangeListener>();

  private child: ManagedChildProcess | null = null;
  private activePort: number | null = null;
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private status: CloudflaredStatus = {
    enabled: false,
    mode: { kind: "quick" },
    running: false,
    publicUrl: null,
    wsUrl: null,
  };

  constructor(options: CloudflaredServiceOptions = {}) {
    this.binary = options.binary ?? DEFAULT_CLOUDFLARED_BINARY;
    this.spawner = options.spawner ?? defaultChildSpawner;
    this.stopTimeoutMs = options.stopTimeoutMs;
    if (options.onRouteChange) {
      this.listeners.add(options.onRouteChange);
    }
  }

  onRouteChange(listener: CloudflaredRouteChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getStatus(): CloudflaredStatus {
    return this.status;
  }

  start(port: number, mode: CloudflaredMode = { kind: "quick" }): Promise<CloudflaredStatus> {
    return this.enqueue(() => this.startInternal(port, mode));
  }

  stop(): Promise<CloudflaredStatus> {
    return this.enqueue(() => this.stopInternal(false));
  }

  reconfigure(config: CloudflaredReconfigureConfig): Promise<CloudflaredStatus> {
    return this.enqueue(async () => {
      if (!config.enabled) {
        return this.stopInternal(false, config.mode);
      }
      if (
        this.child !== null &&
        this.status.running &&
        this.activePort === config.port &&
        modesEqual(this.status.mode, config.mode)
      ) {
        return this.status;
      }
      return this.startInternal(config.port, config.mode);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private updateStatus(next: CloudflaredStatus): CloudflaredStatus {
    const changed = !statusEquals(this.status, next);
    this.status = next;
    if (changed) {
      for (const listener of this.listeners) {
        listener(next);
      }
    }
    return next;
  }

  private async stopInternal(
    keepEnabled: boolean,
    nextMode: CloudflaredMode = this.status.mode,
    error?: string,
  ): Promise<CloudflaredStatus> {
    this.generation += 1;
    const activeChild = this.child;
    this.child = null;
    this.activePort = null;
    if (activeChild) {
      await terminateChildProcess(activeChild, this.stopTimeoutMs);
    }
    return this.updateStatus({
      enabled: keepEnabled,
      mode: nextMode,
      running: false,
      publicUrl: null,
      wsUrl: null,
      ...(error !== undefined ? { error } : {}),
    });
  }

  private async startInternal(port: number, mode: CloudflaredMode): Promise<CloudflaredStatus> {
    await this.stopInternal(true, mode);

    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      return this.updateStatus({
        enabled: true,
        mode,
        running: false,
        publicUrl: null,
        wsUrl: null,
        error: `invalid port: ${port}`,
      });
    }

    let args: string[];
    let namedPublicUrl: string | null = null;
    let namedWsUrl: string | null = null;

    if (mode.kind === "quick") {
      args = ["tunnel", "--no-autoupdate", "--url", `http://${LOOPBACK_HOST}:${port}`];
    } else {
      const token = mode.tunnelTokenOrName.trim();
      if (token.length === 0) {
        return this.updateStatus({
          enabled: true,
          mode,
          running: false,
          publicUrl: null,
          wsUrl: null,
          error: "cloudflared named tunnel token must not be empty",
        });
      }
      const hostname = normalizeCloudflaredHostname(mode.publicHostname);
      if (!hostname) {
        return this.updateStatus({
          enabled: true,
          mode,
          running: false,
          publicUrl: null,
          wsUrl: null,
          error: `invalid cloudflared publicHostname: ${mode.publicHostname}`,
        });
      }
      args = ["tunnel", "--no-autoupdate", "run", "--token", token];
      namedPublicUrl = `https://${hostname}`;
      namedWsUrl = `wss://${hostname}/ws`;
    }

    const spawnGen = ++this.generation;
    let spawned: ManagedChildProcess;
    try {
      spawned = this.spawner(this.binary, args, { env: process.env });
    } catch (err) {
      return this.updateStatus({
        enabled: true,
        mode,
        running: false,
        publicUrl: null,
        wsUrl: null,
        error: errorMessage(err),
      });
    }

    this.child = spawned;
    this.activePort = port;
    this.attachChildListeners(spawned, spawnGen, mode);

    return this.updateStatus({
      enabled: true,
      mode,
      running: true,
      publicUrl: namedPublicUrl,
      wsUrl: namedWsUrl,
    });
  }

  private attachChildListeners(
    child: ManagedChildProcess,
    spawnGen: number,
    mode: CloudflaredMode,
  ): void {
    let tailBuffer = "";
    const handleChunk = (chunk: Buffer | string) => {
      if (this.generation !== spawnGen || this.child !== child || mode.kind !== "quick") {
        return;
      }
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      tailBuffer = (tailBuffer + text).slice(-LOG_BUFFER_MAX_CHARS);
      const host = extractQuickTunnelHost(tailBuffer);
      if (!host) {
        return;
      }
      const publicUrl = `https://${host}`;
      const wsUrl = `wss://${host}/ws`;
      if (this.status.wsUrl === wsUrl && this.status.publicUrl === publicUrl) {
        return;
      }
      this.updateStatus({
        enabled: this.status.enabled,
        mode: this.status.mode,
        running: true,
        publicUrl,
        wsUrl,
      });
    };

    child.stderr?.on("data", handleChunk);
    child.stdout?.on("data", handleChunk);

    child.on("error", (err) => {
      if (this.generation !== spawnGen || this.child !== child) {
        return;
      }
      this.child = null;
      this.activePort = null;
      this.updateStatus({
        enabled: this.status.enabled,
        mode: this.status.mode,
        running: false,
        publicUrl: null,
        wsUrl: null,
        error: errorMessage(err),
      });
    });

    child.on("exit", (code, signal) => {
      if (this.generation !== spawnGen || this.child !== child) {
        return;
      }
      this.child = null;
      this.activePort = null;
      const reason =
        code !== null && code !== 0
          ? `cloudflared exited with code ${code}`
          : signal !== null
            ? `cloudflared exited with signal ${signal}`
            : undefined;
      this.updateStatus({
        enabled: this.status.enabled,
        mode: this.status.mode,
        running: false,
        publicUrl: null,
        wsUrl: null,
        ...(reason !== undefined ? { error: reason } : {}),
      });
    });
  }
}
