import { type ExecFileOptions, execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { childEnv, resolveHostCommand } from "../runtime/windows-tools.js";

export function gitExecutable() {
  return resolveHostCommand("git");
}

const run = promisify(execFile);
export function gitArgs(args: readonly string[]) {
  return process.platform === "win32"
    ? ["-c", "core.longpaths=true", "-c", "core.autocrlf=false", ...args]
    : [...args];
}

export async function execGit(args: readonly string[], options: ExecFileOptions) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(gitExecutable(), gitArgs(args), {
        ...options,
        env: childEnv(options.env ?? process.env),
        encoding: "utf8",
        windowsHide: true,
      });
    } catch (error) {
      const { code, stderr, killed } = error as {
        code?: unknown;
        stderr?: string;
        killed?: boolean;
      };
      if (
        process.platform !== "win32" ||
        attempt >= 3 ||
        killed ||
        options.signal?.aborted ||
        !(
          code === "EBUSY" ||
          code === "EPERM" ||
          /index\.lock.*(?:file exists|permission denied|resource busy)/i.test(stderr ?? "")
        )
      )
        throw error;
      await delay(40 * 2 ** attempt, undefined, { signal: options.signal });
    }
  }
}
