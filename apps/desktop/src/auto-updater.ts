import { execFile } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { accessSync, existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DaemonStatusSnapshot } from "@anyprojects/contracts";
import { currentRuntime, restoreRuntime, runtimeShim, stageRuntime } from "./linux-runtime.js";
import { resolveLoginShellPath } from "./login-shell.js";
import type { DesktopActionResult, ManualUpdate, UpdateDetails } from "./preload.js";
import type { UpdateLogger } from "./update-logger.js";
import { compareSemver, semver } from "./version.js";
import { restoreWindowsRuntime, stageWindowsRuntime } from "./windows-runtime.js";

export { compareSemver } from "./version.js";
export function bundleRoot(executable: string, platform: NodeJS.Platform = process.platform) {
  if (platform === "win32") return path.win32.dirname(executable);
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
      windowsHide: true,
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
  const dir = path.join(root, platform !== "darwin" ? "resources/app" : "Contents/Resources/app");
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
  if (platform === "win32") {
    for (const file of [
      "AnyProjects.exe",
      "resources/app/native-bin/anyprojects-daemon-host.exe",
      "resources/app/native-bin/process-shim.exe",
      "resources/app/node_modules/better-sqlite3/build/Release/better_sqlite3.node",
    ]) {
      if (!(await io.fs.lstat(path.join(app, file))).isFile())
        throw new Error("Incomplete Windows application");
    }
    return;
  }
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
type Installable = Build &
  (
    | { source: "local_bundle" }
    | { source: "github_release"; dir: string; app: string; archive: string; expected: string }
  );
type Candidate = Installable | { source: "manual"; version: string; reason: ManualUpdate };
type InstallKind = "mac-app" | "deb" | "tarball" | "appimage" | "win-installer" | "win-portable";
function windowsInstallKind(root: string) {
  if (
    existsSync(path.join(root, "unins000.exe")) ||
    /[\\/]Program Files(?: \(x86\))?(?:[\\/]|$)/i.test(root)
  )
    return "win-installer";
  try {
    accessSync(root, fs.constants.W_OK);
    return "win-portable";
  } catch {
    return "win-installer";
  }
}
async function extractWindows(io: IO, archive: string, dir: string) {
  const tar = path.win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe");
  await io.run(tar, ["-xf", archive], dir);
  return path.join(dir, "AnyProjects");
}
// 公開鍵はリリース運用開始時にレビューを経て組み込む。ダウンロード元から取得しない。
const pinnedPublicKeys: Readonly<Record<string, string>> = {};
const revokedKeyIds: ReadonlySet<string> = new Set();
interface Options {
  updateLogger?: UpdateLogger;
  installKind?: InstallKind;
  pinnedPublicKeys?: Readonly<Record<string, string>>;
  revokedKeyIds?: ReadonlySet<string>;
  platform?: "darwin" | "linux" | "win32";
  appImagePath?: string;
  root: string;
  dataDir: string;
  boot: Build;
  repo: string;
  arch: string;
}
const guidance = {
  rollback_failed: "Previous update rollback failed. Reinstall AnyProjects manually.",
  apt: "Managed by apt. Use apt or install the latest .deb manually.",
  translocated: "Move AnyProjects.app to /Applications and reopen it to update.",
  readonly: "Read-only installation. Install the latest version manually in a writable location.",
  signature: "Release signature unavailable or invalid. Download and verify the release manually.",
} satisfies Record<ManualUpdate, string>;
class ReleaseSignatureError extends Error {
  constructor() {
    super(guidance.signature);
  }
}
const signatureName = "SHA256SUMS.txt.sig";
export function verifyReleaseSignature(
  bytes: Buffer,
  envelope: string,
  version: string,
  keys: Readonly<Record<string, string>>,
  revoked: ReadonlySet<string>,
) {
  try {
    const { keyId, signature } = JSON.parse(envelope);
    if (
      typeof keyId !== "string" ||
      typeof signature !== "string" ||
      !Object.hasOwn(keys, keyId) ||
      revoked.has(keyId)
    )
      throw new Error();
    const pem = keys[keyId];
    if (!pem) throw new Error();
    const key = createPublicKey(pem);
    const raw = Buffer.from(signature, "base64");
    const tags = bytes
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => line.startsWith("# version"));
    if (
      key.asymmetricKeyType !== "ed25519" ||
      raw.toString("base64") !== signature ||
      tags.length !== 1 ||
      tags[0] !== `# version ${version}` ||
      !verify(null, bytes, key, raw)
    )
      throw new Error();
  } catch {
    throw new ReleaseSignatureError();
  }
}
async function checksum(opts: Options, io: IO, dir: string, asset: string, version: string) {
  const bytes = await io.fs.readFile(path.join(dir, "SHA256SUMS.txt"));
  if (opts.platform === "linux" || opts.platform === "win32") {
    const sig = await io.fs.readFile(path.join(dir, signatureName), "utf8").catch(() => "");
    verifyReleaseSignature(
      bytes,
      sig,
      version,
      opts.pinnedPublicKeys ?? pinnedPublicKeys,
      opts.revokedKeyIds ?? revokedKeyIds,
    );
  }
  const lines = bytes
    .toString("utf8")
    .split(/\r?\n/)
    .map((line) => /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line))
    .filter((m) => m?.[2] === asset);
  const expected = lines.length === 1 ? lines[0]?.[1]?.toLowerCase() : undefined;
  if (!expected) throw new Error("SHA256 mismatch");
  return expected;
}
export function isMacAppTranslocated(root: string) {
  return /\/AppTranslocation\/[^/]+\/d(?:\/|$)/.test(root);
}

