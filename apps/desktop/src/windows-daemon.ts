import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDaemonDrainReady } from "@anyprojects/contracts";
import { type CommandRunner, runCommand } from "./command-runner.js";
import type { DaemonControl } from "./control-client.js";
import type { DesktopDaemonService } from "./electron-shell.js";
import {
  buildLaunchAgentEnvironment,
  buildLaunchAgentProgramArguments,
  escapePlistXml,
  type LaunchAgentConfig,
} from "./launchd.js";
import type { DaemonServiceController } from "./updater.js";
import { windowsControlPath } from "./windows-endpoints.js";
import { collectWindowsRuntimes, windowsCurrent } from "./windows-runtime.js";

const task = "AnyProjects\\Daemon";
function xml(value: string) {
  for (const char of value)
    if (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
      throw new Error("Invalid task character");
  return escapePlistXml(value);
}
export function windowsTask(user: string, host: string, args: string[], cwd: string) {
  const identity = xml(user);
  const params = args
    .map((arg) => {
      if (arg.includes('"') || arg.endsWith("\\")) throw new Error("Invalid task argument");
      return `"${arg}"`;
    })
    .join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${identity}</UserId></LogonTrigger></Triggers>
<Principals><Principal id="Author"><UserId>${identity}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings>
<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
<RestartOnFailure><Interval>PT1M</Interval><Count>5</Count></RestartOnFailure>
</Settings>
<Actions Context="Author"><Exec><Command>${xml(host)}</Command><Arguments>${xml(params)}</Arguments><WorkingDirectory>${xml(cwd)}</WorkingDirectory></Exec></Actions>
</Task>`;
}
class SchedulerTimeout extends Error {}

function daemonEnvironment(input: NodeJS.ProcessEnv) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined && key.toLowerCase() !== "nodefaultcurrentdirectoryinexepath")
      env[key] = value;
  }
  env["NoDefaultCurrentDirectoryInExePath"] = "1";
  return env;
}
async function detached(command: string, args: string[], cwd: string, env: Record<string, string>) {
  const child = spawn(command, args, {
    cwd,
    env: daemonEnvironment({ ...process.env, ...env }),
    windowsHide: true,
    detached: true,
    stdio: "ignore",
  });
  await once(child, "spawn");
  child.unref();
}

export class WindowsDaemonManager implements DesktopDaemonService, DaemonServiceController {
  private config?: LaunchAgentConfig;
  private pending: Promise<void> | undefined;
  constructor(
    private readonly control: Pick<
      DaemonControl,
      "getStatus" | "beginDrain" | "cancelDrain" | "shutdown"
    >,
    private readonly run: CommandRunner = runCommand,
    private readonly start = detached,
    private readonly timeout = 15000,
  ) {}
  private async scheduler(action: string, ...args: string[]) {
    const file = path.win32.join(
      process.env["SystemRoot"] ?? "C:\\Windows",
      "System32",
      "schtasks.exe",
    );
    const result = await this.run(file, [action, "/TN", task, ...args], { timeoutMs: 15000 });
    if (result.timedOut) throw new SchedulerTimeout("schtasks timed out");
    if (result.exitCode !== 0) throw new Error(`schtasks ${action}: ${result.stderr}`);
  }
  private async status() {
    try {
      return await this.control.getStatus();
    } catch (e) {
      if (
        e instanceof Error &&
        (/ENOENT|ECONNREFUSED/.test(e.message) ||
          (e.message === "Missing control key" &&
            this.config &&
            !windowsControlPath(this.config.dataDir)))
      )
        return null;
      throw e;
    }
  }
  async waitForExit(timeoutMs: number, pid?: number) {
    const end = Date.now() + timeoutMs;
    do {
      if (pid && pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ESRCH") return true;
          throw e;
        }
      } else if (!(await this.status())) return true;
      await delay(150);
    } while (Date.now() < end);
    return false;
  }
  private async ready() {
    const end = Date.now() + this.timeout;
    do {
      if (await this.status()) return true;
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
    this.config = config;
    const { dataDir, wsPort } = config;
    const status = await this.status();
    const current = await windowsCurrent(dataDir);
    if (current) {
      // 稼働中のデーモンの世代が不明な場合は次回の起動まで掃除しない。
      if (!status || status.buildId)
        await collectWindowsRuntimes(dataDir, current, status?.buildId);
      config = {
        ...config,
        electronExecutablePath: path.join(current.runtimeDir, "AnyProjects.exe"),
        serverEntryPath: path.join(current.runtimeDir, "resources/app/server/cli.js"),
      };
    }
    if (status) return;
    const runDir = path.join(dataDir, "run");
    await mkdir(runDir, { recursive: true });
    await mkdir(path.join(dataDir, "logs"), { recursive: true });
    const host = path.resolve(
      path.dirname(config.serverEntryPath),
      "../native-bin/anyprojects-daemon-host.exe",
    );
    const env = daemonEnvironment({
      ...buildLaunchAgentEnvironment(config),
      ANYPROJECTS_DATA_DIR: dataDir,
      ANYPROJECTS_PORT: String(wsPort),
    });
    const lines = Object.entries(env)
      .map(([k, v]) => {
        if (/[\r\n]/.test(v) || v.includes("\0")) throw new Error("Invalid daemon environment");
        return `${k}=${v}\n`;
      })
      .join("");
    const [exe, ...directArgs] = buildLaunchAgentProgramArguments(config);
    if (!exe) throw new Error("Missing executable");
    const file = path.join(runDir, "daemon.env");
    const args = ["--env-file", file, exe, config.serverEntryPath, dataDir, String(wsPort)];
    const bundled = existsSync(host);
    if (bundled) {
      const temp = await mkdtemp(path.join(runDir, ".task-"));
      try {
        const domain = process.env["USERDOMAIN"];
        const user = (domain ? `${domain}\\` : "") + userInfo().username;
        const definition = windowsTask(user, host, args, dataDir);
        const xmlFile = path.join(temp, "task.xml");
        await writeFile(xmlFile, `\ufeff${definition}`, "utf16le");
        const tmp = path.join(temp, "daemon.env");
        await writeFile(tmp, lines, { mode: 0o600 });
        await rename(tmp, file);
        let scheduled = false;
        try {
          await this.scheduler("/Create", "/XML", xmlFile, "/F");
          await this.scheduler("/Run");
          scheduled = true;
        } catch (error) {
          // 実行要求の成否が不明な場合も二重起動を防ぐ。
          if (error instanceof SchedulerTimeout) throw error;
        }
        if (scheduled) {
          if (!(await this.ready())) throw new Error("Scheduled Windows daemon startup timed out");
          return;
        }
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    }
    if (await this.status()) return;
    await this.start(bundled ? host : exe, bundled ? args : directArgs, dataDir, env);
    if (!(await this.ready())) throw new Error("Windows daemon startup timed out");
  }
  async bootout() {
    await this.pending?.catch(() => undefined);
    if (await this.status()) {
      const status = await this.control.beginDrain({ reason: "restart" });
      try {
        if (!isDaemonDrainReady(status)) throw new Error("Daemon is busy");
        await this.control.shutdown({ force: false });
      } catch (e) {
        await this.control.cancelDrain();
        throw e;
      }
      if (!(await this.waitForExit(15000, status.pid)))
        throw new Error("Daemon shutdown timed out");
    }
    // 独立ホストがクラッシュ後の再起動待ちでも旧設定で起動させない。
    if (this.config) await rm(path.join(this.config.dataDir, "run", "daemon.env"), { force: true });
    await this.scheduler("/End").catch(() => undefined);
    await this.scheduler("/Delete", "/F").catch(() => undefined);
  }
  async kickstart({ kill = true } = {}) {
    if (!this.config) throw new Error("Missing daemon configuration");
    if (kill) await this.bootout();
    await this.ensureLoaded(this.config);
  }
  restart() {
    return this.kickstart();
  }
}
