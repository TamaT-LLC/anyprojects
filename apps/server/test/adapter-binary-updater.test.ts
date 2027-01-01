import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { EngineSpawnStagger } from "@anyprojects/acp-adapters";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AdapterBinaryUpdater,
  checkSignature,
  developerRequirement,
  smokeAdapter,
} from "../src/runtime/adapter-binary-updater.js";
import { probeEngineAuth } from "../src/runtime/engine-auth.js";
import * as binaries from "../src/runtime/engine-binary-resolver.js";
import {
  EngineBinaryResolver,
  type NativeEngine,
  packageBinary,
  rgPath,
  suffix,
} from "../src/runtime/engine-binary-resolver.js";
import { probeResolvedQuota } from "../src/runtime/engine-launch.js";
import { createModelCatalog } from "../src/runtime/model-catalog.js";

function entry(path: string, body: string, type = "0") {
  const block = Buffer.alloc(512);
  block.write(path);
  block.write("0000755", 100);
  block.write(body.length.toString(8).padStart(11, "0"), 124);
  block.fill(32, 148, 156);
  block.write(type, 156);
  block.write("ustar", 257);
  block.write(
    `${block
      .reduce((s, n) => s + n, 0)
      .toString(8)
      .padStart(6, "0")}\0 `,
    148,
  );
  return Buffer.concat([block, Buffer.from(body), Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const registry = "https://registry.npmjs.org";
let root: string;
let bad: string;
let release: number;
let resolver: EngineBinaryResolver;
let updater: AdapterBinaryUpdater;
const routes: string[] = [];
const verify = vi.fn(async () => {
  if (bad === "signature") throw new Error(bad);
});
const smoke = vi.fn(async () => {
  if (bad === "initialize") throw new Error(bad);
});
const server = createServer((req, res) => {
  const route = req.url ?? "";
  routes.push(route);
  const engine: NativeEngine = route.includes("codex") ? "codex" : "claude";
  const version = bad === "major" ? "1.0.0" : `0.3.${release}`;
  const name =
    engine === "codex" ? "@openai/codex" : `@anthropic-ai/claude-agent-sdk-${suffix.claude}`;
  const alias = `${version}-${suffix.codex}`;
  if (route === "/@openai%2fcodex/latest") {
    res.end(
      JSON.stringify({
        name,
        version,
        optionalDependencies: { [`@openai/codex-${suffix.codex}`]: `npm:@openai/codex@${alias}` },
      }),
    );
    return;
  }
  const target = engine === "claude" ? version : alias;
  const tarball = `${registry}/${name}/-/${name.split("/")[1]}-${target}.tgz`;
  const bin = relative(root, packageBinary(engine, root)).split(sep).join("/");
  const files = [
    entry(
      `package/${bin}`,
      engine === "claude" ? `2.1.${328 + (bad === "duplicate" ? 1 : release)}` : version,
    ),
  ];
  if (engine === "codex")
    files.push(entry(`package/${bin.replace("/codex/codex", "/path/rg")}`, "rg"));
  if (bad === "traversal") files.push(entry("package/../../escape", "bad"));
  if (bad === "symlink") files.push(entry("package/link", "", "2"));
  const tgz = gzipSync(Buffer.concat([...files, Buffer.alloc(1024)]));
  if (route.endsWith(".tgz")) {
    res.end(tgz);
    return;
  }
  const integrity =
    "sha512-" +
    createHash("sha512")
      .update(bad === "integrity" ? "bad" : tgz)
      .digest("base64");
  res.end(JSON.stringify({ name, version: target, dist: { integrity, tarball } }));
});
beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ap-updater-")));
  bad = "";
  release = 1;
  routes.length = 0;
  verify.mockClear();
  smoke.mockClear();
  for (const engine of ["claude", "codex"])
    writeFileSync(join(root, engine), engine === "claude" ? "2.1.328" : "0.3.0");
  resolver = new EngineBinaryResolver(root, {
    env: {},
    localDirs: [],
    bundle: (engine) => ({ binaryPath: join(root, engine), version: "0.3.0", adapter: "unused" }),
    probe: async (path) => readFileSync(path, "utf8"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("listen failed");
  updater = new AdapterBinaryUpdater(resolver, {
    request: (url, init) =>
      fetch(String(url).replace(registry, `http://127.0.0.1:${addr.port}`), init),
    verify,
    smoke,
  });
});
afterEach(async () => {
  await updater.shutdown();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});
it.each(["claude", "codex"] as const)(
  "公式 %s パッケージを検証し、利用中の世代を GC から保護する",
  async (engine) => {
    await Promise.all([updater.update(engine), updater.update(engine)]);
    expect(verify).toHaveBeenCalledTimes(engine === "codex" ? 2 : 1);
    expect(smoke).toHaveBeenCalledTimes(1);
    expect(routes[0]).toBe(
      engine === "codex"
        ? "/@openai%2fcodex/latest"
        : `/@anthropic-ai%2fclaude-agent-sdk-${suffix.claude}/latest`,
    );
    if (engine === "codex") expect(routes[1]).toBe(`/@openai%2fcodex/0.3.1-${suffix.codex}`);
    const first = await resolver.resolveForSession(engine);
    const second = await resolver.resolveForSession(engine);
    expect(first.source).toBe("managed");
    expect(await resolver.inspectBinaryStatus(engine)).toMatchObject({
      source: "managed",
      selfUpdateSupported: true,
    });
    const restored = new AdapterBinaryUpdater(resolver);
    await restored.loadVerifiedDates();
    expect(restored.getStatusSnapshot()[engine].lastUpdatedAt).toEqual(expect.any(Number));
    expect(restored.getStatusSnapshot()[engine].lastUpdatedAt).toBe(
      updater.getStatusSnapshot()[engine].lastUpdatedAt,
    );
    await restored.shutdown();
    const path = first.executablePath ?? "";
    if (engine === "codex")
      expect(first.envOverrides.PATH?.split(delimiter)[0]).toBe(dirname(rgPath(path) ?? ""));
    release = 2;
    await updater.update(engine);
    const previous = await resolver.current(engine);
    release = 3;
    await updater.update(engine);
    expect(await resolver.getGenerationKey(engine)).not.toBe(first.generationKey);
    first.release();
    first.release();
    await updater.update(engine);
    expect(existsSync(path)).toBe(true);
    second.release();
    await updater.update(engine);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(previous?.binaryPath ?? "")).toBe(true);
    expect((await resolver.current(engine))?.version).toBe("0.3.3");
  },
);
it.each(["integrity", "signature", "initialize", "symlink", "traversal"])(
  "%s 失敗時に現行ポインタを保持する",
  async (issue) => {
    await updater.update("claude");
    const current = await resolver.current("claude");
    expect(current).toBeDefined();
    release++;
    bad = issue;
    await expect(updater.update("claude")).rejects.toThrow();
    expect(await resolver.current("claude")).toEqual(current);
    expect(smoke).toHaveBeenCalledTimes(issue === "initialize" ? 2 : 1);
  },
);
it("macOS の Team ID、署名時刻、Hardened Runtime をすべて必須にする", () => {
  for (const engine of ["claude", "codex"] as const) {
    const requirement = developerRequirement(engine);
    expect(requirement).toContain(
      "=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6]",
    );
    expect(requirement).toContain("certificate leaf[field.1.2.840.113635.100.6.1.13]");
    expect(requirement).toContain(
      `certificate leaf[subject.OU] = "${engine === "claude" ? "Q6L2SF6YDW" : "2DC432GLL2"}"`,
    );
  }
  const details = "TeamIdentifier=Q6L2SF6YDW\nTimestamp=2026\nflags=0x10000(runtime)";
  checkSignature("claude", details);
  expect(() => checkSignature("codex", details)).toThrow();
  for (const line of details.split("\n"))
    expect(() => checkSignature("claude", details.replace(line, ""))).toThrow();
  expect(() => checkSignature("claude", `${details}\nSignature=adhoc`)).toThrow();
});
it("ACP initialize の応答を検証して子プロセスを閉じる", async () => {
  const adapter = join(root, "adapter.mjs");
  for (const protocolVersion of [1, 2]) {
    writeFileSync(
      adapter,
      `process.stdin.once("data",data=>console.log(JSON.stringify({jsonrpc:"2.0",id:JSON.parse(data).id,result:{protocolVersion:${protocolVersion}}})));`,
    );
    const result = smokeAdapter("claude", adapter, root, {}, new AbortController().signal);
    if (protocolVersion === 1) await result;
    else await expect(result).rejects.toThrow("Invalid ACP");
  }
});
it.each(["antigravity", "grok"] as const)(
  "%s の更新はターン終了後に一度だけ実行し、前後で署名を検査する",
  async (engine) => {
    const path = join(
      root,
      (engine === "grok" ? "grok" : "agy") + (process.platform === "win32" ? ".exe" : ""),
    );
    writeFileSync(path, engine === "grok" ? "grok 2.0.21" : "1.6.7", { mode: 0o755 });
    const r = new EngineBinaryResolver(root, {
      env: {},
      localDirs: [root],
      probe: async (file) => readFileSync(file, "utf8"),
    });
    let busy = true;
    const notifications = vi.fn();
    const order: string[] = [];
    const changed = vi.fn();
    let staging = "";
    const release = vi.fn();
    const service = new AdapterBinaryUpdater(r, {
      onStatusChanged: notifications,
      isEngineBusy: () => busy,
      prepareEngineForBinarySwap: async (id) => {
        order.push(`close-${id}`);
      },
      tryBeginBinarySwap: () => release,
      verify: async (id, file) => {
        expect(file).toBe(path);
        order.push(`verify-${id}`);
      },
      execSelfUpdate: async (id, file, cwd, env, signal) => {
        expect(file).toBe(path);
        expect(env["CI"]).toBe("1");
        expect(signal.aborted).toBe(false);
        staging = cwd;
        expect(existsSync(cwd)).toBe(true);
        order.push(`update-${id}`);
        writeFileSync(file, id === "grok" ? "grok 2.0.22" : "1.6.8");
      },
      onBinaryUpdated: changed,
    });
    try {
      await service.checkForUpdates({ engine });
      expect(service.getStatusSnapshot()[engine]).toMatchObject({
        pendingIdle: true,
        updating: false,
      });
      await service.checkForUpdates({ engine });
      service.notifyEngineIdle(engine);
      expect(notifications).toHaveBeenCalledOnce();
      expect(order).toEqual([]);
      busy = false;
      service.notifyEngineIdle(engine);
      service.notifyEngineIdle(engine);
      expect(service.getStatusSnapshot()[engine].updating).toBe(true);
      await vi.waitFor(() => expect(service.getStatusSnapshot()[engine].updating).toBe(false));
      expect(order).toEqual([
        `verify-${engine}`,
        `close-${engine}`,
        `update-${engine}`,
        `verify-${engine}`,
      ]);
      expect(release).toHaveBeenCalledOnce();
      expect(existsSync(staging)).toBe(false);
      expect(changed).toHaveBeenCalledWith(engine);
      expect(service.getStatusSnapshot()[engine]).toMatchObject({
        pendingIdle: false,
        lastCheckedAt: expect.any(Number),
        lastUpdatedAt: expect.any(Number),
        updateError: null,
      });
      expect((await r.inspectBinaryStatus(engine)).version).toBe(
        engine === "grok" ? "2.0.22" : "1.6.8",
      );
      await service.checkForUpdates({ engine });
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      await service.shutdown();
    }
  },
);
function hostFixture() {
  const path = join(root, process.platform === "win32" ? "agy.exe" : "agy");
  writeFileSync(path, "1.6.7", { mode: 0o755 });
  const probe = vi.fn(async (file: string) => readFileSync(file, "utf8"));
  const createResolver = () =>
    new EngineBinaryResolver(root, { env: {}, localDirs: [root], probe });
  return { path, probe, createResolver };
}
it("既存リースの解放待ちに世代が変わっても未実行の更新記録を残さない", async () => {
  const { path, createResolver } = hostFixture();
  const r = createResolver();
  const engine = "antigravity";
  const prior = await r.resolveForSession(engine);
  const execSelfUpdate = vi.fn(async () => {});
  const service = new AdapterBinaryUpdater(r, { verify, execSelfUpdate });
  const check = service.update(engine);
  try {
    await vi.waitFor(() => expect(r.host(engine).source).toBe("unresolved"));
    writeFileSync(path, "1.6.10");
    prior.release();
    await expect(check).rejects.toThrow("Stale CLI");
    expect(execSelfUpdate).not.toHaveBeenCalled();
    expect(existsSync(r.pendingHostUpdatePath(engine))).toBe(false);
    expect((await r.inspectBinaryStatus(engine)).version).toBe("1.6.10");
  } finally {
    prior.release();
    await service.shutdown();
  }
});
it("検証待ちの保存直後に中断した場合は更新せず記録を解除する", async () => {
  const { createResolver } = hostFixture();
  const r = createResolver();
  const engine = "antigravity";
  const execSelfUpdate = vi.fn(async () => {});
  const service = new AdapterBinaryUpdater(r, { verify, execSelfUpdate });
  const write = binaries.atomicJson;
  const save = vi.spyOn(binaries, "atomicJson").mockImplementationOnce(async (file, data) => {
    await write(file, data);
    void service.shutdown();
  });
  try {
    await service.checkForUpdates({ engine });
    expect(save).toHaveBeenCalledOnce();
    expect(execSelfUpdate).not.toHaveBeenCalled();
    expect(existsSync(r.pendingHostUpdatePath(engine))).toBe(false);
    expect((await r.inspectBinaryStatus(engine)).version).toBe("1.6.7");
  } finally {
    save.mockRestore();
    await service.shutdown();
  }
});
it.each(["起動失敗", "削除", "隔離済み"])(
  "更新コマンドの失敗後に処理済みの検証待ちを解除する (%s)",
  async (outcome) => {
    const { path, createResolver } = hostFixture();
    const engine = "antigravity";
    const r = createResolver();
    if (outcome === "隔離済み") {
      writeFileSync(path, "invalid");
      await r.quarantine(r.host(engine));
      writeFileSync(path, "1.6.7");
    }
    const service = new AdapterBinaryUpdater(r, {
      verify,
      execSelfUpdate: async () => {
        if (outcome === "削除") rmSync(path);
        if (outcome === "隔離済み") writeFileSync(path, "invalid");
        throw new Error("update failed");
      },
    });
    try {
      await service.checkForUpdates({ engine });
      expect(service.getStatusSnapshot()[engine].updateError).toBe("update_failed");
      expect(verify).toHaveBeenCalledOnce();
      expect(existsSync(r.pendingHostUpdatePath(engine))).toBe(false);
      expect(r.hostInstalled(engine)).toBe(outcome === "起動失敗");
      writeFileSync(path, "1.6.8", { mode: 0o755 });
      expect((await r.inspectBinaryStatus(engine)).version).toBe("1.6.8");
    } finally {
      await service.shutdown();
    }
  },
);
it.each(["削除", "隔離済み"])("再起動時に検証対象が%sなら記録を解除する", async (state) => {
  const { path, createResolver, probe } = hostFixture();
  const engine = "antigravity";
  const r = createResolver();
  const { generationKey } = r.host(engine);
  mkdirSync(r.root, { mode: 0o700 });
  if (state === "削除") rmSync(path);
  else {
    writeFileSync(path, "invalid");
    await r.quarantine(r.host(engine));
  }
  const marker = r.pendingHostUpdatePath(engine);
  writeFileSync(marker, JSON.stringify({ invocationPath: path, generationKey }));
  const restarted = createResolver();
  const service = new AdapterBinaryUpdater(restarted, { verify });
  try {
    await service.recoverHostUpdates();
    expect(existsSync(marker)).toBe(false);
    expect(restarted.hostInstalled(engine)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    writeFileSync(path, "1.6.8", { mode: 0o755 });
    expect((await restarted.inspectBinaryStatus(engine)).version).toBe("1.6.8");
  } finally {
    await service.shutdown();
  }
});
it("メモリ内だけの隔離では検証待ちを解除しない", async () => {
  const { path, createResolver } = hostFixture();
  const r = createResolver();
  const engine = "antigravity";
  const quarantine = join(r.root, "quarantine.json");
  const service = new AdapterBinaryUpdater(r, {
    execSelfUpdate: async () => {
      writeFileSync(path, "invalid");
      mkdirSync(quarantine);
    },
    verify: async () => {
      if (readFileSync(path, "utf8") === "invalid") throw new Error("invalid signature");
    },
  });
  try {
    await service.checkForUpdates({ engine });
    rmSync(quarantine, { recursive: true });
    await service.recoverHostUpdates();
    expect(existsSync(r.pendingHostUpdatePath(engine))).toBe(true);
    expect(createResolver().host(engine).source).toBe("unresolved");
  } finally {
    await service.shutdown();
  }
});
it.each(["exit", "timeout", "success"])(
  "差し替え後の署名不正を終了状態にかかわらず隔離し、再導入を許す (%s)",
  async (outcome) => {
    const { path, probe, createResolver } = hostFixture();
    const r = createResolver();
    const engine = "antigravity";
    const timeout = new AbortController();
    const originalTimeout = AbortSignal.timeout;
    const timer = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 180_000 ? timeout.signal : originalTimeout(ms)));
    let commandSignal: AbortSignal | undefined;
    const verify = vi.fn(async (_id: string, _path: string, signal: AbortSignal) => {
      if (commandSignal) {
        signal.throwIfAborted();
        throw new Error("Untrusted signature");
      }
    });
    const service = new AdapterBinaryUpdater(r, {
      verify,
      execSelfUpdate: async (_engine, file, _cwd, _env, signal) => {
        commandSignal = signal;
        writeFileSync(file, "tampered executable");
        if (outcome === "timeout") timeout.abort();
        signal.throwIfAborted();
        if (outcome === "exit") throw new Error("exit 1");
      },
    });
    try {
      await service.checkForUpdates({ engine });
      expect(verify).toHaveBeenCalledTimes(2);
      expect(verify.mock.calls[1]?.[2]).not.toBe(commandSignal);
      expect(verify.mock.calls[1]?.[2].aborted).toBe(false);
      expect(service.getStatusSnapshot()[engine].updateError).toBe("update_failed");
      expect((await r.resolveForSession(engine)).source).toBe("unresolved");
      const restarted = createResolver();
      expect(restarted.host(engine).source).toBe("unresolved");
      expect(restarted.hostInstalled(engine)).toBe(false);
      expect(await restarted.inspectBinaryStatus(engine)).toMatchObject({
        version: null,
        selfUpdateSupported: false,
      });
      expect((await restarted.resolveForSession(engine)).source).toBe("unresolved");
      // 同じ内容なら時刻や inode を変更しても隔離を維持する。
      rmSync(path);
      writeFileSync(path, "tampered executable", { mode: 0o755 });
      expect(restarted.host(engine).source).toBe("unresolved");
      expect(probe).toHaveBeenCalledOnce();
      writeFileSync(path, "1.6.8");
      expect(restarted.hostInstalled(engine)).toBe(true);
      expect((await restarted.resolveForSession(engine)).executablePath).toBe(path);
      expect(await restarted.inspectBinaryStatus(engine)).toMatchObject({
        version: "1.6.8",
        selfUpdateSupported: true,
      });
    } finally {
      timer.mockRestore();
      await service.shutdown();
    }
  },
);
it.each([true, false])(
  "検証中の停止後、再起動時に署名を確認してから起動可否を決める (valid=%s)",
  async (valid) => {
    const { path, probe, createResolver } = hostFixture();
    const r = createResolver();
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const service = new AdapterBinaryUpdater(r, {
      execSelfUpdate: async () => {
        writeFileSync(path, "1.6.8");
      },
      verify: async (_engine, file, signal) => {
        if (readFileSync(file, "utf8") === "1.6.7") return;
        notifyStarted();
        await new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
    });
    const check = service.checkForUpdates({ engine: "antigravity" });
    await started;
    await service.shutdown();
    await check;
    expect(existsSync(join(r.root, "quarantine.json"))).toBe(false);
    const engine = "antigravity";
    const restarted = createResolver();
    expect(r.host(engine).source).toBe("unresolved");
    expect(restarted.host(engine).source).toBe("unresolved");
    expect(restarted.hostInstalled(engine)).toBe(true);
    expect((await restarted.inspectBinaryStatus(engine)).version).toBeNull();
    expect(probe).toHaveBeenCalledOnce();
    const verify = vi.fn(async (_id: string, file: string) => {
      expect(file).toBe(path);
      if (!valid) throw new Error("invalid signature");
    });
    const recovery = new AdapterBinaryUpdater(restarted, { verify });
    await recovery.recoverHostUpdates();
    expect(verify).toHaveBeenCalledOnce();
    expect(existsSync(restarted.pendingHostUpdatePath(engine))).toBe(false);
    expect(existsSync(join(r.root, "quarantine.json"))).toBe(!valid);
    expect((await createResolver().inspectBinaryStatus(engine)).version).toBe(
      valid ? "1.6.8" : null,
    );
    expect(probe).toHaveBeenCalledTimes(valid ? 2 : 1);
    await recovery.shutdown();
  },
);
it("検証中の Grok に対するモデル・認証・利用量・版の要求は隔離後に再解決する", async () => {
  const engine = "grok";
  const path = join(root, process.platform === "win32" ? "grok.exe" : "grok");
  writeFileSync(path, "grok 2.0.21", { mode: 0o755 });
  const probe = vi.fn(async () => "grok 2.0.21");
  const r = new EngineBinaryResolver(root, { env: {}, localDirs: [root], probe });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const verify = vi.fn(async () => {
    if (readFileSync(path, "utf8") === "invalid") {
      await gate;
      throw new Error("invalid signature");
    }
  });
  const service = new AdapterBinaryUpdater(r, {
    verify,
    execSelfUpdate: async () => {
      writeFileSync(path, "invalid");
    },
  });
  const stagger = new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 });
  const wait = vi.spyOn(stagger, "waitTurn");
  const context = { resolver: r, stagger, cwd: join(root, "cwd") };
  const runCli = vi.fn(async () => ({ stdout: "", stderr: "" }));
  const catalog = createModelCatalog(undefined, { binaryResolver: r, runCli });
  const check = service.checkForUpdates({ engine });
  try {
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2));
    expect(r.host(engine).source).toBe("unresolved");
    expect(r.hostInstalled(engine)).toBe(true);
    const settled = vi.fn();
    const operations = [
      catalog(engine),
      probeEngineAuth(engine, context),
      probeResolvedQuota(engine, context, () => false).catch(() => null),
      r.inspectBinaryStatus(engine),
      r.getGenerationKey(engine),
    ] as const;
    for (const op of operations) void op.then(settled);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    expect(runCli).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
    finish();
    const [, auth, quota, status, generation] = await Promise.all(operations);
    expect(auth).toBe("binary_unresolved");
    expect(quota).toBeNull();
    expect(status.version).toBeNull();
    expect(generation).toBe("unresolved");
    expect(r.hostInstalled(engine)).toBe(false);
    expect(runCli).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledOnce();
  } finally {
    finish();
    await check;
    await service.shutdown();
  }
});
it("既存の利用終了を待ち、新規の要求には検証済みの世代を渡す", async () => {
  const { path, createResolver } = hostFixture();
  const r = createResolver();
  const engine = "antigravity";
  const prior = await r.resolveForSession(engine);
  const execSelfUpdate = vi.fn(async () => {
    writeFileSync(path, "1.6.8");
  });
  const service = new AdapterBinaryUpdater(r, { verify: async () => {}, execSelfUpdate });
  const check = service.checkForUpdates({ engine });
  try {
    await vi.waitFor(() => expect(r.host(engine).source).toBe("unresolved"));
    expect(r.hostInstalled(engine)).toBe(true);
    prior.assertCurrent?.();
    const next = r.getGenerationKey(engine);
    expect(execSelfUpdate).not.toHaveBeenCalled();
    prior.release();
    await check;
    expect(execSelfUpdate).toHaveBeenCalledOnce();
    expect(await next).toBe(r.host(engine).generationKey);
    expect(await next).not.toBe(prior.generationKey);
    expect((await r.inspectBinaryStatus(engine)).version).toBe("1.6.8");
  } finally {
    prior.release();
    await service.shutdown();
  }
});
it("予約が取れない間はタイマーで署名検査を繰り返さない", async () => {
  const { createResolver } = hostFixture();
  let locked = true;
  const verify = vi.fn(async () => {});
  const execSelfUpdate = vi.fn(async () => {});
  const service = new AdapterBinaryUpdater(createResolver(), {
    verify,
    execSelfUpdate,
    tryBeginBinarySwap: () => (locked ? undefined : () => {}),
  });
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    await service.checkForUpdates({ engine: "antigravity" });
    locked = false;
    await vi.advanceTimersByTimeAsync(15000);
    expect(service.getStatusSnapshot().antigravity).toMatchObject({
      updating: false,
      pendingIdle: true,
    });
    expect(verify).toHaveBeenCalledOnce();
    expect(execSelfUpdate).not.toHaveBeenCalled();
    service.notifyEngineIdle("antigravity");
    await service.checkForUpdates({ engine: "antigravity" });
    expect(execSelfUpdate).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    await service.shutdown();
  }
});
it.skipIf(process.platform === "win32")(
  "更新の中断時にダウンロード子プロセスも終了する",
  async () => {
    const { path } = hostFixture();
    const pidFile = join(root, "child.pid");
    writeFileSync(path, '#!/bin/sh\n/bin/sleep 10 &\necho $! > "$PID_FILE"\nwait\n');
    const r = new EngineBinaryResolver(root, {
      env: { PID_FILE: pidFile },
      localDirs: [root],
      probe: async () => "1.6.7",
    });
    const service = new AdapterBinaryUpdater(r, { verify: async () => {} });
    const check = service.checkForUpdates({ engine: "antigravity" });
    try {
      await vi.waitFor(() => expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+\s*$/), {
        timeout: 3000,
      });
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(pid).toBeGreaterThan(1);
      process.kill(pid, 0);
      await service.shutdown();
      await check;
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
    } finally {
      await service.shutdown();
    }
  },
);
it.each(["before", "after", "exec"])("ホスト更新失敗時に秘密を出さない (%s)", async (phase) => {
  const path = join(root, process.platform === "win32" ? "agy.exe" : "agy");
  writeFileSync(path, "1.6.7", { mode: 0o755 });
  const r = new EngineBinaryResolver(root, {
    env: {},
    localDirs: [root],
    probe: async () => "1.6.7",
  });
  const changed = vi.fn();
  const fail = () => {
    throw new Error(`${path} token=secret`);
  };
  const execSelfUpdate = vi.fn(async () => {
    if (phase === "exec") fail();
    writeFileSync(path, "unverified");
  });
  const service = new AdapterBinaryUpdater(r, {
    verify: async () => {
      if (phase === "before" || (phase === "after" && execSelfUpdate.mock.calls.length)) fail();
    },
    execSelfUpdate,
    onBinaryUpdated: changed,
  });
  await service.checkForUpdates({ engine: "antigravity" });
  expect(execSelfUpdate).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
  expect(service.getStatusSnapshot().antigravity).toMatchObject({
    updateError: "update_failed",
    updating: false,
    lastUpdatedAt: null,
  });
  if (phase === "after") expect(r.host("antigravity").source).toBe("unresolved");
  expect(changed).not.toHaveBeenCalled();
  await service.shutdown();
});
it.each([
  ["grok", "5Y6N3AJ54S"],
  ["antigravity", "EQHXZ8M8AV"],
] as const)("%s の署名に正しい Team と runtime を要求する", (engine, team) => {
  const details = `TeamIdentifier=${team}\nTimestamp=now\nflags=0x10000(runtime)`;
  checkSignature(engine, details);
  expect(developerRequirement(engine)).toContain(team);
  expect(() => checkSignature(engine, details.replace(team, "wrong"))).toThrow();
  expect(() => checkSignature(engine, details.replace("runtime", "other"))).toThrow();
});
it("自動更新の停止設定は手動確認を妨げず、未導入なら実行しない", async () => {
  for (const flag of [
    "ANYPROJECTS_BUNDLED_ADAPTERS_ONLY",
    "ANYPROJECTS_DISABLE_PROVIDER_AUTO_UPDATE",
  ]) {
    resolver.env[flag] = "1";
    const execSelfUpdate = vi.fn(async () => {});
    const service = new AdapterBinaryUpdater(resolver, { execSelfUpdate });
    service.triggerIfStale(0);
    expect(service.getStatusSnapshot().claude.updating).toBe(false);
    await service.checkForUpdates({ engine: "grok" });
    expect(service.getStatusSnapshot().grok).toMatchObject({
      lastCheckedAt: expect.any(Number),
      updateError: null,
      pendingIdle: false,
    });
    expect(execSelfUpdate).not.toHaveBeenCalled();
    await service.shutdown();
    delete resolver.env[flag];
  }
});
it("アイドルセッション解放中に新たなターンが始まれば再度延期する", async () => {
  writeFileSync(join(root, process.platform === "win32" ? "agy.exe" : "agy"), "1.6.7", {
    mode: 0o755,
  });
  const r = new EngineBinaryResolver(root, { localDirs: [root], probe: async () => "1.6.7" });
  let busy = false;
  const execSelfUpdate = vi.fn(async () => {});
  const service = new AdapterBinaryUpdater(r, {
    execSelfUpdate,
    verify: async () => {},
    isEngineBusy: () => busy,
    prepareEngineForBinarySwap: async () => {
      busy = true;
    },
  });
  await service.checkForUpdates({ engine: "antigravity" });
  expect(service.getStatusSnapshot().antigravity.pendingIdle).toBe(true);
  expect(execSelfUpdate).not.toHaveBeenCalled();
  await service.shutdown();
});
it("停止で実行中の取得を中断し、重複チェックを抑止する", async () => {
  const request = vi.fn<typeof fetch>(
    (_, init) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      ),
  );
  const background = new AdapterBinaryUpdater(resolver, { request, startupDelayMs: 1 });
  background.start();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  background.triggerIfStale(0);
  await background.shutdown();
  expect(request).toHaveBeenCalledTimes(1);
});
it("同版なら管理版を選び、より新しいローカル版の隔離と管理版の改変を検知する", async () => {
  await updater.update("claude");
  const dir = join(root, "local");
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  const magic =
    process.platform === "win32"
      ? "4d5a0000"
      : process.platform === "linux"
        ? "7f454c46"
        : "cffaedfe";
  const set = (v: string) =>
    writeFileSync(file, Buffer.concat([Buffer.from(magic, "hex"), Buffer.from(v)]), {
      mode: 0o755,
    });
  const pick = new EngineBinaryResolver(root, {
    env: {},
    localDirs: [dir],
    bundle: resolver.bundle,
    probe: async (path) =>
      readFileSync(path)
        .subarray(path === file ? 4 : 0)
        .toString(),
  });
  set("2.1.329");
  const managed = await pick.resolveForSession("claude");
  expect(managed.source).toBe("managed");
  managed.release();
  set("2.1.330");
  const local = await pick.resolveForSession("claude");
  expect(local.source).toBe("local_cli");
  await pick.quarantine(local);
  expect(await pick.getGenerationKey("claude")).toBe(managed.generationKey);
  writeFileSync(managed.executablePath ?? "", "2.9.999");
  expect((await pick.resolveForSession("claude")).source).toBe("bundled");
});
it("管理領域外へのポインタを拒否する", async () => {
  await updater.update("claude");
  const pointer = await resolver.current("claude");
  writeFileSync(
    join(root, "adapters", "claude", "current.json"),
    JSON.stringify({ ...pointer, binaryPath: join(root, "claude") }),
  );
  expect(await resolver.current("claude")).toBeUndefined();
});
it("npm メジャーが変わったらアーカイブを取得しない", async () => {
  bad = "major";
  await updater.update("claude");
  expect(routes).toHaveLength(1);
  expect(await resolver.current("claude")).toBeUndefined();
});

