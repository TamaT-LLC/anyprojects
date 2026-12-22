import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { defaultAppDataDir } from "./launchd.js";
import { makeStatus } from "./test-fixtures.js";
import { loadTrayNativeImage } from "./tray-icon.js";
import { WindowsDaemonManager, windowsTask } from "./windows-daemon.js";

it("絶対パスの LOCALAPPDATA だけを採用する", () => {
  expect(defaultAppDataDir("C:\\u", "win32", { LOCALAPPDATA: " D:\\Local " })).toBe(
    "D:\\Local\\anyprojects",
  );
  for (const local of ["..\\tmp", "C:relative", " "])
    expect(defaultAppDataDir("C:\\u", "win32", { LOCALAPPDATA: local })).toBe(
      "C:\\u\\AppData\\Local\\anyprojects",
    );
});
it("カラーアイコンをテンプレート化しない", () => {
  const image = { setTemplateImage: vi.fn(), resize: vi.fn() };
  const createFromPath = vi.fn(() => image);
  expect(
    loadTrayNativeImage({ createFromPath, createEmpty: () => ({}) }, "app", "win32").image,
  ).toBe(image);
  expect(createFromPath).toHaveBeenCalledWith(path.join("app", "web", "anyprojects.png"));
  expect(image.setTemplateImage).not.toHaveBeenCalled();
  expect(image.resize).toHaveBeenCalledWith({ width: 32, height: 32, quality: "best" });
});
it("タスクはユーザー限定・無期限で XML をエスケープする", () => {
  const xml = windowsTask("A&B", "<host>", ["C:\\foo bar", "a'b"], "cwd");
  expect(xml.match(/<UserId>A&amp;B<\/UserId>/g)).toHaveLength(2);
  for (const text of [
    "&lt;host&gt;",
    "&quot;C:\\foo bar&quot;",
    "a&apos;b",
    "LeastPrivilege",
    "InteractiveToken",
    "IgnoreNew",
    "PT0S",
    "PT1M",
    "<Count>5",
    "<StopIfGoingOnBatteries>false",
    "<DisallowStartIfOnBatteries>false",
  ])
    expect(xml).toContain(text);
  for (const arg of ["\uffff", "\0", "\n", "\r", '"'])
    expect(() => windowsTask("u", "host", [arg], "cwd")).toThrow();
});
it.each(["scheduler", "blocked", "dev", "timeout", "run-blocked", "ambiguous"])(
  "起動、再接続と停止 %s",
  async (mode) => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "win task & "));
    try {
      const config = {
        dataDir,
        serverEntryPath: path.join(dataDir, "server/cli.js"),
        electronExecutablePath: path.join(dataDir, "AnyProjects.exe"),
        resolvedPath: "C:\\工具",
        wsPort: 4000,
        extraEnv: { NODEFAULTCURRENTDIRECTORYINEXEPATH: "0" },
        stdoutPath: "out",
        stderrPath: "err",
      };
      const host = path.join(dataDir, "native-bin/anyprojects-daemon-host.exe");
      await fs.mkdir(path.dirname(host));
      if (mode !== "dev") await fs.writeFile(host, "host");
      let up = false;
      const control = {
        getStatus: async () => {
          if (!up) throw new Error("Missing control key");
          return makeStatus();
        },
        beginDrain: async () => makeStatus({ phase: "draining", pid: 0 }),
        cancelDrain: async () => makeStatus(),
        shutdown: vi.fn(async () => {
          up = false;
          return { accepted: true as const };
        }),
      };
      const actions: string[] = [];
      let xml = "";
      const run = vi.fn(async (_file: string, args: readonly string[]) => {
        if (args[0] === "/End") expect(up).toBe(false);
        actions.push(args.join(" "));
        if (args[0] === "/Run" && mode === "run-blocked") throw new Error("EACCES");
        if (args[0] === "/Run" && mode === "ambiguous")
          return { exitCode: null, stdout: "", stderr: "", timedOut: true };
        if (args[0] === "/Create") xml = await fs.readFile(args[4] ?? "", "utf16le");
        if (args[0] === "/Run" && mode === "scheduler") up = true;
        return { exitCode: mode === "blocked" ? 1 : 0, stdout: "", stderr: "", timedOut: false };
      });
      const start = vi.fn(
        async (_command: string, _args: string[], _cwd: string, _env: Record<string, string>) => {
          up = true;
        },
      );
      const manager = new WindowsDaemonManager(control, run, start, 1);
      if (mode === "timeout" || mode === "ambiguous") {
        await expect(manager.ensureRunning(config)).rejects.toThrow("timed out");
        expect(start).not.toHaveBeenCalled();
        up = true;
        await manager.ensureRunning(config);
        expect(actions).toHaveLength(2);
        await manager.bootout();
        expect(control.shutdown).toHaveBeenCalledOnce();
        return;
      }
      await Promise.all([manager.ensureLoaded(config), manager.ensureRunning(config)]);
      await manager.ensureRunning(config);
      if (mode !== "dev") {
        expect(xml.startsWith("\ufeff<?xml")).toBe(true);
        expect(xml).toContain("anyprojects-daemon-host.exe");
        expect(xml).not.toContain("工具");
        expect(await fs.readFile(path.join(dataDir, "run/daemon.env"), "utf8")).toContain(
          "PATH=C:\\工具\n",
        );
        const lines = await fs.readFile(path.join(dataDir, "run/daemon.env"), "utf8");
        expect(lines).not.toContain("NODE_OPTIONS=");
        expect(lines.match(/^NoDefaultCurrentDirectoryInExePath=.*$/gim)).toEqual([
          "NoDefaultCurrentDirectoryInExePath=1",
        ]);
        expect(actions[0]).toContain("/Create /TN AnyProjects\\Daemon /XML");
        if (mode !== "blocked") expect(actions[1]).toBe("/Run /TN AnyProjects\\Daemon");
      } else expect(run).not.toHaveBeenCalled();
      if (mode === "scheduler") expect(start).not.toHaveBeenCalled();
      else {
        expect(start).toHaveBeenCalledWith(
          mode === "dev" ? config.electronExecutablePath : host,
          mode === "dev"
            ? [
                "--max-old-space-size=512",
                config.serverEntryPath,
                "--data-dir",
                dataDir,
                "--port",
                "4000",
              ]
            : expect.any(Array),
          dataDir,
          expect.objectContaining({
            NoDefaultCurrentDirectoryInExePath: "1",
            ELECTRON_RUN_AS_NODE: "1",
            ANYPROJECTS_PORT: "4000",
          }),
        );
        expect(start.mock.calls[0]?.[3]).not.toHaveProperty("NODE_OPTIONS");
      }
      control.beginDrain = async () =>
        makeStatus({ phase: "draining", pid: 0, activeTurnCount: 1 });
      await expect(manager.bootout()).rejects.toThrow("busy");
      expect(control.shutdown).not.toHaveBeenCalled();
      control.beginDrain = async () => makeStatus({ phase: "draining", pid: 0 });
      await manager.bootout();
      expect(control.shutdown).toHaveBeenCalledWith({ force: false });
      await expect(fs.stat(path.join(dataDir, "run/daemon.env"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(actions.slice(-2)).toEqual([
        "/End /TN AnyProjects\\Daemon",
        "/Delete /TN AnyProjects\\Daemon /F",
      ]);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  },
);
