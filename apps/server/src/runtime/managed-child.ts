import { spawn } from "node:child_process";
import { childEnv, resolveHostCommand } from "./windows-tools.js";

const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const FORCE_KILL_GRACE_MS = 250;

export interface ManagedChildStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off?(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface ManagedChildProcess {
  readonly pid?: number | undefined;
  readonly exitCode?: number | null | undefined;
  readonly signalCode?: NodeJS.Signals | null | undefined;
  readonly killed?: boolean | undefined;
  readonly stdout: ManagedChildStream | null;
  readonly stderr: ManagedChildStream | null;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  off?(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  off?(event: "error", listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface TerminateChildResult {
  readonly stopped: boolean;
  readonly error?: string;
}

export interface ChildSpawnerOptions {
  readonly env: NodeJS.ProcessEnv;
}

export type ChildProcessSpawner = (
  command: string,
  args: readonly string[],
  options: ChildSpawnerOptions,
) => ManagedChildProcess;

export function defaultChildSpawner(
  command: string,
  args: readonly string[],
  options: ChildSpawnerOptions,
): ManagedChildProcess {
  return spawn(resolveHostCommand(command, options.env), [...args], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv(options.env),
  });
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isEsrchError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ESRCH";
}

function isPidAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !isEsrchError(err);
  }
}

/**
 * Sends `SIGTERM` to a child process, escalating to `SIGKILL` after `timeoutMs` if still alive.
 * Distinguishes `ESRCH` (already exited) from real signal errors so callers retain live child handles.
 */
export function terminateChildProcess(
  child: ManagedChildProcess,
  timeoutMs: number = DEFAULT_STOP_TIMEOUT_MS,
): Promise<TerminateChildResult> {
  if (
    (child.exitCode !== undefined && child.exitCode !== null) ||
    (child.signalCode !== undefined && child.signalCode !== null)
  ) {
    return Promise.resolve({ stopped: true });
  }

  return new Promise((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let forceTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (forceTimer) {
        clearTimeout(forceTimer);
        forceTimer = null;
      }
      child.off?.("exit", onExit);
      child.off?.("error", onError);
    };

    const finish = (result: TerminateChildResult) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const onExit = () => {
      finish({ stopped: true });
    };

    const onError = (err: Error) => {
      if (isEsrchError(err)) {
        finish({ stopped: true });
        return;
      }
      finish({ stopped: false, error: errorMessage(err) });
    };

    child.on("exit", onExit);
    child.on("error", onError);

    let signaled = false;
    try {
      signaled = child.kill("SIGTERM");
    } catch (err) {
      if (isEsrchError(err)) {
        finish({ stopped: true });
      } else {
        finish({ stopped: false, error: errorMessage(err) });
      }
      return;
    }

    if (settled) {
      return;
    }

    if (!signaled) {
      if (!isPidAlive(child.pid)) {
        finish({ stopped: true });
      } else {
        finish({ stopped: false, error: "Failed to deliver SIGTERM to child process" });
      }
      return;
    }

    killTimer = setTimeout(() => {
      if (settled) {
        return;
      }
      try {
        const forceSignaled = child.kill("SIGKILL");
        if (!forceSignaled) {
          if (!isPidAlive(child.pid)) {
            finish({ stopped: true });
          } else {
            finish({ stopped: false, error: "Failed to deliver SIGKILL to child process" });
          }
          return;
        }
      } catch (err) {
        if (isEsrchError(err)) {
          finish({ stopped: true });
        } else {
          finish({ stopped: false, error: errorMessage(err) });
        }
        return;
      }
      forceTimer = setTimeout(() => {
        finish({ stopped: false, error: "Child process did not exit after SIGKILL" });
      }, FORCE_KILL_GRACE_MS);
      forceTimer.unref?.();
    }, timeoutMs);
    killTimer.unref?.();
  });
}
