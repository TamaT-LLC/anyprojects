import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTROL_SOCKET_FILE_NAME,
  MAX_UNIX_SOCKET_PATH_BYTES_DARWIN,
  resolveDaemonSocketPath,
  utf8ByteLength,
} from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "./command-runner.js";
import { MACOS_LAUNCHD_LABEL } from "./constants.js";
import {
  buildLaunchAgentEnvironment,
  buildLaunchAgentPlist,
  buildLaunchAgentProgramArguments,
  DEFAULT_DAEMON_MAX_OLD_SPACE_SIZE_MB,
  defaultAppDataDir,
  defaultLaunchAgentPaths,
  escapePlistXml,
  type LaunchAgentConfig,
  LaunchctlError,
  LaunchdAgentManager,
  type LaunchdFileSystem,
  PlistValueError,
  parseLaunchctlPrint,
} from "./launchd.js";

const baseConfig: LaunchAgentConfig = {
  electronExecutablePath: "/Applications/AnyProjects.app/Contents/MacOS/AnyProjects",
  serverEntryPath: "/Applications/AnyProjects.app/Contents/Resources/app/server/cli.js",
  dataDir: "/Users/me/Library/Application Support/anyprojects",
  wsPort: 43120,
  resolvedPath: "/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin",
  stdoutPath: "/Users/me/Library/Application Support/anyprojects/logs/server.out.log",
  stderrPath: "/Users/me/Library/Application Support/anyprojects/logs/server.err.log",
};

function ok(stdout = ""): CommandResult {
  return { exitCode: 0, stdout, stderr: "", timedOut: false };
}

function fail(exitCode: number, stderr: string): CommandResult {
  return { exitCode, stdout: "", stderr, timedOut: false };
}

const RUNNING_PRINT = `${MACOS_LAUNCHD_LABEL} = {\n\tactive count = 1\n\tstate = running\n\tpid = 4242\n\tlast exit code = 0\n}`;
const STOPPED_PRINT = `${MACOS_LAUNCHD_LABEL} = {\n\tstate = not running\n\tlast exit code = 0\n}`;

interface Harness {
  readonly manager: LaunchdAgentManager;
  readonly calls: string[][];
  readonly files: Map<string, { contents: string; mode: number }>;
  readonly dirs: Map<string, number>;
}

function createHarness(respond: (args: readonly string[]) => CommandResult): Harness {
  const calls: string[][] = [];
  const files = new Map<string, { contents: string; mode: number }>();
  const dirs = new Map<string, number>();
  const runner: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    return respond(args);
  };
  const fs: LaunchdFileSystem = {
    mkdir: async (dir, mode) => {
      dirs.set(dir, mode);
    },
    writeFile: async (file, contents, mode) => {
      files.set(file, { contents, mode });
    },
    chmod: async (file, mode) => {
      const existing = files.get(file);
      if (existing) {
        files.set(file, { contents: existing.contents, mode });
      }
    },
    readFile: async (file) => files.get(file)?.contents ?? null,
    remove: async (file) => {
      files.delete(file);
    },
  };
  let time = 0;
  const manager = new LaunchdAgentManager({
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    timeoutMs: 500,
    uid: 501,
    plistPath: "/Users/me/Library/LaunchAgents/com.tamat.anyprojects.server.plist",
    runner,
    fs,
  });
  return { manager, calls, files, dirs };
}

