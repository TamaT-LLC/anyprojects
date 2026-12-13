import { describe, expect, it } from "vitest";
import {
  hydrateLoginShellPath,
  type LoginShellRunner,
  mergePathEntries,
  parseLoginShellPath,
} from "../src/runtime/login-shell-path.js";

function envOutput(entries: Record<string, string>, noise = ""): string {
  return `${noise}${Object.entries(entries)
    .map(([key, value]) => `${key}=${value}`)
    .join("\0")}\0`;
}

function recordingRunner(result: ReturnType<LoginShellRunner>) {
  const calls: { shell: string; args: string[]; timeoutMs: number }[] = [];
  const run: LoginShellRunner = (shell, args, timeoutMs) => {
    calls.push({ shell, args, timeoutMs });
    return result;
  };
  return { run, calls };
}

describe("parseLoginShellPath", () => {
  it("reads PATH from NUL-separated env output, tolerating rc noise", () => {
    expect(parseLoginShellPath(envOutput({ HOME: "/h", PATH: "/opt/bin:/usr/bin" }))).toBe(
      "/opt/bin:/usr/bin",
    );
    expect(parseLoginShellPath(Buffer.from(envOutput({ PATH: "/a" }, "welcome!\n")))).toBe("/a");
    expect(parseLoginShellPath(envOutput({ HOME: "/h", MYPATH: "/x" }))).toBeNull();
    expect(parseLoginShellPath("")).toBeNull();
  });
});

describe("mergePathEntries", () => {
  it("puts login entries first and keeps unique existing entries", () => {
    expect(mergePathEntries("/opt/homebrew/bin:/usr/bin", "/usr/bin:/bin::/usr/bin")).toBe(
      "/opt/homebrew/bin:/usr/bin:/bin",
    );
    expect(mergePathEntries("/a", undefined)).toBe("/a");
  });
});

describe("hydrateLoginShellPath", () => {
  it("hydrates PATH from the login shell when stdin is not a TTY", () => {
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" };
    const { run, calls } = recordingRunner({
      stdout: Buffer.from(envOutput({ PATH: "/Users/me/.local/bin:/usr/bin" })),
      status: 0,
    });
    const result = hydrateLoginShellPath({ env, stdinIsTTY: false, platform: "darwin", run });

    expect(result.hydrated).toBe(true);
    expect(result.path).toBe("/Users/me/.local/bin:/usr/bin:/bin");
    expect(env["PATH"]).toBe("/Users/me/.local/bin:/usr/bin:/bin");
    expect(calls).toEqual([{ shell: "/bin/zsh", args: ["-lic", "env -0"], timeoutMs: 3000 }]);
  });

  it("uses platform default shells and a custom timeout", () => {
    const darwin = recordingRunner({ stdout: envOutput({ PATH: "/a" }), status: 0 });
    hydrateLoginShellPath({ env: {}, stdinIsTTY: false, platform: "darwin", run: darwin.run });
    expect(darwin.calls[0]?.shell).toBe("/bin/zsh");

    const linux = recordingRunner({ stdout: envOutput({ PATH: "/a" }), status: 0 });
    hydrateLoginShellPath({
      env: { SHELL: "bash" },
      stdinIsTTY: false,
      platform: "linux",
      timeoutMs: 50,
      run: linux.run,
    });
    expect(linux.calls[0]).toMatchObject({ shell: "/bin/sh", timeoutMs: 50 });
  });

  it("skips interactive terminals unless launched by launchd", () => {
    const { run, calls } = recordingRunner({ stdout: envOutput({ PATH: "/a" }), status: 0 });
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", XPC_SERVICE_NAME: "0" };
    const skipped = hydrateLoginShellPath({ env, stdinIsTTY: true, platform: "darwin", run });
    expect(skipped.hydrated).toBe(false);
    expect(skipped.reason).toMatch(/interactive/);
    expect(calls).toHaveLength(0);
    expect(env["PATH"]).toBe("/usr/bin");

    const launchdEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      XPC_SERVICE_NAME: "com.anyprojects.daemon",
    };
    const hydrated = hydrateLoginShellPath({
      env: launchdEnv,
      stdinIsTTY: true,
      platform: "darwin",
      run,
    });
    expect(hydrated.hydrated).toBe(true);
    expect(launchdEnv["PATH"]).toBe("/a:/usr/bin");
  });

  it("honours the opt-out env var and unsupported platforms", () => {
    const { run, calls } = recordingRunner({ stdout: envOutput({ PATH: "/a" }), status: 0 });
    expect(
      hydrateLoginShellPath({
        env: { ANYPROJECTS_SKIP_LOGIN_SHELL_PATH: "1" },
        stdinIsTTY: false,
        platform: "darwin",
        run,
      }).reason,
    ).toMatch(/disabled/);
    expect(
      hydrateLoginShellPath({ env: {}, stdinIsTTY: false, platform: "win32", run }).reason,
    ).toMatch(/unsupported/);
    expect(calls).toHaveLength(0);
  });

  it("leaves PATH untouched on failures and never throws", () => {
    const cases: ReturnType<LoginShellRunner>[] = [
      { stdout: "", status: null, error: new Error("spawnSync /bin/zsh ETIMEDOUT") },
      { stdout: envOutput({ PATH: "/a" }), status: 1 },
      { stdout: envOutput({ HOME: "/h" }), status: 0 },
    ];
    for (const result of cases) {
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      const outcome = hydrateLoginShellPath({
        env,
        stdinIsTTY: false,
        platform: "linux",
        run: () => result,
      });
      expect(outcome.hydrated).toBe(false);
      expect(outcome.reason).toMatch(/^failed/);
      expect(env["PATH"]).toBe("/usr/bin");
    }

    const throwing = hydrateLoginShellPath({
      env: {},
      stdinIsTTY: false,
      platform: "linux",
      run: () => {
        throw new Error("kaboom");
      },
    });
    expect(throwing).toEqual({ hydrated: false, reason: "failed: kaboom" });
  });

  it("runs a real POSIX login shell end to end", () => {
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/sh", PATH: "/anyprojects-test-only" };
    const result = hydrateLoginShellPath({ env, stdinIsTTY: false, platform: "linux" });
    expect(result.hydrated).toBe(true);
    expect(env["PATH"]?.split(":")).toContain("/anyprojects-test-only");
    expect(env["PATH"]?.split(":").length).toBeGreaterThan(1);
  });
});
