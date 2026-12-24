import { type ChildProcessByStdio, execFile, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { readProcStat, readProcStatSync } from "./proc.js";

const execFileAsync = promisify(execFile);

export const THREAD_MARKER_ENV = "ANYPROJECTS_THREAD_ID";
export const PROCESS_SCOPE_ENV = "ANYPROJECTS_PROCESS_SCOPE";
export const PROCESS_SHIM_ENV = "ANYPROJECTS_PROCESS_SHIM_PATH";
export const DEFAULT_SHIM_GRACE_MS = 5_000;

export interface ProcessIdentity {
  readonly pid: number;
  readonly pgid: number;
  readonly startTime: string;
  readonly threadId: string;
}

export interface SpawnWithShimOptions {
  readonly stdinMode?: "pipe" | "ignore";
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Thread ID injected into child environment as ANYPROJECTS_THREAD_ID. */
  readonly threadId: string;
  /** Grace period in milliseconds between SIGTERM and SIGKILL on lifeline EOF (default: 5000). */
  readonly graceMs?: number | undefined;
  /** Override path to the compiled native process-shim binary. */
  readonly shimPath?: string | undefined;
}

export interface ShimmedProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface ShimmedProcess<I extends Writable | null = Writable> extends ProcessIdentity {
  /** Underlying process-shim ChildProcess with stdin/stdout/stderr passed through to target. */
  readonly child: ChildProcessByStdio<I, Readable, Readable>;
  /** Write end of the lifeline pipe (fd 3 in process-shim). Closing triggers process group cleanup. */
  readonly lifeline: Writable;
  /** Resolves when process-shim exits. */
  readonly exited: Promise<ShimmedProcessExit>;
  /** Re-queries the OS start_time asynchronously. */
  getStartTime(): Promise<string | null>;
  /** Closes the lifeline pipe write end, triggering process-shim SIGTERM -> grace -> SIGKILL. */
  closeLifeline(): void;
  /** Gracefully stops the isolated process group and awaits exit. */
  stop(timeoutMs?: number): Promise<ShimmedProcessExit>;
}

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const defaultShimBinaryPath = path.resolve(
  moduleDir,
  "..",
  "native-bin",
  process.platform === "win32" ? "process-shim.exe" : "process-shim",
);

/**
 * Resolves the compiled native `process-shim` binary path.
 * Throws an actionable error if the binary has not been built yet.
 */
export function resolveProcessShimPath(overridePath?: string): string {
  const candidate = overridePath ?? process.env[PROCESS_SHIM_ENV] ?? defaultShimBinaryPath;
  if (!existsSync(candidate)) {
    throw new Error(
      `Native process-shim binary not found at "${candidate}". ` +
        `Build it first with: pnpm --filter @anyprojects/mcp-bridge run build:shim`,
    );
  }
  return candidate;
}

/**
 * Queries the OS process start time synchronously.
 * Returns an empty string if the process has already exited or cannot be inspected.
 */
export function getProcessStartTimeSync(pid: number, shimPath?: string): string {
  if (!Number.isInteger(pid) || pid <= 0) {
    return "";
  }
  try {
    if (process.platform === "linux") return readProcStatSync(pid).startTime;
    if (process.platform === "win32")
      return execFileSync(resolveProcessShimPath(shimPath), ["--inspect", String(pid)], {
        windowsHide: true,
        encoding: "utf8",
      }).trim();
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim();
  } catch {
    return "";
  }
}

/**
 * Queries the OS process start time asynchronously.
 */
export async function getProcessStartTime(pid: number, shimPath?: string): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    if (process.platform === "linux") return (await readProcStat(pid)).startTime;
    if (process.platform === "win32")
      return (
        await execFileAsync(resolveProcessShimPath(shimPath), ["--inspect", String(pid)], {
          windowsHide: true,
        })
      ).stdout.trim();
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "lstart="], {
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf8",
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Spawns a target command wrapped in the native `process-shim` binary:
 * - Creates a lifeline pipe on fd 3 (held open by this process; FD_CLOEXEC in shim).
 * - Injects `ANYPROJECTS_THREAD_ID=<threadId>` into the child environment.
 * - Isolates the target and all descendants in a dedicated session/pgid (`pgid === pid`).
 * - Passes stdin/stdout/stderr through transparently for ACP JSON-RPC framing.
 */
export function spawnWithShim(
  options: SpawnWithShimOptions & { stdinMode: "ignore" },
): ShimmedProcess<null>;
export function spawnWithShim(
  options: SpawnWithShimOptions & { stdinMode?: "pipe" },
): ShimmedProcess;
export function spawnWithShim(options: SpawnWithShimOptions): ShimmedProcess<Writable | null>;
export function spawnWithShim(options: SpawnWithShimOptions): ShimmedProcess<Writable | null> {
  if (!options.threadId || options.threadId.trim().length === 0) {
    throw new Error("spawnWithShim requires a non-empty threadId");
  }

  const graceMs = options.graceMs ?? DEFAULT_SHIM_GRACE_MS;
  if (!Number.isInteger(graceMs) || graceMs < 0) {
    throw new Error(`Invalid graceMs: ${String(graceMs)}`);
  }

  const shimPath = resolveProcessShimPath(options.shimPath);
  const shimArgs = [
    "--lifeline-fd",
    "3",
    "--grace-ms",
    String(graceMs),
    "--",
    options.command,
    ...(options.args ?? []),
  ];

  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    [THREAD_MARKER_ENV]: options.threadId,
  };

  const rawChild = spawn(shimPath, shimArgs, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env,
    windowsHide: true,
    detached: false,
    stdio: [options.stdinMode ?? "pipe", "pipe", "pipe", "pipe"],
  });

  if (
    rawChild.pid === undefined ||
    (options.stdinMode !== "ignore" && rawChild.stdin === null) ||
    rawChild.stdout === null ||
    rawChild.stderr === null
  ) {
    throw new Error(`Failed to spawn process-shim for command "${options.command}"`);
  }

  const lifelineStream = rawChild.stdio[3];
  if (!lifelineStream || !("write" in lifelineStream) || !("destroy" in lifelineStream)) {
    rawChild.kill("SIGKILL");
    throw new Error("Failed to establish lifeline pipe on fd 3 for process-shim");
  }

  const lifeline = lifelineStream as Writable;
  lifeline.on("error", () => {
    // Expected if process-shim exits before closeLifeline() is called.
  });

  const child = rawChild as ChildProcessByStdio<Writable | null, Readable, Readable>;
  const pid = rawChild.pid;
  const pgid = pid;
  const startTime = getProcessStartTimeSync(pid, shimPath);

  let hasExited = false;
  let lifelineClosed = false;

  const exited = new Promise<ShimmedProcessExit>((resolve) => {
    child.once("exit", (code, signal) => {
      hasExited = true;
      if (!lifelineClosed) {
        lifelineClosed = true;
        lifeline.destroy();
      }
      resolve({ code, signal });
    });
    child.once("error", () => {
      if (!hasExited) {
        hasExited = true;
        if (!lifelineClosed) {
          lifelineClosed = true;
          lifeline.destroy();
        }
        resolve({ code: null, signal: null });
      }
    });
  });

  const closeLifeline = (): void => {
    if (lifelineClosed) {
      return;
    }
    lifelineClosed = true;
    try {
      lifeline.end();
    } catch {
      // Ignore already-closed stream
    }
    try {
      lifeline.destroy();
    } catch {
      // Ignore already-destroyed stream
    }
  };

  const stop = async (timeoutMs?: number): Promise<ShimmedProcessExit> => {
    if (hasExited) {
      return exited;
    }
    if (
      process.platform === "win32" &&
      child.stdin &&
      !child.stdin.destroyed &&
      !child.stdin.writableEnded
    ) {
      // Windows では SIGTERM の代わりに ACP の標準入力を閉じて終了を促す。
      child.stdin.once("error", () => undefined);
      child.stdin.end();
    }
    closeLifeline();
    const linux = process.platform === "linux";
    // Linux は lifeline EOF を受けた shim だけが SIGTERM を送る。
    if (!linux && process.platform !== "win32") {
      try {
        process.kill(-pgid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // Process already exited
        }
      }
    }

    // 短い stop 指定でも subreaper の猶予期間と最終回収 (300ms + 余裕) を確保する。
    const requestedTimeout = timeoutMs ?? graceMs + 2_000;
    const effectiveTimeout =
      linux || process.platform === "win32"
        ? Math.max(requestedTimeout, graceMs + 750)
        : requestedTimeout;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<ShimmedProcessExit>((resolve) => {
        timer = setTimeout(() => {
          if (!hasExited) {
            try {
              if (process.platform === "win32") child.kill("SIGKILL");
              else process.kill(-pgid, "SIGKILL");
            } catch {
              try {
                child.kill("SIGKILL");
              } catch {
                // Ignore ESRCH
              }
            }
          }
        }, effectiveTimeout);
        timer.unref();
        void exited.then(resolve);
      });
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };

  return {
    child,
    pid,
    pgid,
    startTime,
    threadId: options.threadId,
    lifeline,
    exited,
    getStartTime: () => getProcessStartTime(pid, shimPath),
    closeLifeline,
    stop,
  };
}
