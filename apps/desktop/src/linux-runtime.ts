import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { compareSemver, semver } from "./version.js";

const generation = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const currentRuntime = (dataDir: string) => path.join(dataDir, "runtime", "current");
export const runtimeShim = (root: string) =>
  path.join(root, "resources/app/native-bin/process-shim");

async function withLock<T>(base: string, shim: string, work: () => Promise<T>) {
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(base);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error("Unsafe runtime directory");
  const lock = path.join(base, ".lock");
  const fd = await fs.open(
    lock,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
    0o600,
  );
  await fd.close();
  const deadline = Date.now() + 120000;
  do {
    const child = spawn(shim, ["--flock", lock, "--owner-pid", String(process.pid)], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const closed = once(child, "close");
    try {
      const status = await Promise.race([
        once(child.stdout, "data").then(([data]) => String(data).trim()),
        closed.then(() => ""),
      ]);
      if (status === "ACQUIRED") return await work();
      if (status !== "BUSY") throw new Error("Runtime lock failed");
    } finally {
      child.stdin.end();
      await closed;
    }
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error("Runtime lock timed out");
}

async function metadata(dir: string) {
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error("Invalid runtime directory");
  const { version, buildId } = JSON.parse(
    await fs.readFile(path.join(dir, "resources/app/package.json"), "utf8"),
  ) as { version: string; buildId: string };
  semver(version);
  if (typeof buildId !== "string" || !generation.test(buildId) || buildId === "current")
    throw new Error("Invalid runtime build ID");
  await fs.access(path.join(dir, "AnyProjects"), fs.constants.X_OK);
  await fs.access(path.join(dir, "resources/app/server/cli.js"), fs.constants.R_OK);
  return { version, buildId };
}

async function readCurrent(base: string, repairId?: string) {
  const target = await fs.readlink(path.join(base, "current")).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (target === null) return null;
  if (!generation.test(target)) throw new Error("Invalid runtime symlink");
  const active = await metadata(path.join(base, target)).catch((error) => {
    // 同じ世代の配布物があるときだけ修復する。他世代の版が不明なら巻き戻さない。
    if (target === repairId) return null;
    throw error;
  });
  if (!active) return null;
  if (active.buildId !== target) throw new Error("Runtime generation mismatch");
  return active;
}

async function switchLink(base: string, buildId: string) {
  const tmp = await fs.mkdtemp(path.join(base, ".switch-"));
  try {
    await fs.symlink(buildId, path.join(tmp, "link"));
    await fs.rename(path.join(tmp, "link"), path.join(base, "current"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export async function stageRuntime(
  dataDir: string,
  source: string,
  shim = runtimeShim(source),
  protectedBuildIds: readonly string[] = [],
) {
  const base = path.dirname(currentRuntime(dataDir));
  return withLock(base, shim, async () => {
    const next = await metadata(source);
    const active = await readCurrent(base, next.buildId);
    if (active && compareSemver(active.version, next.version) >= 0)
      return { changed: false, active, previous: active };
    const dest = path.join(base, next.buildId);
    const tmp = await fs.mkdtemp(path.join(base, ".staging-"));
    try {
      await fs.cp(source, tmp, { recursive: true, verbatimSymlinks: true });
      const copy = await metadata(tmp);
      if (copy.buildId !== next.buildId || copy.version !== next.version)
        throw new Error("Runtime changed during staging");
      // クラッシュ後の再試行や復元後の再インストールでは同一世代が残り得る。
      const prior = await fs.lstat(dest).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
        return null;
      });
      if (prior) {
        if (!prior.isDirectory() || protectedBuildIds.includes(next.buildId))
          throw new Error("Cannot replace protected runtime");
        const existing = await metadata(dest).catch(() => null);
        if (existing && (existing.buildId !== next.buildId || existing.version !== next.version))
          throw new Error("Runtime ID collision");
        // メタデータのみ一致する残骸をそのまま有効化しない。
        await fs.rm(dest, { recursive: true });
      }
      await fs.rename(tmp, dest);
      await switchLink(base, next.buildId);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
    for (const entry of await fs.readdir(base, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        entry.name === active?.buildId ||
        entry.name === next.buildId ||
        protectedBuildIds.includes(entry.name)
      )
        continue;
      const dir = path.join(base, entry.name);
      if (
        entry.name.startsWith(".staging-") ||
        // current の修復中は直前の世代を判別できない。次回の世代交代まで保存する。
        (active && (await metadata(dir).catch(() => null))?.buildId === entry.name)
      )
        await fs.rm(dir, { force: true, recursive: true }).catch(() => undefined);
    }
    return { changed: true, active: next, previous: active };
  });
}

export async function restoreRuntime(
  dataDir: string,
  shim: string,
  failed: string,
  previous: string,
) {
  const base = path.dirname(currentRuntime(dataDir));
  await withLock(base, shim, async () => {
    if (
      (await readCurrent(base))?.buildId !== failed ||
      !generation.test(previous) ||
      (await metadata(path.join(base, previous))).buildId !== previous
    )
      throw new Error("Runtime changed since update");
    await switchLink(base, previous);
  });
}
