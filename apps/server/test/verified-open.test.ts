import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openVerifiedFile } from "../src/media/verified-open.js";

it("通常ファイルだけを開き、UNC、デバイス、ADS、別名、ジャンクションを拒否する", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ap-verify-")));
  const rootDir = join(dir, "repo");
  const open = (relativePath: string) =>
    openVerifiedFile({ rootDir, relativePath, maxBytes: 1024 });
  try {
    await mkdir(rootDir);
    await writeFile(join(rootDir, "ok.txt"), "normal");
    await writeFile(join(dir, "outside.txt"), "private");
    await symlink(dir, join(rootDir, "escape"), "junction");
    const result = await open("ok.txt");
    if (!result.ok) throw new Error(result.message);
    try {
      expect(await result.handle.readFile("utf8")).toBe("normal");
    } finally {
      await result.handle.close();
    }
    for (const path of [
      "//attacker/share",
      "\\\\?\\C:\\test",
      "ok.txt:ads",
      "ok.txt.",
      "ok.txt ",
      "NUL.txt",
      "escape/outside.txt",
    ]) {
      const rejected = await open(path);
      if (rejected.ok) await rejected.handle.close();
      expect(rejected.ok, path).toBe(false);
    }
    expect(
      await openVerifiedFile({ rootDir: "//attacker/share", relativePath: "ok.txt", maxBytes: 1 }),
    ).toMatchObject({ ok: false, reason: "invalid_root" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("POSIX のファイル名を開き、Windows ではアクセス前に拒否する", async () => {
  const rootDir = await realpath(await mkdtemp(join(tmpdir(), "ap-posix-")));
  try {
    for (const relativePath of ["aux.ts", "2026-12-22T09:00:00.log", "end."]) {
      if (process.platform !== "win32") await writeFile(join(rootDir, relativePath), "data");
      const result = await openVerifiedFile({ rootDir, relativePath, maxBytes: 128 });
      if (result.ok) await result.handle.close();
      if (process.platform === "win32")
        expect(result).toMatchObject({ ok: false, reason: "invalid_path" });
      else expect(result.ok).toBe(true);
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
