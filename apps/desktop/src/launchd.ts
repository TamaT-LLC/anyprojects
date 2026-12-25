import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CONTROL_SOCKET_FILE_NAME, resolveDaemonSocketPath } from "@anyprojects/contracts";
import { type CommandResult, type CommandRunner, runCommand } from "./command-runner.js";
import { DEFAULT_APP_DATA_DIR_NAME, MACOS_LAUNCHD_LABEL } from "./constants.js";
import type { UpdateLogger } from "./update-logger.js";

/**
 * macOS `launchd` LaunchAgent management for the `apps/server` daemon
 * (docs/02-backend-and-data-spec.md §1, §1.2). The daemon is the Electron binary itself running
 * with `ELECTRON_RUN_AS_NODE=1`, registered in the `gui/$UID` domain, so closing the UI never
 * stops agents and a crash is restarted by `launchd` (`KeepAlive.SuccessfulExit = false`).
 */

export const LAUNCHCTL_PATH = "/bin/launchctl";
export const PLIST_FILE_MODE = 0o644;
export const LAUNCH_AGENT_DIR_MODE = 0o755;
export const DEFAULT_DAEMON_MAX_OLD_SPACE_SIZE_MB = 512;
const DEFAULT_LAUNCHCTL_TIMEOUT_MS = 15_000;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const FIRST_PRINTABLE = 0x20;

const AMPERSAND = 0x26;
const LESS_THAN = 0x3c;
const GREATER_THAN = 0x3e;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;

export interface LaunchAgentConfig {
  readonly label?: string;
  /** Electron executable (`process.execPath` of the app bundle). */
  readonly electronExecutablePath: string;
  /** Bundled `apps/server` entry script. */
  readonly serverEntryPath: string;
  readonly dataDir: string;
  readonly wsPort: number;
  /** `PATH` captured from the login shell (see `resolveLoginShellPath`). */
  readonly resolvedPath: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Optional V8 old-space heap cap (MiB) passed as `--max-old-space-size=<N>` before `serverEntryPath` so child processes do not inherit it (default `512`; `null` or `0` disables). */
  readonly maxOldSpaceSizeMb?: number | null;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly workingDirectory?: string;
}

export interface LaunchAgentPaths {
  readonly plistPath: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly controlSocketPath: string;
}

export interface LaunchAgentPathsOptions {
  readonly label?: string;
  readonly platform?: string;
  readonly uid?: number;
  readonly fallbackRootDir?: string;
}

export function defaultAppDataDir(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (platform === "linux") {
    const dataHome = env["XDG_DATA_HOME"]?.trim();
    return path.join(
      dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(homeDir, ".local", "share"),
      DEFAULT_APP_DATA_DIR_NAME,
    );
  }
  if (platform === "win32") {
    const local = env["LOCALAPPDATA"]?.trim();
    return path.win32.join(
      local && path.win32.isAbsolute(local) ? local : path.win32.join(homeDir, "AppData", "Local"),
      DEFAULT_APP_DATA_DIR_NAME,
    );
  }
  return path.join(homeDir, "Library", "Application Support", DEFAULT_APP_DATA_DIR_NAME);
}

export function defaultLaunchAgentPaths(
  homeDir: string,
  dataDir: string,
  labelOrOptions: string | LaunchAgentPathsOptions = MACOS_LAUNCHD_LABEL,
): LaunchAgentPaths {
  const options: LaunchAgentPathsOptions =
    typeof labelOrOptions === "string" ? { label: labelOrOptions } : labelOrOptions;
  const label = options.label ?? MACOS_LAUNCHD_LABEL;
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  // Linux の直接パスは接続時の候補。長い場合の配置先はデーモンが起動後に公開する。
  const controlSocketPath =
    options.platform === "linux" || options.platform === "win32"
      ? path.join(dataDir, CONTROL_SOCKET_FILE_NAME)
      : resolveDaemonSocketPath({
          dataDir,
          fileName: CONTROL_SOCKET_FILE_NAME,
          platform: options.platform ?? "darwin",
          ...(uid !== undefined ? { uid } : {}),
          ...(options.fallbackRootDir !== undefined
            ? { fallbackRootDir: options.fallbackRootDir }
            : {}),
        }).socketPath;
  return {
    plistPath: path.join(homeDir, "Library", "LaunchAgents", `${label}.plist`),
    stdoutPath: path.join(dataDir, "logs", "server.out.log"),
    stderrPath: path.join(dataDir, "logs", "server.err.log"),
    controlSocketPath,
  };
}

