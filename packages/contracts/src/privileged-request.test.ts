import { expect, it } from "vitest";
import {
  isPrivilegedRequestFrame,
  isValidPrivilegedArgv,
  isValidPrivilegedInput,
  isValidPrivilegedReason,
  privilegedRequestDigest,
} from "./privileged-command.js";

it("特権要求を正規化前に検査し、ラッパー、制御文字、文字数超過を拒否する", async () => {
  for (const arg of [
    "",
    "sudo",
    "sh",
    "bash",
    "zsh",
    "dash",
    "ksh",
    "fish",
    "tcsh",
    "csh",
    "env",
    "nohup",
    "nice",
    "ionice",
    "time",
    "timeout",
    "stdbuf",
    "setsid",
    "caffeinate",
    "xargs",
    "watch",
    "unbuffer",
    "script",
    "exec",
    "command",
    "sudoedit",
    "doas",
    "su",
    "pkexec",
    "SUDO",
  ])
    expect(isValidPrivilegedArgv([arg ? `/bin/${arg}` : "", "x"])).toBe(false);
  for (const arg of ["\0", "\r", "\n", "\u007f", "\ud800", "\udfff", ""]) {
    expect(isValidPrivilegedArgv(["/x", arg])).toBe(false);
    expect(isValidPrivilegedReason(arg)).toBe(false);
  }
  expect(isValidPrivilegedArgv(["x"])).toBe(false);
  expect(isValidPrivilegedArgv(["/x", "あ".repeat(3998)])).toBe(true);
  expect(isValidPrivilegedArgv(["/x", "a".repeat(3999)])).toBe(false);
  expect(isValidPrivilegedArgv(Array(64).fill("/x"))).toBe(true);
  expect(isValidPrivilegedArgv(Array(65).fill("/x"))).toBe(false);
  expect(isValidPrivilegedReason("a".repeat(501))).toBe(false);
  const request = {
    argv: ["/x"],
    cwd: "/x",
    reason: "テスト",
    mutableInputs: [{ path: "a", dev: "1", ino: "1", size: "1", mtime: "1" }],
  };
  const digest = await privilegedRequestDigest(request);
  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  expect(await privilegedRequestDigest({ ...request })).toBe(digest);
  for (const patch of [{ argv: ["/y"] }, { cwd: "/y" }, { reason: "別" }, { mutableInputs: [] }]) {
    expect(await privilegedRequestDigest({ ...request, ...patch })).not.toBe(digest);
  }
});
it.each([
  ["/usr/bin/arch", "-arm64", false],
  ["/usr/bin/xcrun", "tool", false],
  ["/usr/bin/sandbox-exec", "-p", false],
  ["/usr/sbin/taskpolicy", "-b", false],
  ["/usr/bin/expect", "-c", false],
  ["/bin/launchctl", "asuser", false],
  ["/bin/launchctl", "bsexec", false],
  ["/bin/launchctl", "submit", false],
  ["/bin/launchctl", "print", true],
  ["/bin/launchctl", "list", true],
  ["/bin/launchctl", "kickstart", true],
] as const)("%s %s のラッパー判定", (executable, arg, valid) => {
  expect(isValidPrivilegedArgv([executable, arg])).toBe(valid);
});

it("フレームの余分なキーと壊れた入力を拒否する", () => {
  const frame = {
    t: "privileged.request",
    requestId: "a",
    action: { hostId: "b", operationId: "c", kind: "submit", expiresAt: 123, input: "  あ " },
  };
  expect(isPrivilegedRequestFrame(frame)).toBe(true);
  expect(isPrivilegedRequestFrame({ ...frame, other: 0 })).toBe(false);
  expect(isPrivilegedRequestFrame({ ...frame, action: { ...frame.action, other: 1 } })).toBe(false);
  for (const bad of ["", "\r", "\n", "\0", "\udfff", "あ".repeat(342), 1, null])
    expect(isValidPrivilegedInput(bad)).toBe(false);
  expect(isValidPrivilegedInput("あ".repeat(341))).toBe(true);
  expect(isValidPrivilegedInput("   ")).toBe(true);
});
