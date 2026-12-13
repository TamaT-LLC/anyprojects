import { spawnSync } from "node:child_process";
import { delimiter } from "node:path";

const DEFAULT_TIMEOUT_MS = 3000;
const SKIP_ENV_VAR = "ANYPROJECTS_SKIP_LOGIN_SHELL_PATH";
const DARWIN_DEFAULT_SHELL = "/bin/zsh";
const POSIX_DEFAULT_SHELL = "/bin/sh";
const LOGIN_SHELL_ARGS = ["-lic", "env -0"] as const;
const PATH_ENTRY_PREFIX = "PATH=";
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Terminal.app sessions export `XPC_SERVICE_NAME=0`; launchd jobs export their label. */
const INTERACTIVE_XPC_SERVICE_NAME = "0";

export interface LoginShellRunResult {
  readonly stdout: Buffer | string;
  readonly status: number | null;
  readonly error?: Error;
}

export type LoginShellRunner = (
  shell: string,
  args: string[],
  timeoutMs: number,
) => LoginShellRunResult;

export interface HydrateLoginShellPathOptions {
  /** Mutated in place when hydration succeeds (default `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  readonly stdinIsTTY?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly run?: LoginShellRunner;
}

export interface HydrateLoginShellPathResult {
  readonly hydrated: boolean;
  readonly reason: string;
  readonly path?: string;
}

function defaultRunner(shell: string, args: string[], timeoutMs: number): LoginShellRunResult {
  const result = spawnSync(shell, args, {
    stdio: ["ignore", "pipe", "ignore"],
    timeout: timeoutMs,
    maxBuffer: MAX_OUTPUT_BYTES,
    killSignal: "SIGKILL",
  });
  return {
    stdout: result.stdout ?? "",
    status: result.status,
    ...(result.error ? { error: result.error } : {}),
  };
}

function isLaunchdLikeEnv(env: NodeJS.ProcessEnv): boolean {
  const xpcServiceName = env["XPC_SERVICE_NAME"];
  return (
    typeof xpcServiceName === "string" &&
    xpcServiceName.length > 0 &&
    xpcServiceName !== INTERACTIVE_XPC_SERVICE_NAME
  );
}

function resolveShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const shell = env["SHELL"]?.trim();
  if (shell?.startsWith("/")) {
    return shell;
  }
  return platform === "darwin" ? DARWIN_DEFAULT_SHELL : POSIX_DEFAULT_SHELL;
}

/** Extracts `PATH` from `env -0` output; rc-file noise may precede the first entry. */
export function parseLoginShellPath(stdout: Buffer | string): string | null {
  const text = typeof stdout === "string" ? stdout : stdout.toString("utf8");
  for (const entry of text.split("\0")) {
    const line = entry.startsWith(PATH_ENTRY_PREFIX)
      ? entry
      : entry.slice(entry.lastIndexOf(`\n${PATH_ENTRY_PREFIX}`) + 1);
    if (line.startsWith(PATH_ENTRY_PREFIX)) {
      const value = line.slice(PATH_ENTRY_PREFIX.length).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/** Login shell entries first, then remaining existing entries; duplicates and blanks dropped. */
export function mergePathEntries(loginPath: string, existingPath: string | undefined): string {
  const merged = new Set<string>();
  for (const entry of [...loginPath.split(delimiter), ...(existingPath ?? "").split(delimiter)]) {
    if (entry.length > 0) {
      merged.add(entry);
    }
  }
  return [...merged].join(delimiter);
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * GUI / launchd-started daemons inherit a minimal `PATH` that misses Homebrew, mise, etc., so
 * agent CLIs (`claude`, `codex`, `gh`, ...) would not resolve. Hydrates `PATH` from the user's
 * login shell when the process is not attached to an interactive terminal. Never throws.
 */
export function hydrateLoginShellPath(
  options: HydrateLoginShellPathOptions = {},
): HydrateLoginShellPathResult {
  try {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    if (env[SKIP_ENV_VAR] === "1") {
      return { hydrated: false, reason: "skipped: disabled by env" };
    }
    if (platform !== "darwin" && platform !== "linux") {
      return { hydrated: false, reason: `skipped: unsupported platform ${platform}` };
    }
    const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY === true;
    if (stdinIsTTY && !isLaunchdLikeEnv(env)) {
      return { hydrated: false, reason: "skipped: interactive terminal" };
    }
    const shell = resolveShell(env, platform);
    const run = options.run ?? defaultRunner;
    const result = run(shell, [...LOGIN_SHELL_ARGS], options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (result.error) {
      return { hydrated: false, reason: `failed: ${result.error.message}` };
    }
    if (result.status !== 0) {
      return { hydrated: false, reason: `failed: ${shell} exited with status ${result.status}` };
    }
    const loginPath = parseLoginShellPath(result.stdout);
    if (!loginPath) {
      return { hydrated: false, reason: "failed: login shell did not report PATH" };
    }
    const path = mergePathEntries(loginPath, env["PATH"]);
    env["PATH"] = path;
    return { hydrated: true, reason: `hydrated from ${shell}`, path };
  } catch (err) {
    return { hydrated: false, reason: `failed: ${describeError(err)}` };
  }
}