it("ステージング版を独立した cwd で直接検査し、起動不能や最小版未満なら ACP を開始しない", async () => {
  const probe = vi.spyOn(resolver, "probeVersion");
  await updater.update("claude");
  const first = await resolver.current("claude");
  expect(
    probe.mock.calls.some(
      ([path, cwd]) =>
        path.includes(".staging-") &&
        dirname(cwd) === dirname(dirname(path)) &&
        cwd.includes("smoke-"),
    ),
  ).toBe(true);
  release++;
  probe.mockRejectedValueOnce(new Error("native exit 1"));
  await expect(updater.update("claude")).rejects.toThrow("native exit 1");
  probe.mockResolvedValueOnce("2.1.327");
  await expect(updater.update("claude")).rejects.toThrow("Incompatible CLI");
  expect(smoke).toHaveBeenCalledTimes(1);
  expect(await resolver.current("claude")).toEqual(first);
});
it("隔離メタデータを残し、リースの切れた不良版と1時間以上前の残骸だけを回収する", async () => {
  await updater.update("claude");
  const lease = await resolver.resolveForSession("claude");
  const pointer = await resolver.current("claude");
  if (!pointer) throw new Error("missing pointer");
  const dir = dirname(pointer.slot);
  const stale = join(dir, ".staging-stale");
  const recent = join(dir, ".staging-recent");
  mkdirSync(stale);
  mkdirSync(recent);
  const past = new Date(Date.now() - 3601000);
  utimesSync(stale, past, past);
  await resolver.quarantine(lease);
  routes.length = 0;
  await updater.update("claude");
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(recent)).toBe(true);
  expect(existsSync(pointer.slot)).toBe(true);
  lease.release();
  await updater.update("claude");
  expect(existsSync(pointer.slot)).toBe(false);
  expect(routes.some((path) => path.endsWith(".tgz"))).toBe(false);
  const next = new EngineBinaryResolver(root);
  await next.loadQuarantine();
  expect(next.blockedRelease("claude", pointer.version)).toBe(true);
  expect(next.blockedRelease("claude", "0.3.2", pointer.sha256)).toBe(true);
  release++;
  bad = "duplicate";
  await updater.update("claude");
  expect(await resolver.current("claude")).toBeUndefined();
  expect(smoke).toHaveBeenCalledTimes(1);
  routes.length = 0;
  await updater.update("claude");
  expect(routes.some((path) => path.endsWith(".tgz"))).toBe(false);
});
it("現行版を隔離した場合は直前の正常な世代を保持する", async () => {
  await updater.update("codex");
  const previous = await resolver.current("codex");
  release++;
  await updater.update("codex");
  const lease = await resolver.resolveForSession("codex");
  await resolver.quarantine(lease);
  lease.release();
  await updater.update("codex");
  expect(await resolver.current("codex")).toEqual(previous);
  expect(existsSync(lease.executablePath ?? "")).toBe(false);
});

