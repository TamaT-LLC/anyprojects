import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { defaultAppDataDir } from "./launchd.js";
import { LinuxDaemonManager, linuxLaunch } from "./linux-daemon.js";
import { makeStatus } from "./test-fixtures.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), "daemon "));
  dirs.push(home);
  const config = {
    dataDir: home,
    wsPort: 43125,
    stdoutPath: path.join(home, "out"),
    stderrPath: path.join(home, "err"),
    resolvedPath: "/bin",
    electronExecutablePath: "/tmp/.mount_abc/AnyProjects",
    serverEntryPath: "/tmp/.mount_abc/server/cli.js",
    extraEnv: { TOKEN: 'a "$% b' },
  };
  let up = false;
  const start = vi.fn(async () => {
    up = true;
  });
  const control = {
    getStatus: async () => {
      if (!up) throw new Error("connect ENOENT");
      return makeStatus();
    },
    beginDrain: async () => makeStatus({ phase: "draining", pid: 0, activeTurnCount: 0 }),
    cancelDrain: async () => makeStatus(),
    shutdown: vi.fn(async () => {
      up = false;
      return { accepted: true as const };
    }),
  };
  return { home, config, control, start };
}
it("プラットフォーム別の保存先を選ぶ", () => {
  expect(defaultAppDataDir("/home/u", "linux", {})).toBe("/home/u/.local/share/anyprojects");
  expect(defaultAppDataDir("/home/u", "linux", { XDG_DATA_HOME: " /data " })).toBe(
    "/data/anyprojects",
  );
  for (const value of ["", "   ", "./data", "../shared", " data "])
    expect(defaultAppDataDir("/home/u", "linux", { XDG_DATA_HOME: value })).toBe(
      "/home/u/.local/share/anyprojects",
    );
  expect(defaultAppDataDir("/u", "win32", {})).toBe("\\u\\AppData\\Local\\anyprojects");
  expect(defaultAppDataDir("/u", "win32", { LOCALAPPDATA: " /local " })).toBe(
    "\\local\\anyprojects",
  );
});
it("systemd ユニットは一時マウントを参照せず環境変数を分離する", async () => {
  const { home, config, control, start } = await fixture();
  const run = vi.fn(async (_command: string, _args: readonly string[]) => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
  }));
  const stage = vi.fn(async () => ({
    changed: true,
    active: { version: "1.0.0", buildId: "build" },
    previous: null,
  }));
  const manager = new LinuxDaemonManager(
    home,
    { ...control, getStatus: async () => makeStatus({ buildId: "running" }) },
    "/tmp/.mount_abc",
    run,
    start,
    stage,
  );
  await manager.ensureRunning(config);
  expect(stage).toHaveBeenCalledWith(home, "/tmp/.mount_abc", undefined, ["running"]);
  await manager.restart();
  await manager.bootout();
  expect(run.mock.calls.map((c) => c[1][1])).toEqual([
    "show-environment",
    "daemon-reload",
    "enable",
    "restart",
    "disable",
  ]);
  const base = path.join(home, ".config/systemd/user/anyprojects-daemon");
  const unit = await readFile(`${base}.service`, "utf8");
  expect(unit).toContain("runtime/current/AnyProjects");
  expect(unit).toContain("runtime/current/resources/app/server/cli.js");
  expect(unit).toContain('"--max-old-space-size=512"');
  expect(linuxLaunch(config, "/tmp/.mount_abc").args.slice(0, 3)).toEqual([
    path.join(home, "runtime/current/AnyProjects"),
    "--max-old-space-size=512",
    path.join(home, "runtime/current/resources/app/server/cli.js"),
  ]);
  for (const line of [
    "KillMode=mixed",
    "TimeoutStopSec=35",
    "StartLimitIntervalSec=300",
    "StartLimitBurst=10",
    "UMask=0077",
    "ConditionPathExists=",
    "RestartSec=3",
    "Restart=on-failure",
  ])
    expect(unit).toContain(line);
  expect(linuxLaunch({ ...config, dataDir: '/test "%$' }).service).toContain("%%$");
  expect(unit).not.toMatch(/TOKEN|mount_abc/);
  const envFile = await readFile(`${base}.env`, "utf8");
  expect(envFile).toContain("ELECTRON_RUN_AS_NODE");
  expect(envFile).not.toContain("NODE_OPTIONS");
  expect((await stat(`${base}.env`)).mode & 0o777).toBe(0o600);
  expect(start).not.toHaveBeenCalled();
  expect(() => linuxLaunch({ ...config, dataDir: "/x\nExecStart=/bin/sh" })).toThrow();
  expect(() => linuxLaunch({ ...config, extraEnv: { TOKEN: "a\rb" } })).toThrow();
});
it("バス不在時は二重起動を防ぎ、ドレインして再起動する", async () => {
  const { home, config, control, start } = await fixture();
  const manager = new LinuxDaemonManager(
    home,
    control,
    undefined,
    async () => {
      throw new Error("ENOENT");
    },
    start,
  );
  await Promise.all([manager.ensureLoaded(config), manager.ensureRunning(config)]);
  await manager.ensureLoaded(config);
  expect(start).toHaveBeenCalledTimes(1);
  expect(linuxLaunch(config).env["ELECTRON_RUN_AS_NODE"]).toBe("1");
  await manager.restart();
  expect(start).toHaveBeenCalledTimes(2);
  await manager.bootout();
  expect(control.shutdown).toHaveBeenCalledTimes(2);
});

it("一時的な状態取得エラーでは別のプロセスを起動しない", async () => {
  const { home, config, control, start } = await fixture();
  const manager = new LinuxDaemonManager(
    home,
    {
      ...control,
      getStatus: async () => {
        throw new Error("timed out");
      },
    },
    undefined,
    async () => {
      throw new Error("no bus");
    },
    start,
  );
  await expect(manager.ensureRunning(config)).rejects.toThrow("timed out");
  expect(start).not.toHaveBeenCalled();
});