describe("buildLaunchAgentPlist", () => {
  it("renders label, program arguments, KeepAlive and ELECTRON_RUN_AS_NODE", () => {
    const xml = buildLaunchAgentPlist(baseConfig);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain(`<key>Label</key>\n\t<string>${MACOS_LAUNCHD_LABEL}</string>`);
    expect(xml).toContain(
      [
        "\t<array>",
        `\t\t<string>${baseConfig.electronExecutablePath}</string>`,
        `\t\t<string>--max-old-space-size=${DEFAULT_DAEMON_MAX_OLD_SPACE_SIZE_MB}</string>`,
        `\t\t<string>${baseConfig.serverEntryPath}</string>`,
        "\t\t<string>--data-dir</string>",
        `\t\t<string>${baseConfig.dataDir}</string>`,
        "\t\t<string>--port</string>",
        "\t\t<string>43120</string>",
        "\t</array>",
      ].join("\n"),
    );
    expect(xml).toContain("<key>ELECTRON_RUN_AS_NODE</key>\n\t\t<string>1</string>");
    expect(xml).not.toContain("<key>NODE_OPTIONS</key>");
    expect(xml).toContain(`<key>PATH</key>\n\t\t<string>${baseConfig.resolvedPath}</string>`);
    expect(xml).toContain(
      "<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>",
    );
    expect(xml).toContain("<key>RunAtLoad</key>\n\t<true/>");
    expect(xml).toContain("<key>ProcessType</key>\n\t<string>Interactive</string>");
    expect(xml).toContain(
      `<key>StandardOutPath</key>\n\t<string>${baseConfig.stdoutPath}</string>`,
    );
    expect(xml).toContain(
      `<key>StandardErrorPath</key>\n\t<string>${baseConfig.stderrPath}</string>`,
    );
  });

  it("escapes XML special characters in every value", () => {
    const xml = buildLaunchAgentPlist({
      ...baseConfig,
      dataDir: "/tmp/a&b <c> \"d\" 'e'",
      extraEnv: { ANYPROJECTS_NOTE: "x<y&z" },
    });
    expect(xml).toContain("<string>/tmp/a&amp;b &lt;c&gt; &quot;d&quot; &apos;e&apos;</string>");
    expect(xml).toContain("<string>x&lt;y&amp;z</string>");
    expect(xml).not.toContain("a&b");
  });

  it("never lets extraEnv override ELECTRON_RUN_AS_NODE or PATH", () => {
    const xml = buildLaunchAgentPlist({
      ...baseConfig,
      extraEnv: { ELECTRON_RUN_AS_NODE: "0", PATH: "/evil", ANYPROJECTS_PORT: "1" },
    });
    expect(xml).toContain("<key>ELECTRON_RUN_AS_NODE</key>\n\t\t<string>1</string>");
    expect(xml).not.toContain("/evil");
    expect(xml).toContain("<key>ANYPROJECTS_PORT</key>");
  });

  it("passes --max-old-space-size as a CLI arg before serverEntryPath without setting NODE_OPTIONS in env", () => {
    expect(buildLaunchAgentEnvironment(baseConfig)).not.toHaveProperty("NODE_OPTIONS");
    expect(
      buildLaunchAgentEnvironment({
        ...baseConfig,
        extraEnv: { NODE_OPTIONS: "--enable-source-maps" },
      })["NODE_OPTIONS"],
    ).toBe("--enable-source-maps");

    expect(buildLaunchAgentProgramArguments(baseConfig)).toEqual([
      baseConfig.electronExecutablePath,
      `--max-old-space-size=${DEFAULT_DAEMON_MAX_OLD_SPACE_SIZE_MB}`,
      baseConfig.serverEntryPath,
      "--data-dir",
      baseConfig.dataDir,
      "--port",
      "43120",
    ]);
    expect(
      buildLaunchAgentProgramArguments({
        ...baseConfig,
        maxOldSpaceSizeMb: 768,
      }),
    ).toEqual([
      baseConfig.electronExecutablePath,
      "--max-old-space-size=768",
      baseConfig.serverEntryPath,
      "--data-dir",
      baseConfig.dataDir,
      "--port",
      "43120",
    ]);
    for (const disabled of [null, 0] as const) {
      expect(
        buildLaunchAgentProgramArguments({
          ...baseConfig,
          maxOldSpaceSizeMb: disabled,
        }),
      ).toEqual([
        baseConfig.electronExecutablePath,
        baseConfig.serverEntryPath,
        "--data-dir",
        baseConfig.dataDir,
        "--port",
        "43120",
      ]);
    }
    expect(() =>
      buildLaunchAgentProgramArguments({ ...baseConfig, maxOldSpaceSizeMb: -1 }),
    ).toThrow(PlistValueError);
    expect(() =>
      buildLaunchAgentProgramArguments({ ...baseConfig, maxOldSpaceSizeMb: 128.5 }),
    ).toThrow(PlistValueError);
  });

  it("rejects invalid env names, control characters and ports", () => {
    expect(() => buildLaunchAgentPlist({ ...baseConfig, extraEnv: { "BAD KEY": "1" } })).toThrow(
      PlistValueError,
    );
    expect(() => escapePlistXml("a\u0001b")).toThrow(PlistValueError);
    expect(escapePlistXml("tab\tnewline\n")).toBe("tab\tnewline\n");
    expect(() => buildLaunchAgentPlist({ ...baseConfig, wsPort: 70000 })).toThrow(PlistValueError);
  });

  it("derives default macOS paths", () => {
    const dataDir = defaultAppDataDir("/Users/me", "darwin");
    expect(dataDir).toBe("/Users/me/Library/Application Support/anyprojects");
    const paths = defaultLaunchAgentPaths("/Users/me", dataDir);
    expect(paths.plistPath).toBe(
      "/Users/me/Library/LaunchAgents/com.tamat.anyprojects.server.plist",
    );
    expect(paths.controlSocketPath).toBe(`${dataDir}/control.sock`);
  });

  it("falls back to a deterministic <=103B socket path for long corporate home directories", () => {
    const longHome = "/Volumes/CorporateData/ManagedAccounts/Engineering/qa-user";
    const dataDir = defaultAppDataDir(longHome, "darwin");
    expect(utf8ByteLength(`${dataDir}/${CONTROL_SOCKET_FILE_NAME}`)).toBeGreaterThan(
      MAX_UNIX_SOCKET_PATH_BYTES_DARWIN,
    );

    const paths = defaultLaunchAgentPaths(longHome, dataDir, {
      platform: "darwin",
      uid: 501,
    });
    const expected = resolveDaemonSocketPath({
      dataDir,
      fileName: CONTROL_SOCKET_FILE_NAME,
      platform: "darwin",
      uid: 501,
    });
    expect(paths.controlSocketPath).toBe(expected.socketPath);
    expect(utf8ByteLength(paths.controlSocketPath)).toBeLessThanOrEqual(
      MAX_UNIX_SOCKET_PATH_BYTES_DARWIN,
    );
    expect(paths.controlSocketPath.startsWith("/tmp/ap-501-")).toBe(true);
    expect(paths.controlSocketPath.endsWith(`/${CONTROL_SOCKET_FILE_NAME}`)).toBe(true);
    // Deterministic across repeated calls
    expect(defaultLaunchAgentPaths(longHome, dataDir, { platform: "darwin", uid: 501 })).toEqual(
      paths,
    );

    // Rejects fallbackRootDir overrides that still exceed sun_path
    expect(() =>
      defaultLaunchAgentPaths(longHome, dataDir, {
        platform: "darwin",
        uid: 501,
        fallbackRootDir: `/${"x".repeat(90)}`,
      }),
    ).toThrow(/exceeds 103 UTF-8 bytes/);
  });
});

