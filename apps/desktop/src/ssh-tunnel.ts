import { execFile, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import net from "node:net";
import {
  classifyDesktopHostToken,
  type DesktopRemoteTransport,
  type DesktopTunnelState,
  isValidPortNumber,
  isValidSshIdentityFile,
  isValidSshTarget,
} from "@anyprojects/contracts";

import { LocalPortAllocator, type LocalPortLease } from "./local-port-allocator.js";

export type SshTransportConfig = Extract<DesktopRemoteTransport, { readonly kind: "ssh" }>;

export const REMOTE_LOCAL_TOKEN_READ_COMMAND =
  'cat "$HOME/Library/Application Support/anyprojects/local-ws.token" 2>/dev/null || cat "$HOME/.anyprojects/local-ws.token" 2>/dev/null';

const DEFAULT_READY_TIMEOUT_MS = 12_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_TOKEN_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_TOKEN_CACHE_TTL_MS = 5 * 60_000;
const MAX_TOKEN_CACHE_ENTRIES = 32;
const DEFAULT_RECONNECT_BASE_MS = 2_000;
const DEFAULT_RECONNECT_MAX_MS = 15_000;
const KILL_GRACE_MS = 1_500;

export interface SpawnedSshProcessLike extends EventEmitter {
  readonly pid?: number | undefined;
  readonly stderr: EventEmitter | null;
  readonly exitCode: number | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface SshTunnelStatusUpdate {
  readonly hostId: string;
  readonly state: DesktopTunnelState;
  readonly wsUrl: string | null;
  readonly fetchedLocalToken: string | null;
  readonly errorMessage?: string;
}

export interface SshTunnelManagerOptions {
  readonly sshBinary?: string;
  readonly readyTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  /** In-memory TTL (ms) for reusing a fetched `local-ws.token` across reconnects (`<= 0` disables caching). */
  readonly tokenCacheTtlMs?: number;
  /** Test seam: clock used for token cache TTL checks. */
  readonly now?: () => number;
  readonly onStateChange: (update: SshTunnelStatusUpdate) => void;
  readonly allocator?: LocalPortAllocator;
  /** Test seam: reserve an ephemeral local port on 127.0.0.1. */
  readonly reservePort?: () => Promise<number>;
  /** Test seam: probe whether `127.0.0.1:<port>` accepts a TCP connection. */
  readonly probePort?: (port: number) => Promise<boolean>;
  /** Test seam: spawn the `ssh` tunnel child process. */
  readonly spawnProcess?: (command: string, args: readonly string[]) => SpawnedSshProcessLike;
  /** Test seam: run a one-shot `ssh` command to read remote `local-ws.token`. */
  readonly execFetchToken?: (
    command: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;
}

function appendValidatedSshOptions(args: string[], config: SshTransportConfig): void {
  if (!isValidSshTarget(config.sshTarget)) {
    throw new Error(`Invalid SSH target: ${config.sshTarget}`);
  }
  if (!isValidPortNumber(config.remotePort)) {
    throw new Error(`Invalid remote port: ${String(config.remotePort)}`);
  }
  if (config.sshPort !== undefined) {
    if (!isValidPortNumber(config.sshPort)) {
      throw new Error(`Invalid SSH port: ${String(config.sshPort)}`);
    }
    args.push("-p", String(config.sshPort));
  }
  if (config.identityFile !== undefined && config.identityFile.trim().length > 0) {
    const trimmed = config.identityFile.trim();
    if (!isValidSshIdentityFile(trimmed)) {
      throw new Error("Invalid SSH identity file path");
    }
    args.push("-i", trimmed);
  }
}

/** Builds strictly sanitized argv for a non-interactive SSH local port-forward tunnel. */
export function buildSshTunnelArgs(config: SshTransportConfig, localPort: number): string[] {
  if (!isValidPortNumber(localPort)) {
    throw new Error(`Invalid local port: ${String(localPort)}`);
  }
  const args = [
    "-v",
    "-N",
    // S1-5: 既存 master に転送が残るとホスト単位で切断できない。
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "Compression=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=3",
    "-L",
    `127.0.0.1:${localPort}:127.0.0.1:${config.remotePort}`,
  ];
  appendValidatedSshOptions(args, config);
  args.push(config.sshTarget.trim());
  return args;
}

/** Builds strictly sanitized argv for reading `<remoteDataDir>/local-ws.token` over SSH. */
export function buildSshFetchLocalTokenArgs(config: SshTransportConfig): string[] {
  const args = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "LogLevel=ERROR"];
  appendValidatedSshOptions(args, config);
  args.push(config.sshTarget.trim(), REMOTE_LOCAL_TOKEN_READ_COMMAND);
  return args;
}

function defaultProbePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(350);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function defaultSpawnProcess(command: string, args: readonly string[]): SpawnedSshProcessLike {
  return spawn(command, [...args], {
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function defaultExecFetchToken(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  track: (child: SpawnedSshProcessLike) => void,
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      [...args],
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        const exitCode =
          error && typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code ?? 1)
            : error
              ? 1
              : 0;
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode });
      },
    );
    track(child);
  });
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeStderr(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^debug\d+:/.test(line));
  const last = lines[lines.length - 1];
  return last ? last.slice(0, 240) : "";
}

