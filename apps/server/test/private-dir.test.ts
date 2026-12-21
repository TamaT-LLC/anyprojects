import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultVerifyRoot, ensurePrivateDir } from "../src/security/private-dir.js";

const events = vi.hoisted(() => ({ calls: [] as string[], wrongOwner: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: async (path: string) => {
      const info = await fs.lstat(path);
      events.calls.push(`lstat ${path}`);
      if (path === events.wrongOwner) info.uid += 1;
      return info;
    },
    chmod: async (path: string, mode: number) => {
      events.calls.push(`chmod ${path}`);
      await fs.chmod(path, mode);
    },
  };
});

describe.skipIf(process.platform === "win32")("ensurePrivateDir", () => {
  let base: string;
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join("/tmp", "ap-private-")));
    events.calls.length = 0;
    events.wrongOwner = "";
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));
  it("sticky 直下の専用ディレクトリを許可し、所有者検査後にのみ chmod する", async () => {
    const leaf = join(base, "nested", "leaf");
    await ensurePrivateDir(leaf);
    expect(events.calls.slice(-3)).toEqual([`lstat ${leaf}`, `chmod ${leaf}`, `lstat ${leaf}`]);
    expect(statSync(join(base, "nested")).mode & 0o777).toBe(0o700);
    chmodSync(leaf, 0o755);
    await ensurePrivateDir(leaf);
    expect(statSync(leaf).mode & 0o777).toBe(0o700);
  });
  it("別 uid の末尾には chmod しない", async () => {
    events.wrongOwner = join(base, "other");
    mkdirSync(events.wrongOwner);
    await expect(ensurePrivateDir(events.wrongOwner)).rejects.toThrow("wrong uid");
    expect(events.calls.some((call) => call.startsWith("chmod"))).toBe(false);
  });
  it("末尾と途中の symlink を拒否する", async () => {
    const link = join(base, "link");
    symlinkSync(base, link);
    await expect(ensurePrivateDir(link)).rejects.toThrow("symlink");
    await expect(ensurePrivateDir(join(link, "child"))).rejects.toThrow("symlink");
    expect(existsSync(join(base, "child"))).toBe(false);
  });
  it("sticky 直下の公開ディレクトリを拒否する", async () => {
    chmodSync(base, 0o755);
    await expect(ensurePrivateDir(join(base, "nested"))).rejects.toThrow("sticky");
    expect(existsSync(join(base, "nested"))).toBe(false);
  });
  it.each([0o777, 0o770])("書込可能な祖先 %i の下に作成しない", async (mode) => {
    const ancestor = join(base, "shared");
    mkdirSync(ancestor);
    chmodSync(ancestor, mode);
    await expect(ensurePrivateDir(join(ancestor, "child"))).rejects.toThrow("writable ancestor");
    expect(existsSync(join(ancestor, "child"))).toBe(false);
  });
  it("OS ごとの検証ルートと空の XDG_CACHE_HOME を扱う", () => {
    const scope = "1234567890abcdefmore";
    expect(defaultVerifyRoot(scope, { XDG_CACHE_HOME: "  /cache  " }, "linux")).toBe(
      "/cache/anyprojects/verify/1234567890abcdef",
    );
    expect(defaultVerifyRoot(scope, { XDG_CACHE_HOME: " " }, "linux")).toBe(
      join(homedir(), ".cache/anyprojects/verify/1234567890abcdef"),
    );
    expect(defaultVerifyRoot(scope, {}, "darwin")).toBe(
      join(tmpdir(), "anyprojects-verify/1234567890abcdef"),
    );
  });
});