it.each(["claude", "codex"] as const)(
  "%s の同梱 CLI がなくても既知のメジャー内の検証済み管理版を利用する",
  async (engine) => {
    rmSync(join(root, engine));
    bad = "major";
    await updater.update(engine);
    expect(await resolver.current(engine)).toBeUndefined();
    bad = "";
    await updater.update(engine);
    expect(smoke).toHaveBeenCalledOnce();
    const lease = await resolver.resolveForSession(engine);
    expect(lease.source).toBe("managed");
    lease.release();
  },
);

it("current.json が欠落・破損していても利用中以外の孤立 slot-* を回収する", async () => {
  await updater.update("claude");
  const lease = await resolver.resolveForSession("claude");
  const pointer = await resolver.current("claude");
  if (!pointer) throw new Error("missing pointer");
  const dir = dirname(pointer.slot);
  const orphan1 = join(dir, "slot-11111111-1111-4111-8111-111111111111");
  const orphan2 = join(dir, "slot-22222222-2222-4222-8222-222222222222");
  const freshStaging = join(dir, ".staging-fresh");
  mkdirSync(orphan1, { mode: 0o700 });
  mkdirSync(freshStaging, { mode: 0o700 });

  // Case 1: current.json missing -> gc must remove unused orphan slot, keep in-use slot & fresh staging
  rmSync(join(dir, "current.json"), { force: true });
  bad = "major";
  await updater.update("claude");
  expect(existsSync(orphan1)).toBe(false);
  expect(existsSync(pointer.slot)).toBe(true);
  expect(existsSync(freshStaging)).toBe(true);

  // Release the in-use slot -> now gc must reclaim it too when current.json is still missing
  lease.release();
  await updater.update("claude");
  expect(existsSync(pointer.slot)).toBe(false);
  expect(existsSync(freshStaging)).toBe(true);

  // Case 2: current.json corrupted -> gc must still reclaim orphaned non-quarantined slot-*
  mkdirSync(orphan2, { mode: 0o700 });
  writeFileSync(join(dir, "current.json"), "{corrupted-json");
  await updater.update("claude");
  expect(existsSync(orphan2)).toBe(false);

  // Case 3: current.json points to a missing binary (dangling pointer) -> gc reclaims orphaned slot-*
  const orphan3 = join(dir, "slot-33333333-3333-4333-8333-333333333333");
  mkdirSync(orphan3, { mode: 0o700 });
  writeFileSync(
    join(dir, "current.json"),
    JSON.stringify({
      ...pointer,
      binaryPath: packageBinary("claude", orphan3),
    }),
  );
  await updater.update("claude");
  expect(existsSync(orphan3)).toBe(false);
});

