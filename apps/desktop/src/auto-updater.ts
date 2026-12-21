import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DaemonStatusSnapshot } from "@anyprojects/contracts";
import { resolveLoginShellPath } from "./login-shell.js";
import type { DesktopActionResult, UpdateDetails } from "./preload.js";

function semver(value: string) {
  const match =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/.exec(
      value,
    );
  const pre = match?.[4]?.split(".");
  if (!match || value.includes("_") || pre?.some((x) => /^0\d+$/.test(x)))
    throw new Error("Invalid release version");
  return { core: match.slice(1, 4), pre };
}
export function compareSemver(a: string, b: string) {
  const left = semver(a),
    right = semver(b);
  function compare(x: string, y: string) {
    if (x === y) return 0;
    const n = /^\d+$/;
    if (n.test(x) && n.test(y)) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (n.test(x) !== n.test(y)) return n.test(x) ? -1 : 1;
    return x < y ? -1 : 1;
  }
  for (const [i, x] of left.core.entries()) {
    const diff = compare(x, right.core[i] ?? "");
    if (diff) return diff;
  }
  if (!left.pre || !right.pre) return left.pre ? -1 : right.pre ? 1 : 0;
  for (const [i, x] of left.pre.entries()) {
    const y = right.pre[i];
    if (y === undefined) return 1;
    const diff = compare(x, y);
    if (diff) return diff;
  }
  return left.pre.length === right.pre.length ? 0 : -1;
}

export function bundleRoot(executable: string, platform: NodeJS.Platform = process.platform) {
  if (platform === "linux") return path.dirname(executable);
  const root = path.resolve(executable, "../../..");
  return root.endsWith(".app") && path.dirname(executable) === path.join(root, "Contents/MacOS")
    ? root
    : null;
}

export const systemIO = {
  fs,
  fetch: globalThis.fetch,
  now: Date.now,
  async run(file: string, args: string[], cwd?: string) {
    const env =
      file === "gh"
        ? { ...process.env, PATH: await resolveLoginShellPath(), GH_PROMPT_DISABLED: "1" }
        : process.env;
    return promisify(execFile)(file, args, {
      cwd,
      env,
      timeout: 300000,
      maxBuffer: 8 * 1024 * 1024,
    });
  },
};
type IO = typeof systemIO;
type Build = { version: string; buildId: string; fingerprintOnly?: true };
export async function readBuild(
  root: string,
  io: IO = systemIO,
  platform: NodeJS.Platform = process.platform,
): Promise<Build> {
  const dir = path.join(root, platform === "linux" ? "resources/app" : "Contents/Resources/app");
  const { version, buildId } = JSON.parse(
    await io.fs.readFile(path.join(dir, "package.json"), "utf8"),
  );
  const server = await io.fs.stat(path.join(dir, "server/cli.js"));
  const main = await io.fs.stat(path.join(dir, "desktop/main.js"));
  if (
    typeof version !== "string" ||
    !version ||
    !server.isFile() ||
    !main.isFile() ||
    !server.size ||
    !main.size
  )
    throw new Error("Incomplete application bundle");
  return {
    version,
    ...(typeof buildId === "string" && buildId
      ? { buildId }
      : { buildId: `${version}-${server.mtimeMs}-${server.size}`, fingerprintOnly: true }),
  };
}

async function verifyLinks(io: IO, root: string) {
  if (!(await io.fs.lstat(root)).isDirectory()) throw new Error("Invalid app directory");
  const base = await io.fs.realpath(root);
  async function visit(dir: string) {
    for (const item of await io.fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) await visit(file);
      else if (item.isSymbolicLink()) {
        const link = await io.fs.readlink(file);
        if (
          path.isAbsolute(link) ||
          !path.resolve(dir, link).startsWith(`${base}/`) ||
          !(await io.fs.realpath(file)).startsWith(`${base}/`)
        )
          throw new Error("External bundle symlink");
      }
    }
  }
  await visit(base);
}
const codesign = "/usr/bin/codesign";
async function verifyApp(io: IO, app: string, platform: NodeJS.Platform, current?: string) {
  await verifyLinks(io, app);
  if (platform === "linux") {
    await io.fs.access(path.join(app, "AnyProjects"), fs.constants.X_OK);
    return;
  }
  if (platform !== "darwin") throw new Error("Unsupported platform");
  await io.run(codesign, ["--verify", "--deep", "--strict", app]);
  async function identity(file: string) {
    const { stderr } = await io.run(codesign, ["-dv", "--verbose=2", file]);
    const team = /^TeamIdentifier=(.+)$/m.exec(stderr)?.[1];
    if (!/^Identifier=com\.tamat\.anyprojects$/m.test(stderr) || !team)
      throw new Error("Invalid application identity");
    return team;
  }
  const next = await identity(app);
  if (current === undefined) return;
  const team = await identity(current);
  if (team !== "not set" && team !== next) throw new Error("TeamIdentifier mismatch");
}
type Candidate = Build &
  (
    | { source: "local_bundle" }
    | { source: "github_release"; dir: string; app: string; archive: string; expected: string }
  );