export class PlistValueError extends Error {
  override readonly name = "PlistValueError";
}

/** Escapes text content for a plist `<string>`; throws on characters XML cannot carry. */
export function escapePlistXml(value: string): string {
  const len = value.length;
  let out = "";
  let lastIdx = 0;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code < FIRST_PRINTABLE) {
      if (code !== TAB && code !== LINE_FEED && code !== CARRIAGE_RETURN) {
        throw new PlistValueError(
          `plist value contains a control character: ${JSON.stringify(value)}`,
        );
      }
      continue;
    }
    if (code === 0xfffe || code === 0xffff) {
      throw new PlistValueError(
        `plist value contains a control character: ${JSON.stringify(value)}`,
      );
    }
    let replacement: string | undefined;
    switch (code) {
      case AMPERSAND:
        replacement = "&amp;";
        break;
      case LESS_THAN:
        replacement = "&lt;";
        break;
      case GREATER_THAN:
        replacement = "&gt;";
        break;
      case DOUBLE_QUOTE:
        replacement = "&quot;";
        break;
      case SINGLE_QUOTE:
        replacement = "&apos;";
        break;
      default:
        continue;
    }
    out += value.slice(lastIdx, i) + replacement;
    lastIdx = i + 1;
  }
  if (lastIdx === 0) {
    return value;
  }
  return lastIdx < len ? out + value.slice(lastIdx) : out;
}

function plistString(value: string, indent: string): string {
  return `${indent}<string>${escapePlistXml(value)}</string>`;
}

function plistKey(key: string, indent: string): string {
  return `${indent}<key>${escapePlistXml(key)}</key>`;
}

function resolveDaemonMaxOldSpaceSizeMb(
  maxOldSpaceSizeMb: number | null | undefined,
): number | null {
  if (maxOldSpaceSizeMb === undefined) {
    return DEFAULT_DAEMON_MAX_OLD_SPACE_SIZE_MB;
  }
  if (maxOldSpaceSizeMb === null || maxOldSpaceSizeMb === 0) {
    return null;
  }
  if (!Number.isInteger(maxOldSpaceSizeMb) || maxOldSpaceSizeMb < 0) {
    throw new PlistValueError(`invalid maxOldSpaceSizeMb: ${String(maxOldSpaceSizeMb)}`);
  }
  return maxOldSpaceSizeMb;
}

/** Final daemon environment: `ELECTRON_RUN_AS_NODE=1` and the login `PATH` always win. */
export function buildLaunchAgentEnvironment(config: LaunchAgentConfig): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.extraEnv ?? {})) {
    if (!ENV_KEY.test(key)) {
      throw new PlistValueError(`invalid environment variable name: ${JSON.stringify(key)}`);
    }
    env[key] = value;
  }
  env["ELECTRON_RUN_AS_NODE"] = "1";
  env["PATH"] = config.resolvedPath;
  return env;
}

export function buildLaunchAgentProgramArguments(config: LaunchAgentConfig): string[] {
  if (!Number.isInteger(config.wsPort) || config.wsPort < 0 || config.wsPort > 65_535) {
    throw new PlistValueError(`invalid wsPort: ${config.wsPort}`);
  }
  const maxOldSpaceSizeMb = resolveDaemonMaxOldSpaceSizeMb(config.maxOldSpaceSizeMb);
  return [
    config.electronExecutablePath,
    ...(maxOldSpaceSizeMb !== null ? [`--max-old-space-size=${maxOldSpaceSizeMb}`] : []),
    config.serverEntryPath,
    "--data-dir",
    config.dataDir,
    "--port",
    String(config.wsPort),
  ];
}

