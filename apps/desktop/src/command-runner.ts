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
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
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
            child.kill("SIGKILL");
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
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
      });
    });
  });
