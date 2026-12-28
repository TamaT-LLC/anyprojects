import { createHash, generateKeyPairSync, sign } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AutoUpdater,
  bundleRoot,
  compareSemver,
  isMacAppTranslocated,
  readBuild,
  systemIO,
  verifyReleaseSignature,
} from "./auto-updater.js";
import { currentRuntime, stageRuntime } from "./linux-runtime.js";
import { makeStatus } from "./test-fixtures.js";
import type { UpdateLogger } from "./update-logger.js";
import { DrainSafeUpdateCoordinator } from "./updater.js";
import { windowsCurrent } from "./windows-runtime.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
const boot = { version: "1.0.0", buildId: "old" };
const next = { version: "2.0.0", buildId: "new" };
async function bundle(root: string, build = boot) {
  const dir = path.join(root, "Contents/Resources/app");
  for (const name of ["server/cli.js", "desktop/main.js"]) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), "code");
  }
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify(build));
}
async function fixture(mode = "public") {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ap-update-"));
  dirs.push(dataDir);
  const root = path.join(
    dataDir,
    mode === "translocated" ? "AppTranslocation/ABCD-1234/d" : "",
    "AnyProjects.app",
  );
  await bundle(root);
  const zip = "AnyProjects-2.0.0-darwin-arm64.zip";
  const sums = "SHA256SUMS.txt";
  const metadata = JSON.stringify({
    tag_name: "v2.0.0",
    assets: [zip, sums].map((name) => ({ name })),
  });
  const checksum = `${createHash("sha256").update("zip").digest("hex")}  ${zip}\n`;
  const fetch = vi.fn(async (input: Parameters<fetchGlobal>[0]) => {
    const url = String(input);
    if (mode === "private") return new Response(null, { status: 404 });
    if (url.endsWith(sums)) return new Response(checksum);
    return new Response(url.endsWith(zip) ? (mode === "tampered" ? "bad" : "zip") : metadata);
  });
  const run = vi.fn(async (file: string, args: string[]) => {
    const last = args.at(-1) ?? "";
    if (file === "gh" && args[0] === "release") {
      const dir = args[args.indexOf("--dir") + 1] ?? "";
      if (args.includes(zip)) await fs.writeFile(path.join(dir, zip), "zip");
      if (args.includes(sums)) await fs.writeFile(path.join(dir, sums), checksum);
    }
    if (file === "/usr/bin/ditto") {
      const app = path.join(last, "AnyProjects.app");
      await bundle(app, next);
      if (mode === "link") await fs.symlink("/tmp", path.join(app, "external"));
    }
    if (args[0] === "--verify" && mode === "unsigned") throw new Error("codesign");
    const team = mode === "downgrade" && last !== root ? "not set" : "TEAM";
    return {
      stdout: metadata,
      stderr: `Identifier=${mode === "wrongId" ? "other" : "com.tamat.anyprojects"}\nTeamIdentifier=${team}\n`,
    };
  });
  const opts = {
    platform: "darwin" as const,
    root,
    dataDir,
    boot,
    repo: "test/repo",
    arch: "arm64",
  };
  const io = { ...systemIO, fs: { ...fs }, run, fetch };
  const auto = new AutoUpdater(opts, io);
  const check = (status = makeStatus({ buildId: boot.buildId })) =>
    auto.check(
      async () => status,
      true,
      true,
      () => {},
    );
  return { root, auto, check, run, fetch, opts, io };
}
type fetchGlobal = typeof globalThis.fetch;
describe("desktop updates", () => {
  it("App Translocation の実パスと似たディレクトリ名を区別する", () => {
    const base = "/private/var/folders/xy/zzz/T/AppTranslocation/ABCD-1234";
    expect(isMacAppTranslocated(`${base}/d/AnyProjects.app`)).toBe(true);
    expect(isMacAppTranslocated(`${base}/downloads/AnyProjects.app`)).toBe(false);
  });

  it("App Translocation では書込確認や ZIP 取得の前に移動を案内する", async () => {
    const { check, auto, fetch, io } = await fixture("translocated");
    const access = vi.spyOn(io.fs, "access");
    await check();
    expect(auto.details.manualUpdate).toBe("translocated");
    expect(auto.manualGuidance).toContain("/Applications");
    expect(access).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["parent", "app"])(
    "macOS の書込不可 (%s) は ZIP 取得前に手動更新にする",
    async (target) => {
      const { check, auto, io, root, fetch } = await fixture();
      const denied = target === "parent" ? path.dirname(root) : root;
      const access = vi.spyOn(io.fs, "access").mockImplementation(async (file) => {
        if (file === denied) throw new Error("EROFS");
      });
      await check();
      expect(auto.details.manualUpdate).toBe("readonly");
      expect(auto.manualGuidance).not.toContain("apt");
      expect(access).toHaveBeenLastCalledWith(denied, fs.constants.W_OK);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("検証時に書込不可になったら古いステージを破棄し案内だけを残す", async () => {
    const { check, auto, io, opts } = await fixture();
    await check();
    vi.spyOn(io.fs, "access").mockRejectedValueOnce(new Error("EROFS"));
    await expect(auto.validate(next.version)).rejects.toThrow(/read-only/i);
    auto.failed("EROFS");
    expect(auto.details).toMatchObject({ manualUpdate: "readonly", error: null });
    expect(auto.version).toBe(next.version);
    expect(await fs.readdir(path.join(opts.dataDir, "updates", next.version))).toEqual([]);
  });

  it("手動適用の GitHub リリースは接続中も延期理由を付けない", async () => {
    const { check, auto } = await fixture();
    await check();
    await auto.check(
      async () => makeStatus({ buildId: boot.buildId }),
      false,
      false,
      () => {},
      () => "active_remote_host",
    );
    expect(auto.details.source).toBe("github_release");
    expect(auto.details.deferredReason).toBeUndefined();
  });
  it("アプリの rename 拒否は手動更新に切り替えない", async () => {
    const { check, auto, io } = await fixture();
    await check();
    vi.spyOn(io.fs, "rename").mockRejectedValueOnce(
      Object.assign(new Error("EPERM"), { code: "EPERM" }),
    );
    await expect(auto.apply(next.version)).rejects.toThrow("EPERM");
    auto.failed("EPERM");
    expect(auto.details).toMatchObject({ source: "github_release", error: "EPERM" });
    expect(auto.manualGuidance).toBeNull();
  });

  it("復元失敗時は退避版とステージを保護して再インストールを案内する", async () => {
    const { check, auto, io, root, opts } = await fixture();
    await check();
    const stage = path.join(opts.dataDir, "updates", next.version);
    const files = await fs.readdir(stage);
    expect(files.length).toBeGreaterThan(0);
    await auto.apply(next.version);
    expect(auto.details.manualUpdate).toBeUndefined();
    vi.spyOn(io.fs, "rename").mockRejectedValueOnce(new Error("restore failed"));
    await expect(auto.rollback()).rejects.toThrow("restore failed");
    auto.failed("restore failed");
    expect(auto.manualGuidance).toMatch(/reinstall/i);
    await check();
    expect(auto.details).toMatchObject({
      source: "github_release",
      buildId: next.buildId,
      error: "restore failed",
      manualUpdate: "rollback_failed",
    });
    expect(await fs.readdir(stage)).toEqual(files);
    await expect(auto.validate(next.version)).rejects.toThrow(/rollback failed.*reinstall/i);
    expect(auto.canRestartAfterFailure).toBe(false);
    expect(await readBuild(`${root}.rollback`, systemIO, "darwin")).toEqual(boot);
  });

  it("ステージ削除に失敗しても完了済みの更新を復元中と扱わない", async () => {
    const { check, auto, io, root } = await fixture();
    await check();
    await auto.apply(next.version);
    vi.spyOn(io.fs, "rm").mockRejectedValueOnce(new Error("cleanup"));
    await expect(auto.completed()).rejects.toThrow("cleanup");
    expect(auto.canRestartAfterFailure).toBe(true);
    expect(await readBuild(`${root}.rollback`, systemIO, "darwin")).toEqual(boot);
  });

  it("orders SemVer including numeric prerelease identifiers", () => {
    for (const [a, b, expected] of [
      ["v1.10.0", "1.9.0", 1],
      ["1.0.0-alpha.2", "1.0.0-alpha.10", -1],
      ["1.0.0", "1.0.0-rc", 1],
      ["1.0.0+abc", "1.0.0", 0],
      ["0.1.0", "1.0.0", -1],
    ] as const)
      expect(compareSemver(a, b)).toBe(expected);
    expect(() => compareSemver("../../bad", "1.0.0")).toThrow();
    expect(bundleRoot("/tmp/A.app/Contents/MacOS/A", "darwin")).toBe("/tmp/A.app");
    expect(bundleRoot("/bin/node", "darwin")).toBeNull();
  });
  it("requires consecutive idle observations and persists opt out", async () => {
    const { auto, root, check, opts, io, fetch } = await fixture();
    await bundle(root, next);
    for (const busy of [{ activeTurnCount: 1 }, { pendingPermissionCount: 1 }]) {
      expect(await check()).toBe(false);
      expect(await check(makeStatus(busy))).toBe(false);
      expect(auto.details.source).toBe("local_bundle");
    }
    expect(await check()).toBe(false);
    expect(await check()).toBe(true);
    await auto.setEnabled(false);
    expect(await check()).toBe(false);
    expect(await check()).toBe(false);
    const fresh = new AutoUpdater(opts, io);
    await fresh.initialize();
    expect(fresh.details.autoApplyLocalBuilds).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["stale", undefined])("旧デーモンだけなら初回に適用する (%s)", async (buildId) => {
    const { auto, check } = await fixture();
    const status = makeStatus(buildId ? { buildId } : {});
    expect(await check(status)).toBe(true);
    auto.failed("cancelled");
    expect(await check(status)).toBe(false);
    await auto.setEnabled(false);
    expect(await check(status)).toBe(false);
    expect(auto.details).toMatchObject({ source: "local_bundle", buildId: "old" });
  });
  it.each(["public", "private"])("stages %s release without restarting", async (mode) => {
    const { auto, check, root, run, opts, io } = await fixture(mode);
    expect(await check()).toBe(false);
    expect(auto.details.source).toBe("github_release");
    expect(run.mock.calls.filter(([file]) => file === "gh")).toHaveLength(
      mode === "private" ? 2 : 0,
    );
    expect(await readBuild(root, systemIO, "darwin")).toEqual(boot);
    await auto.apply(next.version);
    expect(await readBuild(root, systemIO, "darwin")).toEqual(next);
    expect(await readBuild(`${root}.rollback`, systemIO, "darwin")).toEqual(boot);
    await auto.completed();
    expect(auto.canRestartAfterFailure).toBe(true);
    expect(await fs.readdir(path.join(opts.dataDir, "updates", next.version))).toEqual([]);
    expect(await readBuild(`${root}.rollback`, systemIO, "darwin")).toEqual(boot);
    const fresh = new AutoUpdater({ ...opts, boot: next }, io);
    await fresh.initialize();
    await expect(fs.stat(`${root}.rollback`)).rejects.toThrow();
  });
  it.each([
    ["tampered", "SHA256"],
    ["unsigned", "codesign"],
    ["downgrade", "TeamIdentifier"],
    ["wrongId", "identity"],
    ["link", "symlink"],
  ])("rejects %s", async (mode, message) => {
    const { auto, check, root } = await fixture(mode);
    await expect(check()).rejects.toThrow(message);
    expect(auto.version).toBeNull();
    expect(await readBuild(root, systemIO, "darwin")).toEqual(boot);
  });
  it("does not drain an invalid local app or stop when approval arrives during validation", async () => {
    const { auto, root, check, run } = await fixture();
    await bundle(root, next);
    await check();
    const shutdown = vi.fn(async () => ({ accepted: true as const }));
    const beginDrain = vi.fn(async () =>
      makeStatus({ phase: "draining", pendingPermissionCount: 1 }),
    );
    const cancelDrain = vi.fn(async () => makeStatus());
    const coordinator = new DrainSafeUpdateCoordinator({
      control: {
        getStatus: async () => makeStatus(),
        beginDrain,
        cancelDrain,
        forceInterruptAndDrain: async () => makeStatus(),
        shutdown,
      },
      service: { waitForExit: async () => true, restart: async () => {} },
      validateUpdate: (v) => auto.validate(v),
      applyUpdate: (v) => auto.apply(v),
    });
    run.mockRejectedValueOnce(new Error("bad signature"));
    expect(await coordinator.runUpdate(next.version, true)).toMatchObject({
      outcome: "failed",
      stage: "validating",
    });
    expect(beginDrain).not.toHaveBeenCalled();
    expect(await coordinator.runUpdate(next.version, true)).toMatchObject({
      outcome: "cancelled",
      reason: "no_longer_idle",
    });
    expect(cancelDrain).toHaveBeenCalledOnce();
    expect(shutdown).not.toHaveBeenCalled();
  });
  it("recognizes an unstamped daemon only when the installed app is stamped", async () => {
    const { auto, check, opts, io, root } = await fixture();
    await check(makeStatus());
    expect(auto.details.source).toBe("local_bundle");
    expect(auto.matchesBuild(makeStatus())).toBe(false);
    await bundle(root, { ...boot, buildId: "" });
    const legacy = new AutoUpdater(
      { ...opts, boot: await readBuild(root, systemIO, "darwin") },
      io,
    );
    await legacy.check(
      async () => makeStatus(),
      false,
      false,
      () => {},
    );
    expect(legacy.version).toBeNull();
  });
  it("cleans a partially deleted rollback without reading its signature", async () => {
    const { auto, root, run } = await fixture();
    const backup = `${root}.rollback`;
    await fs.mkdir(path.join(backup, "Contents"), { recursive: true });
    await auto.initialize();
    expect(auto.details.error).toBeNull();
    expect(run.mock.calls.every(([, args]) => args.at(-1) === root)).toBe(true);
    await expect(fs.lstat(backup)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("removes a stale backup at startup and again before replacement", async () => {
    const { auto, root, check } = await fixture();
    const backup = `${root}.rollback`;
    await bundle(backup);
    await auto.initialize();
    await expect(fs.lstat(backup)).rejects.toMatchObject({ code: "ENOENT" });
    await check();
    await auto.validate(next.version);
    await bundle(backup, next);
    await auto.apply(next.version);
    expect(await readBuild(backup, systemIO, "darwin")).toEqual(boot);
    await auto.rollback();
    expect(await readBuild(root, systemIO, "darwin")).toEqual(boot);
  });
  it.each(["missing", "unsigned", "symlink"])(
    "preserves recovery data when unsafe: %s",
    async (mode) => {
      const { auto, root, opts } = await fixture(mode);
      const backup = `${root}.rollback`;
      if (mode === "missing") await fs.rm(root, { recursive: true });
      const target = mode === "symlink" ? path.join(opts.dataDir, "outside") : backup;
      await bundle(target);
      if (mode === "symlink") await fs.symlink(target, backup);
      await auto.initialize();
      expect(auto.details.error).toBeTruthy();
      expect(await readBuild(backup, systemIO, "darwin")).toEqual(boot);
    },
  );
  it.each(["public", "private"])(
    "reuses the %s zip on polling and after restarting",
    async (mode) => {
      const { auto, check, opts, io, fetch, run } = await fixture(mode);
      await check();
      await check();
      await auto.validate(next.version);
      expect(run.mock.calls.filter(([file]) => file === "/usr/bin/ditto")).toHaveLength(1);
      const fresh = new AutoUpdater(opts, io);
      await fresh.initialize();
      await fresh.check(
        async () => makeStatus({ buildId: boot.buildId }),
        true,
        false,
        () => {},
      );
      expect(fresh.version).toBe(next.version);
      const downloads =
        mode === "private"
          ? run.mock.calls.filter(
              ([file, args]) => file === "gh" && args.some((x) => x.endsWith(".zip")),
            )
          : fetch.mock.calls.filter(([url]) => String(url).endsWith(".zip"));
      expect(downloads).toHaveLength(1);
      expect(await fs.readdir(path.join(opts.dataDir, "updates", next.version))).toHaveLength(1);
    },
  );
  it("prunes obsolete and corrupt stages only after verification without following links", async () => {
    const { auto, opts, check, run } = await fixture();
    const updates = path.join(opts.dataDir, "updates");
    const old = path.join(updates, "1.9.0", "stage-123456");
    const bad = path.join(updates, next.version, "stage-abcdef");
    const outside = path.join(opts.dataDir, "other", "stage-123456");
    for (const dir of [old, bad, outside]) await fs.mkdir(dir, { recursive: true });
    await fs.symlink(path.dirname(outside), path.join(updates, "1.8.0"));
    await fs.writeFile(path.join(bad, "AnyProjects-2.0.0-darwin-arm64.zip"), "corrupt");
    run.mockRejectedValueOnce(new Error("extraction failed"));
    await expect(check()).rejects.toThrow("extraction failed");
    expect((await fs.stat(old)).isDirectory()).toBe(true);
    await check();
    await auto.validate(next.version);
    expect((await fs.stat(outside)).isDirectory()).toBe(true);
    for (const dir of [path.dirname(old), bad])
      await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it.each(["readonly", "local"])(
    "handles %s failures on the correct side of shutdown",
    async (mode) => {
      const { root, opts, io, run } = await fixture();
      const access = vi.fn(async () => {
        throw new Error("EACCES");
      });
      const auto = new AutoUpdater(opts, { ...io, fs: { ...io.fs, access } });
      if (mode === "local") await bundle(root, next);
      await auto.check(
        async () => makeStatus({ buildId: boot.buildId }),
        true,
        true,
        () => {},
      );
      const restart = vi.fn(async () => {});
      const beginDrain = vi.fn(async () => makeStatus({ phase: "draining" }));
      const shutdown = vi.fn(async () => {
        run.mockRejectedValueOnce(new Error("bundle changed after drain"));
        return { accepted: true as const };
      });
      const coordinator = new DrainSafeUpdateCoordinator({
        control: {
          getStatus: async () => makeStatus(),
          beginDrain,
          cancelDrain: async () => makeStatus(),
          forceInterruptAndDrain: async () => makeStatus(),
          shutdown,
        },
        service: { waitForExit: async () => true, restart },
        validateUpdate: (v) => auto.validate(v),
        applyUpdate: (v) => auto.apply(v),
        rollbackUpdate: () => auto.rollback(),
        canRestartAfterFailure: () => auto.canRestartAfterFailure,
      });
      const result = await coordinator.runUpdate(next.version);
      expect(result).toMatchObject({ outcome: "failed", daemonRecovered: true });
      if (mode === "readonly") {
        expect(access).toHaveBeenCalledWith(path.dirname(root), fs.constants.W_OK);
        expect(beginDrain).not.toHaveBeenCalled();
        expect(shutdown).not.toHaveBeenCalled();
      } else {
        expect(result).toMatchObject({ stage: "applying", rolledBack: false });
        expect(shutdown).toHaveBeenCalledOnce();
        expect(restart).toHaveBeenCalledOnce();
      }
    },
  );
  function rollbackScenario(auto: AutoUpdater) {
    const restart = vi.fn(async () => {});
    const rollbackUpdate = vi.fn(() => auto.rollback());
    const updateLogger = vi.fn<UpdateLogger>();
    const stages: string[] = [];
    const coordinator = new DrainSafeUpdateCoordinator({
      control: {
        getStatus: async () => makeStatus(),
        beginDrain: async () => makeStatus({ phase: "draining" }),
        cancelDrain: async () => makeStatus(),
        forceInterruptAndDrain: async () => makeStatus(),
        shutdown: async () => ({ accepted: true }),
      },
      service: { waitForExit: async () => true, restart },
      applyUpdate: (version) => auto.apply(version),
      canRollback: () => auto.canRollback,
      canRestartAfterFailure: () => auto.canRestartAfterFailure,
      rollbackUpdate,
      updateLogger,
      onProgress: ({ stage }) => stages.push(stage),
    });
    return { coordinator, restart, rollbackUpdate, updateLogger, stages };
  }

  it.each(["rename", "local_bundle"])("退避版がない %s の失敗では復元を試みない", async (mode) => {
    const { auto, root, check, io } = await fixture();
    if (mode === "local_bundle") await bundle(root, next);
    await check();
    const { coordinator, restart, rollbackUpdate, updateLogger, stages } = rollbackScenario(auto);
    if (mode === "rename") {
      vi.spyOn(io.fs, "rename").mockRejectedValueOnce(
        Object.assign(new Error("EPERM"), { code: "EPERM" }),
      );
    } else {
      restart.mockRejectedValueOnce(new Error("boot failure"));
    }
    expect(await coordinator.runUpdate(next.version)).toMatchObject({
      outcome: "failed",
      message: mode === "rename" ? "applyUpdate failed: EPERM" : "restart failed: boot failure",
      rolledBack: false,
      daemonRecovered: mode === "rename",
    });
    expect(auto.canRollback).toBe(false);
    expect(rollbackUpdate).not.toHaveBeenCalled();
    expect(stages).not.toContain("rolling_back");
    expect(updateLogger.mock.calls.map(([event]) => event)).not.toContain("rollback");
  });

  it("退避後の復元失敗は適用エラーと復元エラーを両方記録する", async () => {
    const { auto, check, io } = await fixture();
    await check();
    const failure = new Error("restore refused");
    vi.spyOn(io.fs, "rename")
      .mockImplementationOnce(fs.rename)
      .mockRejectedValueOnce(new Error("install refused"))
      .mockRejectedValueOnce(failure);
    const { coordinator, updateLogger, stages } = rollbackScenario(auto);
    expect(await coordinator.runUpdate(next.version)).toMatchObject({
      outcome: "failed",
      message: "applyUpdate failed: install refused. Rollback failed: restore refused",
      rolledBack: false,
      daemonRecovered: false,
    });
    expect(auto.canRollback).toBe(true);
    expect(stages).toContain("rolling_back");
    expect(updateLogger).toHaveBeenCalledWith("rollback", { rollback: false, error: failure });
  });

  it("restores the old app after failed restart", async () => {
    const { auto, root, check } = await fixture();
    await check();
    const { coordinator, restart } = rollbackScenario(auto);
    restart.mockRejectedValueOnce(new Error("boot failure"));
    expect(await coordinator.runUpdate(next.version)).toMatchObject({
      outcome: "failed",
      rolledBack: true,
      daemonRecovered: true,
    });
    expect(await readBuild(root, systemIO, "darwin")).toEqual(boot);
  });
});

const pair = generateKeyPairSync("ed25519");
const pem = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
const keys = { release: pem };
function signed(bytes: Buffer) {
  return JSON.stringify({
    keyId: "release",
    signature: sign(null, bytes, pair.privateKey).toString("base64"),
  });
}
async function releaseFixture(image: boolean, externalLink = false, mode = "valid", win = false) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "linux-update-"));
  dirs.push(dataDir);
  const root = path.join(dataDir, "AnyProjects");
  const appImagePath = path.join(dataDir, "persistent.AppImage");
  const write = async (dir: string, build: typeof boot) => {
    await bundle(dir, build);
    await fs.rename(path.join(dir, "Contents/Resources"), path.join(dir, "resources"));
    if (win) {
      for (const file of [
        "AnyProjects.exe",
        "resources/app/native-bin/anyprojects-daemon-host.exe",
        "resources/app/native-bin/process-shim.exe",
        "resources/app/node_modules/better-sqlite3/build/Release/better_sqlite3.node",
      ]) {
        await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await fs.writeFile(path.join(dir, file), file.endsWith(".exe") ? "MZbin" : "bin");
      }
    } else await fs.writeFile(path.join(dir, "AnyProjects"), "bin", { mode: 0o755 });
  };
  await write(root, boot);
  await fs.writeFile(appImagePath, "old");
  if (image) {
    const bin = path.join(root, "resources/app/native-bin");
    await fs.mkdir(bin);
    await fs.copyFile(
      path.resolve(import.meta.dirname, "../../mcp-bridge/native-bin/process-shim"),
      path.join(bin, "process-shim"),
    );
    await stageRuntime(dataDir, root);
  }
  const asset = win
    ? "AnyProjects-2.0.0-win32-x64.zip"
    : `AnyProjects-2.0.0-linux-x64.${image ? "AppImage" : "tar.gz"}`;
  const sums = "SHA256SUMS.txt";
  const digest = createHash("sha256").update("new").digest("hex");
  const fetch = async (input: Parameters<fetchGlobal>[0]) => {
    const url = String(input);
    if (url.endsWith(asset) && mode !== "valid") throw new Error("Unexpected archive download");
    const payload = Buffer.from(`# version 2.0.0\n${digest}  ${asset}\n`);
    if (url.endsWith(".sig")) return new Response(mode === "invalid" ? "bad" : signed(payload));
    if (url.endsWith(sums)) return new Response(payload);
    if (url.endsWith(asset)) return new Response("new");
    return Response.json({
      tag_name: mode === "current" ? "v1.0.0" : "v2.0.0",
      assets: [
        { name: asset },
        { name: sums },
        ...(mode === "missing" ? [] : [{ name: `${sums}.sig` }]),
      ],
    });
  };
  const run = async (file: string, args: string[], cwd?: string) => {
    expect(file).not.toBe("/usr/bin/codesign");
    const dest = path.join(cwd ?? args[3] ?? "", image ? "squashfs-root" : "AnyProjects");
    await write(dest, next);
    if (externalLink) await fs.symlink("/tmp", path.join(dest, "escape"));
    return { stdout: "", stderr: "" };
  };
  const auto = new AutoUpdater(
    {
      platform: win ? "win32" : "linux",
      pinnedPublicKeys: mode === "empty" || mode === "current" ? {} : keys,
      ...(mode === "deb" ? { installKind: "deb" as const } : {}),
      arch: "x64",
      boot,
      repo: "test/repo",
      root,
      dataDir,
      ...(image ? { appImagePath } : {}),
    },
    {
      ...systemIO,
      fetch,
      run,
      ...(mode === "readonly"
        ? {
            fs: {
              ...fs,
              access: async () => {
                throw new Error("EROFS");
              },
            },
          }
        : {}),
    },
  );
  await auto.check(
    async () => makeStatus({ buildId: boot.buildId }),
    true,
    true,
    () => {},
  );
  return { auto, root, appImagePath, dataDir };
}
it.each([true, false])("Linux 更新と復元 AppImage=%s", async (image) => {
  const { auto, root, appImagePath } = await releaseFixture(image);
  expect(bundleRoot(path.join(root, "AnyProjects"), "linux")).toBe(root);
  await auto.apply(next.version);
  if (image) {
    expect(await readBuild(currentRuntime(path.dirname(root)), systemIO, "linux")).toEqual(next);
    expect((await fs.stat(appImagePath)).mode & 0o777).toBe(0o755);
    expect(await fs.readFile(appImagePath, "utf8")).toBe("new");
  }
  expect(await readBuild(root, systemIO, "linux")).toEqual(image ? boot : next);
  await auto.rollback();
  if (image)
    expect(await readBuild(currentRuntime(path.dirname(root)), systemIO, "linux")).toEqual(boot);
  expect(await readBuild(root, systemIO, "linux")).toEqual(boot);
  expect(await fs.readFile(appImagePath, "utf8")).toBe("old");
});
it.each([true, false])("Linux 外部リンクを拒否 AppImage=%s", async (image) => {
  await expect(releaseFixture(image, true)).rejects.toThrow("External bundle symlink");
});

it.each([true, false])(
  "Linux ダウンロード後の改変を交換前に検出する AppImage=%s",
  async (image) => {
    const { auto, root, appImagePath } = await releaseFixture(image);
    const base = path.join(path.dirname(root), "updates", next.version);
    const [stage] = await fs.readdir(base);
    const archive = path.join(
      base,
      stage ?? "",
      `AnyProjects-2.0.0-linux-x64.${image ? "AppImage" : "tar.gz"}`,
    );
    await fs.writeFile(archive, "tampered");
    await expect(auto.apply(next.version)).rejects.toThrow("SHA256 mismatch");
    expect(await readBuild(root, systemIO, "linux")).toEqual(boot);
    expect(await fs.readFile(appImagePath, "utf8")).toBe("old");
  },
);

it.each([
  ["invalid", "signature"],
  ["missing", "signature"],
  ["empty", "signature"],
  ["readonly", "readonly"],
  ["deb", "apt"],
])("Linux の手動更新は定期確認でもエラーや自動適用にならない %s", async (mode, reason) => {
  const { auto } = await releaseFixture(false, false, mode);
  for (const github of [false, true]) {
    expect(
      await auto.check(
        async () => makeStatus({ buildId: boot.buildId }),
        github,
        false,
        () => {},
      ),
    ).toBe(false);
    expect(auto.details).toMatchObject({ error: null, manualUpdate: reason });
    expect(auto.version).toBe(next.version);
    await expect(auto.validate(next.version)).rejects.toThrow(
      auto.manualGuidance ?? "missing guidance",
    );
  }
});
it("同じ版なら署名鍵の設定がなくても更新を案内しない", async () => {
  const { auto } = await releaseFixture(false, false, "current");
  expect(auto.version).toBeNull();
  expect(auto.details.manualUpdate).toBeUndefined();
  expect(auto.details.error).toBeNull();
});
it("署名鍵の切り替え、失効、改変、別バージョンの再利用を検査する", () => {
  const bytes = Buffer.from("# version 2.0.0\n");
  const envelope = signed(bytes);
  verifyReleaseSignature(bytes, envelope, "2.0.0", { ...keys, old: pem }, new Set(["old"]));
  for (const check of [
    () => verifyReleaseSignature(bytes, envelope, "2.0.0", keys, new Set(["release"])),
    () => verifyReleaseSignature(bytes, envelope, "2.0.0", {}, new Set()),
    () => verifyReleaseSignature(bytes, envelope, "2.0.1", keys, new Set()),
    () =>
      verifyReleaseSignature(
        Buffer.concat([bytes, Buffer.from("x")]),
        envelope,
        "2.0.0",
        keys,
        new Set(),
      ),
    () =>
      verifyReleaseSignature(
        Buffer.concat([bytes, bytes]),
        signed(Buffer.concat([bytes, bytes])),
        "2.0.0",
        keys,
        new Set(),
      ),
  ])
    expect(check).toThrow("signature");
});
it("deb は自己更新せず、apt 差し替え時のみドレインを要求する", async () => {
  const { auto, root } = await releaseFixture(false, false, "deb");
  expect(auto.details.manualUpdate).toBe("apt");
  await fs.writeFile(path.join(root, "resources/app/package.json"), JSON.stringify(next));
  const check = () =>
    auto.check(
      async () =>
        makeStatus({
          buildId: boot.buildId,
          phase: "running",
          activeTurnCount: 0,
          pendingPermissionCount: 0,
        }),
      true,
      false,
      () => {},
    );
  expect(await check()).toBe(false);
  expect(await check()).toBe(true);
  expect(auto.details.source).toBe("local_bundle");
  expect(auto.details.manualUpdate).toBeUndefined();
  await auto.validate(next.version);
});

it("Windows は署名検証後に別世代へ昇格しロールバック時にポインタを復元する", async () => {
  const { auto, root, dataDir } = await releaseFixture(false, false, "valid", true);
  expect(auto.installKind).toBe("win-portable");
  await auto.initialize();
  await auto.apply(next.version);
  expect(auto.windowsExecutable).toBe(path.join(dataDir, "runtime", "new", "AnyProjects.exe"));
  expect(await windowsCurrent(dataDir)).toMatchObject({ buildId: "new", previousBuildId: "old" });
  expect(await readBuild(root, systemIO, "win32")).toEqual(boot);
  await fs.writeFile(path.join(root, "unins000.exe"), "installer");
  const older = new AutoUpdater({
    root,
    dataDir,
    platform: "win32",
    arch: "x64",
    boot,
    repo: "test/repo",
  });
  expect(older.installKind).toBe("win-installer");
  await older.initialize();
  expect(older.windowsExecutable).toBe(auto.windowsExecutable);
  await auto.rollback();
  expect(await windowsCurrent(dataDir)).toMatchObject({ buildId: "old" });
});
it.each(["missing", "empty", "invalid"])("Windows は未検証の更新を適用しない %s", async (mode) => {
  const { auto, dataDir } = await releaseFixture(false, false, mode, true);
  expect(auto.details.manualUpdate).toBe("signature");
  await expect(auto.apply(next.version)).rejects.toThrow("signature");
  expect(await windowsCurrent(dataDir)).toBeNull();
});

it("Windows で検証後に変更された ZIP をドレイン後に拒否する", async () => {
  const { auto, dataDir } = await releaseFixture(false, false, "valid", true);
  await auto.initialize();
  const base = path.join(dataDir, "updates", next.version);
  const [stage] = await fs.readdir(base);
  if (!stage) throw new Error("Missing stage");
  await fs.writeFile(path.join(base, stage, "AnyProjects-2.0.0-win32-x64.zip"), "tampered");
  await expect(auto.apply(next.version)).rejects.toThrow("SHA256 mismatch");
  expect((await windowsCurrent(dataDir))?.buildId).toBe(boot.buildId);
});

it("notifies changed() only when update status meaningfully changes across idle polls", async () => {
  const { auto, root } = await fixture();
  const changed = vi.fn();
  const currentStatus = async () => makeStatus({ buildId: boot.buildId });

  // Local 15s poll with no changes must not fire changed().
  expect(await auto.check(currentStatus, false, false, changed)).toBe(false);
  expect(await auto.check(currentStatus, false, false, changed)).toBe(false);
  expect(changed).not.toHaveBeenCalled();

  // When a new local bundle appears on disk, changed() fires once.
  await bundle(root, next);
  expect(await auto.check(currentStatus, false, false, changed)).toBe(false);
  expect(changed).toHaveBeenCalledTimes(1);

  // 延期理由の変更だけを通知し、同じ理由のポーリングは通知しない。
  await auto.setEnabled(false);
  expect(await auto.check(currentStatus, false, false, changed)).toBe(false);
  expect(auto.details.deferredReason).toBe("disabled");
  await auto.check(currentStatus, false, false, changed);
  expect(changed).toHaveBeenCalledTimes(2);

  await auto.setEnabled(true);
  expect(auto.details.deferredReason).toBeUndefined();
  // Reverting disk bundle back to boot clears candidate and fires changed() once.
  await bundle(root, boot);
  expect(await auto.check(currentStatus, false, false, changed)).toBe(false);
  expect(changed).toHaveBeenCalledTimes(3);
  expect(auto.details.deferredReason).toBeUndefined();

  // GitHub check transitions checking false -> true -> false, notifying on both transitions.
  changed.mockClear();
  expect(await auto.check(currentStatus, true, false, changed)).toBe(false);
  expect(changed).toHaveBeenCalledTimes(2);
});
