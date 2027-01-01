import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { EngineBinaryStatus, ServerFrame } from "@anyprojects/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  atomicJson,
  EngineBinaryResolver,
  packageBinary,
  parseEngineCliVersion,
  type ResolverOptions,
  sha256,
} from "../src/runtime/engine-binary-resolver.js";
import { EngineUsageService } from "../src/runtime/engine-usage-service.js";
import { createModelCatalog } from "../src/runtime/model-catalog.js";
import { binaryStartupFailure } from "../src/runtime/session-manager.js";
import { createCachedInstalledEnginesDetector, startAnyProjectsServer } from "../src/server.js";

let dir: string;
let base: string;
const windows = process.platform === "win32";
const exe = windows ? ".exe" : "";
const magic = windows ? "4d5a0000" : process.platform === "linux" ? "7f454c46" : "cffaedfe";
function native(name: string, version: string) {
  const file = join(dir, name + exe);
  writeFileSync(file, Buffer.concat([Buffer.from(magic, "hex"), Buffer.from(version)]), {
    mode: 0o755,
  });
  return file;
}
function options(): ResolverOptions {
  return {
    env: {},
    bundle: () => ({ binaryPath: base, version: "0.3.328", adapter: "unused" }),
    localDirs: [".", dir],
    probe: async (file) => readFileSync(file).subarray(4).toString(),
  };
}
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "evergreen-")));
  base = native("baseline", "2.1.328 (Claude Code)");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