interface Options {
  platform?: "darwin" | "linux";
  appImagePath?: string;
  root: string;
  dataDir: string;
  boot: Build;
  repo: string;
  arch: string;
}
const remove = { recursive: true, force: true };
const authFailure = (status: number) => [401, 403, 404].includes(status);
async function archiveDigest(io: IO, archive: string) {
  const hash = createHash("sha256");
  const handle = await io.fs.open(archive, "r");
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

const stageName = /^stage-[a-zA-Z0-9]{6}$/;

// 再起動前のステージも対象にし、別用途のファイルやリンクはたどらない。
async function pruneStages(io: IO, updates: string, keep: string) {
  for (const version of await io.fs.readdir(updates, { withFileTypes: true })) {
    if (!version.isDirectory()) continue;
    try {
      semver(version.name);
    } catch {
      continue;
    }
    const base = path.join(updates, version.name);
    for (const entry of await io.fs.readdir(base, { withFileTypes: true })) {
      const stage = path.join(base, entry.name);
      if (stage !== keep && entry.isDirectory() && stageName.test(entry.name)) {
        await io.fs.rm(stage, remove);
      }
    }
    if (base !== path.dirname(keep)) {
      await io.fs.rmdir(base).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
      });
    }
  }
}

async function extractTar(io: IO, archive: string, destination: string) {
  await io.run("/usr/bin/tar", [
    "-xzf",
    archive,
    "-C",
    destination,
    "--no-same-owner",
    "--no-same-permissions",
  ]);
  return path.join(destination, "AnyProjects");
}