/** Renders the LaunchAgent property list XML. Deterministic (env keys sorted). */
export function buildLaunchAgentPlist(config: LaunchAgentConfig): string {
  const label = config.label ?? MACOS_LAUNCHD_LABEL;
  const env = buildLaunchAgentEnvironment(config);
  const envLines = Object.keys(env)
    .sort()
    .flatMap((key) => [plistKey(key, "\t\t"), plistString(env[key] ?? "", "\t\t")]);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    plistKey("Label", "\t"),
    plistString(label, "\t"),
    plistKey("ProgramArguments", "\t"),
    "\t<array>",
    ...buildLaunchAgentProgramArguments(config).map((arg) => plistString(arg, "\t\t")),
    "\t</array>",
    plistKey("EnvironmentVariables", "\t"),
    "\t<dict>",
    ...envLines,
    "\t</dict>",
    plistKey("KeepAlive", "\t"),
    "\t<dict>",
    plistKey("SuccessfulExit", "\t\t"),
    "\t\t<false/>",
    "\t</dict>",
    plistKey("RunAtLoad", "\t"),
    "\t<true/>",
    plistKey("ProcessType", "\t"),
    plistString("Interactive", "\t"),
    ...(config.workingDirectory
      ? [plistKey("WorkingDirectory", "\t"), plistString(config.workingDirectory, "\t")]
      : []),
    plistKey("StandardOutPath", "\t"),
    plistString(config.stdoutPath, "\t"),
    plistKey("StandardErrorPath", "\t"),
    plistString(config.stderrPath, "\t"),
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}

/** Filesystem surface used by the manager (injectable for tests). */
export interface LaunchdFileSystem {
  mkdir(dir: string, mode: number): Promise<void>;
  writeFile(file: string, contents: string, mode: number): Promise<void>;
  chmod(file: string, mode: number): Promise<void>;
  readFile(file: string): Promise<string | null>;
  remove(file: string): Promise<void>;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export const nodeLaunchdFileSystem: LaunchdFileSystem = {
  async mkdir(dir, mode) {
    await mkdir(dir, { recursive: true, mode });
  },
  async writeFile(file, contents, mode) {
    await writeFile(file, contents, { encoding: "utf8", mode });
    // `mode` only applies on creation; enforce it for pre-existing files too.
    await chmod(file, mode);
  },
  async chmod(file, mode) {
    await chmod(file, mode);
  },
  async readFile(file) {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if (isMissingFileError(error)) {
        return null;
      }
      throw error;
    }
  },
  async remove(file) {
    await rm(file, { force: true });
  },
};

export class LaunchctlError extends Error {
  override readonly name = "LaunchctlError";
  constructor(
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(`launchctl ${args.join(" ")} failed (exit ${exitCode ?? "timeout"}): ${stderr.trim()}`);
  }
}

export interface LaunchdServiceInfo {
  readonly loaded: boolean;
  readonly program?: string;
  readonly running: boolean;
  readonly pid: number | null;
  readonly state: string | null;
  readonly lastExitCode: number | null;
}

/** Parses the subset of `launchctl print gui/<uid>/<label>` output we care about. */
export function parseLaunchctlPrint(output: string): Omit<LaunchdServiceInfo, "loaded"> {
  const program = /^[ \t]*program = (.+)$/m.exec(output)?.[1]?.trim();
  const pidMatch = /^\s*pid = (\d+)\s*$/m.exec(output);
  const stateMatch = /^\s*state = (\S+)\s*$/m.exec(output);
  const exitMatch = /^\s*last exit code = (-?\d+)/m.exec(output);
  const pid = pidMatch?.[1] ? Number.parseInt(pidMatch[1], 10) : null;
  const state = stateMatch?.[1] ?? null;
  return {
    ...(program ? { program } : {}),
    pid,
    state,
    running: state === "running" || (state === null && pid !== null),
    lastExitCode: exitMatch?.[1] ? Number.parseInt(exitMatch[1], 10) : null,
  };
}

