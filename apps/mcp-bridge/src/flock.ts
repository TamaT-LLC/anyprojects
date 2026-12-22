import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveProcessShimPath } from "./shim.js";

const EXIT_LOCK_BUSY = 11;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 5_000;
const RELEASE_SIGKILL_FALLBACK_MS = 1_500;

export class FileLockBusyError extends Error {
  readonly lockPath: string;
  readonly holderPid: number | undefined;

  constructor(lockPath: string, holderPid?: number) {
    const holderInfo = holderPid !== undefined ? ` (held by pid ${holderPid})` : "";
    super(`Lock file "${lockPath}" is already held by another running instance${holderInfo}`);
    this.name = "FileLockBusyError";
    this.lockPath = lockPath;
    this.holderPid = holderPid;
  }
}

export interface AcquireFileLockOptions {
  /** Override path to the compiled native process-shim binary. */
  readonly shimPath?: string | undefined;
  /** Owner PID recorded in the lock file for diagnostics (default: process.pid). */
  readonly ownerPid?: number | undefined;
  /** Timeout waiting for native flock helper startup in ms (default: 5000). */
  readonly timeoutMs?: number | undefined;
  /** Optional callback invoked if the lock holder exits unexpectedly before release(). */
  readonly onLost?: (() => void) | undefined;
}

export interface FileLockHandle {
  readonly lockPath: string;
  /** PID of the lightweight native flock holder process. */
  readonly holderPid: number;
  readonly released: boolean;
  /** Releases the flock and awaits holder termination so re-acquisition succeeds immediately. */
  release(): Promise<void>;
  /** Best-effort synchronous release suitable for `process.on("exit")` hooks. */
  releaseSync(): void;
}

