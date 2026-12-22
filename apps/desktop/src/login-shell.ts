import { type CommandRunner, runCommand } from "./command-runner.js";
import { LAUNCHD_MINIMAL_PATH } from "./constants.js";

/**
 * Login-shell environment probe (docs/02-backend-and-data-spec.md §1.2).
 *
 * `launchd` agents start with a minimal `PATH`, so the four agent CLIs installed under
 * `~/.local/bin`, `mise` or Homebrew would be invisible to the daemon. We run the user's login
 * shell once (`$SHELL -lic 'env -0'`) and bake the resulting `PATH` into the LaunchAgent plist.
 */

export const DEFAULT_LOGIN_SHELL = process.platform === "linux" ? "/bin/bash" : "/bin/zsh";
export const DEFAULT_LOGIN_SHELL_TIMEOUT_MS = 5_000;
export const DEFAULT_LOGIN_SHELL_CACHE_TTL_MS = 60_000;
export const LOGIN_SHELL_ENV_COMMAND = "env -0";

/** Absolute path made only of safe characters; rejects `..` segments and shell metacharacters. */
const SAFE_SHELL_PATH = /^\/[A-Za-z0-9._+\-/]+$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_LOGIN_SHELL_CACHE_ENTRIES = 16;

interface CachedLoginShellEnv {
  readonly expiresAt: number;
  readonly result: Extract<LoginShellEnvResult, { readonly source: "login_shell" }>;
}

const loginShellEnvCache = new Map<string, CachedLoginShellEnv>();
const loginShellEnvInFlight = new Map<string, Promise<LoginShellEnvResult>>();
let loginShellEnvCacheGeneration = 0;

/** Clears the cached login-shell environment probes (useful for tests or explicit refresh). */
export function clearLoginShellEnvCache(): void {
  loginShellEnvCacheGeneration += 1;
  loginShellEnvCache.clear();
  loginShellEnvInFlight.clear();
}

export type EnvLike = Readonly<Record<string, string | undefined>>;

export interface LoginShellEnvOptions {
  readonly platform?: NodeJS.Platform;
  /** Environment of the current process; defaults to `process.env`. */
  readonly env?: EnvLike;
  /** Overrides `env.SHELL`. */
  readonly shell?: string;
  readonly timeoutMs?: number;
  readonly runner?: CommandRunner;
  /** Cache TTL in ms when using the default runner (`0` disables cache; default 60s). */
  readonly cacheTtlMs?: number;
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
  const env: Record<string, string> = {};
  let start = 0;
  let isFirst = true;
  let nul = output.indexOf("\0", start);
  while (nul !== -1) {
    let entryStart = start;
    if (isFirst) {
      isFirst = false;
      if (nul > entryStart) {
        const lastNewline = output.lastIndexOf("\n", nul - 1);
        if (lastNewline >= entryStart) {
          entryStart = lastNewline + 1;
        }
      }
    }
    const eq = output.indexOf("=", entryStart);
    if (eq > entryStart && eq < nul) {
      const key = output.slice(entryStart, eq);
      if (ENV_KEY.test(key)) {
        env[key] = output.slice(eq + 1, nul);
      }
    }
    start = nul + 1;
    nul = output.indexOf("\0", start);
  }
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

function buildLoginShellCacheKey(shell: string, env: EnvLike): string {
  const keys = Object.keys(env).sort();
  let key = shell;
  for (const k of keys) {
    const value = env[k];
    if (value !== undefined) {
      key += `\0${k}=${value}`;
    }
  }
  return key;
}

function cloneLoginShellResult(
  result: Extract<LoginShellEnvResult, { readonly source: "login_shell" }>,
): LoginShellEnvResult {
  return {
    source: "login_shell",
    shell: result.shell,
    env: { ...result.env },
  };
}

async function probeLoginShellEnv(
  shell: string,
  env: EnvLike,
  runner: CommandRunner,
  timeoutMs: number,
): Promise<LoginShellEnvResult> {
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
      safetyTimer.unref();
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

/** Runs `$SHELL -lic 'env -0'` once with a bounded timeout; falls back to the current env. */
export async function resolveLoginShellEnv(
  options: LoginShellEnvOptions = {},
): Promise<LoginShellEnvResult> {
  const env = options.env ?? process.env;
  if ((options.platform ?? process.platform) === "win32") {
    const normalized = definedEntries(env);
    let value = normalized["PATH"];
    for (const key of Object.keys(normalized))
      if (key.toUpperCase() === "PATH") {
        value ||= normalized[key];
        delete normalized[key];
      }
    normalized["PATH"] = value || `${env["SystemRoot"] || "C:\\Windows"}\\System32`;
    return { source: "login_shell", shell: "", env: normalized };
  }
  const shell = options.shell ?? env["SHELL"] ?? DEFAULT_LOGIN_SHELL;
  if (!isSafeShellPath(shell)) {
    return fallback(shell, env, "invalid_shell");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_SHELL_TIMEOUT_MS;
  if (options.runner !== undefined) {
    return probeLoginShellEnv(shell, env, options.runner, timeoutMs);
  }

  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_LOGIN_SHELL_CACHE_TTL_MS;
  if (cacheTtlMs <= 0) {
    return probeLoginShellEnv(shell, env, runCommand, timeoutMs);
  }

  const cacheKey = buildLoginShellCacheKey(shell, env);
  const now = Date.now();
  const cached = loginShellEnvCache.get(cacheKey);
  if (cached !== undefined) {
    if (now < cached.expiresAt) {
      return cloneLoginShellResult(cached.result);
    }
    loginShellEnvCache.delete(cacheKey);
  }

  const inFlightKey = `${timeoutMs}\0${cacheKey}`;
  const existing = loginShellEnvInFlight.get(inFlightKey);
  if (existing !== undefined) {
    const resolved = await existing;
    return resolved.source === "login_shell"
      ? cloneLoginShellResult(resolved)
      : { ...resolved, env: { ...resolved.env } };
  }

  const generation = loginShellEnvCacheGeneration;
  const promise = probeLoginShellEnv(shell, env, runCommand, timeoutMs);
  loginShellEnvInFlight.set(inFlightKey, promise);
  try {
    const resolved = await promise;
    if (resolved.source === "login_shell") {
      if (generation === loginShellEnvCacheGeneration) {
        if (
          !loginShellEnvCache.has(cacheKey) &&
          loginShellEnvCache.size >= MAX_LOGIN_SHELL_CACHE_ENTRIES
        ) {
          const oldest = loginShellEnvCache.keys().next();
          if (!oldest.done) {
            loginShellEnvCache.delete(oldest.value);
          }
        }
        loginShellEnvCache.set(cacheKey, {
          expiresAt: Date.now() + cacheTtlMs,
          result: resolved,
        });
      }
      return cloneLoginShellResult(resolved);
    }
    return resolved;
  } finally {
    if (loginShellEnvInFlight.get(inFlightKey) === promise) {
      loginShellEnvInFlight.delete(inFlightKey);
    }
  }
}

/** `PATH` from the login shell, or the current/minimal `PATH` when probing fails. */
export async function resolveLoginShellPath(options: LoginShellEnvOptions = {}): Promise<string> {
  const resolved = await resolveLoginShellEnv(options);
  return resolved.env["PATH"] ?? LAUNCHD_MINIMAL_PATH;
}
