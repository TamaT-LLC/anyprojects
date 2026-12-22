import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  EngineBinaryResolver,
  type ResolverOptions,
} from "../src/runtime/engine-binary-resolver.js";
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
  "%s 失敗時に起動だけを一度再試行しプロンプトを再送しない",
  async (failure) => {
    native("claude", "2.1.400");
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
 if(local&&(mode==="initialize"||(mode==="crash"&&method==="session/new")))process.exit(1);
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
      engineSpecs: { claude: { engine: "claude", command: process.execPath, args: [script] } },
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
        .toBe(retry ? "completed" : "failed");
      const calls = readFileSync(log, "utf8");
      expect(calls.match(/initialize/g)?.length).toBe(retry ? 2 : 1);
      expect(calls.match(/session\/prompt/g)?.length ?? 0).toBe(
        retry || failure === "session/prompt" ? 1 : 0,
      );
      expect(existsSync(join(dataDir, "adapters", "quarantine.json"))).toBe(retry);
    } finally {
      await server.shutdown();
    }
  },
  15000,
);