it.each([
  ["claude", "2.1.358 (Claude Code)", "2.1.358"],
  ["codex", "codex-cli 0.180.0", "0.180.0"],
  ["antigravity", "agy 1.6.7", "1.6.7"],
  ["antigravity", "1.6.7", "1.6.7"],
  ["grok", "grok 2.0.21 (87734434fd21, public 1.0.112) [unified]", "2.0.21"],
] as const)("%s の CLI 版を抽出し、不正な出力を拒否する", (engine, output, version) => {
  expect(parseEngineCliVersion(engine, output)).toBe(version);
  expect(() => parseEngineCliVersion(engine, `${output}\nother`)).toThrow();
  expect(() => parseEngineCliVersion(engine, output.replace(version, "01.2.3"))).toThrow();
});
it("同梱限定・明示指定・未導入を区別する", async () => {
  const r = new EngineBinaryResolver(dir, options());
  expect(await r.inspectBinaryStatus("grok")).toMatchObject({
    source: "unresolved",
    version: null,
    selfUpdateSupported: false,
    selfUpdateBlockedReason: "not_installed",
  });
  r.env["ANYPROJECTS_BUNDLED_ADAPTERS_ONLY"] = "1";
  expect(await r.inspectBinaryStatus("claude")).toEqual({
    source: "bundled",
    version: "2.1.328",
    selfUpdateSupported: false,
    selfUpdateBlockedReason: "bundled_only",
  });
  delete r.env["ANYPROJECTS_BUNDLED_ADAPTERS_ONLY"];
  r.env["CLAUDE_CODE_EXECUTABLE"] = base;
  expect(await r.inspectBinaryStatus("claude")).toMatchObject({
    source: "explicit",
    version: "2.1.328",
    selfUpdateBlockedReason: "explicit_override",
  });
});
it("ホストの世代別に版取得を共有し、明示破棄後は再検査する", async () => {
  native("agy", "1.6.7");
  const probe = vi.fn(options().probe);
  const r = new EngineBinaryResolver(dir, { ...options(), probe });
  const read = () => r.inspectBinaryStatus("antigravity");
  const [status] = await Promise.all([read(), read()]);
  expect(status).toEqual({
    source: "local_cli",
    version: "1.6.7",
    selfUpdateSupported: true,
    selfUpdateBlockedReason: null,
  });
  expect(probe).toHaveBeenCalledTimes(1);
  r.invalidateHostCache("antigravity");
  await read();
  expect(probe).toHaveBeenCalledTimes(2);
});
it.skipIf(windows || process.getuid?.() === 0)(
  "リンク元・実体の親と実体の書き込み不可を外部管理として扱う",
  async () => {
    const target = native("agent", "grok 2.0.21");
    const bin = join(dir, "bin");
    mkdirSync(bin, { mode: 0o700 });
    symlinkSync(target, join(bin, "grok"));
    const r = new EngineBinaryResolver(dir, { ...options(), localDirs: [bin] });
    expect((await r.inspectBinaryStatus("grok")).selfUpdateSupported).toBe(true);
    for (const path of [target, dir, bin]) {
      chmodSync(path, 0o555);
      try {
        expect(await r.inspectBinaryStatus("grok")).toMatchObject({
          version: "2.0.21",
          selfUpdateSupported: false,
          selfUpdateBlockedReason: "externally_managed",
        });
      } finally {
        chmodSync(path, 0o700);
      }
    }
  },
);
it("手動更新の開始と完了を利用量イベントと応答に反映する", async () => {
  native("agy", "1.6.7");
  const snapshots = vi.spyOn(EngineUsageService.prototype, "getSnapshot");
  const inspections = vi.spyOn(EngineBinaryResolver.prototype, "inspectBinaryStatus");
  const execSelfUpdate = vi.fn(async () => {});
  const server = await startAnyProjectsServer({
    port: 0,
    dataDir: join(dir, "data"),
    scanThreadMarkersOnStartup: false,
    enableEvergreenAdapters: true,
    evergreenAdapters: {
      ...options(),
      env: { ANYPROJECTS_DISABLE_PROVIDER_AUTO_UPDATE: "1" },
      verify: async () => {},
      execSelfUpdate,
    },
  });
  const ws = new WebSocket(server.wsUrl);
  const events: EngineBinaryStatus[] = [];
  const frames: ServerFrame[] = [];
  ws.on("message", (raw) => {
    const frame: ServerFrame = JSON.parse(raw.toString());
    frames.push(frame);
    if (
      frame.t === "system" &&
      frame.event.type === "EngineUsageUpdated" &&
      frame.event.usage.binaries
    )
      events.push(frame.event.usage.binaries.antigravity);
  });
  try {
    await once(ws, "open");
    ws.send(JSON.stringify({ t: "subscribe", projectId: "", liveThreads: [] }));
    await vi.waitFor(() =>
      expect(
        frames.some(
          (f) =>
            f.t === "snapshot" && f.state.engineUsage?.binaries?.antigravity.version === "1.6.7",
        ) || events.some((e) => e.version === "1.6.7"),
      ).toBe(true),
    );
    expect(frames.find((f) => f.t === "snapshot")).toMatchObject({
      state: { engineUsage: { binaries: { claude: {}, codex: {}, antigravity: {}, grok: {} } } },
    });
    const usage = snapshots.mock.contexts.at(-1);
    if (!(usage instanceof EngineUsageService)) throw new Error("利用量サービスが未初期化です");
    inspections.mockClear();
    events.length = 0;
    usage.notifyConsumptionChanged();
    usage.recordLiveQuotaPools("antigravity", []);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(inspections).not.toHaveBeenCalled();
    ws.send(JSON.stringify({ t: "requestEngineBinaryUpdate", engine: "antigravity" }));
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        updating: false,
        updateError: null,
        lastCheckedAt: expect.any(Number),
      }),
    );
    expect(events.map((e) => e.updating)).toEqual([false, false, true, false]);
    expect(execSelfUpdate).toHaveBeenCalledOnce();
    ws.send(JSON.stringify({ t: "requestEngineUsage", requestId: "read" }));
    await vi.waitFor(() =>
      expect(frames.find((f) => f.t === "engineUsage")).toMatchObject({
        usage: {
          binaries: {
            antigravity: { version: "1.6.7", updating: false },
            grok: { source: "unresolved" },
            claude: { source: "bundled" },
            codex: { source: "bundled" },
          },
        },
      }),
    );
  } finally {
    snapshots.mockRestore();
    inspections.mockRestore();
    ws.close();
    await server.shutdown();
  }
});
it.each(["探索", "stat", "版取得"])(
  "同梱版の%sに失敗しても既知の範囲内でローカル版を選択する",
  async (failure) => {
    const settings = options();
    if (failure === "探索")
      settings.bundle = () => {
        throw new Error("missing optional dependency");
      };
    else if (failure === "stat") rmSync(base);
    else native("baseline", "invalid");
    const resolver = new EngineBinaryResolver(dir, settings);
    vi.stubEnv("CODEX_HOME", dir);
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    const runCli = vi.fn(async () => ({ stdout: "" }));
    const catalog = createModelCatalog(undefined, { binaryResolver: resolver, runCli });
    for (const engine of ["claude", "codex"] as const) {
      expect(await resolver.resolveForSession(engine)).toMatchObject({
        source: "unresolved",
        executablePath: null,
        envOverrides: {},
      });
      expect(await catalog(engine)).toEqual(
        engine === "claude"
          ? { claude: { models: [], defaultModel: null } }
          : { codex: { models: [], defaultModel: null, fetchFailed: true } },
      );
      for (const invalid of engine === "claude" ? ["2.1.327", "3.0.0"] : ["1.0.0"]) {
        native(engine, invalid);
        expect((await resolver.resolveForSession(engine)).source).toBe("unresolved");
      }
      const path = native(engine, engine === "claude" ? "2.1.328" : "codex-cli 0.182.0");
      expect(await resolver.resolveForSession(engine)).toMatchObject({
        source: "local_cli",
        executablePath: path,
      });
      expect((await resolver.resolveForSession(engine, { bundledOnly: true })).source).toBe(
        "unresolved",
      );
    }
    expect(runCli).not.toHaveBeenCalled();
  },
);
it("同梱版がなくても管理版を選び、スロットから外へのリンクは拒否する", async () => {
  rmSync(base);
  let dataDir = dir;
  if (!windows) {
    const target = join(dir, "data");
    mkdirSync(target, { mode: 0o700 });
    dataDir = join(dir, "alias");
    symlinkSync(target, dataDir);
  }
  const resolver = new EngineBinaryResolver(dataDir, options());
  const root = await resolver.directory("claude");
  const slot = join(root, `slot-${randomUUID()}`);
  mkdirSync(slot, { mode: 0o700 });
  const binaryPath = packageBinary("claude", slot);
  writeFileSync(binaryPath, "test2.1.400", { mode: 0o755 });
  await atomicJson(join(root, "current.json"), {
    version: "0.3.400",
    cliVersion: "2.1.400",
    binaryPath,
    sha256: await sha256(binaryPath),
    verifiedAt: new Date().toISOString(),
  });
  const lease = await resolver.resolveForSession("claude");
  expect(lease).toMatchObject({ source: "managed", executablePath: binaryPath });
  expect(resolver.inUse(slot)).toBe(true);
  lease.release();
  expect(resolver.inUse(slot)).toBe(false);
  if (!windows) {
    rmSync(binaryPath);
    const other = join(dir, "other");
    writeFileSync(other, "test2.1.400");
    symlinkSync(other, binaryPath);
    expect(await resolver.current("claude")).toBeUndefined();
  }
});
it("明示した CLI と同梱限定モードを優先する", async () => {
  native("claude", "2.2.0");
  const env = { CLAUDE_CODE_EXECUTABLE: "my-claude", CODEX_PATH: "my-codex" };
  const resolver = new EngineBinaryResolver(dir, { ...options(), env });
  expect((await resolver.resolveForSession("claude")).executablePath).toBe("my-claude");
  expect((await resolver.resolveForSession("codex")).executablePath).toBe("my-codex");
  const bundled = new EngineBinaryResolver(dir, {
    ...options(),
    env: { ANYPROJECTS_BUNDLED_ADAPTERS_ONLY: "1" },
  });
  expect((await bundled.resolveForSession("claude")).source).toBe("bundled");
});
it("実行ファイルの CLI 版だけを比較し最小版・メジャー・cwd・権限を検査する", async () => {
  const resolver = new EngineBinaryResolver(dir, options());
  const source = async () => (await resolver.resolveForSession("claude")).source;
  for (const version of ["2.1.327", "3.0.0", "2.1.328", "2.1.400-beta"]) {
    native("claude", version);
    expect(await source()).toBe("bundled");
  }
  const file = native("claude", "2.1.400");
  expect(await source()).toBe("local_cli");
  expect((await resolver.resolveForSession("claude", { cwd: dir })).source).toBe("bundled");
  if (!windows) {
    chmodSync(file, 0o777);
    expect(await source()).toBe("bundled");
    chmodSync(file, 0o755);
    chmodSync(dir, 0o775);
    expect(await source()).toBe("bundled");
  }
});
it("バッチとスクリプトをネイティブ CLI として使わない", async () => {
  for (const name of ["claude.cmd", "claude.bat", `claude${exe}`])
    writeFileSync(join(dir, name), "#!/bin/sh\necho 2.1.400", { mode: 0o755 });
  expect((await new EngineBinaryResolver(dir, options()).resolveForSession("claude")).source).toBe(
    "bundled",
  );
});
it("隔離を再起動後も維持し、更新版は直ちに許可する", async () => {
  native("claude", "2.1.400");
  const resolver = new EngineBinaryResolver(dir, options());
  await resolver.quarantine(await resolver.resolveForSession("claude"));
  const next = new EngineBinaryResolver(dir, options());
  expect((await next.resolveForSession("claude")).source).toBe("bundled");
  native("claude", "2.1.401");
  expect((await next.resolveForSession("claude")).source).toBe("local_cli");
});
it.each(["codex", "antigravity", "grok"] as const)(
  "%s のインストールと更新を TTL 内に検知する",
  async (engine) => {
    base = native("baseline", "codex-cli 0.100.0");
    const resolver = new EngineBinaryResolver(dir, options());
    const installed = createCachedInstalledEnginesDetector({}, resolver);
    if (engine !== "codex") expect(installed()[engine]).toBe(false);
    const name = engine === "antigravity" ? "agy" : engine;
    const path = native(name, "codex-cli 0.101.0");
    if (engine !== "codex") expect(installed()[engine]).toBe(true);
    let calls = 0;
    vi.stubEnv("CODEX_HOME", dir);
    writeFileSync(
      join(dir, "models_cache.json"),
      JSON.stringify({ client_version: "0.99.0", models: [{ slug: "old", visibility: "list" }] }),
    );
    const catalog = createModelCatalog(undefined, {
      binaryResolver: resolver,
      runCli: async (command) => {
        expect(command).toBe(path);
        const id = `next${++calls}`;
        return {
          stdout:
            engine === "codex"
              ? JSON.stringify({ models: [{ slug: id, visibility: "list" }] })
              : engine === "grok"
                ? `- ${id}`
                : `${id}\tModel`,
        };
      },
    });
    const ids = async () => (await catalog(engine))[engine]?.models.map((model) => model.id);
    expect(await ids()).toContain("next1");
    expect(await ids()).toContain("next1");
    native(name, "codex-cli 0.102.0");
    expect(await ids()).toContain("next2");
    if (engine === "codex") expect(await ids()).toContain("old");
  },
);
it("ローカル Codex では既存の PATH の末尾に同梱 rg を補完する", async () => {
  const vendor = join(dir, "vendor", "triple");
  const bin = join(vendor, "bin");
  const rg = join(vendor, "codex-path");
  mkdirSync(bin, { recursive: true });
  mkdirSync(rg);
  base = join(bin, `codex${exe}`);
  writeFileSync(base, Buffer.concat([Buffer.from(magic, "hex"), Buffer.from("codex-cli 0.100.0")]));
  writeFileSync(join(rg, `rg${exe}`), "rg");
  const path = native("codex", "codex-cli 0.101.0");
  const resolver = new EngineBinaryResolver(dir, { ...options(), env: { PATH: dir } });
  const lease = await resolver.resolveForSession("codex");
  expect(lease.source).toBe("local_cli");
  expect(lease.envOverrides.CODEX_PATH).toBe(path);
  expect(lease.envOverrides.PATH?.split(delimiter)).toEqual([dir, rg]);
});
it("installedEngines は結果を再利用し CLI の導入・削除を検知する", () => {
  const resolver = new EngineBinaryResolver(dir, options());
  const spy = vi.spyOn(resolver, "host");
  const installed = createCachedInstalledEnginesDetector({}, resolver);
  expect(installed().grok).toBe(false);
  installed();
  expect(spy).toHaveBeenCalledTimes(2);
  const file = native("grok", "1.0.0");
  expect(installed().grok).toBe(true);
  spy.mockClear();
  expect(installed().grok).toBe(true);
  expect(spy).not.toHaveBeenCalled();
  rmSync(file);
  expect(installed().grok).toBe(false);
});
it.skipIf(windows).each(["通常", "mise"])(
  "%s の agy を process-shim 経由で呼び出し、ACP ターンを完了する",
  async (kind) => {
    const agy = join(dir, "agy");
    const target = kind === "mise" ? join(dir, "mise") : agy;
    const log = join(dir, "invocation");
    writeFileSync(
      target,
      `#!/bin/sh
echo "$0 $*" > "${log}"
if [ "\${0##*/}" != agy ]; then
  echo 'mise ERROR unknown command: acp' >&2
  exit 1
fi
exec "${process.execPath}" -e '
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id, method} = JSON.parse(line);
  const result = method === "initialize" ? {protocolVersion:1, agentCapabilities:{}}
    : method === "session/new" ? {sessionId:"s"} : {stopReason:"end_turn"};
  console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
});'
`,
      { mode: 0o755 },
    );
    if (target !== agy) symlinkSync(target, agy);
    const resolver = new EngineBinaryResolver(dir, options());
    const lease = await resolver.resolveForSession("antigravity");
    const server = await startAnyProjectsServer({
      dataDir: join(dir, "data"),
      port: 0,
      enableControlSocket: false,
      evergreenAdapters: options(),
    });
    try {
      const queue = server.commandQueue;
      await queue.enqueueClientCommand("create", {
        type: "CreateProject",
        projectId: "p",
        primaryThreadId: "t",
        name: "Test",
        defaultCoordinatorEngine: "antigravity",
        defaultWorkerEngine: "antigravity",
      });
      await queue.enqueueClientCommand("prompt", {
        type: "SendPrompt",
        projectId: "p",
        threadId: "t",
        turnId: "turn",
        userMessageId: "msg",
        text: "test",
      });
      await expect
        .poll(() => queue.getState().turns.turn?.status, { timeout: 8000 })
        .toBe("completed");
      expect(readFileSync(log, "utf8").trim()).toBe(`${agy} acp --stdio --process-per-session`);
      expect(lease).toMatchObject({
        source: "local_cli",
        commandOverride: agy,
        commandArgs: [],
        executablePath: target,
      });
    } finally {
      await server.shutdown();
    }
  },
);

