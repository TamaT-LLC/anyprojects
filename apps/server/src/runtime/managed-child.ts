import { spawn } from "node:child_process";

const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const FORCE_KILL_GRACE_MS = 250;

export interface ManagedChildStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off?(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface ManagedChildProcess {
  readonly pid?: number | undefined;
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
  return spawn(command, [...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: options.env,
  });
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Sends `SIGTERM` to a child process, escalating to `SIGKILL` after `timeoutMs` if still alive. */
export function terminateChildProcess(
  child: ManagedChildProcess,
  timeoutMs: number = DEFAULT_STOP_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let forceTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (killTimer) {
        clearTimeout(killTimer);
      }
      if (forceTimer) {
        clearTimeout(forceTimer);
      }
      child.off?.("exit", finish);
      child.off?.("error", finish);
      resolve();
    };

    child.on("exit", finish);
    child.on("error", finish);

    let signaled = false;
    try {
      signaled = child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }

    if (settled || !signaled) {
      finish();
      return;
    }

    killTimer = setTimeout(() => {
      if (settled) {
        return;
      }
      try {
        child.kill("SIGKILL");
      } catch {
        finish();
        return;
      }
      forceTimer = setTimeout(finish, FORCE_KILL_GRACE_MS);
      forceTimer.unref?.();
    }, timeoutMs);
    killTimer.unref?.();
  });
}
