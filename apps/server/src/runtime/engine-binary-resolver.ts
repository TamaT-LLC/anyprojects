import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { lstat, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execCliUsageCommand, resolveWindowsCommand } from "@anyprojects/acp-adapters";
import {
  type EngineBinaryStatus,
  type EngineId,
  isUnsafeWindowsPath,
} from "@anyprojects/contracts";
import { ensurePrivateDir } from "../security/private-dir.js";

export type NativeEngine = "claude" | "codex";
const override = { claude: "CLAUDE_CODE_EXECUTABLE", codex: "CODEX_PATH" };
const windows = process.platform === "win32";
const ext = windows ? ".exe" : "";
const platform = `${process.platform}-${process.arch}`;
function musl() {
  if (process.platform !== "linux") return false;
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } };
    if (report?.header) return !report.header.glibcVersionRuntime;
  } catch {
    /* Alpine の識別ファイルも確認する。 */
  }
  return existsSync("/etc/alpine-release");
}
export const suffix = { claude: platform + (musl() ? "-musl" : ""), codex: platform };
const triple = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${windows ? "pc-windows-msvc" : process.platform === "linux" ? "unknown-linux-musl" : "apple-darwin"}`;
export function packageBinary(engine: NativeEngine, dir: string) {
  if (engine === "claude") return join(dir, `claude${ext}`);
  const vendor = join(dir, "vendor", triple);
  const bin = join(vendor, "bin", `codex${ext}`);
  return existsSync(bin) ? bin : join(vendor, "codex", `codex${ext}`);
}
export function rgPath(bin: string) {
  const vendor = dirname(dirname(bin));
  return ["codex-path", "path"].map((d) => join(vendor, d, `rg${ext}`)).find((p) => existsSync(p));
}

export interface Bundle {
  binaryPath: string;
  version: string;
  adapter: string;
}
function adapterManifest(engine: NativeEngine) {
  const here = createRequire(import.meta.url);
  let req = here;
  // 開発時は pnpm の workspace、配布時は app/server の親から解決する。
  try {
    req = createRequire(here.resolve("@anyprojects/acp-adapters"));
  } catch {
    /* 配布版 */
  }
  const name = engine === "claude" ? "claude-agent-acp" : "codex-acp";
  return req.resolve(`@agentclientprotocol/${name}/package.json`);
}
export function locateBundle(engine: NativeEngine): Bundle {
  const manifest = adapterManifest(engine);
  const adapter = join(dirname(manifest), "dist", "index.js");
  const sdk = createRequire(manifest).resolve(
    engine === "claude" ? "@anthropic-ai/claude-agent-sdk" : "@openai/codex/package.json",
  );
  const pkg =
    engine === "claude"
      ? `@anthropic-ai/claude-agent-sdk-${suffix.claude}`
      : `@openai/codex-${suffix.codex}`;
  const file = createRequire(sdk).resolve(`${pkg}/package.json`);
  const { version } = JSON.parse(readFileSync(file, "utf8"));
  return {
    adapter,
    binaryPath: packageBinary(engine, dirname(file)),
    version: engine === "codex" ? version.split("-")[0] : version,
  };
}

export function semver(text: string) {
  const parts =
    /^(?:codex-cli )?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?: \(Claude Code\))?$/.exec(
      text.trim(),
    )?.[1];
  if (!parts?.split(".").every((v) => Number.isSafeInteger(Number(v))))
    throw new Error("Invalid CLI version");
  return parts;
}
export type HostEngine = "antigravity" | "grok";
export type HostUpdateTarget = BinaryLease | "missing" | "quarantined";

export function isMissingPathError(error: unknown) {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}
export type BinaryInspection = Pick<
  EngineBinaryStatus,
  "version" | "source" | "selfUpdateSupported" | "selfUpdateBlockedReason"
>;

export function parseEngineCliVersion(engine: EngineId, rawOutput: string): string {
  if (engine === "claude" || engine === "codex") return semver(rawOutput);
  const pattern =
    engine === "antigravity"
      ? /^(?:agy )?(\d+\.\d+\.\d+)$/
      : /^grok (\d+\.\d+\.\d+)(?: \([^()\r\n]+\))?(?: \[unified\])?$/;
  return semver(pattern.exec(rawOutput.trim())?.[1] ?? "");
}

export function compare(a: string, b: string) {
  const left = a.split(".").map(Number),
    right = b.split(".").map(Number);
  for (const [i, value] of left.entries()) {
    const diff = value - Number(right[i]);
    if (diff) return diff;
  }
  return 0;
}
export function compatible(engine: NativeEngine, version: string, baseline: string) {
  return (
    version.split(".")[0] === baseline.split(".")[0] &&
    compare(version, baseline) >= 0 &&
    (engine !== "claude" || compare(version, "2.1.328") >= 0)
  );
}

export async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest("hex");
}
export async function atomicJson(file: string, value: unknown) {
  const tmp = `${file}.${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}
