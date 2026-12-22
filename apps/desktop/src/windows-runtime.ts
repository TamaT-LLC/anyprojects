import * as fs from "node:fs/promises";
import path from "node:path";
import { compareSemver, semver } from "./version.js";

interface Pointer {
  version: 1;
  buildId: string;
  appVersion: string;
  runtimeDir: string;
  previousBuildId?: string;
  updatedAt: number;
}
const validId = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9_-]{0,127}$/i;
const baseDir = (dataDir: string) => path.join(dataDir, "runtime");
class RuntimeValidationError extends Error {}

function validateVersion(version: string) {
  try {
    semver(version);
  } catch (cause) {
    throw new RuntimeValidationError("Invalid runtime version", { cause });
  }
}

async function metadata(root: string) {
  if (!(await fs.lstat(root)).isDirectory())
    throw new RuntimeValidationError("Invalid runtime directory");
  const { buildId, version } =
    JSON.parse(await fs.readFile(path.join(root, "resources/app/package.json"), "utf8")) ?? {};
  if (typeof buildId !== "string" || !validId.test(buildId) || typeof version !== "string")
    throw new RuntimeValidationError("Invalid Windows runtime");
  validateVersion(version);
  for (const file of [
    "AnyProjects.exe",
    "resources/app/server/cli.js",
    "resources/app/desktop/main.js",
    "resources/app/native-bin/anyprojects-daemon-host.exe",
  ]) {
    const target = path.join(root, file);
    const info = await fs.lstat(target);
    if (!info.isFile() || info.size === 0)
      throw new RuntimeValidationError("Incomplete Windows runtime");
    if (file.endsWith(".exe")) {
      const handle = await fs.open(target, "r");
      try {
        const magic = Buffer.alloc(2);
        await handle.read(magic);
        if (magic.toString("hex") !== "4d5a")
          throw new RuntimeValidationError("Invalid Windows executable");
      } finally {
        await handle.close();
      }
    }
  }
  return { buildId, appVersion: version };
}
async function readPointer(dataDir: string): Promise<Pointer | null> {
  const base = baseDir(dataDir);
  const raw = await fs
    .readFile(path.join(base, "current.json"), "utf8")
    .catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
  if (raw === null) return null;
  const p: Pointer = JSON.parse(raw);
  if (
    p?.version !== 1 ||
    typeof p.appVersion !== "string" ||
    typeof p.buildId !== "string" ||
    !validId.test(p.buildId) ||
    (p.previousBuildId !== undefined &&
      (typeof p.previousBuildId !== "string" || !validId.test(p.previousBuildId))) ||
    !Number.isSafeInteger(p.updatedAt) ||
    p.runtimeDir !== path.join(base, p.buildId)
  )
    throw new RuntimeValidationError("Invalid Windows runtime pointer");
  validateVersion(p.appVersion);
  return p;
}

// JSON・スキーマ・実行ファイルの検証失敗と、欠損・種別不一致だけを復旧対象にする。
function isStructuralDamage(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === undefined)
    return error instanceof SyntaxError || error instanceof RuntimeValidationError;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

async function matchesBuild(dir: string, build: Pick<Pointer, "buildId" | "appVersion">) {
  try {
    const actual = await metadata(dir);
    return actual.buildId === build.buildId && actual.appVersion === build.appVersion;
  } catch (error) {
    if (!isStructuralDamage(error)) throw error;
    return false;
  }
}