it("隔離ロールバックで有効な前世代がなく current.json が削除された場合も未利用の孤立 slot-* を回収する", async () => {
  await updater.update("claude");
  const lease = await resolver.resolveForSession("claude");
  const pointer = await resolver.current("claude");
  if (!pointer) throw new Error("missing pointer");
  const dir = dirname(pointer.slot);
  const orphan = join(dir, "slot-44444444-4444-4444-8444-444444444444");
  mkdirSync(orphan, { mode: 0o700 });

  await resolver.quarantine(lease);
  lease.release();
  bad = "major";
  await updater.update("claude");

  expect(await resolver.current("claude")).toBeUndefined();
  expect(existsSync(pointer.slot)).toBe(false);
  expect(existsSync(orphan)).toBe(false);
});

it("current.json が有効だが一時的な解決失敗や読み取りエラーで current が取得できない場合は非隔離スロットを保持する", async () => {
  await updater.update("claude");
  const first = await resolver.current("claude");
  if (!first) throw new Error("missing first pointer");
  release++;
  await updater.update("claude");
  const second = await resolver.current("claude");
  if (!second) throw new Error("missing second pointer");
  const dir = dirname(second.slot);
  const currentFile = join(dir, "current.json");

  // Case 1: resolver.current() transiently returns undefined while valid current.json & targets exist
  bad = "major";
  const currentSpy = vi.spyOn(resolver, "current").mockResolvedValueOnce(undefined);
  try {
    await updater.update("claude");
  } finally {
    currentSpy.mockRestore();
  }
  expect(existsSync(second.slot)).toBe(true);
  expect(existsSync(first.slot)).toBe(true);
  expect(await resolver.current("claude")).toEqual(second);

  // Case 2: POSIX non-root EACCES when reading current.json -> fail-safe, keep non-quarantined slots
  if (
    process.platform !== "win32" &&
    typeof process.getuid === "function" &&
    process.getuid() !== 0
  ) {
    chmodSync(currentFile, 0o000);
    try {
      await updater.update("claude");
      expect(existsSync(second.slot)).toBe(true);
      expect(existsSync(first.slot)).toBe(true);
    } finally {
      chmodSync(currentFile, 0o600);
    }
    expect(await resolver.current("claude")).toEqual(second);
  }
});
