import { execFile } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { AcpSessionClient } from "@anyprojects/acp-adapters";
import { extractAdapter } from "./adapter-archive.js";
import {
  atomicJson,
  compare,
  compatible,
  type EngineBinaryResolver,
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
const teams = { claude: "Q6L2SF6YDW", codex: "2DC432GLL2" };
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

export function checkSignature(engine: NativeEngine, details: string) {
  if (
    !details.split("\n").includes(`TeamIdentifier=${teams[engine]}`) ||
    !/^Timestamp=.+$/m.test(details) ||
    !/\bflags=0x10000\(runtime\)/.test(details) ||
    /Signature=adhoc/.test(details)
  )
    throw new Error("Untrusted Developer ID signature");
}
async function verifySignature(engine: NativeEngine, path: string, signal: AbortSignal) {
  const opts = { signal, timeout: 30000, windowsHide: true };
  if (process.platform === "darwin") {
    await run("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", path], opts);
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
export interface UpdaterOptions {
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
  private readonly checks = new Map<NativeEngine, Promise<void>>();
  constructor(
    private readonly resolver: EngineBinaryResolver,
    private readonly options: UpdaterOptions = {},
  ) {}
  start() {
    const tick = () => {
      this.triggerIfStale(30 * 60_000);
      this.timer = setTimeout(tick, interval).unref();
    };
    this.timer = setTimeout(tick, this.options.startupDelayMs ?? 15000).unref();
  }
  triggerIfStale(age: number) {
    if (this.controller.signal.aborted || this.running || Date.now() - this.last < age) return;
    this.last = Date.now();
    this.running = (async () => {
      for (const engine of ["claude", "codex"] as const) {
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
  update(engine: NativeEngine) {
    const prior = this.checks.get(engine);
    if (prior) return prior;
    const pending = this.install(engine).finally(() => this.checks.delete(engine));
    this.checks.set(engine, pending);
    return pending;
  }
  private async install(engine: NativeEngine) {
    if (!this.resolver.automatic(engine)) return;
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(5 * 60_000)]);
    signal.throwIfAborted();
    await this.resolver.loadQuarantine();
    const bundle = this.resolver.bundle(engine);
    const { meta, version } = await this.metadata(engine, signal);
    const current = await this.resolver.current(engine);
    if (
      version.split(".")[0] !== bundle.version.split(".")[0] ||
      compare(version, bundle.version) <= 0 ||
      (current && compare(version, current.version) <= 0)
    ) {
      if (current) await this.gc(engine);
      return;
    }
    const dir = await this.resolver.directory(engine);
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
      const [baseline, cliVersion] = await Promise.all([
        this.resolver.version(bundle.binaryPath),
        this.resolver.version(bin),
      ]);
      if (
        !compatible(engine, cliVersion, baseline) ||
        (current && compare(cliVersion, current.cliVersion) < 0)
      )
        throw new Error("Incompatible CLI");
      const hash = await sha256(bin);
      const cwd = await mkdtemp(join(staging, "smoke-"));
      await (this.options.smoke ?? smokeAdapter)(
        engine,
        bundle.adapter,
        cwd,
        this.resolver.overrides(engine, bin),
        signal,
      );
      signal.throwIfAborted();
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
              previous: this.resolver.isQuarantined(current.slot) ? current.previous : current.slot,
            }
          : {}),
      };
      signal.throwIfAborted();
      await atomicJson(join(dir, "current.json"), pointer);
      moved = false;
      await this.gc(engine);
    } finally {
      if (moved) await rm(slot, { recursive: true, force: true });
      await rm(staging, { recursive: true, force: true });
    }
  }
  private async gc(engine: NativeEngine) {
    const current = await this.resolver.current(engine);
    if (!current) return;
    const dir = dirname(current.slot);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !slotPattern.test(entry.name)) continue;
      const path = join(dir, entry.name);
      if (
        path !== current.slot &&
        path !== current.previous &&
        !this.resolver.inUse(path) &&
        !this.resolver.isQuarantined(path)
      )
        await rm(path, { recursive: true, force: true });
    }
  }
}