async function stageRelease(
  opts: Options,
  io: IO,
  previous: Candidate | null,
): Promise<Candidate | null> {
  const { repo, arch, boot } = opts;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some((x) => x === "." || x === ".."))
    throw new Error("Invalid update repository");
  const endpoint = `repos/${repo}/releases/latest`;
  const response = await io.fetch(`https://api.github.com/${endpoint}`, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(15000),
  });
  const privateRepo = authFailure(response.status);
  if (!response.ok && !privateRepo) throw new Error(`GitHub HTTP ${response.status}`);
  const release = privateRepo
    ? JSON.parse((await io.run("gh", ["api", endpoint])).stdout)
    : await response.json();
  const tag = release.tag_name;
  if (typeof tag !== "string" || compareSemver(tag, boot.version) <= 0) return null;
  const version = tag.replace(/^v/, "");
  const platform = opts.platform ?? process.platform;
  const extension = platform === "linux" ? (opts.appImagePath ? "AppImage" : "tar.gz") : "zip";
  const asset = `AnyProjects-${version}-${platform}-${arch}.${extension}`;
  const sums = "SHA256SUMS.txt";
  const assets = [asset, sums];
  if (!assets.every((name) => release.assets.some((a: { name: string }) => a.name === name)))
    throw new Error("Missing release assets");
  if (previous?.source === "github_release" && previous.version === version) {
    try {
      await verifyApp(io, previous.app, platform, opts.root);
      if (platform === "linux" && (await archiveDigest(io, previous.archive)) !== previous.expected)
        throw new Error("SHA256 mismatch");
      const build = await readBuild(previous.app, io, platform);
      if (build.version === version && build.buildId === previous.buildId) return previous;
    } catch {
      // 消失・破損時はダウンロードからやり直す。
    }
  }
  const base = path.join(opts.dataDir, "updates", version);
  await io.fs.mkdir(base, { recursive: true, mode: 0o700 });
  const dir = await io.fs.mkdtemp(path.join(base, "stage-"));
  try {
    const download = async (names: string[]) => {
      let useGh = privateRepo;
      if (!useGh) {
        for (const name of names) {
          const res = await io.fetch(
            `https://github.com/${repo}/releases/download/${tag}/${name}`,
            {
              signal: AbortSignal.timeout(300000),
            },
          );
          if (authFailure(res.status)) {
            useGh = true;
            break;
          }
          if (!res.ok) throw new Error(`Download HTTP ${res.status}`);
          if (!res.body) throw new Error("Empty download");
          await io.fs.writeFile(path.join(dir, name), res.body, {
            mode: 0o600,
          });
        }
      }
      if (useGh)
        await io.run("gh", [
          "release",
          "download",
          tag,
          "--repo",
          repo,
          ...names.flatMap((name) => ["-p", name]),
          "--dir",
          dir,
          "--clobber",
        ]);
    };
    // 再起動後も、GitHub から新たに取得したチェックサムと照合してからアーカイブを再利用する。
    const cached = (await io.fs.readdir(base, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && stageName.test(entry.name))
      .map((entry) => path.join(base, entry.name))
      .filter((file) => file !== dir);
    await download(cached.length ? [sums] : assets);
    const archive = path.join(dir, asset);
    const lines = (await io.fs.readFile(path.join(dir, sums), "utf8"))
      .split(/\r?\n/)
      .map((line) => /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line))
      .filter((m) => m?.[2] === asset);
    const expected = lines.length === 1 ? lines[0]?.[1]?.toLowerCase() : undefined;
    if (!expected) throw new Error("SHA256 mismatch");
    let reused = false;
    if (cached.length) {
      for (const stage of cached) {
        const prior = path.join(stage, asset);
        try {
          if (!(await io.fs.lstat(prior)).isFile() || (await archiveDigest(io, prior)) !== expected)
            continue;
          await io.fs.copyFile(prior, archive, fs.constants.COPYFILE_EXCL);
          reused = true;
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (!reused) await download([asset]);
    }
    if ((await archiveDigest(io, archive)) !== expected) throw new Error("SHA256 mismatch");
    const extracted = path.join(dir, "extracted");
    await io.fs.mkdir(extracted, { mode: 0o700 });
    let app: string;
    if (platform === "linux") {
      if (opts.appImagePath) {
        await io.fs.chmod(archive, 0o755);
        await io.run(archive, ["--appimage-extract"], extracted);
        app = path.join(extracted, "squashfs-root");
      } else {
        app = await extractTar(io, archive, extracted);
      }
    } else {
      await io.run("/usr/bin/ditto", ["-x", "-k", archive, extracted]);
      app = path.join(extracted, "AnyProjects.app");
    }
    await verifyApp(io, app, platform, opts.root);
    const build = await readBuild(app, io, platform);
    if (build.version !== version) throw new Error("Release version mismatch");

    return { ...build, source: "github_release", dir, app, archive, expected };
  } catch (error) {
    await io.fs.rm(dir, remove);
    throw error;
  }
}

export class AutoUpdater {
  private candidate: Candidate | null = null;
  private enabled = true;
  private checking = false;
  private idleBuild: string | null = null;
  private suppressed: string | null = null;
  private error: string | null = null;
  private checked: number | null = null;
  private backup = false;
  private installed = false;
  private readonly settings: string;
  private readonly platform: "darwin" | "linux";
  private swapDir: string | null = null;
  constructor(
    private readonly opts: Options,
    private readonly io: IO = systemIO,
  ) {
    const platform = opts.platform ?? process.platform;
    if (platform !== "darwin" && platform !== "linux") throw new Error("Unsupported platform");
    this.platform = platform;
    const image = platform === "linux" ? (opts.appImagePath ?? process.env["APPIMAGE"]) : undefined;
    if (image && !path.isAbsolute(image)) throw new Error("Invalid AppImage path");
    this.opts = { ...opts, platform, ...(image ? { appImagePath: image } : {}) };
    this.settings = path.join(opts.dataDir, "desktop-updater.json");
  }
  private async cleanStaleRollback() {
    if (this.platform === "linux") return;
    const { root, boot } = this.opts;
    const backup = `${root}.rollback`;
    if (this.backup) throw new Error("Rollback in progress");
    const stat = await this.io.fs.lstat(backup).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error("Unexpected rollback path");
    // 退避版は破損している場合があるため、現行版の実体と署名だけを検証する。
    const current = await readBuild(root, this.io, this.platform);
    if (current.buildId !== boot.buildId) throw new Error("Installed build changed");
    await verifyApp(this.io, root, this.platform);
    const latest = await this.io.fs.lstat(backup);
    if (!latest.isDirectory() || latest.ino !== stat.ino || latest.dev !== stat.dev)
      throw new Error("Rollback path changed");
    await this.io.fs.rm(backup, remove);
  }
  async initialize() {
    try {
      await this.cleanStaleRollback();
    } catch (error) {
      this.error = String(error);
    }
    try {
      this.enabled =
        JSON.parse(await this.io.fs.readFile(this.settings, "utf8")).autoApplyLocalBuilds === true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        this.enabled = false;
        this.error = String(e);
      }
    }
  }
  get details(): UpdateDetails {
    const c = this.candidate;
    return {
      bootVersion: this.opts.boot.version,
      bootBuildId: this.opts.boot.buildId,
      autoApplyLocalBuilds: this.enabled,
      checking: this.checking,
      lastCheckedAt: this.checked,
      error: this.error,
      ...(c ? { source: c.source, buildId: c.buildId } : {}),
    };
  }
  get version() {
    return this.candidate?.version ?? null;
  }
  async setEnabled(enabled: boolean): Promise<DesktopActionResult> {
    try {
      await this.io.fs.mkdir(this.opts.dataDir, { recursive: true, mode: 0o700 });
      await this.io.fs.writeFile(this.settings, JSON.stringify({ autoApplyLocalBuilds: enabled }), {
        mode: 0o600,
      });
      this.enabled = enabled;
      this.idleBuild = null;
      this.suppressed = null;
      return { ok: true };
    } catch (e) {
      this.error = String(e);
      return { ok: false, message: this.error };
    }
  }
  async check(
    getStatus: () => Promise<DaemonStatusSnapshot>,
    github: boolean,
    manual: boolean,
    changed: () => void,
  ) {
    if (this.checking) return false;
    this.checking = true;
    try {
      if (github) {
        this.checked = this.io.now();
        if (manual) this.error = null;
        changed();
      }
      const disk = await readBuild(this.opts.root, this.io, this.platform);
      const status = await getStatus();
      if (
        disk.buildId !== this.opts.boot.buildId ||
        (!disk.fingerprintOnly && status.buildId !== disk.buildId)
      ) {
        if (this.candidate?.source === "github_release")
          await this.io.fs.rm(this.candidate.dir, remove);
        this.candidate = { source: "local_bundle", ...disk };
        const idle =
          this.enabled &&
          status.phase === "running" &&
          status.activeTurnCount === 0 &&
          status.pendingPermissionCount === 0 &&
          this.suppressed !== disk.buildId;
        // 起動済みのビルドなら、ディスク差し替えの安定待ちは不要。
        const staleDaemonOnly =
          disk.buildId === this.opts.boot.buildId &&
          !disk.fingerprintOnly &&
          status.buildId !== disk.buildId;
        const apply = idle && (staleDaemonOnly || this.idleBuild === disk.buildId);
        this.idleBuild = idle ? disk.buildId : null;
        return apply;
      }
      this.idleBuild = null;
      if (this.candidate?.source === "local_bundle") this.candidate = null;
      if (github) {
        const next = await stageRelease(this.opts, this.io, this.candidate);
        if (next === this.candidate) return false;
        const previous = this.candidate;
        this.candidate = next;
        if (next?.source === "github_release") {
          await pruneStages(this.io, path.join(this.opts.dataDir, "updates"), next.dir);
        } else if (previous?.source === "github_release") {
          await this.io.fs.rm(previous.dir, remove);
        }
      }
      return false;
    } catch (e) {
      this.idleBuild = null;
      if (manual) this.error = String(e);
      throw e;
    } finally {
      this.checking = false;
      changed();
    }
  }
  matchesBuild(status: DaemonStatusSnapshot) {
    return this.candidate?.fingerprintOnly === true || status.buildId === this.candidate?.buildId;
  }
  get canRestartAfterFailure() {
    // ローカル更新には退避版がないため、停止後の失敗時も現行パスから復帰する。
    return !this.backup;
  }
  async validate(version: string) {
    const c = this.candidate;
    const { root, boot } = this.opts;
    if (!c || c.version !== version || this.backup) throw new Error("Update unavailable");
    const disk = await readBuild(root, this.io, this.platform);
    if (c.source === "local_bundle") {
      if (disk.buildId !== c.buildId) throw new Error("Local build changed");
      if (this.platform === "linux") await verifyApp(this.io, root, this.platform);
      else await this.io.run(codesign, ["--verify", "--deep", "--strict", root]);
      return;
    }
    if (disk.buildId !== boot.buildId) throw new Error("Installed build changed");
    await verifyApp(this.io, c.app, this.platform, root);
    if ((await readBuild(c.app, this.io, this.platform)).buildId !== c.buildId)
      throw new Error("Staged build changed");
    if (this.platform === "linux") {
      const target = this.opts.appImagePath ?? root;
      if (
        !this.opts.appImagePath &&
        (path.resolve(this.opts.dataDir) === path.resolve(root) ||
          path.resolve(this.opts.dataDir).startsWith(path.resolve(root) + path.sep))
      )
        throw new Error("Data directory inside installation. Please update manually.");
      const stat = await this.io.fs.lstat(target);
      if (this.opts.appImagePath ? !stat.isFile() : !stat.isDirectory())
        throw new Error("Unexpected installation path");
      if (
        !(await this.io.fs.lstat(c.archive)).isFile() ||
        (await archiveDigest(this.io, c.archive)) !== c.expected
      )
        throw new Error("SHA256 mismatch");
      await this.io.fs.access(path.dirname(target), fs.constants.W_OK).catch(() => {
        throw new Error("Installation directory is read-only. Please update manually.");
      });
    } else await this.io.fs.access(path.dirname(root), fs.constants.W_OK);
    await this.cleanStaleRollback();
  }
  async apply(version: string) {
    // ドレイン中にバンドルやステージが変更されていないことを再確認する。
    await this.validate(version);
    const c = this.candidate;
    if (c?.source !== "github_release") return;
    const { root } = this.opts;
    const fs = this.io.fs;
    if (this.platform === "linux") {
      const image = this.opts.appImagePath;
      const target = image ?? root;
      const dir = await fs.mkdtemp(path.join(path.dirname(target), ".anyprojects-update-"));
      const staged = path.join(dir, "new"),
        old = path.join(dir, "old");
      this.swapDir = dir;
      try {
        if (image) {
          await fs.copyFile(c.archive, staged, fs.constants.COPYFILE_EXCL);
          if ((await archiveDigest(this.io, staged)) !== c.expected)
            throw new Error("SHA256 mismatch");
          await fs.chmod(staged, 0o755);
          await fs.link(target, old);
        } else {
          await fs.rename(await extractTar(this.io, c.archive, dir), staged);
          await verifyApp(this.io, staged, this.platform);
          if ((await readBuild(staged, this.io, this.platform)).buildId !== c.buildId)
            throw new Error("Staged build changed");
          await fs.rename(target, old);
        }
        this.backup = true;
        await fs.rename(staged, target);
        this.installed = true;
      } finally {
        if (!this.backup) {
          await fs.rm(dir, remove);
          this.swapDir = null;
        }
      }
      return;
    }
    await fs.rename(root, `${root}.rollback`);
    this.backup = true;
    await fs.rename(c.app, root);
    this.installed = true;
    await verifyApp(this.io, root, this.platform, `${root}.rollback`);
  }
  async rollback() {
    const { root } = this.opts;
    const c = this.candidate;
    if (!this.backup || c?.source !== "github_release") throw new Error("No backup available");
    if (this.swapDir) {
      const target = this.opts.appImagePath ?? root;
      if (this.installed && !this.opts.appImagePath)
        await this.io.fs.rename(target, path.join(this.swapDir, "failed"));
      await this.io.fs.rename(path.join(this.swapDir, "old"), target);
      this.backup = false;
      this.installed = false;
      await this.io.fs.rm(this.swapDir, remove);
      this.swapDir = null;
      return;
    }
    if (this.installed) {
      await this.io.fs.rename(root, c.app);
      this.installed = false;
    }
    await this.io.fs.rename(`${root}.rollback`, root);
    this.backup = false;
  }
  resetIdle() {
    this.idleBuild = null;
  }
  failed(message?: string) {
    this.suppressed = this.candidate?.buildId ?? null;
    this.idleBuild = null;
    this.error = message ?? null;
  }
  async completed() {
    const c = this.candidate;
    this.candidate = null;
    this.error = null;
    this.idleBuild = null;
    if (c?.source === "github_release") {
      if (this.swapDir) await this.io.fs.rm(this.swapDir, remove);
      else if (this.platform === "darwin")
        await this.io.fs.rm(`${this.opts.root}.rollback`, remove);
      this.swapDir = null;
      this.backup = false;
      this.installed = false;
      await this.io.fs.rm(c.dir, remove);
    }
  }
}
