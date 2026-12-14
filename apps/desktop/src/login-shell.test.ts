import { describe, expect, it } from "vitest";
import type { CommandRunner } from "./command-runner.js";
import { runCommand } from "./command-runner.js";
import {
  clearLoginShellEnvCache,
  isSafeShellPath,
  parseNulSeparatedEnv,
  resolveLoginShellEnv,
  resolveLoginShellPath,
} from "./login-shell.js";

const LOGIN_PATH = "/Users/me/.local/bin:/Users/me/.local/share/mise/shims:/opt/homebrew/bin";

describe("parseNulSeparatedEnv", () => {
  it("parses NUL-separated entries including values with newlines and '='", () => {
    const output = `PATH=${LOGIN_PATH}\0MULTI=line1\nline2\0EQ=a=b\0`;
    expect(parseNulSeparatedEnv(output)).toEqual({
      PATH: LOGIN_PATH,
      MULTI: "line1\nline2",
      EQ: "a=b",
    });
  });

  it("ignores rc-file noise before env and exit-hook noise after it", () => {
    const output = `Welcome!\nmotd line\nHOME=/Users/me\0PATH=${LOGIN_PATH}\0bye from zlogout`;
    expect(parseNulSeparatedEnv(output)).toEqual({ HOME: "/Users/me", PATH: LOGIN_PATH });
    expect(parseNulSeparatedEnv(`\0PATH=${LOGIN_PATH}\0`)).toEqual({ PATH: LOGIN_PATH });
  });
});

describe("isSafeShellPath", () => {
  it("accepts absolute shell paths and rejects relative or metacharacter paths", () => {
    expect(isSafeShellPath("/bin/zsh")).toBe(true);
    expect(isSafeShellPath("/opt/homebrew/bin/fish")).toBe(true);
    expect(isSafeShellPath("zsh")).toBe(false);
    expect(isSafeShellPath("/bin/zsh; rm -rf ~")).toBe(false);
    expect(isSafeShellPath("/bin/../tmp/sh")).toBe(false);
  });
});

describe("resolveLoginShellEnv", () => {
  it("runs `$SHELL -lic 'env -0'` with a bounded timeout", async () => {
    const calls: { command: string; args: readonly string[]; timeoutMs?: number }[] = [];
    const runner: CommandRunner = async (command, args, options) => {
      calls.push({
        command,
        args,
        ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      });
      return {
        exitCode: 0,
        stdout: `PATH=${LOGIN_PATH}\0SHELL=/bin/zsh\0`,
        stderr: "",
        timedOut: false,
      };
    };
    const result = await resolveLoginShellEnv({
      env: { SHELL: "/bin/zsh", PATH: "/usr/bin" },
      runner,
      timeoutMs: 1234,
    });
    expect(calls).toEqual([{ command: "/bin/zsh", args: ["-lic", "env -0"], timeoutMs: 1234 }]);
    expect(result.source).toBe("login_shell");
    expect(result.env["PATH"]).toBe(LOGIN_PATH);
  });

  it("falls back to the current PATH on timeout", async () => {
    const runner: CommandRunner = async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    });
    const result = await resolveLoginShellEnv({
      env: { SHELL: "/bin/zsh", PATH: "/usr/local/bin:/usr/bin" },
      runner,
    });
    expect(result).toMatchObject({ source: "fallback", failure: "timeout" });
    expect(result.env["PATH"]).toBe("/usr/local/bin:/usr/bin");
  });

  it("falls back for invalid shells, spawn errors, non-zero exits and empty output", async () => {
    const env = { SHELL: "/bin/zsh" };
    await expect(resolveLoginShellEnv({ env: { SHELL: "sh -c evil" } })).resolves.toMatchObject({
      source: "fallback",
      failure: "invalid_shell",
    });
    const throwing: CommandRunner = async () => {
      throw new Error("ENOENT");
    };
    await expect(resolveLoginShellEnv({ env, runner: throwing })).resolves.toMatchObject({
      failure: "spawn_failed",
    });
    const nonZero: CommandRunner = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "boom",
      timedOut: false,
    });
    await expect(resolveLoginShellEnv({ env, runner: nonZero })).resolves.toMatchObject({
      failure: "non_zero_exit",
      detail: "boom",
    });
    const empty: CommandRunner = async () => ({
      exitCode: 0,
      stdout: "garbage",
      stderr: "",
      timedOut: false,
    });
    const result = await resolveLoginShellEnv({ env, runner: empty });
    expect(result).toMatchObject({ failure: "empty_output" });
    expect(result.env["PATH"]).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
  });

  it("resolveLoginShellPath returns only PATH", async () => {
    const runner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: `PATH=${LOGIN_PATH}\0`,
      stderr: "",
      timedOut: false,
    });
    await expect(resolveLoginShellPath({ env: { SHELL: "/bin/zsh" }, runner })).resolves.toBe(
      LOGIN_PATH,
    );
  });

  it("works end to end with the real runner and /bin/sh and isolates cache by full env", async () => {
    clearLoginShellEnvCache();
    const envA = { SHELL: "/bin/sh", PATH: "/usr/bin:/bin", HOME: "/tmp", EXTRA_TAG: "alpha" };
    const envB = { SHELL: "/bin/sh", PATH: "/usr/bin:/bin", HOME: "/tmp", EXTRA_TAG: "beta" };
    const first = await resolveLoginShellEnv({ env: envA, timeoutMs: 10_000 });
    expect(first.env["PATH"]).toBeTruthy();
    expect(first.env["EXTRA_TAG"]).toBe("alpha");
    const originalPath = first.env["PATH"];
    first.env["PATH"] = "/mutated";
    const second = await resolveLoginShellEnv({ env: envA, timeoutMs: 10_000 });
    expect(second.env["PATH"]).toBe(originalPath);
    const other = await resolveLoginShellEnv({ env: envB, timeoutMs: 10_000 });
    expect(other.env["EXTRA_TAG"]).toBe("beta");
    clearLoginShellEnvCache();
  });

  it("resolves promptly with fallback on timeout even if the runner never settles", async () => {
    const neverSettlingRunner: CommandRunner = () => new Promise(() => undefined);
    const startedAt = Date.now();
    const result = await resolveLoginShellEnv({
      env: { SHELL: "/bin/zsh", PATH: "/usr/local/bin:/usr/bin" },
      runner: neverSettlingRunner,
      timeoutMs: 30,
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(result).toMatchObject({ source: "fallback", failure: "timeout" });
    expect(result.env["PATH"]).toBe("/usr/local/bin:/usr/bin");
  });
});

describe("runCommand", () => {
  it("kills the child and reports timedOut when the deadline passes", async () => {
    const result = await runCommand("/bin/sh", ["-c", "sleep 5"], { timeoutMs: 50 });
    expect(result).toMatchObject({ timedOut: true, exitCode: null });
  });

  it("settles promptly on timeout even when a grandchild keeps stdio open", async () => {
    const startedAt = Date.now();
    const result = await runCommand("/bin/sh", ["-c", "sleep 2 & wait"], {
      timeoutMs: 40,
      killProcessGroup: true,
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(result).toMatchObject({ timedOut: true, exitCode: null });
  });

  it("captures stdout and exit codes", async () => {
    const result = await runCommand("/bin/sh", ["-c", "printf hi; exit 3"]);
    expect(result).toMatchObject({ stdout: "hi", exitCode: 3, timedOut: false });
  });
});