// 同期の host() で隔離済みパスの再導入を確認する場合だけ、世代ごとに一度読む。
function hostDigest(path: string) {
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const size = readSync(fd, buffer, 0, buffer.length, null);
      if (!size) return hash.digest("hex");
      hash.update(buffer.subarray(0, size));
    }
  } finally {
    closeSync(fd);
  }
}

function identity(path: string) {
  const info = statSync(path, { bigint: true });
  if (!info.isFile()) throw new Error("Not a file");
  return `${realpathSync(path)}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}
function trusted(path: string, allowLink = false) {
  const info = lstatSync(path);
  // POSIX のリンク自体のモードは書き換え可否を表さない。差し替えを制御する親を別途検査する。
  return (
    (info.uid === 0 || info.uid === process.getuid?.()) &&
    (info.isSymbolicLink() ? allowLink : (info.mode & 0o022) === 0)
  );
}
function inside(path: string, root: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}
function comparisonPath(path: string) {
  try {
    return realpathSync(path);
  } catch {
    // セッションの作業場所はまだ作成されていないことがある。
    return resolve(path);
  }
}

// realpath だけでは途中のリンクを検査できない。相対リンクの .. は直前のリンク解決後に辿る。
function checkedTarget(
  invocation: string,
  checkLocation: (file: string, directoryLink: boolean) => void,
) {
  let parent = dirname(invocation);
  if (realpathSync(parent) !== parent) throw new Error("Stale CLI");
  const pending = [basename(invocation)];
  let hops = 0;
  while (pending.length) {
    const segment = pending.pop();
    if (!segment || segment === ".") continue;
    const path = join(parent, segment);
    if (lstatSync(path).isSymbolicLink()) {
      checkLocation(path, pending.length > 0);
      if (++hops > 32 || !trusted(parent) || !trusted(path, true)) throw new Error("Untrusted CLI");
      const link = readlinkSync(path);
      if (isAbsolute(link)) parent = "/";
      pending.push(...link.split("/").reverse());
    } else {
      parent = path;
    }
  }
  if (realpathSync(invocation) !== parent || !trusted(dirname(parent)) || !trusted(parent))
    throw new Error("Untrusted CLI");
  return parent;
}

function inspectLocalCommand(invocation: string, cwd?: string) {
  const daemon = comparisonPath(process.cwd());
  const home = comparisonPath(homedir());
  const workspace = cwd && comparisonPath(cwd);
  const checkLocation = (file: string, directoryLink = false) => {
    // launchd と systemd の既定の作業場所（/ と HOME）はプロジェクトルートではない。
    if (
      (workspace && inside(file, workspace)) ||
      (!directoryLink && dirname(file) === daemon) ||
      (dirname(daemon) !== daemon && daemon !== home && inside(file, daemon))
    )
      throw new Error("CLI inside working directory");
  };
  checkLocation(invocation);
  const target = windows ? realpathSync(invocation) : checkedTarget(invocation, checkLocation);
  checkLocation(target);
  accessSync(target, constants.X_OK);
  const targetKey = identity(target);
  if (identity(invocation) !== targetKey) throw new Error("Stale CLI");
  const path = windows ? target : invocation;
  const key = path === target ? targetKey : JSON.stringify([path, targetKey]);
  return { path, target, key, targetKey };
}
function localCommand(invocation: string, cwd?: string, searchCurrent?: () => boolean) {
  const cli = inspectLocalCommand(invocation, cwd);
  return {
    ...cli,
    assertCurrent() {
      try {
        if (
          (!searchCurrent || searchCurrent()) &&
          inspectLocalCommand(invocation, cwd).key === cli.key
        )
          return;
      } catch {
        // 再検査の FS エラーにはパスが含まれるため、永続化されるエラーには渡さない。
      }
      throw new Error("Stale CLI");
    },
  };
}
async function nativeHeader(path: string) {
  const file = await open(path, "r");
  try {
    const bytes = Buffer.alloc(4);
    await file.read(bytes);
    if (windows) return bytes.toString("hex").startsWith("4d5a");
    return process.platform === "linux"
      ? bytes.toString("hex") === "7f454c46"
      : ["cffaedfe", "feedfacf", "cafebabe", "cafebabf"].includes(bytes.toString("hex"));
  } finally {
    await file.close();
  }
}

function writableByUser(file: string, env: NodeJS.ProcessEnv) {
  const info = statSync(file);
  if (windows) {
    for (const key of ["ProgramFiles", "ProgramFiles(x86)", "SystemRoot"]) {
      const root = env[key] ?? process.env[key];
      if (root && (inside(file, root) || inside(realpathSync(file), comparisonPath(root))))
        return false;
    }
  } else if (info.uid !== process.getuid?.()) return false;
  accessSync(file, constants.W_OK);
  return true;
}

export interface BinaryLease {
  invocationPath?: string;
  version?: string;
  source: "explicit" | "bundled" | "managed" | "local_cli" | "unresolved";
  envOverrides: NodeJS.ProcessEnv;
  commandOverride?: string;
  commandArgs?: readonly string[];
  executablePath?: string | null;
  generationKey: string;
  assertCurrent?: () => void;
  managed?: { engine: NativeEngine; version: string; sha256: string };
  release(): void;
}
interface Candidate {
  path: string;
  key: string;
  version: string;
  source: "managed" | "bundled" | "local_cli";
  assertCurrent?: () => void;
}
export interface ResolverOptions {
  env?: NodeJS.ProcessEnv;
  bundle?: (engine: NativeEngine) => Bundle;
  probe?: (path: string, cwd: string) => Promise<string>;
  localDirs?: readonly string[];
}
export const slotPattern = /^slot-[a-f0-9-]{36}$/;
export interface Pointer {
  version: string;
  cliVersion: string;
  binaryPath: string;
  sha256: string;
  verifiedAt: string;
  previous?: string;
  previousRelease?: Omit<Pointer, "previous" | "previousRelease">;
}
export class EngineBinaryResolver {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly bundle: (engine: NativeEngine) => Bundle;
  private readonly installed = new Map<
    "antigravity" | "grok",
    {
      until: number;
      pathEnv: string;
      assertCurrent?: () => void;
      missing?: Map<string, bigint | undefined>;
    }
  >();
  private readonly hostSwaps = new Map<HostEngine, Promise<void>>();
  private readonly hostReaders = new Map<HostEngine, Set<Promise<void>>>();
  private readonly hostDigests = new Map<string, { key: string; digest: string }>();
  private quarantineLoaded = false;
  private readonly refs = new Map<string, number>();
  private readonly versions = new Map<
    string,
    { until: number; value: Promise<{ version: string; hash: string | undefined }> }
  >();
  private readonly excluded = new Set<string>();
  private loadExclusions?: Promise<void>;
  private saving = Promise.resolve();
  constructor(
    dataDir: string,
    private readonly options: ResolverOptions = {},
  ) {
    this.root = join(dataDir, "adapters");
    this.env = options.env ?? process.env;
    this.bundle = options.bundle ?? locateBundle;
  }
  automatic(engine: NativeEngine) {
    return this.env["ANYPROJECTS_BUNDLED_ADAPTERS_ONLY"] !== "1" && !this.env[override[engine]];
  }
  async directory(engine: NativeEngine, checkOnly = false) {
    const dir = join(this.root, engine);
    await ensurePrivateDir(this.root, { checkOnly });
    await ensurePrivateDir(dir, { checkOnly });
    return dir;
  }
  async current(engine: NativeEngine) {
    try {
      const dir = await this.directory(engine, true);
      const file = join(dir, "current.json");
      if (!(await lstat(file)).isFile()) return;
      const value: Pointer = JSON.parse(await readFile(file, "utf8"));
      const slot = relative(dir, value.binaryPath).split(sep)[0];
      if (
        !slot ||
        !slotPattern.test(slot) ||
        value.binaryPath !== packageBinary(engine, join(dir, slot)) ||
        !/^[a-f0-9]{64}$/.test(value.sha256) ||
        semver(value.cliVersion) !== value.cliVersion ||
        semver(value.version) !== value.version
      )
        return;
      const slotPath = join(dir, slot);
      await ensurePrivateDir(slotPath, { checkOnly: true });
      // Windows では TEMP が短縮名のことがある。検証済みのスロットを基点に
      // 同じ realpath API で比較し、スロット以下のリンクによる転送は拒否する。
      const canonicalSlot = await realpath(slotPath);
      const regularFile = async (path: string) =>
        (await lstat(path)).isFile() &&
        (await realpath(path)) === join(canonicalSlot, relative(slotPath, path));
      if (!(await regularFile(value.binaryPath))) return;
      if (engine === "codex") {
        const rg = rgPath(value.binaryPath);
        if (!rg || !(await regularFile(rg))) return;
      }
      return { ...value, slot: slotPath };
    } catch {
      return;
    }
  }
  inUse(slot: string) {
    return (this.refs.get(slot) ?? 0) > 0;
  }
  private retain(slot: string) {
    this.refs.set(slot, (this.refs.get(slot) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.refs.get(slot) ?? 1) - 1;
      if (n) this.refs.set(slot, n);
      else this.refs.delete(slot);
    };
  }
  private readQuarantine() {
    if (this.quarantineLoaded) return;
    const file = join(this.root, "quarantine.json");
    const dir = lstatSync(this.root, { throwIfNoEntry: false });
    if (dir) {
      if (
        !dir.isDirectory() ||
        (!windows && (dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0))
      )
        throw new Error("Unsafe quarantine directory");
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (info) {
        if (!info.isFile()) throw new Error("Unsafe quarantine file");
        const entries: unknown = JSON.parse(readFileSync(file, "utf8"));
        if (!Array.isArray(entries)) throw new Error("Invalid quarantine");
        for (const key of entries) if (typeof key === "string") this.excluded.add(key);
      }
    }
    this.quarantineLoaded = true;
  }
  loadQuarantine() {
    this.loadExclusions ??= (async () => {
      try {
        await ensurePrivateDir(this.root, { checkOnly: true });
        this.readQuarantine();
      } catch {
        /* 初回起動 */
      }
    })();
    return this.loadExclusions;
  }
  async quarantine(lease: BinaryLease) {
    if (!lease.executablePath || !(lease.source === "managed" || lease.source === "local_cli"))
      return;
    this.excluded.add(lease.generationKey);
    await this.loadQuarantine();
    this.versions.delete(lease.generationKey);
    if (lease.managed) {
      const { engine, version, sha256 } = lease.managed;
      this.excluded.add(this.releaseKey(engine, version));
      this.excluded.add(`sha256:${sha256}`);
    }
    const path = lease.executablePath;
    if (!lease.managed) {
      try {
        const cli = localCommand(
          lease.commandOverride && !lease.commandArgs?.length ? lease.commandOverride : path,
        );
        if (cli.key === lease.generationKey) {
          this.excluded.add(cli.targetKey);
          const hash = await sha256(cli.target);
          cli.assertCurrent();
          this.excluded.add(`${cli.target}:${hash}`);
        }
      } catch {
        /* 起動時に削除されたものは世代キーだけを残す。 */
      }
    }
    await this.saveQuarantine();
  }
  private saveQuarantine() {
    this.saving = this.saving
      .catch(() => undefined)
      .then(async () => {
        await ensurePrivateDir(this.root);
        await atomicJson(join(this.root, "quarantine.json"), [...this.excluded]);
      });
    return this.saving;
  }
  // 別バージョン名で再配布された同一バイナリも、次回から取得前に除外する。
  async rejectKnownBinary(engine: NativeEngine, version: string, hash: string) {
    if (!this.blockedRelease(engine, version, hash)) return false;
    if (!this.blockedRelease(engine, version)) {
      this.excluded.add(this.releaseKey(engine, version));
      await this.saveQuarantine();
    }
    return true;
  }
  private releaseKey(engine: NativeEngine, version: string) {
    return `npm:${engine}:${suffix[engine]}:${version}`;
  }
  blockedRelease(engine: NativeEngine, version: string, hash?: string) {
    return (
      this.excluded.has(this.releaseKey(engine, version)) ||
      (hash !== undefined && this.excluded.has(`sha256:${hash}`))
    );
  }
  async quarantinePersisted() {
    await this.saving;
  }
  isQuarantined(slot: string) {
    return [...this.excluded].some((key) => key.startsWith(slot + sep));
  }
  private searchDirs(name: string) {
    const dirs = this.options.localDirs ?? [
      ...(this.env.PATH ?? this.env.Path ?? "").split(delimiter),
      ...(windows
        ? this.env.LOCALAPPDATA
          ? [
              join(this.env.LOCALAPPDATA, "Programs", name),
              join(this.env.LOCALAPPDATA, "Programs", name, "bin"),
            ]
          : []
        : [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]),
    ];
    return dirs.filter(
      (dir) =>
        isAbsolute(dir) &&
        (!windows || (/^[a-z]:[\\/]/i.test(dir) && !isUnsafeWindowsPath(dir, true))),
    );
  }
  private *dirs(name: string, cwd?: string) {
    const result = new Set<string>();
    for (const dir of this.searchDirs(name)) {
      try {
        const path = realpathSync(dir);
        if (path === process.cwd() || path === cwd || (!windows && !trusted(path))) continue;
        if (!result.has(path)) {
          result.add(path);
          yield { path, searchCurrent: () => dir === path || realpathSync(dir) === path };
        }
      } catch {
        /* 未導入 */
      }
    }
  }
  // 導入済みなら選択した候補だけを再検証し、未導入時は探索先の変更で負のキャッシュを破棄する。
  hostInstalled(engine: "antigravity" | "grok") {
    // ルーティングでは差し替え待ちを未導入と区別する。起動時は必ず排他解除後に再解決する。
    if (this.hostSwaps.has(engine)) return true;
    if (this.hasPendingHostUpdate(engine)) return this.findHost(engine).source === "local_cli";
    const pathEnv = this.env.PATH ?? this.env.Path ?? "";
    const cached = this.installed.get(engine);
    const now = Date.now();
    const stamp = (path: string) => {
      try {
        return statSync(path, { bigint: true, throwIfNoEntry: false })?.mtimeNs;
      } catch {
        return undefined;
      }
    };
    if (cached && cached.until > now && cached.pathEnv === pathEnv) {
      if (cached.assertCurrent) {
        try {
          cached.assertCurrent();
          return true;
        } catch {
          /* 削除・移動されたため再解決する。 */
        }
      } else if (
        cached.missing &&
        [...cached.missing].every(([dir, mtime]) => stamp(dir) === mtime)
      )
        return false;
    }
    const { assertCurrent } = this.host(engine);
    const until = now + 10000;
    if (assertCurrent) this.installed.set(engine, { until, pathEnv, assertCurrent });
    else {
      const name = engine === "antigravity" ? "agy" : "grok";
      const dirs = this.searchDirs(name);
      // リンク先の復旧や chmod は探索ディレクトリの mtime に現れない。
      if (
        dirs.some((dir) => {
          try {
            return (windows ? [".exe", ".com", ".cmd"] : [""]).some(
              (suffix) =>
                lstatSync(join(dir, name + suffix), { throwIfNoEntry: false }) !== undefined,
            );
          } catch {
            return true;
          }
        })
      ) {
        this.installed.delete(engine);
        return false;
      }
      this.installed.set(engine, {
        until,
        pathEnv,
        missing: new Map(dirs.map((path) => [path, stamp(path)])),
      });
    }
    return assertCurrent !== undefined;
  }
  pendingHostUpdatePath(engine: HostEngine) {
    return join(this.root, `pending-${engine}.json`);
  }
  private hasPendingHostUpdate(engine: HostEngine) {
    try {
      return !!lstatSync(this.pendingHostUpdatePath(engine), { throwIfNoEntry: false });
    } catch {
      return true;
    }
  }
  // 更新処理だけが予約中の実体を検査できる。再起動で PATH の順序が変わっても
  // 元の呼び出しパスを追跡し、別の候補の署名で検証待ちを解除しない。
  private updateTarget(invocationPath: string): HostUpdateTarget {
    let cli: ReturnType<typeof localCommand>;
    try {
      cli = localCommand(invocationPath);
    } catch (error) {
      if (isMissingPathError(error)) return "missing";
      throw error;
    }
    this.readQuarantine();
    if (this.hostExcluded(cli)) return "quarantined";
    return {
      source: "local_cli",
      invocationPath,
      executablePath: cli.target,
      commandOverride: cli.path,
      generationKey: cli.key,
      assertCurrent: cli.assertCurrent,
      envOverrides: {},
      release() {},
    };
  }
  async withHostSwap(
    engine: HostEngine,
    signal: AbortSignal,
    run: (target: (invocation: string) => HostUpdateTarget) => Promise<void>,
  ) {
    if (this.hostSwaps.has(engine)) throw new Error("CLI update busy");
    let release!: () => void;
    this.hostSwaps.set(
      engine,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    let cancel!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      // 新規の読み手を止めてから、既に起動中の認証・利用量・モデル取得等を待つ。
      signal.throwIfAborted();
      await Promise.race([Promise.all(this.hostReaders.get(engine) ?? []), cancelled]);
      signal.throwIfAborted();
      await run((path) => this.updateTarget(path));
    } finally {
      signal.removeEventListener("abort", cancel);
      this.installed.delete(engine);
      this.hostSwaps.delete(engine);
      release();
    }
  }
  host(engine: "antigravity" | "grok", cwd?: string): BinaryLease {
    if (this.hostSwaps.has(engine) || this.hasPendingHostUpdate(engine))
      return { release() {}, envOverrides: {}, source: "unresolved", generationKey: "unresolved" };
    return this.findHost(engine, cwd);
  }
  private findHost(engine: HostEngine, cwd?: string): BinaryLease {
    const name = engine === "antigravity" ? "agy" : "grok";
    const dirs = this.dirs(name, cwd);
    const empty = { release() {}, envOverrides: {} };
    for (const { path: dir, searchCurrent } of dirs) {
      try {
        const cmd = windows
          ? resolveWindowsCommand(name, { PATH: dir })
          : { command: join(dir, name), args: [] };
        if (!cmd) continue;
        const cli = localCommand(
          cmd.args[0] ?? cmd.command,
          cwd,
          () =>
            searchCurrent() &&
            (!windows ||
              !cmd.args.length ||
              resolveWindowsCommand(name, { PATH: dir })?.args[0] === cmd.args[0]),
        );
        this.readQuarantine();
        const assertCurrent = () => {
          cli.assertCurrent();
          if (this.hasPendingHostUpdate(engine) || this.hostExcluded(cli))
            throw new Error("Stale CLI");
        };
        if (this.hostExcluded(cli)) continue;
        return {
          ...empty,
          source: "local_cli",
          invocationPath: cmd.args[0] ?? cmd.command,
          executablePath: cli.target,
          commandOverride: cmd.args.length ? cmd.command : cli.path,
          commandArgs: cmd.args.length ? [cli.target] : [],
          envOverrides: {
            ...cmd.env,
            ...(windows ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
          },
          generationKey: cli.key,
          assertCurrent,
        };
      } catch {
        /* 次の PATH 候補へ */
      }
    }
    return { ...empty, source: "unresolved", generationKey: "unresolved" };
  }
  private hostExcluded(cli: ReturnType<typeof localCommand>) {
    if (this.excluded.has(cli.key) || this.excluded.has(cli.targetKey)) return true;
    if (![...this.excluded].some((key) => key.startsWith(`${cli.target}:`))) return false;
    let cached = this.hostDigests.get(cli.target);
    if (cached?.key !== cli.targetKey) {
      const digest = hostDigest(cli.target);
      cli.assertCurrent();
      cached = { key: cli.targetKey, digest };
      this.hostDigests.set(cli.target, cached);
    }
    return this.excluded.has(`${cli.target}:${cached.digest}`);
  }
  invalidateHostCache(engine?: HostEngine) {
    if (engine) this.installed.delete(engine);
    else this.installed.clear();
    for (const key of this.versions.keys()) {
      if (key.startsWith(engine ? `host:${engine}:` : "host:")) this.versions.delete(key);
    }
  }
  hostWritable(lease: BinaryLease): boolean {
    const target = lease.executablePath;
    const invocation = lease.invocationPath ?? lease.commandOverride ?? target;
    if (!target || !invocation || lease.commandArgs?.length) return false;
    try {
      lease.assertCurrent?.();
      const paths = new Set([dirname(invocation), dirname(target), target]);
      if (!lstatSync(invocation).isSymbolicLink()) paths.add(invocation);
      return [...paths].every((file) => writableByUser(file, this.env));
    } catch {
      return false;
    }
  }
  async probeLeaseVersion(engine: EngineId, lease: BinaryLease, cwd: string) {
    const path = lease.executablePath;
    if (!path) throw new Error("Missing CLI");
    const key = `${lease.source === "explicit" ? "explicit" : "host"}:${engine}:${lease.generationKey}`;
    lease.assertCurrent?.();
    let cached = this.versions.get(key);
    if (!cached || cached.until <= Date.now()) {
      for (const [k, v] of this.versions) if (v.until <= Date.now()) this.versions.delete(k);
      cached = {
        until: Date.now() + 30000,
        value: this.probeVersion(path, cwd, engine).then((version) => ({
          version,
          hash: undefined,
        })),
      };
      this.versions.set(key, cached);
    }
    const { version } = await cached.value;
    lease.assertCurrent?.();
    return version;
  }
  async inspectBinaryStatus(engine: EngineId): Promise<BinaryInspection> {
    const native = engine === "claude" || engine === "codex";
    let reason: BinaryInspection["selfUpdateBlockedReason"] = native
      ? this.automatic(engine)
        ? null
        : this.env["ANYPROJECTS_BUNDLED_ADAPTERS_ONLY"] === "1"
          ? "bundled_only"
          : "explicit_override"
      : "not_installed";
    let lease: BinaryLease | undefined;
    let version: string | null = null;
    try {
      lease = await this.resolveForSession(engine);
      const path = lease.executablePath;
      if (path && lease.source !== "unresolved") {
        if (!native) reason = this.hostWritable(lease) ? null : "externally_managed";
        version = lease.version ?? (await this.probeLeaseVersion(engine, lease, homedir()));
      }
    } catch {
      // バージョン取得失敗でも導入元と更新可否を返す。
    } finally {
      lease?.release();
    }
    return {
      version,
      source: lease?.source ?? "unresolved",
      selfUpdateSupported: reason === null,
      selfUpdateBlockedReason: reason,
    };
  }
  private async candidate(
    file: string | ReturnType<typeof localCommand>,
    source: Candidate["source"],
    digest?: string,
  ): Promise<Candidate> {
    const path = typeof file === "string" ? file : file.path;
    const local = typeof file === "string" ? undefined : file;
    const key = local?.key ?? identity(path);
    const target = local?.target ?? path;
    const excluded = () => this.excluded.has(key) || (local && this.excluded.has(local.targetKey));
    const hasTargetExclusion = () => [...this.excluded].some((k) => k.startsWith(`${target}:`));
    if (excluded()) throw new Error("Quarantined");
    let probe = this.versions.get(key);
    if (!probe || probe.until <= Date.now()) {
      for (const [k, v] of this.versions) if (v.until <= Date.now()) this.versions.delete(k);
      const value = (async () => {
        if (source === "local_cli" && !(await nativeHeader(target)))
          throw new Error("Not a native CLI");
        let hash: string | undefined;
        if (digest || hasTargetExclusion()) {
          hash = await sha256(target);
          if (digest && hash !== digest) throw new Error("Managed binary changed");
          if (this.excluded.has(`${target}:${hash}`)) throw new Error("Quarantined");
        }
        if (excluded()) throw new Error("Quarantined");
        local?.assertCurrent();
        return { version: await this.probeVersion(path, homedir()), hash };
      })();
      probe = { until: Date.now() + 30000, value };
      this.versions.set(key, probe);
    }
    const { version, hash } = await probe.value;
    // 別名の隔離はバージョン取得中やキャッシュの有効期間中にも起こる。
    if (hasTargetExclusion()) {
      const currentHash = hash ?? (await sha256(target));
      if (this.excluded.has(`${target}:${currentHash}`)) throw new Error("Quarantined");
    }
    local?.assertCurrent();
    if ((!local && identity(path) !== key) || excluded()) throw new Error("Stale CLI");
    return { key, path, source, version, ...(local ? { assertCurrent: local.assertCurrent } : {}) };
  }
  // 昇格前はキャッシュを経由せず、隔離した cwd で実行可否も検査する。
  async probeVersion(path: string, cwd: string, engine: EngineId = "claude") {
    if (this.options.probe)
      return parseEngineCliVersion(engine, await this.options.probe(path, cwd));
    const { stdout } = await execCliUsageCommand(path, ["--version"], {
      cwd,
      ...(windows ? { envOverrides: { NoDefaultCurrentDirectoryInExePath: "1" } } : {}),
      timeoutMs: 3000,
      maxBuffer: 4096,
    });
    return parseEngineCliVersion(engine, stdout);
  }
  // ネイティブの optional dependency がない場合も JS アダプターは利用できる。
  async baseline(engine: NativeEngine) {
    let adapter: string | null = null;
    try {
      const bundle = this.bundle(engine);
      adapter = bundle.adapter;
      const packageVersion = semver(bundle.version);
      const bundled = await this.candidate(bundle.binaryPath, "bundled");
      return { adapter, bundled, packageVersion, cliVersion: bundled.version };
    } catch {
      if (!adapter) {
        try {
          adapter = join(dirname(adapterManifest(engine)), "dist", "index.js");
        } catch {
          /* アダプター自体も未導入 */
        }
      }
      return {
        adapter,
        bundled: null,
        packageVersion: "0.0.0",
        cliVersion: engine === "claude" ? "2.1.328" : "0.0.0",
      };
    }
  }
  overrides(engine: NativeEngine, path: string, bundledFallback?: string | null) {
    const rg =
      engine === "codex" && bundledFallback !== null ? rgPath(bundledFallback ?? path) : undefined;
    const search = this.env.PATH ?? this.env.Path ?? "";
    return {
      [override[engine]]: path,
      ...(rg
        ? {
            PATH: (bundledFallback ? [search, dirname(rg)] : [dirname(rg), search])
              .filter(Boolean)
              .join(delimiter),
          }
        : {}),
      ...(windows ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
    };
  }
  async getGenerationKey(engine: EngineId) {
    const lease = await this.resolveForSession(engine);
    lease.release();
    return lease.generationKey;
  }
  async resolveForSession(
    engine: EngineId,
    opts: { bundledOnly?: boolean; cwd?: string } = {},
  ): Promise<BinaryLease> {
    if (engine === "antigravity" || engine === "grok") {
      while (this.hostSwaps.has(engine)) await this.hostSwaps.get(engine);
      const lease = this.host(engine, opts.cwd);
      if (lease.source === "unresolved") return lease;
      const readers = this.hostReaders.get(engine) ?? new Set<Promise<void>>();
      this.hostReaders.set(engine, readers);
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      readers.add(done);
      return {
        ...lease,
        release() {
          if (readers.delete(done)) release();
        },
      };
    }
    const explicit = this.env[override[engine]];
    if (explicit) {
      let key = explicit;
      try {
        key = identity(explicit);
      } catch {
        /* 明示指定はそのまま渡す。 */
      }
      return {
        source: "explicit",
        generationKey: key,
        executablePath: explicit,
        envOverrides: {
          [override[engine]]: explicit,
          ...(windows ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
        },
        release() {},
      };
    }
    const { bundled, packageVersion, cliVersion } = await this.baseline(engine);
    const fallback: BinaryLease = bundled
      ? {
          source: "bundled",
          envOverrides: windows ? { NoDefaultCurrentDirectoryInExePath: "1" } : {},
          executablePath: bundled.path,
          generationKey: bundled.key,
          version: bundled.version,
          release() {},
        }
      : {
          source: "unresolved",
          executablePath: null,
          envOverrides: {},
          generationKey: "unresolved",
          release() {},
        };
    if (opts.bundledOnly || !this.automatic(engine)) return fallback;
    await this.loadQuarantine();
    const pointer = await this.current(engine);
    const current =
      pointer &&
      pointer.version.split(".")[0] === packageVersion.split(".")[0] &&
      !this.blockedRelease(engine, pointer.version, pointer.sha256)
        ? pointer
        : undefined;
    const release = current ? this.retain(current.slot) : () => {};
    let held = false;
    try {
      const local = [];
      for (const { path: dir, searchCurrent } of this.dirs(engine, opts.cwd)) {
        try {
          const cli = localCommand(join(dir, engine + ext), opts.cwd, searchCurrent);
          if (inside(cli.target, this.root) || (windows && !/\.exe$/i.test(cli.target))) continue;
          local.push(cli);
        } catch {
          /* 未導入 */
        }
      }
      const [managed, ...others] = await Promise.all([
        current
          ? this.candidate(current.binaryPath, "managed", current.sha256).catch(() => undefined)
          : undefined,
        ...local.map((cli) => this.candidate(cli, "local_cli").catch(() => undefined)),
      ]);
      let best = bundled;
      for (const item of [managed, ...others]) {
        if (
          item &&
          compatible(engine, item.version, cliVersion) &&
          (!best ||
            compare(item.version, best.version) > 0 ||
            (item.source === "managed" && item.version === best.version))
        )
          best = item;
      }
      if (!best || best === bundled) return fallback;
      const envOverrides =
        best.source === "managed"
          ? this.overrides(engine, best.path)
          : this.overrides(engine, best.path, bundled?.path ?? null);
      held = best.source === "managed";
      return {
        source: best.source,
        ...(held && current
          ? { managed: { engine, version: current.version, sha256: current.sha256 } }
          : {}),
        envOverrides,
        executablePath: best.path,
        generationKey: best.key,
        version: best.version,
        ...(best.assertCurrent ? { assertCurrent: best.assertCurrent } : {}),
        release: held ? release : () => {},
      };
    } finally {
      if (!held) release();
    }
  }
}
