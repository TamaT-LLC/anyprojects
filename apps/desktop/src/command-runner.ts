import { spawn } from "node:child_process";

/** Result of one child process run. `exitCode` is `null` when killed by a signal or timeout. */
export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface CommandRunOptions {
  /** Hard deadline; the child receives `SIGKILL` once it elapses. */
  readonly timeoutMs?: number;
  /** Full environment for the child (not merged with `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Run in its own POSIX process group so timeouts terminate grandchild processes too. */
  readonly killProcessGroup?: boolean;
}

/**
 * Injectable `execFile`-style runner (no shell interpolation). Never rejects for a non-zero exit;
 * it rejects only when the executable cannot be spawned at all.
 */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: CommandRunOptions,
) => Promise<CommandResult>;

const MAX_CAPTURED_OUTPUT_BYTES = 4 * 1024 * 1024;

function concatUtf8(chunks: readonly Buffer[]): string {
  if (chunks.length === 0) {
    return "";
  }
  if (chunks.length === 1) {
    return chunks[0]?.toString("utf8") ?? "";
  }
  return Buffer.concat(chunks).toString("utf8");
}

function appendBounded(chunks: Buffer[], size: { bytes: number }, chunk: Buffer): void {
  if (size.bytes >= MAX_CAPTURED_OUTPUT_BYTES) {
    return;
  }
  const remaining = MAX_CAPTURED_OUTPUT_BYTES - size.bytes;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  chunks.push(slice);
  size.bytes += slice.length;
}

/** Production runner backed by `child_process.spawn` with `stdin` closed. */
export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const useProcessGroup = options.killProcessGroup === true && process.platform !== "win32";
    const child = spawn(command, [...args], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(useProcessGroup ? { detached: true } : {}),
      ...(options.env ? { env: { ...options.env } } : {}),
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const stdoutSize = { bytes: 0 };
    const stderrSize = { bytes: 0 };
    let timedOut = false;
    let settled = false;
    const timer =
      options.timeoutMs === undefined
        ? null
        : setTimeout(() => {
            timedOut = true;
            if (useProcessGroup && child.pid !== undefined) {
              try {
                process.kill(-child.pid, "SIGKILL");
              } catch {
                // process group may already have exited
              }
            }
            try {
              child.kill("SIGKILL");
            } catch {
              // child may already have exited
            }
            if (!settled) {
              settled = true;
              child.stdout.destroy();
              child.stderr.destroy();
              child.unref();
              resolve({
                exitCode: null,
                stdout: concatUtf8(stdout),
                stderr: concatUtf8(stderr),
                timedOut: true,
              });
            }
          }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => appendBounded(stdout, stdoutSize, chunk));
    child.stderr.on("data", (chunk: Buffer) => appendBounded(stderr, stderrSize, chunk));
    child.once("error", (error) => {
      if (timer) {
        clearTimeout(timer);
      }
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.once("close", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        exitCode: timedOut ? null : code,
        stdout: concatUtf8(stdout),
        stderr: concatUtf8(stderr),
        timedOut,
      });
    });
  });