async function manualUpdateReason(opts: Options, io: IO): Promise<ManualUpdate | undefined> {
  if (opts.platform === "win32")
    return Object.keys(opts.pinnedPublicKeys ?? pinnedPublicKeys).length ? undefined : "signature";
  if (opts.platform === "darwin" && isMacAppTranslocated(opts.root)) return "translocated";
  if (opts.installKind === "deb") return "apt";
  const target = opts.platform === "linux" ? (opts.appImagePath ?? opts.root) : opts.root;
  try {
    await io.fs.access(path.dirname(target), fs.constants.W_OK);
    await io.fs.access(target, fs.constants.W_OK);
  } catch (error) {
    opts.updateLogger?.("access", { error, root: opts.root });
    return "readonly";
  }
  if (opts.platform === "linux" && !Object.keys(opts.pinnedPublicKeys ?? pinnedPublicKeys).length)
    return "signature";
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
  // 新しい版が確認できてから、ダウンロード前に自己更新の可否を判定する。
  const reason = await manualUpdateReason(opts, io);
  if (reason) return { source: "manual", version, reason };
  const platform = opts.platform ?? process.platform;
  const extension = platform === "linux" ? (opts.appImagePath ? "AppImage" : "tar.gz") : "zip";
  const asset = `AnyProjects-${version}-${platform}-${arch}.${extension}`;
  const sums = "SHA256SUMS.txt";
  const manifests = platform !== "darwin" ? [sums, signatureName] : [sums];
  const assets = [asset, ...manifests];
  if (
    platform !== "darwin" &&
    !release.assets.some((a: { name: string }) => a.name === signatureName)
  )
    return { source: "manual", version, reason: "signature" };
  if (!assets.every((name) => release.assets.some((a: { name: string }) => a.name === name)))
    throw new Error("Missing release assets");
  if (
    platform === "darwin" &&
    previous?.source === "github_release" &&
    previous.version === version
  ) {
    try {
      await verifyApp(io, previous.app, platform, opts.root);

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
    const manifestsFirst = platform !== "darwin" || cached.length > 0;
    await download(manifestsFirst ? manifests : assets);
    const archive = path.join(dir, asset);
    const expected = await checksum(opts, io, dir, asset, version);
    let reused = false;
    if (manifestsFirst) {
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
    if (platform === "win32") app = await extractWindows(io, archive, extracted);
    else if (platform === "linux") {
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
    if (error instanceof ReleaseSignatureError)
      return { source: "manual", version, reason: "signature" };
    throw error;
  }
}

interface AutoUpdaterSnapshot {
  readonly version: string | null;
  readonly details: UpdateDetails;
}

function isSameAutoUpdaterSnapshot(a: AutoUpdaterSnapshot, b: AutoUpdaterSnapshot): boolean {
  return (
    a.version === b.version &&
    a.details.deferredReason === b.details.deferredReason &&
    a.details.bootVersion === b.details.bootVersion &&
    a.details.bootBuildId === b.details.bootBuildId &&
    a.details.autoApplyLocalBuilds === b.details.autoApplyLocalBuilds &&
    a.details.checking === b.details.checking &&
    a.details.lastCheckedAt === b.details.lastCheckedAt &&
    a.details.error === b.details.error &&
    a.details.manualUpdate === b.details.manualUpdate &&
    a.details.source === b.details.source &&
    a.details.buildId === b.details.buildId
  );
}

export class AutoUpdater {
  private candidate: Candidate | null = null;
  private enabled = true;
  private checking = false;
  private deferred: {
    buildId: string;
    reason: NonNullable<UpdateDetails["deferredReason"]>;
  } | null = null;
  private idleBuild: string | null = null;
  private suppressed: string | null = null;
  private error: string | null = null;
  private rollbackError: string | null = null;
  private checked: number | null = null;
  private backup = false;
  private installed = false;
  private readonly settings: string;
  private readonly platform: "darwin" | "linux" | "win32";
  readonly installKind: InstallKind;
  private previousRuntime: string | null = null;
  private swapDir: string | null = null;
  constructor(
    private readonly opts: Options,
    private readonly io: IO = systemIO,
  ) {
    const platform = opts.platform ?? process.platform;
    if (platform !== "darwin" && platform !== "linux" && platform !== "win32")
      throw new Error("Unsupported platform");
    this.platform = platform;
    const image = platform === "linux" ? (opts.appImagePath ?? process.env["APPIMAGE"]) : undefined;
    if (image && !path.isAbsolute(image)) throw new Error("Invalid AppImage path");
    this.installKind =
      opts.installKind ??
      (platform === "win32"
        ? windowsInstallKind(opts.root)
        : platform === "darwin"
          ? "mac-app"
          : image
            ? "appimage"
            : opts.root === "/opt/AnyProjects"
              ? "deb"
              : "tarball");
    if (
      (platform === "win32") !== this.installKind.startsWith("win-") ||
      (this.installKind === "appimage") !== Boolean(image) ||
      (platform === "darwin") !== (this.installKind === "mac-app")
    )
      throw new Error("Invalid install kind");
    this.opts = {
      ...opts,
      platform,
      installKind: this.installKind,
      ...(image ? { appImagePath: image } : {}),
    };
    this.settings = path.join(opts.dataDir, "desktop-updater.json");
  }
  private async cleanStaleRollback() {
    if (this.platform !== "darwin") return;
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
    this.opts.updateLogger?.("rollback-cleaned", { buildId: boot.buildId });
  }
  windowsExecutable?: string;
  async initialize() {
    const { root, boot, updateLogger } = this.opts;
    updateLogger?.("initialize", {
      root,
      translocated: this.platform === "darwin" && isMacAppTranslocated(root),
      fromVersion: boot.version,
      fromBuildId: boot.buildId,
    });
    if (this.platform === "win32") {
      const active = await stageWindowsRuntime(this.opts.dataDir, this.opts.root);
      if (active.buildId !== this.opts.boot.buildId)
        this.windowsExecutable = path.join(active.runtimeDir, "AnyProjects.exe");
    }
    try {
      await this.cleanStaleRollback();
    } catch (error) {
      updateLogger?.("rollback-cleanup-failed", { error });
      this.error = String(error);
    }
    try {
      this.enabled =
        JSON.parse(await this.io.fs.readFile(this.settings, "utf8")).autoApplyLocalBuilds === true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        this.enabled = false;
        updateLogger?.("settings-failed", { error: e });
        this.error = String(e);
      }
    }
  }
  private get manualReason(): ManualUpdate | undefined {
    if (this.rollbackError !== null) return "rollback_failed";
    return this.candidate?.source === "manual" ? this.candidate.reason : undefined;
  }
  get details(): UpdateDetails {
    const c = this.candidate;
    const manualUpdate = this.manualReason;
    return {
      ...(this.deferred ? { deferredReason: this.deferred.reason } : {}),
      bootVersion: this.opts.boot.version,
      bootBuildId: this.opts.boot.buildId,
      autoApplyLocalBuilds: this.enabled,
      checking: this.checking,
      lastCheckedAt: this.checked,
      error: this.rollbackError ?? this.error,
      ...(manualUpdate ? { manualUpdate } : {}),
      ...(c && c.source !== "manual" ? { source: c.source, buildId: c.buildId } : {}),
    };
  }
  get manualGuidance() {
    const reason = this.manualReason;
    return reason ? guidance[reason] : null;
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
      this.deferred = null;
      this.idleBuild = null;
      this.suppressed = null;
      return { ok: true };
    } catch (e) {
      this.error = String(e);
      return { ok: false, message: this.error };
    }
  }
  private recordDeferral(
    buildId: string,
    staleDaemonOnly: boolean,
    reason: UpdateDetails["deferredReason"],
  ) {
    if (reason && (this.deferred?.buildId !== buildId || this.deferred.reason !== reason)) {
      this.opts.updateLogger?.("deferred", {
        buildId,
        deferredReason: reason,
        staleDaemonOnly,
        relaunchRequired: !staleDaemonOnly,
      });
    }
    this.deferred = reason ? { buildId, reason } : null;
  }
  async check(
    getStatus: () => Promise<DaemonStatusSnapshot>,
    github: boolean,
    manual: boolean,
    changed: () => void,
    guard?: (relaunch: boolean) => UpdateDetails["deferredReason"],
  ) {
    // 復元に失敗した世代をローカル更新と誤認して、復旧用ステージや原因を消さない。
    if (this.checking || this.backup) return false;
    const capture = (): AutoUpdaterSnapshot => ({ version: this.version, details: this.details });
    let lastNotified = capture();
    const notifyIfChanged = (): void => {
      const current = capture();
      if (!isSameAutoUpdaterSnapshot(lastNotified, current)) {
        lastNotified = current;
        if (!current.details.checking && current.version)
          this.opts.updateLogger?.("candidate", {
            version: current.version,
            buildId: current.details.buildId,
            source: this.candidate?.source,
            outcome: current.details.manualUpdate,
          });
        changed();
      }
    };
    this.checking = true;
    try {
      if (github) {
        this.checked = this.io.now();
        if (manual) this.error = null;
        notifyIfChanged();
      }
      const disk = await readBuild(this.opts.root, this.io, this.platform);
      if (this.installKind === "appimage") {
        const active = await readBuild(currentRuntime(this.opts.dataDir), this.io, "linux");
        if (active.buildId !== disk.buildId) {
          this.error = `Newer runtime ${active.version} already installed. Open the current AppImage.`;
          this.candidate = null;
          return false;
        }
      }
      const status = await getStatus();
      if (
        disk.buildId !== this.opts.boot.buildId ||
        (!disk.fingerprintOnly && status.buildId !== disk.buildId)
      ) {
        if (this.candidate?.source === "github_release")
          await this.io.fs.rm(this.candidate.dir, remove);
        this.candidate = { source: "local_bundle", ...disk };
        const staleDaemonOnly =
          disk.buildId === this.opts.boot.buildId &&
          !disk.fingerprintOnly &&
          status.buildId !== disk.buildId;
        const blocked = !this.enabled
          ? "disabled"
          : this.suppressed === disk.buildId
            ? "suppressed"
            : status.phase !== "running"
              ? "daemon_not_running"
              : status.activeTurnCount
                ? "active_turns"
                : status.pendingPermissionCount
                  ? "pending_permissions"
                  : undefined;
        const reason =
          blocked ??
          guard?.(!staleDaemonOnly) ??
          (!staleDaemonOnly && this.idleBuild !== disk.buildId
            ? "awaiting_second_idle"
            : undefined);
        this.idleBuild = blocked ? null : disk.buildId;
        this.recordDeferral(disk.buildId, staleDaemonOnly, reason);
        return !reason;
      }
      this.idleBuild = null;
      if (this.candidate?.source === "local_bundle") {
        this.candidate = null;
        this.deferred = null;
      }
      if (github) {
        const next = await stageRelease(this.opts, this.io, this.candidate);
        if (this.platform !== "darwin") this.error = null;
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
      this.opts.updateLogger?.("check-failed", { error: e });
      if (manual || this.platform !== "darwin") this.error = String(e);
      throw e;
    } finally {
      this.checking = false;
      if (this.candidate?.source !== "local_bundle") this.deferred = null;
      notifyIfChanged();
    }
  }
  matchesBuild(status: DaemonStatusSnapshot) {
    const c = this.candidate;
    return (
      !!c && c.source !== "manual" && (c.fingerprintOnly === true || status.buildId === c.buildId)
    );
  }
  get canRollback(): boolean {
    return this.backup && this.candidate?.source === "github_release";
  }
  get canRestartAfterFailure() {
    // ローカル更新には退避版がないため、停止後の失敗時も現行パスから復帰する。
    return !this.backup;
  }
  async validate(version: string): Promise<undefined | { relaunchBuildId: string }> {
    const c = this.candidate;
    const { root, boot } = this.opts;
    if (this.backup) throw new Error(guidance.rollback_failed);
    if (!c || c.version !== version) throw new Error("Update unavailable");
    const disk = await readBuild(root, this.io, this.platform);
    if (c.source === "manual") throw new Error(guidance[c.reason]);
    if (c.source === "local_bundle") {
      if (disk.buildId !== c.buildId) throw new Error("Local build changed");
      if (this.platform !== "darwin") await verifyApp(this.io, root, this.platform);
      else await this.io.run(codesign, ["--verify", "--deep", "--strict", root]);
      if (!disk.fingerprintOnly && !c.fingerprintOnly && disk.buildId !== boot.buildId)
        return { relaunchBuildId: disk.buildId };
      return;
    }
    const reason = await manualUpdateReason(this.opts, this.io);
    if (reason) {
      if (!this.backup) {
        this.candidate = { source: "manual", version, reason };
        this.opts.updateLogger?.("manual", { version, source: "manual", outcome: reason });
        await this.io.fs
          .rm(c.dir, remove)
          .catch((error) => this.opts.updateLogger?.("cleanup-failed", { error }));
      }
      throw new Error(guidance[reason]);
    }
    if (disk.buildId !== boot.buildId) throw new Error("Installed build changed");
    await verifyApp(this.io, c.app, this.platform, root);
    if ((await readBuild(c.app, this.io, this.platform)).buildId !== c.buildId)
      throw new Error("Staged build changed");
    if (this.platform !== "darwin") {
      const target = this.opts.appImagePath ?? root;
      if (
        this.platform === "linux" &&
        !this.opts.appImagePath &&
        (path.resolve(this.opts.dataDir) === path.resolve(root) ||
          path.resolve(this.opts.dataDir).startsWith(path.resolve(root) + path.sep))
      )
        throw new Error("Data directory inside installation. Please update manually.");
      const stat = await this.io.fs.lstat(target);
      if (this.opts.appImagePath ? !stat.isFile() : !stat.isDirectory())
        throw new Error("Unexpected installation path");
      if (
        (await checksum(this.opts, this.io, c.dir, path.basename(c.archive), version)) !==
          c.expected ||
        !(await this.io.fs.lstat(c.archive)).isFile() ||
        (await archiveDigest(this.io, c.archive)) !== c.expected
      )
        throw new Error("SHA256 mismatch");
    }
    await this.cleanStaleRollback();
    return undefined;
  }
  async apply(version: string) {
    // ドレイン中にバンドルやステージが変更されていないことを再確認する。
    await this.validate(version);
    const c = this.candidate;
    if (this.platform === "win32" && c?.source === "local_bundle") {
      const active = await stageWindowsRuntime(this.opts.dataDir, this.opts.root);
      if (active.buildId !== c.buildId) throw new Error("Newer runtime already installed");
      this.windowsExecutable = path.join(active.runtimeDir, "AnyProjects.exe");
      return;
    }
    if (c?.source !== "github_release") return;
    const { root } = this.opts;
    const fs = this.io.fs;
    if (this.platform === "win32") {
      // 展開済みファイルはドレイン待ちの間に変更され得る。再検証した ZIP から新規展開する。
      const fresh = await fs.mkdtemp(path.join(c.dir, "install-"));
      const app = await extractWindows(this.io, c.archive, fresh);
      await verifyApp(this.io, app, "win32");
      const build = await readBuild(app, this.io, "win32");
      if (build.version !== version || build.buildId !== c.buildId)
        throw new Error("Unexpected Windows release");
      await stageWindowsRuntime(this.opts.dataDir, root);
      const next = await stageWindowsRuntime(this.opts.dataDir, app, c.buildId);
      this.backup = true;
      this.windowsExecutable = path.join(next.runtimeDir, "AnyProjects.exe");
      return;
    }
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
        if (image) {
          // 再展開した署名済みの内容だけを次のデーモン世代として採用する。
          await this.io.run(image, ["--appimage-extract"], dir);
          const source = path.join(dir, "squashfs-root");
          await verifyApp(this.io, source, "linux");
          if ((await readBuild(source, this.io, "linux")).buildId !== c.buildId)
            throw new Error("Staged build changed");
          const result = await stageRuntime(this.opts.dataDir, source, runtimeShim(root));
          if (!result.changed || !result.previous) throw new Error("Runtime changed during update");
          this.previousRuntime = result.previous.buildId;
        }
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
    if (this.platform === "win32") {
      await restoreWindowsRuntime(this.opts.dataDir, c.buildId);
      this.backup = false;
      delete this.windowsExecutable;
      return;
    }
    if (this.previousRuntime) {
      await restoreRuntime(this.opts.dataDir, runtimeShim(root), c.buildId, this.previousRuntime);
      this.previousRuntime = null;
    }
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
  clearError() {
    this.deferred = null;
    this.error = null;
  }
  failed(message?: string) {
    // 復元後も退避版が残る場合は、候補とステージを保持して手動復旧だけを案内する。
    if (this.canRollback) this.rollbackError ??= message ?? guidance.rollback_failed;
    this.suppressed =
      this.candidate?.source === "manual" ? null : (this.candidate?.buildId ?? null);
    this.idleBuild = null;
    this.error = this.candidate?.source === "manual" ? null : (message ?? null);
  }
  async completed() {
    this.deferred = null;
    this.previousRuntime = null;
    const c = this.candidate;
    this.candidate = null;
    this.error = null;
    this.idleBuild = null;
    if (c?.source === "github_release") {
      // macOS の退避版は次回起動したバンドルの buildId と署名を確認してから削除する。
      if (this.swapDir) await this.io.fs.rm(this.swapDir, remove);
      this.swapDir = null;
      this.backup = false;
      this.installed = false;
      await this.io.fs.rm(c.dir, remove);
    }
  }
}