it.skipIf(windows)("HOME がリンクでも配下の mise shim を許可し、直下の CLI は拒否する", () => {
  const home = join(dir, "home");
  const alias = join(dir, "home-link");
  const shims = join(".local", "share", "mise", "shims");
  mkdirSync(join(home, shims), { recursive: true });
  symlinkSync(home, alias);
  symlinkSync(base, join(home, "agy"));
  symlinkSync(base, join(home, shims, "agy"));
  vi.stubEnv("HOME", alias);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(home);
  try {
    const resolve = (localDir: string) =>
      new EngineBinaryResolver(dir, { localDirs: [localDir] }).host("antigravity");
    expect(resolve(alias).source).toBe("unresolved");
    expect(resolve(join(alias, shims)).commandOverride).toBe(join(home, shims, "agy"));
  } finally {
    cwd.mockRestore();
  }
});

it.skipIf(windows)("HOME 直下の .local がリンクでも配下の実体を検証する", () => {
  const home = join(dir, "home");
  const local = join(dir, "local");
  mkdirSync(home);
  mkdirSync(join(local, "bin"), { recursive: true });
  mkdirSync(join(local, "shims"));
  symlinkSync(local, join(home, ".local"));
  const target = native("local/bin/mise", "1.0.0");
  symlinkSync(join(home, ".local", "bin", "mise"), join(local, "shims", "agy"));
  vi.stubEnv("HOME", home);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(home);
  try {
    const resolver = new EngineBinaryResolver(dir, { localDirs: [join(home, ".local", "shims")] });
    expect(resolver.host("antigravity").executablePath).toBe(target);
    chmodSync(home, 0o777);
    expect(resolver.host("antigravity").source).toBe("unresolved");
  } finally {
    cwd.mockRestore();
  }
});

