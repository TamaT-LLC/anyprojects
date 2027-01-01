import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { AcpSessionClient } from "@anyprojects/acp-adapters";
import { ALL_ENGINE_IDS, type EngineBinaryStatus, type EngineId } from "@anyprojects/contracts";
import { ensurePrivateDir } from "../security/private-dir.js";
import { extractAdapter } from "./adapter-archive.js";
import {
  atomicJson,
  type BinaryLease,
  compare,
  compatible,
  type EngineBinaryResolver,
  type HostEngine,
  type HostUpdateTarget,
  isMissingPathError,
  type NativeEngine,
  type Pointer,
  packageBinary,
  rgPath,
  semver,
  sha256,
  slotPattern,
  suffix,
} from "./engine-binary-resolver.js";
import { systemTool } from "./windows-tools.js";

const run = promisify(execFile);
const registry = "https://registry.npmjs.org";
const teams = {
  claude: "Q6L2SF6YDW",
  codex: "2DC432GLL2",
  antigravity: "EQHXZ8M8AV",
  grok: "5Y6N3AJ54S",
};
const interval = 6 * 60 * 60_000;

interface Metadata {
  name: string;
  version: string;
  optionalDependencies?: Record<string, string>;
  dist: {
    tarball: string;
    integrity: string;
    attestations?: { url: string; provenance?: { predicateType: string } };
  };
}

export function checkSignature(engine: EngineId, details: string) {
  if (
    !details.split("\n").includes(`TeamIdentifier=${teams[engine]}`) ||
    !/^Timestamp=.+$/m.test(details) ||
    !/\bflags=0x10000\(runtime\)/.test(details) ||
    /Signature=adhoc/.test(details)
  )
    throw new Error("Untrusted Developer ID signature");
}
export function developerRequirement(engine: EngineId) {
  return `=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "${teams[engine]}"`;
}
async function verifySignature(engine: EngineId, path: string, signal: AbortSignal) {
  const opts = { signal, timeout: 30000, windowsHide: true };
  if (process.platform === "darwin") {
    await run(
      "/usr/bin/codesign",
      ["--verify", "--strict", "--verbose=2", "-R", developerRequirement(engine), path],
      opts,
    );
    const { stderr } = await run("/usr/bin/codesign", ["-dv", "--verbose=4", path], opts);
    checkSignature(engine, stderr);
  } else if (process.platform === "win32") {
    const exe = join(dirname(systemTool("cmd")), "WindowsPowerShell", "v1.0", "powershell.exe");
    await run(
      exe,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "$ErrorActionPreference='Stop'; if ((Get-AuthenticodeSignature -LiteralPath $env:AP_BINARY).Status -ne 'Valid') { exit 1 }",
      ],
      { ...opts, env: { ...process.env, AP_BINARY: path } },
    );
  } else if (process.platform !== "linux") throw new Error("Unsupported platform");
}

export async function smokeAdapter(
  engine: NativeEngine,
  adapter: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  const client = new AcpSessionClient({
    engine,
    cwd,
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    spec: { engine, command: process.execPath, args: [adapter] },
  });
  const stop = () => client.close({ timeoutMs: 1000 });
  const abort = () => {
    void stop().catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const { rawResult } = await client.initialize({ timeoutMs: 15000 });
    if (rawResult["protocolVersion"] !== 1 || client.isClosed())
      throw new Error("Invalid ACP initialize response");
  } finally {
    signal.removeEventListener("abort", abort);
    await stop();
  }
}
type UpdateState = Pick<
  EngineBinaryStatus,
  "updating" | "pendingIdle" | "lastCheckedAt" | "lastUpdatedAt" | "updateError"
>;
function initialState(): UpdateState {
  return {
    updating: false,
    pendingIdle: false,
    lastCheckedAt: null,
    lastUpdatedAt: null,
    updateError: null,
  };
}
async function runSelfUpdate(
  _engine: HostEngine,
  path: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const detached = process.platform !== "win32";
    const child = spawn(path, ["update"], {
      cwd,
      env,
      detached,
      windowsHide: true,
      stdio: "ignore",
    });
    const abort = () => {
      if (!child.pid) return;
      try {
        if (detached) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // 終了と中断が競合した場合は close で回収する。
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    // 中断時も子の終了を待ってからエンジンの排他を解除する。
    let failed = false;
    child.on("error", () => {
      failed = true;
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (!failed && !signal.aborted && code === 0) resolve();
      else reject(new Error("Provider update failed"));
    });
  });
}

