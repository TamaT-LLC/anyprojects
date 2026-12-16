import { type CloudflaredMode, normalizeCloudflaredPublicHostname } from "@anyprojects/contracts";
import {
  type ChildProcessSpawner,
  defaultChildSpawner,
  errorMessage,
  type ManagedChildProcess,
  terminateChildProcess,
} from "../runtime/managed-child.js";

const DEFAULT_CLOUDFLARED_BINARY = "cloudflared";
const DEFAULT_METRICS_ADDRESS = "127.0.0.1:0";
const DEFAULT_READINESS_POLL_INTERVAL_MS = 500;
const DEFAULT_STEADY_READINESS_POLL_INTERVAL_MS = 5_000;
const READY_FAILURE_THRESHOLD = 3;
const LOOPBACK_HOST = "127.0.0.1";
const LOG_BUFFER_MAX_CHARS = 4_096;
const TRYCLOUDFLARE_URL_RE =
  /https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)(?![a-z0-9.-])/i;
const METRICS_SERVER_RE =
  /Starting metrics server on ((?:(?:\d{1,3}\.){3}\d{1,3}|\[[^\]]+\]|localhost):(\d{1,5}))(?:\/metrics)?/i;

export type { CloudflaredMode };

export interface CloudflaredStatus {
  readonly enabled: boolean;
  readonly mode: CloudflaredMode;
  readonly running: boolean;
  readonly ready: boolean;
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

export type CloudflaredReadinessFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Pick<Response, "ok" | "status">>;

export interface CloudflaredServiceOptions {
  readonly binary?: string;
  readonly spawner?: ChildProcessSpawner;
  readonly onRouteChange?: CloudflaredRouteChangeListener;
  readonly stopTimeoutMs?: number;
  readonly metricsAddress?: string;
  readonly readinessPollIntervalMs?: number;
  readonly fetchFn?: CloudflaredReadinessFetchFn;
}

/** Extracts a safe `*.trycloudflare.com` hostname from cloudflared output, rejecting suffix spoofing. */
export function extractQuickTunnelHost(text: string): string | null {
  const match = TRYCLOUDFLARE_URL_RE.exec(text);
  const host = match?.[1];
  return host ? host.toLowerCase() : null;
}

/** Extracts the metrics host:port printed by cloudflared (`Starting metrics server on ...`). */
export function extractMetricsServerOrigin(line: string): string | null {
  const match = METRICS_SERVER_RE.exec(line);
  const authority = match?.[1];
  const portRaw = match?.[2];
  if (!authority || !portRaw) {
    return null;
  }
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return null;
  }
  return `http://${authority}`;
}

/** Validates and normalizes a configured public hostname (e.g. `ws.example.com` or `ws.example.com:8443`). */
export const normalizeCloudflaredHostname = normalizeCloudflaredPublicHostname;

function namedAuthEqual(
  a: Extract<CloudflaredMode, { kind: "named" }>["auth"],
  b: Extract<CloudflaredMode, { kind: "named" }>["auth"],
): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "token" && b.kind === "token") {
    return a.token === b.token;
  }
  if (a.kind === "name" && b.kind === "name") {
    return a.name === b.name;
  }
  return false;
}

function modesEqual(a: CloudflaredMode, b: CloudflaredMode): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "quick" || b.kind === "quick") {
    return a.kind === "quick" && b.kind === "quick";
  }
  return (
    namedAuthEqual(a.auth, b.auth) &&
    normalizeCloudflaredHostname(a.publicHostname) ===
      normalizeCloudflaredHostname(b.publicHostname) &&
    a.tunnelPort === b.tunnelPort
  );
}

function statusEquals(a: CloudflaredStatus, b: CloudflaredStatus): boolean {
  return (
    a.enabled === b.enabled &&
    modesEqual(a.mode, b.mode) &&
    a.running === b.running &&
    a.ready === b.ready &&
    a.publicUrl === b.publicUrl &&
    a.wsUrl === b.wsUrl &&
    a.error === b.error
  );
}