it.skipIf(windows)("未作成の cwd では外部 CLI を許可し、実体が cwd 内なら拒否する", () => {
  const resolver = new EngineBinaryResolver(dir, options());
  symlinkSync(base, join(dir, "agy"));
  const cwd = join(dir, "workspace");
  const lease = resolver.host("antigravity", cwd);
  expect(lease.source).toBe("local_cli");
  symlinkSync(dir, cwd);
  expect(() => lease.assertCurrent?.()).toThrow(/^Stale CLI$/);
  expect(resolver.host("antigravity", cwd).source).toBe("unresolved");
});

it.skipIf(windows)("中間リンクとその親を検証し、過剰なリンクを拒否する", () => {
  const resolver = new EngineBinaryResolver(dir, options());
  const middle = join(dir, "middle");
  mkdirSync(middle);
  symlinkSync("../baseline", join(middle, "link"));
  symlinkSync("middle/link", join(dir, "agy"));
  const lease = resolver.host("antigravity");
  expect(lease.executablePath).toBe(base);
  chmodSync(middle, 0o777);
  expect(resolver.host("antigravity").source).toBe("unresolved");
  expect(() => lease.assertCurrent?.()).toThrow(/^Stale CLI$/);
  let dest = base;
  for (let i = 0; i < 32; i++) {
    const path = join(dir, `link-${i}`);
    symlinkSync(dest, path);
    dest = path;
  }
  symlinkSync(dest, join(dir, "grok"));
  expect(resolver.host("grok").source).toBe("unresolved");
});

