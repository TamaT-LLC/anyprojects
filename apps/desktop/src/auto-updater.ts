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

export function bundleRoot(executable: string) {
  const root = path.resolve(executable, "../../..");
  return root.endsWith(".app") && path.dirname(executable) === path.join(root, "Contents/MacOS")
    ? root
    : null;
}

export const systemIO = {
  fs,
  fetch: globalThis.fetch,
  now: Date.now,
  async run(file: string, args: string[]) {
    const env =
      file === "gh"
        ? { ...process.env, PATH: await resolveLoginShellPath(), GH_PROMPT_DISABLED: "1" }
        : process.env;
    return promisify(execFile)(file, args, { env, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  },
};
type IO = typeof systemIO;
type Build = { version: string; buildId: string; fingerprintOnly?: true };
export async function readBuild(root: string, io: IO = systemIO): Promise<Build> {
  const dir = path.join(root, "Contents/Resources/app");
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
async function verifyApp(io: IO, app: string, current?: string) {
  await verifyLinks(io, app);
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
  ({ source: "local_bundle" } | { source: "github_release"; dir: string; app: string });
interface Options {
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
  const zip = `AnyProjects-${version}-darwin-${arch}.zip`;
  const sums = "SHA256SUMS.txt";
  const assets = [zip, sums];
  if (!assets.every((name) => release.assets.some((a: { name: string }) => a.name === name)))
    throw new Error("Missing release assets");
  if (previous?.source === "github_release" && previous.version === version) {
    try {
      await verifyApp(io, previous.app, opts.root);
      const build = await readBuild(previous.app, io);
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
    // 再起動後も、GitHub から新たに取得したチェックサムと照合してから ZIP を再利用する。
    const cached = (await io.fs.readdir(base, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && stageName.test(entry.name))
      .map((entry) => path.join(base, entry.name))
      .filter((file) => file !== dir);
    await download(cached.length ? [sums] : assets);
    const archive = path.join(dir, zip);
    const lines = (await io.fs.readFile(path.join(dir, sums), "utf8"))
      .split(/\r?\n/)
      .map((line) => /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line))
      .filter((m) => m?.[2] === zip);
    const expected = lines.length === 1 ? lines[0]?.[1]?.toLowerCase() : undefined;
    if (!expected) throw new Error("SHA256 mismatch");
    let reused = false;
    if (cached.length) {
      for (const stage of cached) {
        const prior = path.join(stage, zip);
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
      if (!reused) await download([zip]);
    }
    if ((await archiveDigest(io, archive)) !== expected) throw new Error("SHA256 mismatch");
    const extracted = path.join(dir, "extracted");
    await io.fs.mkdir(extracted, { mode: 0o700 });
    await io.run("/usr/bin/ditto", ["-x", "-k", archive, extracted]);
    const app = path.join(extracted, "AnyProjects.app");
    await verifyApp(io, app, opts.root);
    const build = await readBuild(app, io);
    if (build.version !== version) throw new Error("Release version mismatch");

    return { ...build, source: "github_release", dir, app };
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
  constructor(
    private readonly opts: Options,
    private readonly io: IO = systemIO,
  ) {
    this.settings = path.join(opts.dataDir, "desktop-updater.json");
  }
  private async cleanStaleRollback() {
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
    const current = await readBuild(root, this.io);
    if (current.buildId !== boot.buildId) throw new Error("Installed build changed");
    await verifyApp(this.io, root);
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
      const disk = await readBuild(this.opts.root, this.io);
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
    const disk = await readBuild(root, this.io);
    if (c.source === "local_bundle") {
      if (disk.buildId !== c.buildId) throw new Error("Local build changed");
      await this.io.run(codesign, ["--verify", "--deep", "--strict", root]);
      return;
    }
    if (disk.buildId !== boot.buildId) throw new Error("Installed build changed");
    await verifyApp(this.io, c.app, root);
    if ((await readBuild(c.app, this.io)).buildId !== c.buildId)
      throw new Error("Staged build changed");
    await this.io.fs.access(path.dirname(root), fs.constants.W_OK);
    await this.cleanStaleRollback();
  }
  async apply(version: string) {
    // ドレイン中にバンドルやステージが変更されていないことを再確認する。
    await this.validate(version);
    const c = this.candidate;
    if (c?.source !== "github_release") return;
    const { root } = this.opts;
    const fs = this.io.fs;
    await fs.rename(root, `${root}.rollback`);
    this.backup = true;
    await fs.rename(c.app, root);
    this.installed = true;
    await verifyApp(this.io, root, `${root}.rollback`);
  }
  async rollback() {
    const { root } = this.opts;
    const c = this.candidate;
    if (!this.backup || c?.source !== "github_release") throw new Error("No backup available");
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
      await this.io.fs.rm(`${this.opts.root}.rollback`, remove);
      await this.io.fs.rm(c.dir, remove);
    }
  }
}
