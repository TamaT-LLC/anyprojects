import { expect, it, vi } from "vitest";
import { ensureWindowsPrivateDir } from "../src/security/windows-acl.js";

const { invoke, info } = vi.hoisted(() => ({
  invoke: vi.fn(async () => ({ stdout: '"host\\user","S-1-5-21-1001"\r\n' })),
  info: vi.fn(async () => ({
    isDirectory: (): boolean => true,
    isSymbolicLink: (): boolean => false,
    ino: 1n,
    dev: 2n,
  })),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const { promisify } = await import("node:util");
  return {
    ...(await importOriginal<typeof import("node:child_process")>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: invoke }),
  };
});
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  lstat: info,
}));

it("ユーザー SID を一度だけ取得して専用ディレクトリに ACL を付与し、リンクと設定失敗を拒否する", async () => {
  vi.stubEnv("SystemRoot", "C:\\Windows");
  try {
    const dir = "C:\\data dir";
    const opts = { windowsHide: true, env: expect.any(Object) };
    await ensureWindowsPrivateDir(dir, {});
    await ensureWindowsPrivateDir(`${dir}\\secrets`, {});
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      "C:\\Windows\\System32\\whoami.exe",
      ["/user", "/fo", "csv", "/nh"],
      opts,
    );
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      "C:\\Windows\\System32\\icacls.exe",
      [
        dir,
        "/inheritance:r",
        "/grant:r",
        "*S-1-5-18:(OI)(CI)F",
        "*S-1-5-32-544:(OI)(CI)F",
        "*S-1-5-21-1001:(OI)(CI)F",
        "/L",
      ],
      opts,
    );
    info.mockResolvedValueOnce({
      isDirectory: () => false,
      isSymbolicLink: () => true,
      ino: 1n,
      dev: 2n,
    });
    await expect(ensureWindowsPrivateDir(dir, {})).rejects.toThrow("リンク");
    expect(invoke).toHaveBeenCalledTimes(3);
    invoke.mockRejectedValueOnce(new Error("denied"));
    await expect(ensureWindowsPrivateDir(dir, {})).rejects.toThrow("denied");
  } finally {
    vi.unstubAllEnvs();
  }
});