it.skipIf(windows)("隔離した実体を別の shim のバージョンキャッシュから再採用しない", async () => {
  const target = native("mise", "2.1.400");
  const dirs = ["alias1", "alias2"].map((name) => join(dir, name));
  for (const path of dirs) {
    mkdirSync(path);
    symlinkSync(target, join(path, "claude"));
  }
  const probe = vi.fn(options().probe);
  const resolver = new EngineBinaryResolver(dir, { ...options(), localDirs: dirs, probe });
  const lease = await resolver.resolveForSession("claude");
  expect(lease.executablePath).toBe(join(dir, "alias1", "claude"));
  expect(probe).toHaveBeenCalledWith(join(dir, "alias2", "claude"), expect.any(String));
  await resolver.quarantine(lease);
  expect((await resolver.resolveForSession("claude")).source).toBe("bundled");
  native("mise", "2.1.401");
  expect((await resolver.resolveForSession("claude")).source).toBe("local_cli");
});

it("キャッシュ作成後に読み込んだパスとハッシュの隔離も反映する", async () => {
  const resolver = new EngineBinaryResolver(dir, options());
  expect((await resolver.baseline("claude")).bundled).not.toBeNull();
  await resolver.directory("claude");
  await atomicJson(join(resolver.root, "quarantine.json"), [`${base}:${await sha256(base)}`]);
  await resolver.loadQuarantine();
  expect((await resolver.baseline("claude")).bundled).toBeNull();
});