describe("parseLaunchctlPrint", () => {
  it("停止処理中の pid と空白を含む program を区別する", () => {
    expect(
      parseLaunchctlPrint("state = exiting\npid = 24\n\tprogram = /test folder/App\n"),
    ).toMatchObject({ running: false, pid: 24, program: "/test folder/App" });
  });
  it("extracts pid, state and last exit code", () => {
    expect(parseLaunchctlPrint(RUNNING_PRINT)).toEqual({
      pid: 4242,
      state: "running",
      running: true,
      lastExitCode: 0,
    });
    expect(parseLaunchctlPrint(STOPPED_PRINT)).toMatchObject({ pid: null, running: false });
  });
});

describe("LaunchdAgentManager", () => {
  it("issues launchctl commands against gui/<uid>", async () => {
    const h = createHarness(() => ok());
    await h.manager.bootstrap();
    await h.manager.kickstart();
    await h.manager.bootout();
    expect(h.calls).toEqual([
      [
        "/bin/launchctl",
        "bootstrap",
        "gui/501",
        "/Users/me/Library/LaunchAgents/com.tamat.anyprojects.server.plist",
      ],
      ["/bin/launchctl", "kickstart", "-k", `gui/501/${MACOS_LAUNCHD_LABEL}`],
      ["/bin/launchctl", "bootout", `gui/501/${MACOS_LAUNCHD_LABEL}`],
    ]);
  });

  it("writes the plist 0644 and creates directories 0755, skipping redundant writes while still enforcing 0644 mode when unchanged", async () => {
    let writeCount = 0;
    let chmodCount = 0;
    const h = createHarness(() => ok());
    const files = h.files;
    const countingManager = new LaunchdAgentManager({
      uid: 501,
      plistPath: h.manager.plistPath,
      runner: async () => ok(),
      fs: {
        mkdir: async (dir, mode) => {
          h.dirs.set(dir, mode);
        },
        writeFile: async (file, contents, mode) => {
          writeCount += 1;
          files.set(file, { contents, mode });
        },
        chmod: async (file, mode) => {
          chmodCount += 1;
          const existing = files.get(file);
          if (existing) {
            files.set(file, { contents: existing.contents, mode });
          }
        },
        readFile: async (file) => files.get(file)?.contents ?? null,
        remove: async (file) => {
          files.delete(file);
        },
      },
    });
    const first = await countingManager.writePlist(baseConfig);
    expect(first.changed).toBe(true);
    expect(writeCount).toBe(1);
    const plist = files.get(countingManager.plistPath);
    expect(plist?.mode).toBe(0o644);
    expect(plist?.contents).toContain("ELECTRON_RUN_AS_NODE");
    expect(h.dirs.get("/Users/me/Library/LaunchAgents")).toBe(0o755);
    expect(h.dirs.get("/Users/me/Library/Application Support/anyprojects/logs")).toBe(0o755);

    // Drift mode to 0664 with identical content: must repair mode to 0644 without rewriting content.
    if (plist) {
      files.set(countingManager.plistPath, { contents: plist.contents, mode: 0o664 });
    }
    expect((await countingManager.writePlist(baseConfig)).changed).toBe(false);
    expect(writeCount).toBe(1);
    expect(chmodCount).toBe(1);
    expect(files.get(countingManager.plistPath)?.mode).toBe(0o644);
  });

  it("enforces 0644 mode on disk when an existing plist already has matching contents", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ap-launchd-mode-"));
    try {
      const plistPath = path.join(tmpDir, "com.tamat.anyprojects.server.plist");
      const config: LaunchAgentConfig = {
        ...baseConfig,
        stdoutPath: path.join(tmpDir, "logs", "server.out.log"),
        stderrPath: path.join(tmpDir, "logs", "server.err.log"),
      };
      writeFileSync(plistPath, buildLaunchAgentPlist(config), { encoding: "utf8", mode: 0o664 });
      chmodSync(plistPath, 0o664);
      expect(statSync(plistPath).mode & 0o777).toBe(0o664);

      const manager = new LaunchdAgentManager({
        uid: 501,
        plistPath,
        runner: async () => ok(),
      });
      const res = await manager.writePlist(config);
      expect(res.changed).toBe(false);
      expect(statSync(plistPath).mode & 0o777).toBe(0o644);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("ensureRunning bootstraps an unloaded service", async () => {
    let loaded = false;
    const h = createHarness((args) => {
      if (args[0] === "print") {
        return loaded ? ok(RUNNING_PRINT) : fail(113, "Could not find service");
      }
      if (args[0] === "bootstrap") {
        loaded = true;
      }
      return ok();
    });
    const info = await h.manager.ensureRunning(baseConfig);
    expect(info).toMatchObject({ loaded: true, running: true, pid: 4242 });
    expect(h.calls.map((call) => call[1])).toEqual(["print", "bootstrap", "print"]);
  });

  it("ensureRunning never restarts a running daemon and skips redundant print", async () => {
    const h = createHarness((args) => (args[0] === "print" ? ok(RUNNING_PRINT) : ok()));
    await h.manager.ensureRunning(baseConfig);
    expect(h.calls.map((call) => call[1])).toEqual(["print"]);
  });

  it("ensureRunning kickstarts a loaded but stopped service with an unchanged plist", async () => {
    let running = false;
    const h = createHarness((args) => {
      if (args[0] === "print") {
        return ok(running ? RUNNING_PRINT : STOPPED_PRINT);
      }
      if (args[0] === "kickstart") {
        running = true;
      }
      return ok();
    });
    await h.manager.writePlist(baseConfig);
    await h.manager.ensureRunning(baseConfig);
    expect(h.calls.map((call) => call.slice(1).join(" "))).toEqual([
      `print gui/501/${MACOS_LAUNCHD_LABEL}`,
      `kickstart gui/501/${MACOS_LAUNCHD_LABEL}`,
      `print gui/501/${MACOS_LAUNCHD_LABEL}`,
    ]);
  });

  it("treats already-loaded bootstrap and missing-service bootout as success", async () => {
    const h = createHarness((args) => {
      if (args[0] === "bootstrap") {
        return fail(5, "Bootstrap failed: 5: Input/output error");
      }
      if (args[0] === "bootout") {
        return fail(3, "Boot-out failed: 3: No such process");
      }
      return ok(RUNNING_PRINT);
    });
    await expect(h.manager.bootstrap()).resolves.toBeUndefined();
    await expect(h.manager.bootout()).resolves.toBeUndefined();
  });

  it("surfaces real launchctl failures", async () => {
    const h = createHarness((args) =>
      args[0] === "print" ? fail(113, "Could not find service") : fail(1, "permission denied"),
    );
    await expect(h.manager.bootstrap()).rejects.toBeInstanceOf(LaunchctlError);
    await expect(h.manager.kickstart()).rejects.toThrow(/permission denied/);
  });

  it("reinstall rewrites the plist and reloads it; uninstall removes it", async () => {
    let loaded = true;
    const h = createHarness((args) => {
      if (args[0] === "bootout") {
        loaded = false;
      }
      if (args[0] === "bootstrap") {
        loaded = true;
      }
      if (args[0] === "print") {
        return loaded ? ok(RUNNING_PRINT) : fail(113, "Could not find service");
      }
      return ok();
    });
    await h.manager.reinstall({ ...baseConfig, wsPort: 43121 });
    expect(h.files.get(h.manager.plistPath)?.contents).toContain("<string>43121</string>");
    expect(h.calls.map((call) => call[1])).toEqual(["bootout", "print", "bootstrap", "print"]);
    await h.manager.uninstall();
    expect(h.files.has(h.manager.plistPath)).toBe(false);
  });

  it("print の起動失敗は通常照会では未登録を返す", async () => {
    const h = createHarness(() => {
      throw new Error("spawn failure");
    });
    await expect(h.manager.print()).resolves.toMatchObject({ loaded: false, running: false });
  });

  it.each(["reinstall", "ensureRunning"] as const)(
    "%s は bootout が非ゼロでも未登録を確認してから再登録する",
    async (method) => {
      const prints = [
        ok(STOPPED_PRINT),
        fail(113, 'Bad request.\nCould not find service "test" in domain for user gui: 501'),
        ok(RUNNING_PRINT),
      ];
      if (method === "ensureRunning") prints.unshift(ok(STOPPED_PRINT));
      const h = createHarness(([verb]) => {
        if (verb === "bootout") return fail(5, "Boot-out failed: 5: Input/output error");
        if (verb === "print") return prints.shift() ?? ok(RUNNING_PRINT);
        return ok();
      });
      expect((await h.manager[method](baseConfig)).running).toBe(true);
      expect(h.calls.map((c) => c[1])).toEqual([
        ...(method === "ensureRunning" ? ["print"] : []),
        "bootout",
        "print",
        "print",
        "bootstrap",
        "print",
      ]);
    },
  );

  it("未登録にならないまま期限を過ぎたら bootout の終了コードと原因を残す", async () => {
    const h = createHarness(([verb]) =>
      verb === "bootout" ? fail(36, "Operation now in progress") : ok(STOPPED_PRINT),
    );
    await expect(h.manager.reinstall(baseConfig)).rejects.toMatchObject({
      name: "LaunchctlError",
      args: ["bootout", h.manager.serviceTarget],
      exitCode: 36,
      stderr: expect.stringContaining("Operation now in progress"),
      message: expect.stringContaining("Timed out waiting for service to unload"),
    });
    expect(h.calls.map((c) => c[1])).toEqual([
      "bootout",
      "print",
      "print",
      "print",
      "print",
      "print",
    ]);
  });

  it("単独の bootout はエラー後も登録済みなら直ちに失敗する", async () => {
    const h = createHarness(([verb]) =>
      verb === "bootout" ? fail(5, "Input/output error") : ok(STOPPED_PRINT),
    );
    await expect(h.manager.bootout()).rejects.toBeInstanceOf(LaunchctlError);
    expect(h.calls.map((c) => c[1])).toEqual(["bootout", "print"]);
  });

  it("未登録が確認できるまで待ち、bootstrap の重複や一時エラーを再試行する", async () => {
    const prints = [
      ok(STOPPED_PRINT),
      fail(1, "permission denied"),
      fail(113, "Could not find service"),
      ok(RUNNING_PRINT),
    ];
    const attempts = [fail(5, "already loaded"), fail(5, "Input/output error"), ok()];
    const h = createHarness(([verb]) => {
      if (verb === "print") return prints.shift() ?? ok(RUNNING_PRINT);
      if (verb === "bootstrap") return attempts.shift() ?? ok();
      return ok();
    });
    expect((await h.manager.reinstall(baseConfig)).running).toBe(true);
    expect(h.calls.map((c) => c[1])).toEqual([
      "bootout",
      "print",
      "print",
      "print",
      "bootstrap",
      "bootstrap",
      "bootstrap",
      "print",
    ]);
  });

  it.each(["print", "bootstrap"])("%s の期限切れは再読込成功にしない", async (step) => {
    const h = createHarness(([verb]) => {
      if (verb === "print")
        return step === "print"
          ? fail(1, "permission denied")
          : fail(113, "Could not find service");
      return verb === "bootstrap" ? fail(5, "already loaded") : ok();
    });
    await expect(h.manager.reinstall(baseConfig)).rejects.toBeInstanceOf(LaunchctlError);
    expect(h.calls.filter((c) => c[1] === step)).toHaveLength(5);
    if (step === "print") expect(h.calls.some((c) => c[1] === "bootstrap")).toBe(false);
  });

  it.each([false, true])(
    "plist が同じで旧 program が残る場合、停止中だけ再読込する (running=%s)",
    async (running) => {
      let prints = 0;
      const h = createHarness(([verb]) => {
        if (verb !== "print") return ok();
        if (++prints === 1)
          return ok(
            `${running ? RUNNING_PRINT : STOPPED_PRINT}\nprogram = /tmp/AppTranslocation/old/d/AnyProjects.app/Contents/MacOS/AnyProjects`,
          );
        return prints === 2 ? fail(113, "Could not find service") : ok(RUNNING_PRINT);
      });
      await h.manager.writePlist(baseConfig);
      await h.manager.ensureRunning(baseConfig);
      expect(h.calls.map((c) => c[1])).toEqual(
        running ? ["print"] : ["print", "bootout", "print", "bootstrap", "print"],
      );
    },
  );

  it("rejects invalid uids", () => {
    expect(() => new LaunchdAgentManager({ uid: -1, plistPath: "/x.plist" })).toThrow(RangeError);
  });
});
