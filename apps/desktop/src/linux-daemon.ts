import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDaemonDrainReady } from "@anyprojects/contracts";
import { type CommandRunner, runCommand } from "./command-runner.js";
import type { DaemonControl } from "./control-client.js";
import type { DesktopDaemonService } from "./electron-shell.js";
import {
  buildLaunchAgentEnvironment,
  buildLaunchAgentProgramArguments,
  type LaunchAgentConfig,
} from "./launchd.js";
import { currentRuntime, stageRuntime } from "./linux-runtime.js";
import type { DaemonServiceController } from "./updater.js";

const unit = "anyprojects-daemon.service";
function quote(value: string) {
  for (const char of value)
    if (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
      throw new Error("Invalid daemon environment or path");
  return JSON.stringify(value);
}

export function linuxLaunch(config: LaunchAgentConfig, image?: string) {
  const effectiveConfig: LaunchAgentConfig = image
    ? {
        ...config,
        electronExecutablePath: path.join(currentRuntime(config.dataDir), "AnyProjects"),
        serverEntryPath: path.join(currentRuntime(config.dataDir), "resources/app/server/cli.js"),
      }
    : config;
  const env = buildLaunchAgentEnvironment(effectiveConfig);
  const args = buildLaunchAgentProgramArguments(effectiveConfig);
  const executable = args[0];
  if (!executable || !path.isAbsolute(executable)) throw new Error("Invalid executable path");
  // ConditionPathExists は ExecStart と違い空白や引用符をそのまま読む。
  const condition = executable.replaceAll("%", "%%");
  const command = args.map((arg) => quote(arg).replaceAll("%", "%%")).join(" ");
  const environment = `${Object.entries(env)
    .map(([key, value]) => `${key}=${quote(value)}`)
    .join("\n")}\n`;
  // ':' で systemd の環境変数展開を無効化。秘密値はユニットに埋め込まない。
  const service = `[Unit]
Description=AnyProjects daemon
StartLimitIntervalSec=300
StartLimitBurst=10
ConditionPathExists=${condition}
[Service]
Type=simple
KillMode=mixed
TimeoutStopSec=35
UMask=0077
EnvironmentFile=%h/.config/systemd/user/anyprojects-daemon.env
ExecStart=:${command}
Restart=on-failure
RestartSec=3
[Install]
WantedBy=default.target
`;
  return { service, environment, env, args };
}

async function detached(config: LaunchAgentConfig, launch: ReturnType<typeof linuxLaunch>) {
  const [command, ...args] = launch.args;
  if (!command) throw new Error("Missing daemon executable");
  const env = { ...process.env, ...launch.env };
  for (const key of ["APPIMAGE", "APPDIR", "APPIMAGE_EXTRACT_AND_RUN", "OWD", "ARGV0"])
    delete env[key];
  const out = await open(config.stdoutPath, "a", 0o600);
  try {
    const err = await open(config.stderrPath, "a", 0o600);
    try {
      const child = spawn(command, args, {
        env,
        cwd: config.dataDir,
        detached: true,
        stdio: ["ignore", out.fd, err.fd],
      });
      await once(child, "spawn");
      child.unref();
    } finally {
      await err.close();
    }
  } finally {
    await out.close();
  }
}

export class LinuxDaemonManager implements DesktopDaemonService, DaemonServiceController {
  private config?: LaunchAgentConfig;
  private systemd?: boolean;
  private pending: Promise<void> | undefined;
  constructor(
    private readonly home: string,
    private readonly control: Pick<
      DaemonControl,
      "getStatus" | "shutdown" | "beginDrain" | "cancelDrain"
    >,
    private readonly image?: string,
    private readonly run: CommandRunner = runCommand,
    private readonly start = detached,
    private readonly stage = stageRuntime,
  ) {}
  private async ctl(...args: string[]) {
    const stopping = args[0] === "disable" || args[0] === "restart";
    const result = await this.run("systemctl", ["--user", ...args], {
      timeoutMs: stopping ? 45000 : 15000,
    });
    if (result.exitCode !== 0) throw new Error(`systemctl ${args[0]}: ${result.stderr}`);
  }
  private async daemonStatus() {
    try {
      return await this.control.getStatus();
    } catch (error) {
      if (error instanceof Error && /ENOENT|ECONNREFUSED/.test(error.message)) return null;
      throw error;
    }
  }
  async waitForExit(timeoutMs: number, pid?: number) {
    const end = Date.now() + timeoutMs;
    do {
      if (pid !== undefined && pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
          throw error;
        }
      } else if (!(await this.daemonStatus())) return true;
      await delay(150);
    } while (Date.now() < end);
    return false;
  }
  ensureRunning(config: LaunchAgentConfig) {
    return this.ensureLoaded(config);
  }
  ensureLoaded(config: LaunchAgentConfig) {
    this.pending ??= this.load(config).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async load(config: LaunchAgentConfig) {
    if (this.image) {
      // current が既に次の版でも、ドレイン前のデーモンは古い世代を使用している。
      const status = await this.daemonStatus();
      const result = await this.stage(
        config.dataDir,
        this.image,
        undefined,
        status?.buildId ? [status.buildId] : [],
      );
      if (!result.changed)
        console.info(
          `[anyprojects-desktop] Using installed runtime ${result.active.version} (${result.active.buildId})`,
        );
    }
    const launch = linuxLaunch(config, this.image);
    this.config = config;
    await mkdir(path.dirname(config.stdoutPath), { recursive: true, mode: 0o700 });
    await mkdir(path.dirname(config.stderrPath), { recursive: true, mode: 0o700 });
    this.systemd = await this.ctl("show-environment").then(
      () => true,
      () => false,
    );
    if (this.systemd) {
      const dir = path.join(this.home, ".config/systemd/user");
      await mkdir(dir, { recursive: true, mode: 0o755 });
      const temp = await mkdtemp(path.join(dir, ".anyprojects-"));
      try {
        for (const [file, contents, mode] of [
          ["anyprojects-daemon.env", launch.environment, 0o600],
          [unit, launch.service, 0o644],
        ] as const) {
          await writeFile(path.join(temp, file), contents, { mode });
          await rename(path.join(temp, file), path.join(dir, file));
        }
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
      await this.ctl("daemon-reload");
      await this.ctl("enable", "--now", unit);
    } else await this.kickstart({ kill: false });
  }
  async bootout() {
    if (this.systemd) return this.ctl("disable", "--now", unit);
    if (await this.daemonStatus()) {
      const status = await this.control.beginDrain({ reason: "restart" });
      try {
        if (!isDaemonDrainReady(status)) throw new Error("Daemon is busy");
        await this.control.shutdown({ force: false });
      } catch (error) {
        await this.control.cancelDrain();
        throw error;
      }
      if (!(await this.waitForExit(15000, status.pid)))
        throw new Error("Daemon shutdown timed out");
    }
  }
  async kickstart({ kill = true } = {}) {
    if (!this.config) throw new Error("Missing daemon configuration");
    if (this.systemd) return this.ctl(kill ? "restart" : "start", unit);
    if (kill) await this.bootout();
    if (await this.daemonStatus()) return;
    await this.start(this.config, linuxLaunch(this.config, this.image));
    const end = Date.now() + 15000;
    while (!(await this.daemonStatus())) {
      if (Date.now() >= end) throw new Error("Daemon startup timed out");
      await delay(150);
    }
  }
  restart() {
    return this.kickstart({ kill: true });
  }
}