it.skipIf(windows)("バージョン取得中に隔離された実体を別名でも採用しない", async () => {
  const target = native("grok", "2.1.400");
  const shim = join(dir, "claude");
  symlinkSync(target, shim);
  const resolver = new EngineBinaryResolver(dir, {
    ...options(),
    probe: async (file) => {
      if (file === shim) await resolver.quarantine(resolver.host("grok"));
      return file === base ? "2.1.328" : "2.1.400";
    },
  });
  expect((await resolver.resolveForSession("claude")).source).toBe("bundled");
  expect(existsSync(join(dir, "adapters", "quarantine.json"))).toBe(true);
});

it.skipIf(windows)("リンクの付け替え・権限変更・削除を TTL 内でも検出する", async () => {
  const resolver = new EngineBinaryResolver(dir, options());
  const agy = join(dir, "agy");
  const installed = () => resolver.hostInstalled("antigravity");
  symlinkSync(base, agy);
  expect(installed()).toBe(true);
  const first = resolver.host("antigravity");
  rmSync(agy);
  expect(() => first.assertCurrent?.()).toThrow(/^Stale CLI$/);
  expect(installed()).toBe(false);
  const target = native("mise", "1.0.0");
  symlinkSync(target, agy);
  expect(installed()).toBe(true);
  expect(() => first.assertCurrent?.()).toThrow("Stale CLI");
  expect(await resolver.getGenerationKey("antigravity")).not.toBe(first.generationKey);
  const second = resolver.host("antigravity");
  chmodSync(target, 0o644);
  expect(() => second.assertCurrent?.()).toThrow(/^Stale CLI$/);
  chmodSync(target, 0o777);
  expect(installed()).toBe(false);
  chmodSync(target, 0o755);
  expect(installed()).toBe(true);
  chmodSync(dir, 0o777);
  expect(installed()).toBe(false);
});

