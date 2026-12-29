import { createIsolatedGitEnv } from "../checkpoint.js";
import { gitArgs, gitExecutable } from "../git-command.js";
import type { WorktreeContext } from "./context.js";
import { spawn } from "./platform.js";

export async function runGitCappedStdout(
  ctx: WorktreeContext,
  cwd: string,
  args: readonly string[],
  maxBytes: number,
): Promise<{ readonly stdout: string; readonly truncated: boolean }> {
  ctx.onGitCommand(args, cwd);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(gitExecutable(), gitArgs(args), {
      windowsHide: true,
      cwd,
      env: createIsolatedGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let truncated = false;
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) {
        return;
      }
      const remaining = maxBytes - receivedBytes;
      if (chunk.byteLength <= remaining) {
        chunks.push(chunk);
        receivedBytes += chunk.byteLength;
      } else {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          receivedBytes += remaining;
        }
        truncated = true;
        child.kill("SIGTERM");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (!truncated && code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        rejectPromise(
          new Error(`git ${args.join(" ")} failed in ${cwd} (exit ${code ?? -1}): ${stderrText}`),
        );
        return;
      }
      resolvePromise({
        stdout: Buffer.concat(chunks).toString("utf8"),
        truncated,
      });
    });
  });
}

export function runGitStreamCapped(
  ctx: WorktreeContext,
  cwd: string,
  args: readonly string[],
  maxBytes: number,
  timeoutMs: number,
): Promise<{
  readonly diff: string;
  readonly truncated: boolean;
  readonly byteLength: number;
  readonly exitCode: number;
  readonly stderr: string;
}> {
  ctx.onGitCommand(args, cwd);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(gitExecutable(), gitArgs(args), {
      windowsHide: true,
      cwd,
      env: createIsolatedGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let stderrBytes = 0;
    const stderrChunks: Buffer[] = [];
    const MAX_STDERR_BYTES = 64 * 1024;
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleForceKill = () => {
      if (killTimer !== null) return;
      killTimer = setTimeout(() => {
        killTimer = null;
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may already have exited
        }
      }, 500);
      killTimer.unref();
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
      scheduleForceKill();
    }, timeoutMs);
    timeoutTimer.unref();

    const clearTimers = () => {
      clearTimeout(timeoutTimer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const sliceUtf8Safe = (buf: Buffer): Buffer => {
      if (buf.byteLength <= maxBytes) {
        return buf;
      }
      let leadIdx = maxBytes - 1;
      while (leadIdx > 0 && ((buf[leadIdx] ?? 0) & 0xc0) === 0x80) {
        leadIdx -= 1;
      }
      const lead = buf[leadIdx] ?? 0;
      const seqLen =
        (lead & 0x80) === 0
          ? 1
          : (lead & 0xe0) === 0xc0
            ? 2
            : (lead & 0xf0) === 0xe0
              ? 3
              : (lead & 0xf8) === 0xf0
                ? 4
                : 1;
      const end = leadIdx + seqLen <= maxBytes ? maxBytes : leadIdx;
      return buf.subarray(0, end);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const remaining = maxBytes + 1 - totalBytes;
      if (remaining <= 0) {
        truncated = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
        scheduleForceKill();
        return;
      }
      if (chunk.byteLength > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
        scheduleForceKill();
      } else {
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          truncated = true;
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore
          }
          scheduleForceKill();
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const take = Math.min(chunk.byteLength, MAX_STDERR_BYTES - stderrBytes);
      stderrChunks.push(chunk.subarray(0, take));
      stderrBytes += take;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (timedOut) {
        rejectPromise(new Error(`git diff timed out after ${timeoutMs}ms`));
        return;
      }
      const combined = Buffer.concat(chunks);
      const safeBuf = truncated ? sliceUtf8Safe(combined) : combined;
      resolvePromise({
        diff: safeBuf.toString("utf8"),
        truncated,
        byteLength: safeBuf.byteLength,
        exitCode: code ?? (truncated ? 0 : 1),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}