function readLockOwnerPid(lockPath: string): number | undefined {
  try {
    const content = readFileSync(lockPath, "utf8");
    const match = /^pid=(\d+)$/m.exec(content);
    if (!match?.[1]) {
      return undefined;
    }
    const parsed = Number.parseInt(match[1], 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function unrefStream(stream: unknown): void {
  if (
    stream !== null &&
    typeof stream === "object" &&
    "unref" in stream &&
    typeof (stream as { unref?: unknown }).unref === "function"
  ) {
    (stream as { unref: () => void }).unref();
  }
}

/**
 * Acquires a non-blocking exclusive kernel `flock(LOCK_EX | LOCK_NB)` on `lockPath`
 * via the lightweight native `process-shim --flock` helper.
 *
 * Because the helper holds the OS `flock` only while its stdin pipe from this process
 * stays open, an abrupt crash or `SIGKILL` of this process closes the pipe immediately,
 * causing the helper to exit and the kernel to atomically release the lock with zero
 * stale lock files.
 *
 * Throws `FileLockBusyError` if another process currently holds the lock.
 */
export async function acquireFileLock(
  lockPath: string,
  options?: AcquireFileLockOptions,
): Promise<FileLockHandle> {
  const absLockPath = path.resolve(lockPath);
  mkdirSync(path.dirname(absLockPath), { recursive: true });

  const shimPath = resolveProcessShimPath(options?.shimPath);
  const ownerPid = options?.ownerPid ?? process.pid;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;

  const helper = spawn(shimPath, ["--flock", absLockPath, "--owner-pid", String(ownerPid)], {
    detached: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (helper.pid === undefined || !helper.stdin || !helper.stdout || !helper.stderr) {
    throw new Error(`Failed to spawn native flock helper for "${absLockPath}"`);
  }

  const helperPid = helper.pid;
  helper.stdin.on("error", () => {
    // Expected if helper exits before stdin closes
  });

  let stdoutBuf = "";
  let stderrBuf = "";
  let helperExited = false;

  const helperExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      helper.once("exit", (code, signal) => {
        helperExited = true;
        resolve({ code, signal });
      });
    },
  );

  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const finish = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      helper.stdout.off("data", onStdout);
      helper.stderr.off("data", onStderr);
      helper.off("error", onError);
      helper.off("exit", onEarlyExit);
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => {
        try {
          helper.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error(`Timed out after ${timeoutMs}ms acquiring flock on "${absLockPath}"`));
      });
    }, timeoutMs);
    timer.unref();

    const onStdout = (chunk: Buffer): void => {
      stdoutBuf += chunk.toString("utf8");
      const nl = stdoutBuf.indexOf("\n");
      if (nl === -1) {
        return;
      }
      const line = stdoutBuf.slice(0, nl).trim();
      if (line === "ACQUIRED") {
        finish(() => resolve());
      } else if (line === "BUSY") {
        finish(() => reject(new FileLockBusyError(absLockPath, readLockOwnerPid(absLockPath))));
      }
    };

    const onStderr = (chunk: Buffer): void => {
      stderrBuf += chunk.toString("utf8");
    };

    const onError = (err: Error): void => {
      finish(() => reject(err));
    };

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (code === EXIT_LOCK_BUSY) {
        finish(() => reject(new FileLockBusyError(absLockPath, readLockOwnerPid(absLockPath))));
        return;
      }
      const detail = stderrBuf.trim();
      finish(() =>
        reject(
          new Error(
            `Native flock helper exited unexpectedly (code=${String(code)}, signal=${String(signal)})` +
              (detail ? `: ${detail}` : ""),
          ),
        ),
      );
    };

    helper.stdout.on("data", onStdout);
    helper.stderr.on("data", onStderr);
    helper.once("error", onError);
    helper.once("exit", onEarlyExit);
  });

  // Pause unused streams and unref the helper so it never prevents a clean parent exit,
  // while remaining alive and holding the flock as long as the parent stays alive.
  helper.stdout.pause();
  helper.stderr.pause();
  unrefStream(helper.stdin);
  unrefStream(helper.stdout);
  unrefStream(helper.stderr);
  helper.unref();

  let released = false;
  let releasePromise: Promise<void> | undefined;

  if (options?.onLost) {
    const onLost = options.onLost;
    void helperExitPromise.then(() => {
      if (!released) {
        released = true;
        onLost();
      }
    });
  }

  const releaseSync = (): void => {
    if (released) {
      return;
    }
    released = true;
    try {
      helper.stdin.end();
      helper.stdin.destroy();
    } catch {
      // ignore
    }
    if (!helperExited) {
      try {
        helper.kill("SIGTERM");
      } catch {
        // ignore ESRCH
      }
    }
  };

  const release = async (): Promise<void> => {
    if (releasePromise) {
      return releasePromise;
    }
    released = true;
    releasePromise = (async () => {
      if (helperExited) {
        return;
      }
      try {
        helper.stdin.end();
        helper.stdin.destroy();
      } catch {
        // ignore
      }
      let killTimer: NodeJS.Timeout | undefined;
      try {
        try {
          helper.ref();
        } catch {
          // ignore
        }
        await new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            if (!helperExited) {
              try {
                helper.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
          }, RELEASE_SIGKILL_FALLBACK_MS);
          void helperExitPromise.then(() => resolve());
        });
      } finally {
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
        }
      }
    })();
    return releasePromise;
  };

  return {
    lockPath: absLockPath,
    holderPid: helperPid,
    get released() {
      return released;
    },
    release,
    releaseSync,
  };
}

/**
 * Convenience wrapper around `acquireFileLock` that returns `null` when the lock is busy
 * instead of throwing `FileLockBusyError`.
 */
export async function tryAcquireFileLock(
  lockPath: string,
  options?: AcquireFileLockOptions,
): Promise<FileLockHandle | null> {
  try {
    return await acquireFileLock(lockPath, options);
  } catch (error) {
    if (error instanceof FileLockBusyError) {
      return null;
    }
    throw error;
  }
}