it.skipIf(windows)("PATH のディレクトリが別の場所を指したら再探索する", async () => {
  const alias = join(dir, "current");
  const before = join(dir, "before");
  const after = join(dir, "after");
  mkdirSync(before);
  mkdirSync(after);
  symlinkSync(before, alias);
  symlinkSync(base, join(before, "agy"));
  native("before/claude", "2.1.400");
  const resolver = new EngineBinaryResolver(dir, { ...options(), localDirs: [alias] });
  expect(resolver.hostInstalled("antigravity")).toBe(true);
  const host = resolver.host("antigravity");
  const local = await resolver.resolveForSession("claude");
  expect(local.source).toBe("local_cli");
  rmSync(alias);
  expect(() => host.assertCurrent?.()).toThrow(/^Stale CLI$/);
  symlinkSync(after, alias);
  expect(() => local.assertCurrent?.()).toThrow(/^Stale CLI$/);
  expect(resolver.hostInstalled("antigravity")).toBe(false);
});

it.skipIf(windows)(
  "同じ実体を指す shim を区別し、古い世代の隔離で新しい実体を除外しない",
  async () => {
    const resolver = new EngineBinaryResolver(dir, options());
    const target = native("mise", "2.1.400");
    const claude = join(dir, "claude");
    symlinkSync(target, claude);
    symlinkSync(target, join(dir, "agy"));
    symlinkSync(target, join(dir, "grok"));
    expect(resolver.host("antigravity").generationKey).not.toBe(
      resolver.host("grok").generationKey,
    );
    const lease = await resolver.resolveForSession("claude");
    expect(lease.envOverrides.CLAUDE_CODE_EXECUTABLE).toBe(claude);
    rmSync(claude);
    symlinkSync(native("new-mise", "2.1.401"), claude);
    await resolver.quarantine(lease);
    const updated = await resolver.resolveForSession("claude");
    expect(updated.source).toBe("local_cli");
    await resolver.quarantine(updated);
    expect(
      (await new EngineBinaryResolver(dir, options()).resolveForSession("claude")).source,
    ).toBe("bundled");
  },
);

