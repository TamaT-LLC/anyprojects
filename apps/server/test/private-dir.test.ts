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
  it("末尾の symlink を拒否する", async () => {
    const link = join(base, "link");
    symlinkSync(base, link);
    await expect(ensurePrivateDir(link)).rejects.toThrow("symlink");
  });
  describe("dataDir の別名", () => {
    const options = { allowTrustedSymlinkLeaf: true };
    it("安全なリンクを辿り、実体の所有者を検査してから実体だけを 0700 にする", async () => {
      const real = join(base, "real");
      const alias = join(base, "alias");
      mkdirSync(real, { mode: 0o700 });
      symlinkSync("real", join(base, "middle"));
      symlinkSync(join(base, "middle"), alias);
      await ensurePrivateDir(alias, options);
      chmodSync(real, 0o755);
      events.calls.length = 0;
      await ensurePrivateDir(alias, options);
      expect(events.calls.slice(-3)).toEqual([`lstat ${real}`, `chmod ${real}`, `lstat ${real}`]);
      expect(events.calls.filter((call) => call.startsWith("chmod"))).toEqual([`chmod ${real}`]);
      expect(statSync(real).mode & 0o777).toBe(0o700);
      await expect(ensurePrivateDir(alias)).rejects.toThrow("symlink");
    });
    it.each(["alias", "middle", "real"])(
      "別 uid の %s を検出したら権限を変更しない",
      async (name) => {
        const real = join(base, "real");
        const alias = join(base, "alias");
        mkdirSync(real, { mode: 0o700 });
        symlinkSync(real, join(base, "middle"));
        symlinkSync("middle", alias);
        events.wrongOwner = join(base, name);
        await expect(ensurePrivateDir(alias, options)).rejects.toThrow("wrong uid");
        expect(events.calls.some((call) => call.startsWith("chmod"))).toBe(false);
      },
    );
    it("リンク切れを作成で補わず、循環も拒否する", async () => {
      const alias = join(base, "alias");
      symlinkSync("missing", alias);
      await expect(ensurePrivateDir(alias, options)).rejects.toMatchObject({ code: "ENOENT" });
      expect(existsSync(join(base, "missing"))).toBe(false);
      symlinkSync("alias", join(base, "missing"));
      await expect(ensurePrivateDir(alias, options)).rejects.toThrow("symlink hops");
    });
    it("sticky 直下の他者の別名と、誰でも書き込める実体を拒否する", async () => {
      const sticky = join(base, "sticky");
      const real = join(base, "real");
      const alias = join(sticky, "alias");
      mkdirSync(sticky);
      chmodSync(sticky, 0o1777);
      mkdirSync(real, { mode: 0o700 });
      symlinkSync(real, alias);
      events.wrongOwner = alias;
      await expect(ensurePrivateDir(alias, options)).rejects.toThrow("wrong uid");
      events.wrongOwner = "";
      chmodSync(real, 0o777);
      await expect(ensurePrivateDir(alias, options)).rejects.toThrow("writable ancestor");
      expect(events.calls.some((call) => call.startsWith("chmod"))).toBe(false);
    });
    it("リンク元とリンク先のいずれにも共有の書き込み可能な親を許可しない", async () => {
      const shared = join(base, "shared");
      mkdirSync(shared);
      mkdirSync(join(shared, "target"), { mode: 0o700 });
      symlinkSync(base, join(shared, "alias"));
      symlinkSync(join(shared, "target"), join(base, "alias"));
      chmodSync(shared, 0o777);
      for (const alias of [join(shared, "alias"), join(base, "alias")]) {
        await expect(ensurePrivateDir(alias, options)).rejects.toThrow("writable ancestor");
      }
      expect(events.calls.some((call) => call.startsWith("chmod"))).toBe(false);
    });
  });
  it("安全な親の下で相対・絶対リンクを経由しても実体側に専用ディレクトリを作る", async () => {
    const home = join(base, "var/home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    symlinkSync("var/home", join(base, "home"));
    symlinkSync(join(base, "home"), join(base, "alias"));
    await ensurePrivateDir(join(base, "alias", "user", "cache"));
    expect(statSync(join(home, "user/cache")).mode & 0o777).toBe(0o700);
  });
  it("共有ディレクトリを経由するリンクは実体が安全でも拒否する", async () => {
    const shared = join(base, "shared");
    mkdirSync(shared);
    symlinkSync(base, join(shared, "link"));
    symlinkSync(join(shared, "link"), join(base, "alias"));
    chmodSync(shared, 0o777);
    for (const link of [join(shared, "link"), join(base, "alias")]) {
      await expect(ensurePrivateDir(join(link, "child"))).rejects.toThrow("writable ancestor");
    }
    expect(existsSync(join(base, "child"))).toBe(false);
  });
  it("sticky 直下のリンクは自分が所有する場合だけ許可する", async () => {
    const sticky = join(base, "sticky");
    mkdirSync(sticky);
    chmodSync(sticky, 0o1777);
    const link = join(sticky, "home");
    symlinkSync(base, link);
    await ensurePrivateDir(join(link, "safe"));
    expect(statSync(join(base, "safe")).mode & 0o777).toBe(0o700);
    events.wrongOwner = link;
    await expect(ensurePrivateDir(join(link, "unsafe"))).rejects.toThrow("wrong uid");
    expect(existsSync(join(base, "unsafe"))).toBe(false);
  });
  it("別 uid のリンクと循環を拒否する", async () => {
    const link = join(base, "link");
    symlinkSync(base, link);
    events.wrongOwner = link;
    await expect(ensurePrivateDir(join(link, "child"))).rejects.toThrow("wrong uid");
    symlinkSync("cycle", join(base, "cycle"));
    await expect(ensurePrivateDir(join(base, "cycle", "child"))).rejects.toThrow("symlink hops");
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
    expect(defaultVerifyRoot(scope, { XDG_CACHE_HOME: "relative/cache" }, "linux")).toBe(
      join(homedir(), ".cache/anyprojects/verify/1234567890abcdef"),
    );
    expect(defaultVerifyRoot(scope, {}, "darwin")).toBe(
      join(tmpdir(), "anyprojects-verify/1234567890abcdef"),
    );
  });
});