function buildSshTargetCacheKey(config: SshTransportConfig): string {
  const identityFile = config.identityFile?.trim();
  return JSON.stringify([
    config.sshTarget.trim(),
    config.sshPort ?? null,
    identityFile && identityFile.length > 0 ? identityFile : null,
    config.remotePort,
  ]);
}

interface CachedLocalToken {
  readonly configKey: string;
  readonly token: string;
  readonly expiresAt: number;
}

export class SshTunnelManager {
  private readonly sshBinary: string;
  private readonly readyTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly tokenCacheTtlMs: number;
  private readonly now: () => number;
  private readonly allocator: LocalPortAllocator;
  private readonly probePort: (port: number) => Promise<boolean>;
  private readonly spawnProcess: (
    command: string,
    args: readonly string[],
  ) => SpawnedSshProcessLike;
  private readonly execFetchToken: (
    command: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;

  private generation = 0;
  private activeChild: SpawnedSshProcessLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSpec: {
    readonly hostId: string;
    readonly config: SshTransportConfig;
    readonly needAutoLocalToken: boolean;
  } | null = null;
  private reconnectAttempt = 0;
  private disposed = false;
  private readonly tokenCache = new Map<string, CachedLocalToken>();

  constructor(private readonly options: SshTunnelManagerOptions) {
    this.sshBinary = options.sshBinary ?? "ssh";
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.tokenCacheTtlMs = options.tokenCacheTtlMs ?? DEFAULT_TOKEN_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.allocator = options.allocator ?? new LocalPortAllocator(undefined, options.reservePort);
    this.probePort = options.probePort ?? defaultProbePort;
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
    this.execFetchToken =
      options.execFetchToken ??
      ((command, args, timeoutMs) =>
        defaultExecFetchToken(command, args, timeoutMs, (child) => {
          // 自動取得中の終了でも、短命な ssh 子プロセスを残さない。
          this.activeChild = child;
          const clear = () => {
            if (this.activeChild === child) this.activeChild = null;
          };
          child.once("exit", clear);
          child.once("close", clear);
        }));
  }

  /** Clears the cached remote `local-ws.token` for one host (or all hosts when omitted). */
  invalidateCachedToken(hostId?: string): void {
    if (hostId === undefined) {
      this.tokenCache.clear();
      return;
    }
    this.tokenCache.delete(hostId);
  }

  /** Starts (or restarts) a managed SSH tunnel for the given host. */
  async activate(
    hostId: string,
    config: SshTransportConfig,
    options: { readonly needAutoLocalToken: boolean; readonly forceRefreshToken?: boolean },
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (!options.needAutoLocalToken || options.forceRefreshToken) {
      this.invalidateCachedToken(hostId);
    }
    const stopping = this.stop();
    const expected = this.generation;
    await stopping;
    if (this.disposed || this.generation !== expected) return;
    this.activeSpec = { hostId, config, needAutoLocalToken: options.needAutoLocalToken };
    this.reconnectAttempt = 0;
    const gen = ++this.generation;
    void this.connectOnce(gen, hostId, config, options.needAutoLocalToken);
  }

  /** Tears down any running tunnel and cancels pending reconnects. */
  async stop(): Promise<void> {
    this.generation += 1;
    this.activeSpec = null;
    this.reconnectAttempt = 0;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const child = this.activeChild;
    if (child) {
      await this.terminateProcess(child);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.tokenCache.clear();
    await this.stop();
  }

  private getCachedToken(hostId: string, config: SshTransportConfig): string | null {
    if (!Number.isFinite(this.tokenCacheTtlMs) || this.tokenCacheTtlMs <= 0) {
      return null;
    }
    const entry = this.tokenCache.get(hostId);
    if (!entry) {
      return null;
    }
    if (
      entry.configKey !== buildSshTargetCacheKey(config) ||
      this.now() >= entry.expiresAt ||
      classifyDesktopHostToken(entry.token) !== "local_token"
    ) {
      this.tokenCache.delete(hostId);
      return null;
    }
    return entry.token;
  }

  private setCachedToken(hostId: string, config: SshTransportConfig, token: string): void {
    if (!Number.isFinite(this.tokenCacheTtlMs) || this.tokenCacheTtlMs <= 0 || this.disposed) {
      return;
    }
    if (this.tokenCache.has(hostId)) {
      this.tokenCache.delete(hostId);
    } else if (this.tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
      const oldest = this.tokenCache.keys().next();
      if (!oldest.done) {
        this.tokenCache.delete(oldest.value);
      }
    }
    this.tokenCache.set(hostId, {
      configKey: buildSshTargetCacheKey(config),
      token,
      expiresAt: this.now() + this.tokenCacheTtlMs,
    });
  }

  private readonly stopping = new WeakMap<SpawnedSshProcessLike, Promise<void>>();

  private terminateProcess(child: SpawnedSshProcessLike): Promise<void> {
    const pending = this.stopping.get(child);
    if (pending) return pending;
    // S1-7: SIGKILL 直後もポートは使用中。killed は送信済みを示すだけ。
    const stopped = new Promise<void>((resolve) => {
      const signal = (name: NodeJS.Signals) => {
        try {
          child.kill(name);
        } catch {
          // 送信失敗だけでは終了を確定できないので、引き続き exit を待つ。
        }
      };
      const timer = setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS);
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      child.once("exit", finish);
      child.once("close", finish);
      signal("SIGTERM");
    });
    this.stopping.set(child, stopped);
    return stopped;
  }

  private scheduleReconnect(gen: number): void {
    if (this.disposed || gen !== this.generation || !this.activeSpec) {
      return;
    }
    const spec = this.activeSpec;
    const waitMs = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempt, 4),
    );
    this.reconnectAttempt += 1;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || gen !== this.generation || !this.activeSpec) {
        return;
      }
      void this.connectOnce(gen, spec.hostId, spec.config, spec.needAutoLocalToken);
    }, waitMs);
  }

  private async fetchRemoteLocalToken(config: SshTransportConfig): Promise<string> {
    const args = buildSshFetchLocalTokenArgs(config);
    const result = await this.execFetchToken(this.sshBinary, args, DEFAULT_TOKEN_FETCH_TIMEOUT_MS);
    if (result.exitCode !== 0) {
      const detail = summarizeStderr(result.stderr) || `ssh exited with code ${result.exitCode}`;
      throw new Error(`Failed to fetch remote local-ws.token over SSH: ${detail}`);
    }
    const token = result.stdout.trim();
    if (classifyDesktopHostToken(token) !== "local_token") {
      throw new Error(
        "Remote local-ws.token was missing or invalid. Ensure AnyProjects is running on the remote Mac or configure a pairing token (apd_...).",
      );
    }
    return token;
  }

  private async connectOnce(
    gen: number,
    hostId: string,
    config: SshTransportConfig,
    needAutoLocalToken: boolean,
  ): Promise<void> {
    this.options.onStateChange({
      hostId,
      state: "starting",
      wsUrl: null,
      fetchedLocalToken: null,
    });

    let fetchedLocalToken: string | null = null;
    if (needAutoLocalToken) {
      const cachedToken = this.getCachedToken(hostId, config);
      if (cachedToken !== null) {
        fetchedLocalToken = cachedToken;
      } else {
        try {
          fetchedLocalToken = await this.fetchRemoteLocalToken(config);
        } catch (error) {
          if (gen !== this.generation || this.disposed) {
            return;
          }
          this.options.onStateChange({
            hostId,
            state: "error",
            wsUrl: null,
            fetchedLocalToken: null,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
          this.scheduleReconnect(gen);
          return;
        }
        if (gen !== this.generation || this.disposed) {
          return;
        }
        this.setCachedToken(hostId, config, fetchedLocalToken);
      }
    }

    let lease: LocalPortLease | undefined;
    let child: SpawnedSshProcessLike;
    try {
      lease = await this.allocator.acquire();
      if (gen !== this.generation || this.disposed) {
        lease.release();
        return;
      }
      child = this.spawnProcess(this.sshBinary, buildSshTunnelArgs(config, lease.port));
    } catch (error) {
      lease?.release();
      if (gen !== this.generation || this.disposed) {
        return;
      }
      this.options.onStateChange({
        hostId,
        state: "error",
        wsUrl: null,
        fetchedLocalToken: null,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      this.scheduleReconnect(gen);
      return;
    }

    const { port: localPort, release } = lease;
    let stderrBuf = "";
    let exited = false;
    let timedOut = false;
    let listener = false;
    let session = false;
    let failed = false;
    this.activeChild = child;

    // S1-3: OpenSSH 10.3p1 は bind 失敗時にも Local forwarding listening を出す。
    // 分割された stderr を復元し、チャネル生成とセッション開始の両方を待つ。
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const log = stderrBuf + chunk.toString();
      // 旧版は [port listener] のみを出力し、チャネル番号も 0 とは限らない。
      listener ||= /^debug1: channel \d+: new (?:port-listener\b|\[port listener\])/m.test(log);
      session ||= /^debug1: Entering interactive session\.?\s*$/m.test(log);
      failed ||=
        /cannot listen to port|could not request local forwarding|address already in use|bind .*failed|channel_setup_fwd_listener.*failed/i.test(
          log,
        );
      stderrBuf = log.slice(-4096);
    });

    const onClosed = (reason: string): void => {
      if (exited) return;
      exited = true;
      release();
      if (this.activeChild === child) {
        this.activeChild = null;
      }
      if (timedOut || gen !== this.generation || this.disposed) {
        return;
      }
      this.options.onStateChange({
        hostId,
        state: "error",
        wsUrl: null,
        fetchedLocalToken: null,
        errorMessage: reason,
      });
      this.scheduleReconnect(gen);
    };

    child.on("error", (err: Error) => {
      if (child.pid !== undefined) return;
      onClosed(`Failed to start ssh: ${err.message}`);
    });
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = summarizeStderr(stderrBuf);
      const summary = detail
        ? `SSH tunnel closed: ${detail}`
        : `SSH tunnel exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})`;
      onClosed(summary);
    });

    const deadline = Date.now() + this.readyTimeoutMs;
    while (!exited && gen === this.generation && !this.disposed && Date.now() < deadline) {
      if (failed) break;
      if (listener && session && (await this.probePort(localPort))) {
        if (failed || child.exitCode !== null || child.killed) break;
        if (exited || gen !== this.generation || this.disposed) {
          return;
        }
        this.reconnectAttempt = 0;
        this.options.onStateChange({
          hostId,
          state: "connected",
          wsUrl: `ws://127.0.0.1:${localPort}/ws`,
          fetchedLocalToken,
        });
        return;
      }
      await delayMs(this.pollIntervalMs);
    }

    if (gen !== this.generation || this.disposed || exited) {
      return;
    }

    // Tunnel did not open within readyTimeoutMs.
    timedOut = true;
    await this.terminateProcess(child);
    if (this.activeChild === child) {
      this.activeChild = null;
    }
    if (gen !== this.generation || this.disposed) {
      return;
    }
    this.options.onStateChange({
      hostId,
      state: "error",
      wsUrl: null,
      fetchedLocalToken: null,
      errorMessage:
        (failed && summarizeStderr(stderrBuf)) ||
        `Timed out waiting for SSH tunnel to ${config.sshTarget}:${config.remotePort}`,
    });
    this.scheduleReconnect(gen);
  }
}