it
  .skipIf(windows)
  .each([
    "実体",
    "実体の親",
    "リンクの親",
    "実行不可",
    "リンク切れ",
    "ディレクトリ",
    "実体がcwd内",
    "リンクがcwd内",
  ])("安全でない shim を拒否する（%s）", async (reason) => {
  const shims = join(dir, "shims", "nested");
  const bin = join(dir, "bin", "nested");
  mkdirSync(shims, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const target = native("bin/nested/mise", "1.0.0");
  symlinkSync(reason === "ディレクトリ" ? bin : target, join(shims, "agy"));
  if (reason === "実体") chmodSync(target, 0o777);
  if (reason === "実体の親") chmodSync(bin, 0o777);
  if (reason === "リンクの親") chmodSync(shims, 0o777);
  if (reason === "実行不可") chmodSync(target, 0o644);
  if (reason === "リンク切れ") rmSync(target);
  const resolver = new EngineBinaryResolver(dir, { localDirs: [shims] });
  if (reason.includes("cwd")) {
    const cwd = join(dir, reason === "実体がcwd内" ? "bin" : "shims");
    expect((await resolver.resolveForSession("antigravity", { cwd })).source).toBe("unresolved");
  } else {
    expect(resolver.hostInstalled("antigravity")).toBe(false);
    expect(resolver.host("antigravity").source).toBe("unresolved");
  }
});

it("認証、上限、通信失敗、キャンセルは起動中でも隔離しない", () => {
  for (const reason of [
    "auth expired",
    "quota",
    "network error",
    "rate limit",
    "cancelled",
    "API error",
    "ECONNRESET",
    "not logged in",
    "aborted by user",
  ]) {
    for (const init of [true, false])
      expect(
        binaryStartupFailure(new Error(`ACP subprocess exited unexpectedly ${reason}`), init),
      ).toBe(false);
  }
  for (const message of [
    "ACP subprocess exited unexpectedly",
    "spawn claude ENOENT",
    "spawn claude EACCES",
    "Claude Code process terminated by signal SIGKILL",
    "JSON-RPC connection closed",
    "Transport closed before it connected",
    "Query closed before response received",
  ])
    expect(binaryStartupFailure(new Error(message), false)).toBe(true);
  expect(binaryStartupFailure(new Error("OUTDATED_CLI"), false)).toBe(true);
});
it.each([
  "unresolved",
  "missing-fallback",
  "initialize",
  "session/new",
  "session/prompt",
  "auth",
  "quota",
  "crash",
  "Claude Code process exited with code 1",
  "network error",
  "cancelled",
])(
  "%s では利用可能な同梱版に限り起動を再試行し、プロンプトを再送しない",
  async (failure) => {
    const unresolved = failure === "unresolved";
    if (!unresolved) native("claude", "2.1.400");
    if (unresolved || failure === "missing-fallback") rmSync(base);
    const log = join(dir, "calls");
    const script = join(dir, "acp.mjs");
    writeFileSync(
      script,
      `
 import {appendFileSync} from "node:fs";
 import {createInterface} from "node:readline";
 const mode=${JSON.stringify(failure)};
 createInterface({input:process.stdin}).on("line",line=>{
 const {id,method}=JSON.parse(line);
 const local=!!process.env.CLAUDE_CODE_EXECUTABLE;
 appendFileSync(${JSON.stringify(log)},(local?"local":"base")+" "+method+"\\n");
 if(local&&(mode==="initialize"||mode==="missing-fallback"||(mode==="crash"&&method==="session/new")))process.exit(1);
 if(local&&mode==="session/prompt"&&method===mode)process.exit(1);
 const result=method==="initialize"?{protocolVersion:1,agentCapabilities:{}}:method==="session/new"?{sessionId:"s"}:{stopReason:"end_turn"};
 const error=local&&method==="session/new"&&mode!=="session/prompt"?{code:mode==="auth"?401:mode==="quota"?429:-32603,message:mode==="session/new"?"OUTDATED_CLI":mode}:undefined;
 console.log(JSON.stringify({jsonrpc:"2.0",id,...(error?{error}:{result})}));
 });`,
    );
    const dataDir = join(dir, "data");
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      enableControlSocket: false,
      env: { CLAUDE_CODE_EXECUTABLE: "" },
      evergreenAdapters: options(),
      ...(unresolved
        ? {
            createSpawner: () => (spec, env, cwd) => {
              expect(spec.engine).toBe("claude");
              expect(env.CLAUDE_CODE_EXECUTABLE).toBeFalsy();
              return spawn(process.execPath, [script], { cwd, env });
            },
          }
        : {
            engineSpecs: {
              claude: { engine: "claude" as const, command: process.execPath, args: [script] },
            },
          }),
    });
    try {
      const queue = server.commandQueue;
      await queue.enqueueClientCommand("create", {
        type: "CreateProject",
        projectId: "p",
        primaryThreadId: "t",
        name: "Test",
      });
      await queue.enqueueClientCommand("prompt", {
        type: "SendPrompt",
        projectId: "p",
        threadId: "t",
        turnId: "turn",
        userMessageId: "msg",
        text: "test",
      });
      const retry = [
        "initialize",
        "session/new",
        "crash",
        "Claude Code process exited with code 1",
      ].includes(failure);
      await expect
        .poll(() => queue.getState().turns.turn?.status, { timeout: 8000 })
        .toBe(retry || unresolved ? "completed" : "failed");
      const calls = readFileSync(log, "utf8");
      expect(calls.match(/initialize/g)?.length).toBe(retry ? 2 : 1);
      expect(calls.match(/session\/prompt/g)?.length ?? 0).toBe(
        retry || unresolved || failure === "session/prompt" ? 1 : 0,
      );
      expect(existsSync(join(dataDir, "adapters", "quarantine.json"))).toBe(
        retry || failure === "missing-fallback",
      );
    } finally {
      await server.shutdown();
    }
  },
  15000,
);
