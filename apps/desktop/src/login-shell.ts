import { type CommandRunner, runCommand } from "./command-runner.js";
import { LAUNCHD_MINIMAL_PATH } from "./constants.js";

/**
 * Login-shell environment probe (docs/02-backend-and-data-spec.md §1.2).
 *
 * `launchd` agents start with a minimal `PATH`, so the four agent CLIs installed under
 * `~/.local/bin`, `mise` or Homebrew would be invisible to the daemon. We run the user's login
 * shell once (`$SHELL -lic 'env -0'`) and bake the resulting `PATH` into the LaunchAgent plist.
 */

export const DEFAULT_LOGIN_SHELL = "/bin/zsh";
export const DEFAULT_LOGIN_SHELL_TIMEOUT_MS = 5_000;
export const LOGIN_SHELL_ENV_COMMAND = "env -0";

/** Absolute path made only of safe characters; rejects `..` segments and shell metacharacters. */
const SAFE_SHELL_PATH = /^\/[A-Za-z0-9._+\-/]+$/;
const ENV_ENTRY = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;

export type EnvLike = Readonly<Record<string, string | undefined>>;

export interface LoginShellEnvOptions {
  /** Environment of the current process; defaults to `process.env`. */
  readonly env?: EnvLike;
  /** Overrides `env.SHELL`. */
  readonly shell?: string;
  readonly timeoutMs?: number;
  readonly runner?: CommandRunner;
}

export type LoginShellEnvFailure =
  | "invalid_shell"
  | "spawn_failed"
  | "timeout"
  | "non_zero_exit"
  | "empty_output";

export type LoginShellEnvResult =
  | { readonly source: "login_shell"; readonly shell: string; readonly env: Record<string, string> }
  | {
      readonly source: "fallback";
      readonly shell: string;
      readonly env: Record<string, string>;
      readonly failure: LoginShellEnvFailure;
      readonly detail?: string;
    };

export function isSafeShellPath(shell: string): boolean {
  return SAFE_SHELL_PATH.test(shell) && !shell.split("/").includes("..");
}

/**
 * Parses `env -0` output. Every entry is NUL-terminated, so a trailing segment without a NUL is
 * noise printed by shell exit hooks and is dropped; noise printed by rc files before `env` runs is
 * glued to the first entry, so only the text after its last newline is considered.
 */
export function parseNulSeparatedEnv(output: string): Record<string, string> {
  const segments = output.split("\0");
  segments.pop();
  const env: Record<string, string> = {};
  segments.forEach((segment, index) => {
    const candidate = index === 0 ? segment.slice(segment.lastIndexOf("\n") + 1) : segment;
    const match = ENV_ENTRY.exec(candidate);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      env[match[1]] = match[2];
    }
  });
  return env;
}

function definedEntries(env: EnvLike): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function fallback(
  shell: string,
  env: EnvLike,
  failure: LoginShellEnvFailure,
  detail?: string,
): LoginShellEnvResult {
  const base = definedEntries(env);
  if (!base["PATH"]) {
    base["PATH"] = LAUNCHD_MINIMAL_PATH;
  }
  return {
    source: "fallback",
    shell,
    env: base,
    failure,
    ...(detail !== undefined ? { detail } : {}),
  };
}

/** Runs `$SHELL -lic 'env -0'` once with a bounded timeout; falls back to the current env. */
export async function resolveLoginShellEnv(
  options: LoginShellEnvOptions = {},
): Promise<LoginShellEnvResult> {
  const env = options.env ?? process.env;
  const shell = options.shell ?? env["SHELL"] ?? DEFAULT_LOGIN_SHELL;
  if (!isSafeShellPath(shell)) {
    return fallback(shell, env, "invalid_shell");
  }
  const runner = options.runner ?? runCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_SHELL_TIMEOUT_MS;
  let result: Awaited<ReturnType<CommandRunner>>;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const runPromise = runner(shell, ["-lic", LOGIN_SHELL_ENV_COMMAND], {
      timeoutMs,
      env: { ...env, TERM: "dumb" },
      killProcessGroup: true,
    });
    const timeoutGuard = new Promise<Awaited<ReturnType<CommandRunner>>>((resolve) => {
      safetyTimer = setTimeout(() => {
        resolve({
          exitCode: null,
          stdout: "",
          stderr: "",
          timedOut: true,
        });
      }, timeoutMs + 100);
    });
    result = await Promise.race([runPromise, timeoutGuard]);
  } catch (error) {
    return fallback(shell, env, "spawn_failed", String(error));
  } finally {
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer);
    }
  }
  if (result.timedOut) {
    return fallback(shell, env, "timeout", `${shell} did not exit within ${timeoutMs}ms`);
  }
  if (result.exitCode !== 0) {
    return fallback(shell, env, "non_zero_exit", result.stderr.trim().slice(0, 500));
  }
  const parsed = parseNulSeparatedEnv(result.stdout);
  if (!parsed["PATH"]) {
    return fallback(shell, env, "empty_output");
  }
  return { source: "login_shell", shell, env: parsed };
}

/** `PATH` from the login shell, or the current/minimal `PATH` when probing fails. */
export async function resolveLoginShellPath(options: LoginShellEnvOptions = {}): Promise<string> {
  const resolved = await resolveLoginShellEnv(options);
  return resolved.env["PATH"] ?? LAUNCHD_MINIMAL_PATH;
}