const NOT_LOADED_PATTERN = /could not find service|no such process|not loaded/i;
const ALREADY_LOADED_PATTERN = /already (loaded|bootstrapped)|service is already/i;

export interface LaunchdAgentManagerOptions {
  readonly uid: number;
  readonly plistPath: string;
  readonly label?: string;
  readonly runner?: CommandRunner;
  readonly fs?: LaunchdFileSystem;
  readonly launchctlPath?: string;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly updateLogger?: UpdateLogger;
}

export class LaunchdAgentManager {
  readonly label: string;
  readonly plistPath: string;
  readonly uid: number;
  private readonly runner: CommandRunner;
  private readonly fs: LaunchdFileSystem;
  private readonly launchctlPath: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly updateLogger: UpdateLogger | undefined;

  constructor(options: LaunchdAgentManagerOptions) {
    if (!Number.isInteger(options.uid) || options.uid < 0) {
      throw new RangeError(`invalid uid: ${options.uid}`);
    }
    this.uid = options.uid;
    this.plistPath = options.plistPath;
    this.label = options.label ?? MACOS_LAUNCHD_LABEL;
    this.runner = options.runner ?? runCommand;
    this.fs = options.fs ?? nodeLaunchdFileSystem;
    this.launchctlPath = options.launchctlPath ?? LAUNCHCTL_PATH;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LAUNCHCTL_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? delay;
    this.updateLogger = options.updateLogger;
  }

  get domainTarget(): string {
    return `gui/${this.uid}`;
  }

  get serviceTarget(): string {
    return `${this.domainTarget}/${this.label}`;
  }

  private async launchctl(args: readonly string[], timeoutMs = this.timeoutMs) {
    const verb = args[0];
    try {
      const result = await this.runner(this.launchctlPath, args, { timeoutMs });
      this.updateLogger?.("launchctl", { verb, exitCode: result.exitCode, stderr: result.stderr });
      return result;
    } catch (error) {
      this.updateLogger?.("launchctl", { verb, error });
      throw error;
    }
  }

  private async writePlistContents(
    config: LaunchAgentConfig,
    contents: string,
  ): Promise<{ readonly changed: boolean }> {
    const dirs = new Set([
      path.dirname(this.plistPath),
      path.dirname(config.stdoutPath),
      path.dirname(config.stderrPath),
    ]);
    await Promise.all([...dirs].map((dir) => this.fs.mkdir(dir, LAUNCH_AGENT_DIR_MODE)));
    const previous = await this.fs.readFile(this.plistPath);
    if (previous === contents) {
      try {
        await this.fs.chmod(this.plistPath, PLIST_FILE_MODE);
        return { changed: false };
      } catch (error) {
        if (!isMissingFileError(error)) {
          throw error;
        }
      }
    }
    await this.fs.writeFile(this.plistPath, contents, PLIST_FILE_MODE);
    return { changed: true };
  }

  /** Writes the plist (`0644`) and creates its directory and log directories (`0755`). */
  async writePlist(config: LaunchAgentConfig): Promise<{ readonly changed: boolean }> {
    const contents = buildLaunchAgentPlist({ ...config, label: this.label });
    return this.writePlistContents(config, contents);
  }

  async print(): Promise<LaunchdServiceInfo> {
    const result = await this.launchctl(["print", this.serviceTarget]).catch(() => null);
    if (result?.exitCode !== 0) {
      return { loaded: false, running: false, pid: null, state: null, lastExitCode: null };
    }
    return { loaded: true, ...parseLaunchctlPrint(result.stdout) };
  }

  async bootstrap(): Promise<void> {
    const args = ["bootstrap", this.domainTarget, this.plistPath];
    const result = await this.launchctl(args);
    if (result.exitCode === 0) {
      return;
    }
    // `bootstrap` of an already-loaded service fails (often with a vague "Input/output error").
    if (ALREADY_LOADED_PATTERN.test(result.stderr) || (await this.print()).loaded) {
      return;
    }
    throw new LaunchctlError(args, result.exitCode, result.stderr);
  }