function fixedMetricsOrigin(metricsAddress: string): string | null {
  const colonIdx = metricsAddress.lastIndexOf(":");
  if (colonIdx <= 0) {
    return null;
  }
  const port = Number(metricsAddress.slice(colonIdx + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return null;
  }
  return `http://${metricsAddress}`;
}

/**
 * Manages a `cloudflared` tunnel child process in `quick` (`trycloudflare.com`) or `named` mode.
 * Passes tunnel tokens via child-only `TUNNEL_TOKEN` env (never CLI args), supports locally
 * managed named tunnels, line-buffers stdout/stderr separately, and gates `wsUrl` publication
 * on `/ready` readiness probes.
 */
export class CloudflaredService {
  private readonly binary: string;
  private readonly spawner: ChildProcessSpawner;
  private readonly stopTimeoutMs: number | undefined;
  private readonly metricsAddress: string;
  private readonly readinessPollIntervalMs: number;
  private readonly fetchFn: CloudflaredReadinessFetchFn;
  private readonly listeners = new Set<CloudflaredRouteChangeListener>();

  private child: ManagedChildProcess | null = null;
  private activePort: number | null = null;
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readinessTimer: ReturnType<typeof setTimeout> | null = null;
  private status: CloudflaredStatus = {
    enabled: false,
    mode: { kind: "quick" },
    running: false,
    ready: false,
    publicUrl: null,
    wsUrl: null,
  };

  constructor(options: CloudflaredServiceOptions = {}) {
    this.binary = options.binary ?? DEFAULT_CLOUDFLARED_BINARY;
    this.spawner = options.spawner ?? defaultChildSpawner;
    this.stopTimeoutMs = options.stopTimeoutMs;
    this.metricsAddress = options.metricsAddress ?? DEFAULT_METRICS_ADDRESS;
    this.readinessPollIntervalMs =
      options.readinessPollIntervalMs ?? DEFAULT_READINESS_POLL_INTERVAL_MS;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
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

  private clearReadinessTimer(): void {
    if (this.readinessTimer) {
      clearTimeout(this.readinessTimer);
      this.readinessTimer = null;
    }
  }

  private updateStatus(next: CloudflaredStatus): CloudflaredStatus {
    const changed = !statusEquals(this.status, next);
    this.status = next;
    if (changed) {
      for (const listener of this.listeners) {
        try {
          listener(next);
        } catch {
          // Isolate listener errors from tunnel lifecycle and other listeners.
        }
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
    this.clearReadinessTimer();
    const activeChild = this.child;
    if (activeChild) {
      const result = await terminateChildProcess(activeChild, this.stopTimeoutMs);
      if (!result.stopped) {
        return this.updateStatus({
          enabled: keepEnabled,
          mode: nextMode,
          running: false,
          ready: false,
          publicUrl: null,
          wsUrl: null,
          error: error ?? result.error ?? "Failed to stop cloudflared process",
        });
      }
      if (this.child === activeChild) {
        this.child = null;
        this.activePort = null;
      }
    } else {
      this.activePort = null;
    }
    return this.updateStatus({
      enabled: keepEnabled,
      mode: nextMode,
      running: false,
      ready: false,
      publicUrl: null,
      wsUrl: null,
      ...(error !== undefined ? { error } : {}),
    });
  }

  private async startInternal(port: number, mode: CloudflaredMode): Promise<CloudflaredStatus> {
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      return this.updateStatus({
        ...this.status,
        error: `invalid port: ${port}`,
      });
    }

    let args: string[];
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    let candidatePublicUrl: string | null = null;
    let candidateWsUrl: string | null = null;

    if (mode.kind === "quick") {
      delete childEnv["TUNNEL_TOKEN"];
      args = [
        "tunnel",
        "--no-autoupdate",
        "--metrics",
        this.metricsAddress,
        "--url",
        `http://${LOOPBACK_HOST}:${port}`,
      ];
    } else {
      const hostname = normalizeCloudflaredPublicHostname(mode.publicHostname);
      if (!hostname) {
        return this.updateStatus({
          ...this.status,
          error: `invalid cloudflared publicHostname: ${mode.publicHostname}`,
        });
      }
      if (mode.auth.kind === "token") {
        const token = mode.auth.token.trim();
        if (token.length === 0) {
          return this.updateStatus({
            ...this.status,
            error: "cloudflared named tunnel token must not be empty",
          });
        }
        // Pass token via child-only environment variable so it is never exposed in argv.
        childEnv["TUNNEL_TOKEN"] = token;
        args = ["tunnel", "--no-autoupdate", "--metrics", this.metricsAddress, "run"];
      } else {
        const name = mode.auth.name.trim();
        if (name.length === 0 || name.startsWith("-") || /\s/.test(name)) {
          return this.updateStatus({
            ...this.status,
            error: "cloudflared named tunnel name is invalid",
          });
        }
        delete childEnv["TUNNEL_TOKEN"];
        args = ["tunnel", "--no-autoupdate", "--metrics", this.metricsAddress, "run", name];
      }
      candidatePublicUrl = `https://${hostname}`;
      candidateWsUrl = `wss://${hostname}/ws`;
    }

    const stopResult = await this.stopInternal(true, mode);
    if (this.child !== null) {
      return stopResult;
    }

    const spawnGen = ++this.generation;
    let spawned: ManagedChildProcess;
    try {
      spawned = this.spawner(this.binary, args, { env: childEnv });
    } catch (err) {
      return this.updateStatus({
        enabled: true,
        mode,
        running: false,
        ready: false,
        publicUrl: null,
        wsUrl: null,
        error: errorMessage(err),
      });
    }

    this.child = spawned;
    this.activePort = port;
    this.attachChildListeners(spawned, spawnGen, mode, candidatePublicUrl, candidateWsUrl);

    return this.updateStatus({
      enabled: true,
      mode,
      running: true,
      ready: false,
      publicUrl: null,
      wsUrl: null,
    });
  }

  private attachChildListeners(
    child: ManagedChildProcess,
    spawnGen: number,
    mode: CloudflaredMode,
    initialPublicUrl: string | null,
    initialWsUrl: string | null,
  ): void {
    let candidatePublicUrl = initialPublicUrl;
    let candidateWsUrl = initialWsUrl;
    let ready = false;
    let metricsOrigin = fixedMetricsOrigin(this.metricsAddress);
    let probing = false;

    const publishIfChanged = () => {
      if (this.generation !== spawnGen || this.child !== child) {
        return;
      }
      const nextPublicUrl = ready && candidatePublicUrl ? candidatePublicUrl : null;
      const nextWsUrl = ready && candidateWsUrl ? candidateWsUrl : null;
      this.updateStatus({
        enabled: this.status.enabled,
        mode: this.status.mode,
        running: true,
        ready,
        publicUrl: nextPublicUrl,
        wsUrl: nextWsUrl,
      });
    };

    const steadyPollIntervalMs =
      this.readinessPollIntervalMs === DEFAULT_READINESS_POLL_INTERVAL_MS
        ? DEFAULT_STEADY_READINESS_POLL_INTERVAL_MS
        : this.readinessPollIntervalMs;
    let consecutiveReadyFailures = 0;

    const scheduleProbe = (delayMs: number) => {
      if (!metricsOrigin || this.generation !== spawnGen || this.child !== child) {
        return;
      }
      this.clearReadinessTimer();
      this.readinessTimer = setTimeout(() => {
        this.readinessTimer = null;
        void probeReady();
      }, delayMs);
      this.readinessTimer.unref?.();
    };

    const probeReady = async () => {
      if (probing || !metricsOrigin || this.generation !== spawnGen || this.child !== child) {
        return;
      }
      probing = true;
      try {
        const res = await this.fetchFn(`${metricsOrigin}/ready`, {
          method: "GET",
          signal: AbortSignal.timeout(2_000),
        });
        await (res as { body?: { cancel?: () => Promise<void> } }).body
          ?.cancel?.()
          .catch(() => undefined);
        if (this.generation !== spawnGen || this.child !== child) {
          return;
        }
        if (res.ok) {
          consecutiveReadyFailures = 0;
          if (!ready) {
            ready = true;
            publishIfChanged();
          }
        } else if (ready) {
          consecutiveReadyFailures += 1;
          if (consecutiveReadyFailures >= READY_FAILURE_THRESHOLD) {
            ready = false;
            publishIfChanged();
          }
        }
      } catch {
        if (ready && this.generation === spawnGen && this.child === child) {
          consecutiveReadyFailures += 1;
          if (consecutiveReadyFailures >= READY_FAILURE_THRESHOLD) {
            ready = false;
            publishIfChanged();
          }
        }
      } finally {
        probing = false;
      }
      if (this.generation === spawnGen && this.child === child) {
        scheduleProbe(ready ? steadyPollIntervalMs : this.readinessPollIntervalMs);
      }
    };

    const handleCompleteLine = (line: string) => {
      if (this.generation !== spawnGen || this.child !== child) {
        return;
      }
      if (!metricsOrigin) {
        const parsedMetrics = extractMetricsServerOrigin(line);
        if (parsedMetrics) {
          metricsOrigin = parsedMetrics;
          scheduleProbe(0);
        }
      }
      if (mode.kind === "quick") {
        const host = extractQuickTunnelHost(line);
        if (host) {
          candidatePublicUrl = `https://${host}`;
          candidateWsUrl = `wss://${host}/ws`;
          publishIfChanged();
        }
      }
    };

    const attachStream = (stream: ManagedChildProcess["stdout"]) => {
      if (!stream) {
        return;
      }
      let remainder = "";
      stream.on("data", (chunk: Buffer | string) => {
        if (this.generation !== spawnGen || this.child !== child) {
          return;
        }
        // In named mode, once metricsOrigin is discovered no further log lines are inspected;
        // keep listener attached so stdout/stderr pipes continue draining without UTF-8 decode churn.
        if (mode.kind === "named" && metricsOrigin !== null) {
          remainder = "";
          return;
        }
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const combined = remainder.length > 0 ? remainder + text : text;
        let lineStart = 0;
        const len = combined.length;
        for (let i = 0; i < len; i += 1) {
          const code = combined.charCodeAt(i);
          if (code === 10 || code === 13) {
            if (i > lineStart) {
              handleCompleteLine(combined.slice(lineStart, i));
            }
            lineStart = i + 1;
          }
        }
        remainder = lineStart < len ? combined.slice(lineStart) : "";
        if (remainder.length > LOG_BUFFER_MAX_CHARS) {
          remainder = remainder.slice(-LOG_BUFFER_MAX_CHARS);
        }
      });
    };

    attachStream(child.stderr);
    attachStream(child.stdout);

    if (metricsOrigin) {
      scheduleProbe(0);
    }

    child.on("error", (err) => {
      if (this.generation !== spawnGen || this.child !== child) {
        return;
      }
      this.clearReadinessTimer();
      this.child = null;
      this.activePort = null;
      this.updateStatus({
        enabled: this.status.enabled,
        mode: this.status.mode,
        running: false,
        ready: false,
        publicUrl: null,
        wsUrl: null,
        error: errorMessage(err),
      });
    });

    child.on("exit", (code, signal) => {
      if (this.generation !== spawnGen || this.child !== child) {
        return;
      }
      this.clearReadinessTimer();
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
        ready: false,
        publicUrl: null,
        wsUrl: null,
        ...(reason !== undefined ? { error: reason } : {}),
      });
    });
  }
}