export async function windowsCurrent(dataDir: string): Promise<Pointer | null> {
  const p = await readPointer(dataDir);
  if (!p) return null;
  const actual = await metadata(p.runtimeDir);
  if (actual.buildId !== p.buildId || actual.appVersion !== p.appVersion)
    throw new Error("Windows runtime mismatch");
  return p;
}
async function publish(dataDir: string, p: Pointer) {
  const base = baseDir(dataDir);
  const tmp = await fs.mkdtemp(path.join(base, ".switch-"));
  try {
    const file = path.join(tmp, "current.json.tmp");
    await fs.writeFile(file, JSON.stringify(p), { flag: "wx" });
    await fs.rename(file, path.join(base, "current.json"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}
export async function collectWindowsRuntimes(
  dataDir: string,
  current: Pointer,
  activeDaemonBuildId?: string,
  remove = fs.rm,
) {
  const keep = new Set(
    [current.buildId, current.previousBuildId, activeDaemonBuildId].map((id) => id?.toLowerCase()),
  );
  const base = baseDir(dataDir);
  for (const item of await fs.readdir(base, { withFileTypes: true })) {
    if (!item.isDirectory() || !validId.test(item.name) || keep.has(item.name.toLowerCase()))
      continue;
    try {
      await remove(path.join(base, item.name), { recursive: true, force: true });
    } catch (e) {
      if (
        !["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")
      )
        throw e;
    }
  }
}

// 呼び出し元は Electron の単一起動ロックを保持する。更新失敗時のみ明示的に旧版へ戻す。
export async function stageWindowsRuntime(dataDir: string, source: string, expectedId?: string) {
  const base = baseDir(dataDir);
  await fs.mkdir(base, { recursive: true });
  if (!(await fs.lstat(base)).isDirectory()) throw new Error("Invalid runtime root");
  const build = await metadata(source);
  if (expectedId && build.buildId !== expectedId) throw new Error("Unexpected release build");
  // 起動時だけ破損を復旧する。通常の参照やロールバックでは検証を緩めない。
  let previous: Pointer | null = null;
  let repair: Pointer | null = null;
  const pointer = await readPointer(dataDir).catch((error: unknown) => {
    if (!isStructuralDamage(error)) throw error;
    console.warn("Windows の現行世代の記録が破損しているため配布物から復旧します", error);
    return null;
  });
  if (pointer) {
    if (await matchesBuild(pointer.runtimeDir, pointer)) previous = pointer;
    else if (pointer.buildId === build.buildId && pointer.appVersion === build.appVersion)
      repair = pointer;
    else console.warn("Windows の現行世代が破損しているため配布物から復旧します");
  }
  if (previous) {
    if (compareSemver(build.appVersion, previous.appVersion) <= 0) {
      if (expectedId) throw new Error("Newer runtime already installed");
      return previous;
    }
    if (previous.buildId === build.buildId) throw new Error("Conflicting runtime version");
  }
  const runtimeDir = path.join(base, build.buildId);
  if (path.resolve(source) !== path.resolve(runtimeDir)) {
    const relative = path.relative(source, base);
    if (
      !relative ||
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
    )
      throw new Error("Runtime directory inside application");
    const tmp = await fs.mkdtemp(path.join(base, ".stage-"));
    try {
      await fs.cp(source, tmp, {
        recursive: true,
        filter: async (file) => {
          if ((await fs.lstat(file)).isSymbolicLink())
            throw new Error("Unexpected Windows runtime link");
          return true;
        },
      });
      // 旧ディレクトリを消す前にコピーを検証する。使用中で移動できなければ中断する。
      if (!(await matchesBuild(tmp, build))) throw new Error("Incomplete staged runtime");
      const existing = await fs.lstat(runtimeDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!existing) await fs.rename(tmp, runtimeDir);
      else if (!existing.isDirectory()) throw new Error("Invalid runtime directory");
      else if (!(await matchesBuild(runtimeDir, build))) {
        const quarantine = await fs.mkdtemp(path.join(base, ".broken-"));
        const broken = path.join(quarantine, "runtime");
        await fs.rename(runtimeDir, broken);
        try {
          await fs.rename(tmp, runtimeDir);
        } catch (error) {
          await fs.rename(broken, runtimeDir);
          throw error;
        }
        await fs.rm(quarantine, { recursive: true, force: true }).catch(() => undefined);
      } else if (expectedId) throw new Error("Release directory already exists");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
  const actual = await metadata(runtimeDir);
  if (actual.buildId !== build.buildId || actual.appVersion !== build.appVersion)
    throw new Error("Unexpected runtime generation");
  if (repair) return repair;
  const current: Pointer = {
    version: 1,
    ...build,
    runtimeDir,
    updatedAt: Date.now(),
    ...(previous ? { previousBuildId: previous.buildId } : {}),
  };
  await publish(dataDir, current);
  return current;
}
export async function restoreWindowsRuntime(dataDir: string, failed: string) {
  const p = await windowsCurrent(dataDir);
  if (!p?.previousBuildId || p.buildId !== failed || !validId.test(p.previousBuildId))
    throw new Error("Rollback unavailable");
  const runtimeDir = path.join(baseDir(dataDir), p.previousBuildId);
  const build = await metadata(runtimeDir);
  if (build.buildId !== p.previousBuildId) throw new Error("Rollback mismatch");
  await publish(dataDir, { version: 1, ...build, runtimeDir, updatedAt: Date.now() });
}