  /** Unloads the service (launchd sends `SIGTERM`). Missing services are not an error. */
  async bootout(): Promise<void> {
    const args = ["bootout", this.serviceTarget];
    const result = await this.launchctl(args);
    if (result.exitCode === 0 || NOT_LOADED_PATTERN.test(result.stderr)) {
      return;
    }
    if (!(await this.print()).loaded) {
      return;
    }
    throw new LaunchctlError(args, result.exitCode, result.stderr);
  }

  // 通常起動と違い、旧定義が残っていることを成功とみなしてはならない。
  private async reload(): Promise<void> {
    // bootout が非ゼロでも登録解除が進んでいることがあるため、期限までは print で確認する。
    const bootout = await this.launchctl(["bootout", this.serviceTarget]);
    await this.waitForReloadStep(["print", this.serviceTarget], bootout);
    await this.waitForReloadStep(["bootstrap", this.domainTarget, this.plistPath]);
  }

  private async waitForReloadStep(
    args: readonly ["print" | "bootstrap", ...string[]],
    bootout?: CommandResult,
  ) {
    const deadline = this.now() + this.timeoutMs;
    for (;;) {
      const result = await this.launchctl(args, Math.max(1, deadline - this.now()));
      const { exitCode, stderr } = result;
      if (
        args[0] === "print"
          ? exitCode !== null && exitCode !== 0 && NOT_LOADED_PATTERN.test(stderr)
          : exitCode === 0
      )
        return;
      const remaining = deadline - this.now();
      if (remaining > 0) await this.sleep(Math.min(100, remaining));
      if (this.now() >= deadline) {
        const action = args[0] === "print" ? "unload" : "bootstrap";
        const timeout = `Timed out waiting for service to ${action}.`;
        if (bootout && bootout.exitCode !== 0 && !NOT_LOADED_PATTERN.test(bootout.stderr)) {
          throw new LaunchctlError(
            ["bootout", this.serviceTarget],
            bootout.exitCode,
            `${timeout} ${bootout.stderr}`.trim(),
          );
        }
        throw new LaunchctlError(args, exitCode, `${timeout} ${stderr}`.trim());
      }
    }
  }

  /** `kickstart -k`: (re)starts the loaded service, killing a running instance first. */
  async kickstart(options: { readonly kill?: boolean } = {}): Promise<void> {
    const args = ["kickstart", ...(options.kill === false ? [] : ["-k"]), this.serviceTarget];
    const result = await this.launchctl(args);
    if (result.exitCode !== 0) {
      throw new LaunchctlError(args, result.exitCode, result.stderr);
    }
  }

  /**
   * Idempotent startup path: writes the plist, bootstraps when unloaded, reloads when the plist
   * changed while the daemon is stopped, and starts a loaded-but-stopped service. A running
   * daemon is never restarted here (that would interrupt turns; use the drain updater instead).
   */
  async ensureRunning(config: LaunchAgentConfig): Promise<LaunchdServiceInfo> {
    const contents = buildLaunchAgentPlist({ ...config, label: this.label });
    const [{ changed }, info] = await Promise.all([
      this.writePlistContents(config, contents),
      this.print(),
    ]);
    if (info.loaded && info.running) {
      return info;
    }
    if (!info.loaded) {
      await this.bootstrap();
    } else if (changed || (info.program && info.program !== config.electronExecutablePath)) {
      await this.reload();
    } else {
      await this.kickstart({ kill: false });
    }
    return this.print();
  }

  /**
   * Rewrites the plist and reloads the service from it. Only call this once the daemon has
   * drained and exited (updater) or was never running: `bootout` terminates a live daemon.
   */
  async reinstall(config: LaunchAgentConfig): Promise<LaunchdServiceInfo> {
    await this.writePlist(config);
    await this.reload();
    const info = await this.print();
    if (info.loaded && !info.running) {
      await this.kickstart({ kill: false });
      return this.print();
    }
    return info;
  }

  /** Unloads the service and deletes the plist so it no longer starts at login. */
  async uninstall(): Promise<void> {
    await this.bootout();
    await this.fs.remove(this.plistPath);
  }
}