export interface UpdaterOptions {
  isEngineBusy?: (engine: EngineId) => boolean;
  prepareEngineForBinarySwap?: (engine: EngineId) => Promise<void>;
  tryBeginBinarySwap?: (engine: EngineId) => (() => void) | undefined;
  onStatusChanged?: () => void;
  onBinaryUpdated?: (engine: EngineId) => void;
  execSelfUpdate?: typeof runSelfUpdate;
  startupDelayMs?: number;
  request?: typeof fetch;
  verify?: typeof verifySignature;
  smoke?: typeof smokeAdapter;
}
export class AdapterBinaryUpdater {
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private last = -Infinity;
  private running: Promise<void> | undefined;
  private readonly checks = new Map<EngineId, Promise<void>>();
  private status: Record<EngineId, UpdateState> = {
    claude: initialState(),
    codex: initialState(),
    antigravity: initialState(),
    grok: initialState(),
  };
  getStatusSnapshot(): Readonly<Record<EngineId, UpdateState>> {
    return this.status;
  }
  private setStatus(engine: EngineId, patch: Partial<UpdateState>) {
    this.status = { ...this.status, [engine]: { ...this.status[engine], ...patch } };
    this.options.onStatusChanged?.();
  }
  async loadVerifiedDates() {
    await Promise.all(
      (["claude", "codex"] as const).map(async (engine) => {
        const current = await this.resolver.current(engine);
        if (!current || this.status[engine].lastUpdatedAt !== null) return;
        const at = Date.parse(current.verifiedAt);
        if (Number.isFinite(at)) this.setStatus(engine, { lastUpdatedAt: at });
      }),
    );
  }
  constructor(
    private readonly resolver: EngineBinaryResolver,
    private readonly options: UpdaterOptions = {},
  ) {}
  start() {
    void this.loadVerifiedDates();
    const tick = () => {
      this.triggerIfStale(30 * 60_000);
      this.timer = setTimeout(tick, interval).unref();
    };
    this.timer = setTimeout(tick, this.options.startupDelayMs ?? 15000).unref();
  }
  triggerIfStale(age: number) {
    if (
      this.resolver.env["ANYPROJECTS_BUNDLED_ADAPTERS_ONLY"] === "1" ||
      this.resolver.env["ANYPROJECTS_DISABLE_PROVIDER_AUTO_UPDATE"] === "1" ||
      this.controller.signal.aborted ||
      this.running ||
      Date.now() - this.last < age
    )
      return;
    this.last = Date.now();
    this.running = (async () => {
      for (const engine of ALL_ENGINE_IDS) {
        if (this.controller.signal.aborted) break;
        // 取得失敗時は現行スロットを維持し、次の周期で再確認する。
        await this.update(engine).catch(() => undefined);
      }
    })().finally(() => {
      this.running = undefined;
    });
  }
  async shutdown() {
    clearTimeout(this.timer);
    this.controller.abort();
    await Promise.allSettled([this.running, ...this.checks.values()]);
  }
  private async *download(url: string, max: number, signal: AbortSignal) {
    const parsed = new URL(url);
    if (
      parsed.origin !== registry ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new Error("Untrusted registry URL");
    const response = await (this.options.request ?? fetch)(url, { signal, redirect: "error" });
    if (!response.ok || !response.body) throw new Error("Registry request failed");
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        max -= value.length;
        if (max < 0) throw new Error("Registry response too large");
        yield value;
      }
    } finally {
      await reader.cancel();
    }
  }
  private async json(url: string, signal: AbortSignal) {
    const chunks = [];
    for await (const chunk of this.download(url, 4 * 1024 * 1024, signal)) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  private async metadata(engine: NativeEngine, signal: AbortSignal) {
    const name =
      engine === "claude" ? `@anthropic-ai/claude-agent-sdk-${suffix.claude}` : "@openai/codex";
    const url = `${registry}/${name.replace("/", "%2f")}`;
    let meta: Metadata = await this.json(`${url}/latest`, signal);
    const version = semver(meta.version);
    if (meta.name !== name || meta.version !== version) throw new Error("Unexpected npm package");
    if (engine === "codex") {
      const target = `${version}-${suffix.codex}`;
      if (
        meta.optionalDependencies?.[`@openai/codex-${suffix.codex}`] !==
        `npm:@openai/codex@${target}`
      )
        throw new Error("Unexpected Codex alias");
      meta = await this.json(`${url}/${encodeURIComponent(target)}`, signal);
      if (meta.name !== name || meta.version !== target)
        throw new Error("Unexpected Codex package");
    }
    return { meta, version };
  }
  private async archive(meta: Metadata, path: string, signal: AbortSignal) {
    const { tarball, integrity, attestations } = meta.dist;
    if (
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) ||
      decodeURIComponent(new URL(tarball).pathname) !==
        `/${meta.name}/-/${meta.name.split("/")[1]}-${meta.version}.tgz`
    )
      throw new Error("Invalid npm distribution");
    const hash = createHash("sha512");
    const file = await open(path, "wx", 0o600);
    try {
      for await (const data of this.download(tarball, 384 * 1024 * 1024, signal)) {
        hash.update(data);
        await file.writeFile(data);
      }
    } finally {
      await file.close();
    }
    const digest = hash.digest();
    if (!timingSafeEqual(digest, Buffer.from(integrity.slice(7), "base64")))
      throw new Error("SHA-512 mismatch");
    if (process.platform === "linux" && attestations !== undefined) {
      const predicate = attestations.provenance?.predicateType;
      if (
        !predicate?.startsWith("https://slsa.dev/provenance/") ||
        decodeURIComponent(new URL(attestations.url).pathname) !==
          `/-/npm/v1/attestations/${meta.name}@${meta.version}`
      )
        throw new Error("Invalid npm provenance metadata");
      const result = await this.json(attestations.url, signal);
      const proof = result.attestations.find(
        (a: { predicateType: string }) => a.predicateType === predicate,
      );
      const envelope = proof?.bundle?.dsseEnvelope;
      const statement = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8"));
      if (
        !envelope.signatures?.[0]?.sig ||
        statement.predicateType !== predicate ||
        !statement.subject.some(
          (s: { digest: { sha512: string } }) => s.digest.sha512 === digest.toString("hex"),
        )
      )
        throw new Error("Provenance subject mismatch");
    }
  }
  async checkForUpdates({ engine }: { engine?: EngineId } = {}) {
    await Promise.allSettled((engine ? [engine] : ALL_ENGINE_IDS).map((id) => this.update(id)));
  }
  notifyEngineIdle(engine: EngineId) {
    if (!this.status[engine].pendingIdle || this.options.isEngineBusy?.(engine)) return;
    const prior = this.checks.get(engine);
    if (prior) {
      // 解放通知が一時ディレクトリの後始末と重なったら、完了後に再判定する。
      void prior.then(
        () => this.notifyEngineIdle(engine),
        () => undefined,
      );
      return;
    }
    void this.checkForUpdates({ engine });
  }
  private defer(engine: HostEngine) {
    if (this.controller.signal.aborted || this.status[engine].pendingIdle) return;
    this.setStatus(engine, { pendingIdle: true, updating: false, updateError: null });
  }
  update(engine: EngineId): Promise<void> {
    const prior = this.checks.get(engine);
    if (prior) return prior;
    if (this.controller.signal.aborted) return Promise.resolve();
    if (
      (engine === "antigravity" || engine === "grok") &&
      this.options.isEngineBusy?.(engine) &&
      this.resolver.hostWritable(this.resolver.host(engine))
    ) {
      this.defer(engine);
      return Promise.resolve();
    }
    const pending = Promise.resolve()
      .then(async () => {
        if (engine === "antigravity" || engine === "grok") await this.updateHost(engine);
        else await this.install(engine);
      })
      .catch((error: unknown) => {
        this.setStatus(engine, { updateError: "update_failed" });
        throw error;
      })
      .finally(() => {
        this.checks.delete(engine);
        if (!this.status[engine].pendingIdle)
          this.setStatus(engine, { updating: false, lastCheckedAt: Date.now() });
      });
    this.checks.set(engine, pending);
    this.setStatus(engine, { updating: true, pendingIdle: false, updateError: null });
    return pending;
  }
  private updated(engine: EngineId, lastUpdatedAt = Date.now()) {
    this.setStatus(engine, { lastUpdatedAt });
    this.options.onBinaryUpdated?.(engine);
  }
  async recoverHostUpdates() {
    await Promise.all(
      (["antigravity", "grok"] as const).map(async (engine) => {
        try {
          await this.recoverHost(engine);
        } catch {
          this.setStatus(engine, { updateError: "update_failed" });
        }
      }),
    );
  }
  private async recoverHost(engine: HostEngine) {
    const file = this.resolver.pendingHostUpdatePath(engine);
    const info = await lstat(file).catch((error: unknown) => {
      if (!isMissingPathError(error)) throw error;
    });
    if (!info) return;
    await ensurePrivateDir(this.resolver.root, { checkOnly: true });
    if (!info.isFile()) throw new Error("Invalid pending update");
    const { invocationPath, generationKey } = JSON.parse(await readFile(file, "utf8"));
    if (
      typeof invocationPath !== "string" ||
      !isAbsolute(invocationPath) ||
      typeof generationKey !== "string"
    )
      throw new Error("Invalid pending update");
    await this.resolver.withHostSwap(engine, this.controller.signal, async (target) => {
      await this.finishHostUpdate(engine, target(invocationPath), generationKey);
    });
  }
  private async finishHostUpdate(
    engine: HostEngine,
    after: HostUpdateTarget,
    generationKey: string,
  ) {
    // 検証対象が消えた場合と隔離済みの場合は再検証不要。隔離の書き込み失敗時は記録を残す。
    if (after === "quarantined") await this.resolver.quarantinePersisted();
    else if (after !== "missing" && after.generationKey !== generationKey)
      await this.verifyHost(engine, after, true);
    await rm(this.resolver.pendingHostUpdatePath(engine), { force: true });
    return typeof after === "string" ? null : after;
  }
  private async verifyHost(engine: HostEngine, after: BinaryLease, replaced: boolean) {
    if (!after.executablePath) throw new Error("Missing updated CLI");
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(60_000)]);
    signal.throwIfAborted();
    try {
      await (this.options.verify ?? verifySignature)(engine, after.executablePath, signal);
    } catch (error) {
      // 停止中は検証待ちを残す。隔離の永続化に失敗した場合も起動を許可しない。
      if (replaced && !this.controller.signal.aborted) {
        after.assertCurrent?.();
        await this.resolver.quarantine(after);
        await rm(this.resolver.pendingHostUpdatePath(engine));
      }
      throw error;
    }
    signal.throwIfAborted();
    after.assertCurrent?.();
  }
  private async updateHost(engine: HostEngine) {
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(180_000)]);
    const verify = this.options.verify ?? verifySignature;
    signal.throwIfAborted();
    await this.recoverHost(engine);
    const before = this.resolver.host(engine);
    const status = await this.resolver.inspectBinaryStatus(engine);
    if (!status.selfUpdateSupported || !before.executablePath) return;
    if (this.options.isEngineBusy?.(engine)) return this.defer(engine);
    if (!status.version) throw new Error("Missing CLI version");
    before.assertCurrent?.();
    await verify(engine, before.executablePath, signal);
    const cwd = await mkdtemp(join(tmpdir(), "anyprojects-provider-"));
    let release: (() => void) | undefined;
    try {
      if (this.options.isEngineBusy?.(engine)) return this.defer(engine);
      await this.options.prepareEngineForBinarySwap?.(engine);
      if (this.options.isEngineBusy?.(engine)) return this.defer(engine);
      release = this.options.tryBeginBinarySwap?.(engine);
      if (this.options.tryBeginBinarySwap && !release) return this.defer(engine);
      const invocationPath = before.invocationPath ?? before.executablePath;
      const generationKey = before.generationKey;
      before.assertCurrent?.();
      await this.resolver.withHostSwap(engine, signal, async (target) => {
        const file = this.resolver.pendingHostUpdatePath(engine);
        await ensurePrivateDir(this.resolver.root);
        const current = target(invocationPath);
        if (
          typeof current === "string" ||
          current.generationKey !== generationKey ||
          !this.resolver.hostWritable(current)
        )
          throw new Error("Stale CLI");
        signal.throwIfAborted();
        await atomicJson(file, { invocationPath, generationKey });
        try {
          signal.throwIfAborted();
          if (!this.resolver.hostWritable(current)) throw new Error("Stale CLI");
        } catch (error) {
          await rm(file, { force: true });
          throw error;
        }
        let failure: { error: unknown } | undefined;
        try {
          await (this.options.execSelfUpdate ?? runSelfUpdate)(
            engine,
            invocationPath,
            cwd,
            { ...this.resolver.env, ...before.envOverrides, CI: "1" },
            signal,
          );
        } catch (error) {
          failure = { error };
        }
        // 置換後の終了コードやタイムアウトに関係なく、排他解除前に新世代を検証する。
        this.resolver.invalidateHostCache(engine);
        const after = await this.finishHostUpdate(engine, target(invocationPath), generationKey);
        if (!after) throw new Error("Updated CLI unavailable");
        if (after.generationKey === generationKey) {
          if (failure) throw failure.error;
          await this.verifyHost(engine, after, false);
        }
        const version = await this.resolver.probeLeaseVersion(engine, after, cwd);
        if (version !== status.version) this.updated(engine);
        if (failure) throw failure.error;
      });
    } finally {
      release?.();
      await rm(cwd, { recursive: true, force: true });
    }
  }
  private async install(engine: NativeEngine) {
    if (!this.resolver.automatic(engine)) return;
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(5 * 60_000)]);
    signal.throwIfAborted();
    await this.resolver.loadQuarantine();
    const dir = await this.resolver.directory(engine);
    await this.gc(engine, dir);
    const { adapter, packageVersion, cliVersion: baseline } = await this.resolver.baseline(engine);
    if (!adapter) return;
    const { meta, version } = await this.metadata(engine, signal);
    const current = await this.resolver.current(engine);
    if (
      this.resolver.blockedRelease(engine, version) ||
      version.split(".")[0] !== packageVersion.split(".")[0] ||
      compare(version, packageVersion) <= 0 ||
      (current && compare(version, current.version) <= 0)
    ) {
      return;
    }
    const staging = await mkdtemp(join(dir, ".staging-"));
    const slot = join(dir, `slot-${randomUUID()}`);
    let moved = false;
    try {
      const archive = join(staging, "adapter.tgz");
      await this.archive(meta, archive, signal);
      const pkg = join(staging, "package");
      await mkdir(pkg, { mode: 0o700 });
      await extractAdapter(archive, pkg, signal);
      const bin = packageBinary(engine, pkg);
      const rg = engine === "codex" ? rgPath(bin) : undefined;
      if (engine === "codex" && !rg) throw new Error("Missing Codex rg");
      for (const file of rg ? [bin, rg] : [bin]) {
        await chmod(file, 0o755);
        await (this.options.verify ?? verifySignature)(engine, file, signal);
      }
      const hash = await sha256(bin);
      if (await this.resolver.rejectKnownBinary(engine, version, hash)) return;
      const cwd = await mkdtemp(join(staging, "smoke-"));
      const cliVersion = await this.resolver.probeVersion(bin, cwd);
      if (
        !compatible(engine, cliVersion, baseline) ||
        (current && compare(cliVersion, current.cliVersion) < 0)
      )
        throw new Error("Incompatible CLI");
      await (this.options.smoke ?? smokeAdapter)(
        engine,
        adapter,
        cwd,
        this.resolver.overrides(engine, bin),
        signal,
      );
      signal.throwIfAborted();
      if (await this.resolver.rejectKnownBinary(engine, version, hash)) return;
      await rename(pkg, slot);
      moved = true;
      const pointer: Pointer = {
        version,
        cliVersion,
        binaryPath: join(slot, relative(pkg, bin)),
        sha256: hash,
        verifiedAt: new Date().toISOString(),
        ...(current
          ? {
              previous: current.slot,
              previousRelease: {
                binaryPath: current.binaryPath,
                version: current.version,
                cliVersion: current.cliVersion,
                verifiedAt: current.verifiedAt,
                sha256: current.sha256,
              },
            }
          : {}),
      };
      signal.throwIfAborted();
      await atomicJson(join(dir, "current.json"), pointer);
      moved = false;
      this.updated(engine, Date.parse(pointer.verifiedAt));
      await this.gc(engine, dir);
    } finally {
      if (moved) await rm(slot, { recursive: true, force: true });
      await rm(staging, { recursive: true, force: true });
    }
  }
  // current.json が存在しない・破損・参照先欠落のいずれかであることを確認できた場合のみ、
  // 孤立した非利用 slot-* の回収を許可する。EACCES/EBUSY などの一時的な I/O 失敗時は
  // 稼働中の正常スロットを誤削除しないよう安全側 (false) に倒す。
  private async canReclaimOrphanSlots(engine: NativeEngine, dir: string) {
    const file = join(dir, "current.json");
    let raw: string;
    try {
      if (!(await lstat(file)).isFile()) return true;
      raw = await readFile(file, "utf8");
    } catch (error) {
      return isMissingPathError(error);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return true;
    }
    if (typeof parsed !== "object" || parsed === null) return true;
    const value = parsed as Partial<Pointer>;
    if (
      typeof value.binaryPath !== "string" ||
      typeof value.sha256 !== "string" ||
      typeof value.cliVersion !== "string" ||
      typeof value.version !== "string"
    ) {
      return true;
    }
    const slot = relative(dir, value.binaryPath).split(sep)[0];
    try {
      if (
        !slot ||
        !slotPattern.test(slot) ||
        value.binaryPath !== packageBinary(engine, join(dir, slot)) ||
        !/^[a-f0-9]{64}$/.test(value.sha256) ||
        semver(value.cliVersion) !== value.cliVersion ||
        semver(value.version) !== value.version
      ) {
        return true;
      }
    } catch {
      return true;
    }
    const slotPath = join(dir, slot);
    const rg = engine === "codex" ? rgPath(value.binaryPath) : undefined;
    if (engine === "codex" && !rg) return true;
    try {
      if (!(await lstat(slotPath)).isDirectory()) return true;
      if (!(await lstat(value.binaryPath)).isFile()) return true;
      if (rg && !(await lstat(rg)).isFile()) return true;
    } catch (error) {
      return isMissingPathError(error);
    }
    return false;
  }
  private async gc(engine: NativeEngine, dir: string) {
    let current = await this.resolver.current(engine);
    if (current && this.resolver.isQuarantined(current.slot)) {
      // 不良版の識別子を永続化してからポインタを戻す。利用中の実体は最後の解放まで残す。
      await this.resolver.quarantinePersisted();
      const previous = current.previousRelease;
      const file = join(dir, "current.json");
      if (
        previous &&
        current.previous &&
        !this.resolver.isQuarantined(current.previous) &&
        !this.resolver.blockedRelease(engine, previous.version, previous.sha256)
      ) {
        await atomicJson(file, previous);
      } else await rm(file, { force: true });
      current = await this.resolver.current(engine);
    }
    // current.json が欠落・破損・参照先欠落で current が確定しない場合、どの slot-* も
    // resolver から再解決されない孤立ディレクトリとなるため、ディスク肥大化を防ぐ目的で
    // 利用中 (inUse) 以外を回収する。一方、current.json の確認が一時的な I/O エラー等で
    // 不確定な場合は非隔離スロットを保持して安全側に倒す。
    const preserveUnreferencedSlots = !current && !(await this.canReclaimOrphanSlots(engine, dir));
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      if (/^\.staging-[a-zA-Z0-9_-]+$/.test(entry.name)) {
        if (Date.now() - (await lstat(path)).mtimeMs < 60 * 60_000) continue;
      } else if (slotPattern.test(entry.name)) {
        const bad = this.resolver.isQuarantined(path);
        if (bad) await this.resolver.quarantinePersisted();
        if (
          path === current?.slot ||
          (!bad && (preserveUnreferencedSlots || path === current?.previous)) ||
          this.resolver.inUse(path)
        )
          continue;
      } else continue;
      await rm(path, { recursive: true, force: true });
    }
  }
}
