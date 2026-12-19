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

export type SshTransportConfig = Extract<DesktopRemoteTransport, { readonly kind: "ssh" }>;

export const REMOTE_LOCAL_TOKEN_READ_COMMAND =
  'cat "$HOME/Library/Application Support/anyprojects/local-ws.token" 2>/dev/null || cat "$HOME/.anyprojects/local-ws.token" 2>/dev/null';

const DEFAULT_READY_TIMEOUT_MS = 12_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_TOKEN_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_RECONNECT_BASE_MS = 2_000;
const DEFAULT_RECONNECT_MAX_MS = 15_000;
const KILL_GRACE_MS = 1_500;

export interface SpawnedSshProcessLike extends EventEmitter {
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
  readonly onStateChange: (update: SshTunnelStatusUpdate) => void;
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
    "-N",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=30",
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

function defaultReservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate local tunnel port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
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
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  return new Promise((resolve) => {
    execFile(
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
  });
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeStderr(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  return last ? last.slice(0, 240) : "";
}

export class SshTunnelManager {
  private readonly sshBinary: string;
  private readonly readyTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly reservePort: () => Promise<number>;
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

  constructor(private readonly options: SshTunnelManagerOptions) {
    this.sshBinary = options.sshBinary ?? "ssh";
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.reservePort = options.reservePort ?? defaultReservePort;
    this.probePort = options.probePort ?? defaultProbePort;
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
    this.execFetchToken = options.execFetchToken ?? defaultExecFetchToken;
  }

  /** Starts (or restarts) a managed SSH tunnel for the given host. */
  async activate(
    hostId: string,
    config: SshTransportConfig,
    options: { readonly needAutoLocalToken: boolean },
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.stop();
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
    this.activeChild = null;
    if (child) {
      await this.terminateProcess(child);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }

  private async terminateProcess(child: SpawnedSshProcessLike): Promise<void> {
    if (child.exitCode !== null || child.killed) {
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once("exit", finish);
      child.once("error", finish);
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore already exited child
        }
        finish();
      }, KILL_GRACE_MS);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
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
    }

    let localPort: number;
    let args: string[];
    try {
      localPort = await this.reservePort();
      args = buildSshTunnelArgs(config, localPort);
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

    let stderrBuf = "";
    let exited = false;
    let exitError: string | null = null;

    const child = this.spawnProcess(this.sshBinary, args);
    this.activeChild = child;

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (stderrBuf.length > 4096) {
        stderrBuf = stderrBuf.slice(-4096);
      }
    });

    const onClosed = (reason: string): void => {
      exited = true;
      exitError = reason;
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
        errorMessage: reason,
      });
      this.scheduleReconnect(gen);
    };

    child.once("error", (err: Error) => {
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
      if (await this.probePort(localPort)) {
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
        exitError ||
        summarizeStderr(stderrBuf) ||
        `Timed out waiting for SSH tunnel to ${config.sshTarget}:${config.remotePort}`,
    });
    this.scheduleReconnect(gen);
  }
}
