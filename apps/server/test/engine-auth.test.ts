import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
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
import { join } from "node:path";
import { EngineSpawnStagger } from "@anyprojects/acp-adapters";
import {
  CHAT_SCOPE,
  createEmptyEngineUsageSnapshot,
  type EngineAccountAction,
  type EngineAccountOverridesPatch,
  type EngineUsageSnapshot,
  isClientFrameAllowedForAuthContext,
  type ServerFrame,
  type UpdateProjectSettingsCommand,
} from "@anyprojects/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { applyEventToState } from "../src/orchestrator/state-machine.js";
import { AntigravityMcpProfileService } from "../src/runtime/antigravity-mcp-profile.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { EngineAccountService } from "../src/runtime/engine-accounts.js";
import { EngineAuthTracker, probeEngineAuth } from "../src/runtime/engine-auth.js";
import { EngineBinaryResolver } from "../src/runtime/engine-binary-resolver.js";
import {
  engineAuthLaunch,
  type ProbeContext,
  probeResolvedQuota,
} from "../src/runtime/engine-launch.js";
import { createModelCatalog } from "../src/runtime/model-catalog.js";
import { startAnyProjectsServer } from "../src/server.js";

let dir: string;
let cwd: string;
let script: string;
let env: NodeJS.ProcessEnv;
const stagger = new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 });
const secret = "test-only-private@example.invalid";
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ap-auth-")));
  cwd = join(dir, "cwd");
  mkdirSync(cwd);
  script = join(dir, "probe.cjs");
  env = { HOME: dir, USERPROFILE: dir, TEST_PRIVATE: secret, TEST_LOG: join(dir, "args") };
  writeFileSync(
    script,
    `
const fs = require("node:fs");
const e = process.env;
const args = process.argv.slice(2);
fs.appendFileSync(e.TEST_LOG,JSON.stringify([args,e.CODEX_HOME,e.CLAUDE_CONFIG_DIR])+"\\n");
if(e.LOG_PROFILE)fs.appendFileSync(e.LOG_PROFILE,JSON.stringify([args,e.GROK_HOME])+"\\n");
if (e.TERM_LOG) {
  process.on("SIGTERM", () => fs.writeFileSync(e.TERM_LOG, String(process.pid)));
  setInterval(() => {},1000);
  if (e.MODE === "overflow") process.stdout.write("x".repeat(65537));
}
if (args[0] === "usage") {
  if(e.FAIL) {console.error(e.TEST_PRIVATE); process.exit(2);}
  console.log(e.USAGE_JSON || '{"usedPercent":17}'); process.exit(0);
}
if (e.MODE === "timeout") setInterval(() => {},1000);
else if (args[0] === "acp" || args[0] === "agent" || e.MODE === "quota") {
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const {id,method,params}=JSON.parse(line);
    if(method==="initialize") return console.log(JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:1,agentCapabilities:{}}}));
    if (e.MODE === "chat") {
      if (method==="session/new") return console.log(JSON.stringify({jsonrpc:"2.0",id,result:{sessionId:"chat"}}));
      if (method==="session/prompt") {
        const reply=fs.existsSync(e.GATE) ? {result:{stopReason:"end_turn"}} :
          {error:{code:-32000,message:"Authentication required: "+e.TEST_PRIVATE,data:{email:e.TEST_PRIVATE}}};
        return console.log(JSON.stringify({jsonrpc:"2.0",id,...reply}));
      }
      return;
    }
    if(method!=="session/new" || params.mcpServers.length) process.exit(4);
    console.error("Authentication required",e.TEST_PRIVATE);
    if(e.MODE==="crash") process.exit(1);
    const response = e.MODE === "success" ? {result:{sessionId:"test"}} :
      {error:{code:Number(e.CODE),message:e.MESSAGE,data:e.STRUCTURED ? {kind:"AuthExpiredError"} : {private:e.TEST_PRIVATE}}};
    console.log(JSON.stringify({jsonrpc:"2.0",id,...response}));
  });
} else {
  const done=()=> {
    if(e.OUT) console.log(e.OUT);
    if(e.ERR) console.error(e.ERR);
    process.exitCode=Number(e.EXIT || 0);
  };
  if(e.GATE) {
    const timer=setInterval(()=>{if(fs.existsSync(e.GATE)){clearInterval(timer); done();}},10);
  } else done();
}
`,
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});
function fixture(source: "managed" | "local_cli" = "local_cli") {
  const resolver = new EngineBinaryResolver(dir, { env, localDirs: [] });
  const release = vi.fn();
  const assertCurrent = vi.fn();
  const resolve = vi.spyOn(resolver, "resolveForSession").mockResolvedValue({
    source,
    commandOverride: process.execPath,
    commandArgs: [script],
    envOverrides: {},
    generationKey: "test",
    release,
    assertCurrent,
  });
  const context: ProbeContext = { resolver, stagger, cwd };
  return { context, release, assertCurrent, resolve };
}

it("Claude は stdout の loggedIn だけを証拠にし、識別情報や秘密を渡さない", async () => {
  const { context, release, assertCurrent } = fixture();
  env.CLAUDE_CONFIG_DIR = join(dir, "claude-config");
  env.OUT = JSON.stringify({
    loggedIn: true,
    email: secret,
    orgId: secret,
    orgName: secret,
    storedLoginOrganizationUuid: secret,
    token: secret,
    authMethod: secret,
  });
  const notify = vi.fn();
  const auth = new EngineAuthTracker(env, (engine) => probeEngineAuth(engine, context), notify);
  auth.refresh("claude", true);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  const usage = auth.snapshot(createEmptyEngineUsageSnapshot());
  expect(usage.auth?.claude).toMatchObject({
    state: "authenticated",
    profilePath: join("~", "claude-config"),
    importsOtherClients: false,
  });
  expect(JSON.stringify(usage)).not.toContain(secret);
  expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))).toEqual([
    ["auth", "status"],
    null,
    env.CLAUDE_CONFIG_DIR,
  ]);
  env.OUT = '{"loggedIn":false}';
  env.EXIT = "1";
  expect(await probeEngineAuth("claude", context)).toBe("status_logged_out");
  env.OUT = "invalid";
  expect(await probeEngineAuth("claude", context)).toBeUndefined();
  env.MODE = "timeout";
  expect(await probeEngineAuth("claude", { ...context, timeoutMs: 60 })).toBeUndefined();
  expect(release).toHaveBeenCalledTimes(4);
  expect(assertCurrent).toHaveBeenCalledTimes(4);
});

it("明示した CODEX_HOME がなければ認証・利用量とも起動せず作成しない", async () => {
  const { context, resolve } = fixture();
  env.CODEX_HOME = join(dir, "missing");
  const notify = vi.fn();
  const tracker = new EngineAuthTracker(env, (id) => probeEngineAuth(id, context), notify);
  tracker.refresh("codex", true);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  expect(tracker.snapshot(createEmptyEngineUsageSnapshot()).auth?.codex).toMatchObject({
    state: "unknown",
    reason: "profile_dir_missing",
    nextAction: "check_profile",
  });
  await expect(probeResolvedQuota("codex", context, () => false)).rejects.toThrow(
    "Quota probe failed",
  );
  expect(resolve).not.toHaveBeenCalled();
  expect(existsSync(env.CODEX_HOME)).toBe(false);
  mkdirSync(env.CODEX_HOME);
  env.ERR = "Not logged in";
  env.EXIT = "1";
  expect(await probeEngineAuth("codex", context)).toBe("status_logged_out");
  expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))).toEqual([
    ["login", "status"],
    env.CODEX_HOME,
    null,
  ]);
  env.ERR = "Error loading config: Not logged in";
  expect(await probeEngineAuth("codex", context)).toBeUndefined();
  env.ERR = "Logged in using ChatGPT";
  env.EXIT = "0";
  expect(await probeEngineAuth("codex", context)).toBe("status_authenticated");
});

it("Grok は終了コード 0 の両状態を区別し矛盾した JSON を無視する", async () => {
  const { context } = fixture();
  env.OUT = '{"isAuthenticated":false,"status":"unauthenticated"}';
  expect(await probeEngineAuth("grok", context)).toBe("status_logged_out");
  expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))[0]).toEqual([
    "whoami",
    "--format",
    "json",
  ]);
  env.OUT = '{"isAuthenticated":true,"status":"authenticated"}';
  expect(await probeEngineAuth("grok", context)).toBe("status_authenticated");
  env.OUT = '{"isAuthenticated":false,"status":"authenticated"}';
  expect(await probeEngineAuth("grok", context)).toBeUndefined();
});

it.each([
  ["success", "", "", "session_new"],
  ["error", "-32000", "Authentication required", "rpc_auth_required"],
  ["structured", "-32000", "Expired", "rpc_auth_required"],
  ["error", "403", "Forbidden", undefined],
  ["error", "-32000", "Unrelated", undefined],
  ["error", "-32603", "Authentication required", undefined],
  ["crash", "", "", undefined],
] as const)(
  "Antigravity %s %s %s は RPC 本文だけで判定する",
  async (mode, code, message, expected) => {
    const { context, release, assertCurrent } = fixture();
    env.MODE = mode;
    env.CODE = code;
    env.MESSAGE = message;
    if (mode === "structured") env.STRUCTURED = "1";
    expect(await probeEngineAuth("antigravity", context)).toBe(expected);
    const args = JSON.parse(readFileSync(join(dir, "args"), "utf8"))[0];
    expect(args).toEqual([
      "acp",
      "--stdio",
      "--process-per-session",
      "--include-default-customizations=false",
    ]);
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform === "win32")(
  "mise へのリンクの呼び出し名を保持し、差し替えたリンクを起動しない",
  async () => {
    const resolver = new EngineBinaryResolver(dir, { env, localDirs: [dir] });
    env.MODE = "success";
    const shim = join(dir, "mise");
    writeFileSync(
      shim,
      `#!/bin/sh
[ "$(basename "$0")" = agy ] || exit 2
exec "${process.execPath}" "${script}" "$@"
`,
      { mode: 0o755 },
    );
    const path = join(dir, "agy");
    symlinkSync(shim, path);
    const context = { resolver, cwd, stagger };
    expect(await probeEngineAuth("antigravity", context)).toBe("session_new");
    const lease = await resolver.resolveForSession("antigravity");
    rmSync(path);
    vi.spyOn(resolver, "resolveForSession").mockResolvedValueOnce(lease);
    expect(await probeEngineAuth("antigravity", context)).toBeUndefined();
    expect(await probeEngineAuth("antigravity", context)).toBe("binary_unresolved");
  },
);

it("未解決・未ログイン・Claude の session/new をプローブ経由でも区別する", async () => {
  const notify = vi.fn();
  const tracker = new EngineAuthTracker(
    env,
    async (id) => {
      if (id === "grok") return "binary_unresolved";
      if (id === "codex") return "status_logged_out";
      return "session_new";
    },
    notify,
  );
  tracker.refresh(undefined, true);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(4));
  expect(tracker.snapshot(createEmptyEngineUsageSnapshot()).auth).toMatchObject({
    claude: { state: "unknown" },
    codex: { state: "login_required" },
    grok: { state: "not_installed", nextAction: "install" },
    antigravity: { state: "authenticated" },
  });
});

async function switchToManagedProfile(service: AntigravityMcpProfileService) {
  const config = join(dir, ".gemini", "config");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "mcp_config.json"), JSON.stringify({ mcpServers: {} }));
  await service.request({ mode: "managed_profile", inheritedServerNames: [] });
}

it("Antigravity の起動待ちにプロファイルが切り替わったら usage を起動しない", async () => {
  const { context, release } = fixture();
  const antigravityMcp = new AntigravityMcpProfileService(dir, dir);
  vi.spyOn(context.stagger, "waitTurn").mockImplementationOnce(async () => {
    await switchToManagedProfile(antigravityMcp);
    return 0;
  });
  await expect(
    probeResolvedQuota("antigravity", { ...context, antigravityMcp }, () => false),
  ).rejects.toThrow("Quota probe failed");
  expect(antigravityMcp.generation).toBe(1);
  expect(existsSync(join(dir, "args"))).toBe(false);
  expect(release).toHaveBeenCalledOnce();
});

it.each(["success", "busy", "stale", "プロファイル切替"])(
  "Antigravity の CLI 即失敗後、ACP 専用の起動枠を待ってから再検証する (%s)",
  async (mode) => {
    const { context, release, assertCurrent } = fixture();
    env.FAIL = "1";
    env.MODE = "success";
    const antigravityMcp = new AntigravityMcpProfileService(dir, dir);
    let busy = false;
    const sleep = vi.fn(async () => {
      await Promise.resolve();
      busy = mode === "busy";
      if (mode === "プロファイル切替") await switchToManagedProfile(antigravityMcp);
      if (mode === "stale")
        assertCurrent.mockImplementationOnce(() => {
          throw new Error("generation changed");
        });
    });
    const slots = new EngineSpawnStagger({
      minSpacingMs: 250,
      maxSpacingMs: 250,
      now: () => 0,
      sleep,
    });
    const result = probeResolvedQuota(
      "antigravity",
      { ...context, antigravityMcp, stagger: slots },
      () => busy,
    );
    if (mode === "success") await expect(result).resolves.toMatchObject({ ok: true });
    else await expect(result).rejects.toThrow("Quota probe failed");
    expect(sleep).toHaveBeenCalledExactlyOnceWith(250);
    if (mode === "プロファイル切替") expect(antigravityMcp.generation).toBe(1);
    expect(assertCurrent).toHaveBeenCalledTimes(
      mode === "busy" || mode === "プロファイル切替" ? 1 : 2,
    );
    expect(assertCurrent).toHaveBeenCalledBefore(sleep);
    expect(release).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledAfter(sleep);
    const commands = readFileSync(join(dir, "args"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)[0][0]);
    expect(commands).toEqual(mode === "success" ? ["usage", "acp"] : ["usage"]);
  },
);

it("起動に失敗し PID がない場合も各プローブの lease を一度だけ解放する", async () => {
  const { context, release } = fixture("managed");
  const missing = { ...context, cwd: join(dir, "missing-cwd") };
  await expect(probeEngineAuth("claude", missing)).resolves.toBeUndefined();
  expect(release).toHaveBeenCalledOnce();
  release.mockClear();
  await expect(probeResolvedQuota("claude", missing, () => false)).rejects.toThrow(
    "Quota probe failed",
  );
  expect(release).toHaveBeenCalledOnce();
});

it.skipIf(process.platform === "win32").each(["quota", "timeout", "overflow"])(
  "SIGTERM を無視する子の回収後にだけ managed lease を一度解放する (%s)",
  async (mode) => {
    const { context, release } = fixture("managed");
    env.MODE = mode;
    const marker = join(dir, "term");
    env.TERM_LOG = marker;
    const result =
      mode === "quota"
        ? probeResolvedQuota("claude", context, () => false)
        : probeEngineAuth("claude", { ...context, timeoutMs: mode === "timeout" ? 1000 : 8000 });
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5000 });
    const pid = Number(readFileSync(marker, "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(process.kill(pid, 0)).toBe(true);
    expect(release).not.toHaveBeenCalled();
    if (mode === "quota") await expect(result).resolves.toMatchObject({ ok: true });
    else await expect(result).resolves.toBeUndefined();
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(release).toHaveBeenCalledOnce();
  },
);

it("Antigravity のタイムアウトで lease を解放し、認証状態を変えない", async () => {
  const { context, release } = fixture();
  env.MODE = "timeout";
  expect(await probeEngineAuth("antigravity", { ...context, timeoutMs: 100 })).toBeUndefined();
  expect(release).toHaveBeenCalledOnce();
});

it("ターンと RPC の証拠は進行中の古い確認より優先し、利用量成功・失敗とは独立する", async () => {
  const { context } = fixture();
  const notify = vi.fn();
  const tracker = new EngineAuthTracker(env, async () => "status_authenticated", notify);
  const snapshot = () => tracker.snapshot(createEmptyEngineUsageSnapshot()).auth;
  tracker.record("claude", "session_new");
  expect(snapshot()?.claude.state).toBe("unknown");
  tracker.record("claude", "rpc_auth_required");
  expect(snapshot()?.claude.state).toBe("login_required");
  tracker.record("claude", "turn_completed");
  expect(snapshot()?.claude.state).toBe("authenticated");
  tracker.record("grok", "session_new");
  expect(snapshot()?.grok.state).toBe("authenticated");
  tracker.refresh("grok", true);
  tracker.record("grok", "rpc_auth_required");
  await vi.waitFor(() => expect(snapshot()?.grok.checking).toBe(false));
  expect(snapshot()?.grok.state).toBe("reauth_required");
  expect((await probeResolvedQuota("grok", context, () => false)).ok).toBe(true);
  expect(snapshot()?.grok.state).toBe("reauth_required");
  env.FAIL = "1";
  await expect(probeResolvedQuota("grok", context, () => false)).rejects.toThrow(
    /^Quota probe failed$/,
  );
  expect(snapshot()?.grok.state).toBe("reauth_required");
});

it("タイムアウトや解釈不能な結果で既知の認証を降格しない", async () => {
  const notify = vi.fn();
  const tracker = new EngineAuthTracker(env, async () => undefined, notify);
  tracker.record("claude", "turn_completed");
  tracker.refresh("claude", true);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
  expect(tracker.snapshot(createEmptyEngineUsageSnapshot()).auth?.claude.state).toBe(
    "authenticated",
  );
});

it.skipIf(process.platform === "win32")(
  "利用量応答を先に返し、認証結果は EngineUsageUpdated で非同期に配信する",
  async () => {
    const gate = join(dir, "gate");
    env.GATE = gate;
    env.OUT = JSON.stringify({ isAuthenticated: true, email: secret });
    writeFileSync(
      join(dir, "grok"),
      `#!/bin/sh
exec "${process.execPath}" "${script}" "$@"
`,
      { mode: 0o755 },
    );
    const server = await startAnyProjectsServer({
      port: 0,
      dataDir: join(dir, "data"),
      scanThreadMarkersOnStartup: false,
      evergreenAdapters: { env, localDirs: [dir] },
      spawnStagger: stagger,
    });
    const ws = new WebSocket(server.wsUrl);
    const frames: ServerFrame[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    try {
      await once(ws, "open");
      ws.send(JSON.stringify({ t: "subscribe", projectId: "", liveThreads: [] }));
      await vi.waitFor(() => expect(frames.some((f) => f.t === "snapshot")).toBe(true), {
        timeout: 5000,
      });
      ws.send(
        JSON.stringify({
          t: "requestEngineUsage",
          requestId: "one",
          refresh: true,
          force: true,
          engine: "grok",
        }),
      );
      await vi.waitFor(
        () =>
          expect(frames.find((f) => f.t === "engineUsage")).toMatchObject({
            usage: {
              engines: { grok: { quotaSource: "cli_usage" } },
              auth: { grok: { state: "unknown", checking: true } },
            },
          }),
        { timeout: 4000 },
      );
      writeFileSync(gate, "");
      await vi.waitFor(
        () =>
          expect(
            frames.some(
              (f) =>
                f.t === "system" &&
                f.event.type === "EngineUsageUpdated" &&
                f.event.usage.auth?.grok.state === "authenticated",
            ),
          ).toBe(true),
        { timeout: 4000 },
      );
      expect(JSON.stringify(frames)).not.toContain(secret);
    } finally {
      writeFileSync(gate, "");
      ws.close();
      await server.shutdown();
    }
  },
);

it("Claude の session/new 成功を無視し、初回 prompt 拒否・ローカルコマンド・通常完了・再拒否をホスト内で共有する", async () => {
  const gate = join(dir, "signed-in");
  const server = await startAnyProjectsServer({
    port: 0,
    dataDir: join(dir, "data"),
    scanThreadMarkersOnStartup: false,
    spawnStagger: stagger,
    engineSpecs: {
      claude: {
        engine: "claude",
        command: process.execPath,
        args: [script, "acp"],
        env: { ...env, MODE: "chat", GATE: gate },
      },
    },
  });
  const updates: string[] = [];
  const ws = new WebSocket(server.wsUrl);
  const frames: ServerFrame[] = [];
  ws.on("message", (data) => {
    const f: ServerFrame = JSON.parse(data.toString());
    frames.push(f);
    if (f.t === "system" && f.event.type === "EngineUsageUpdated" && f.event.usage.auth)
      updates.push(f.event.usage.auth.claude.state);
  });
  try {
    await once(ws, "open");
    ws.send(JSON.stringify({ t: "subscribe", projectId: "", liveThreads: [] }));
    await vi.waitFor(() => expect(frames.some((f) => f.t === "snapshot")).toBe(true), {
      timeout: 5000,
    });
    for (const [id, expected] of [
      ["first", "login_required"],
      ["local", "login_required"],
      ["second", "authenticated"],
      ["third", "reauth_required"],
    ] as const) {
      if (id === "local") writeFileSync(gate, "");
      if (id === "third") rmSync(gate);
      await server.commandQueue.enqueueClientCommand(id, {
        type: "StartChat",
        threadId: `chat-${id}`,
        engine: "claude",
        turnId: id,
        userMessageId: `msg-${id}`,
        text: id === "local" ? "/status" : "テスト",
      });
      await vi.waitFor(() => expect(updates.at(-1)).toBe(expected), { timeout: 5000 });
      await vi.waitFor(
        () =>
          expect(server.commandQueue.getState().turns[id]?.status).toBe(
            id === "second" || id === "local" ? "completed" : "failed",
          ),
        { timeout: 5000 },
      );
      if (id === "local") {
        ws.send(JSON.stringify({ t: "requestEngineUsage", requestId: id, refresh: false }));
        await vi.waitFor(() =>
          expect(frames.find((f) => f.t === "engineUsage" && f.requestId === id)).toMatchObject({
            usage: { auth: { claude: { state: "login_required" } } },
          }),
        );
      }
      if (id === "first" || id === "local") expect(updates).not.toContain("authenticated");
    }
    expect(JSON.stringify(frames)).not.toContain(secret);
    expect(JSON.stringify(server.commandQueue.getState().turns)).not.toContain(secret);
  } finally {
    ws.close();
    await server.shutdown();
  }
}, 20000);

it("管理プロファイルで Antigravity ログインと認証確認の保存先を揃える", async () => {
  const { context } = fixture();
  const profile = join(dir, "managed profile");
  const lease = await context.resolver.resolveForSession("antigravity");
  try {
    expect(engineAuthLaunch("antigravity", env, lease, true, profile)?.args).toEqual([
      script,
      "acp",
      "--login",
      "--gemini-dir",
      profile,
    ]);
  } finally {
    lease.release();
  }
  env.MODE = "success";
  expect(
    await probeEngineAuth("antigravity", {
      ...context,
      antigravityMcp: { probeDirectory: async () => profile },
    }),
  ).toBe("session_new");
  expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))[0]).toEqual([
    "acp",
    "--stdio",
    "--process-per-session",
    "--gemini-dir",
    profile,
    "--include-default-customizations=false",
  ]);
});

it.each(["pools", "empty", "failure"])(
  "実行中の Antigravity は usage の結果にかかわらず ACP を起動しない (%s)",
  async (mode) => {
    const { context, release } = fixture();
    const group = { name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.75 }] };
    env.USAGE_JSON = JSON.stringify({
      command: { data: { groups: mode === "pools" ? [group] : [] } },
    });
    if (mode === "failure") env.FAIL = "1";
    const result = probeResolvedQuota("antigravity", context, () => true);
    if (mode === "failure") await expect(result).rejects.toThrow("Quota probe failed");
    else if (mode === "empty") await expect(result).resolves.toMatchObject({ ok: true, pools: [] });
    else
      await expect(result).resolves.toMatchObject({
        quotaSource: "cli_usage",
        pools: [{ label: "Gemini Models", meters: [{ usedPercent: 25 }] }],
      });
    expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))[0]).toEqual(["usage", "--json"]);
    expect(release).toHaveBeenCalledOnce();
  },
);

it("Antigravity の usage 実行中にプロファイルが切り替わったら ACP の起動枠を予約しない", async () => {
  const { context, release } = fixture();
  const log = join(dir, "args");
  const antigravityMcp = {
    probeDirectory: async () => undefined,
    get generation() {
      return existsSync(log) ? 1 : 0;
    },
  };
  const waitTurn = vi.spyOn(context.stagger, "waitTurn");
  env.USAGE_JSON = JSON.stringify({ command: { data: { groups: [] } } });
  await expect(
    probeResolvedQuota("antigravity", { ...context, antigravityMcp }, () => false),
  ).resolves.toMatchObject({ ok: true, pools: [] });
  expect(waitTurn).toHaveBeenCalledOnce();
  expect(JSON.parse(readFileSync(log, "utf8"))[0]).toEqual(["usage", "--json"]);
  expect(release).toHaveBeenCalledOnce();
});

it("実行中の Grok でも usage を起動する", async () => {
  const { context } = fixture();
  await expect(probeResolvedQuota("grok", context, () => true)).resolves.toMatchObject({
    ok: true,
    quotaSource: "cli_usage",
  });
  expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))[0]).toEqual(["usage", "--json"]);
});

it("起動待ちにアカウントが切り替わった場合は実行中の Grok でも usage を起動しない", async () => {
  const { context, release } = fixture();
  const accounts = new EngineAccountService(dir);
  vi.spyOn(accounts, "generation").mockReturnValueOnce(0).mockReturnValue(1);
  await expect(probeResolvedQuota("grok", { ...context, accounts }, () => true)).rejects.toThrow(
    "Quota probe failed",
  );
  expect(existsSync(join(dir, "args"))).toBe(false);
  expect(release).toHaveBeenCalledOnce();
});

it.each(["claude", "codex"] as const)("実行中の %s では新規 ACP を起動しない", async (engine) => {
  const { context, release } = fixture();
  await expect(probeResolvedQuota(engine, context, () => true)).rejects.toThrow(
    "Quota probe failed",
  );
  expect(existsSync(join(dir, "args"))).toBe(false);
  expect(release).toHaveBeenCalledOnce();
});

it("管理モードでも agy usage を先に試し、待機中の ACP フォールバックだけにプロファイルを渡す", async () => {
  const { context } = fixture();
  const profile = join(dir, "managed profile");
  env.MODE = "success";
  env.USAGE_JSON = JSON.stringify({ command: { data: { groups: [] } } });
  await expect(
    probeResolvedQuota(
      "antigravity",
      { ...context, antigravityMcp: { probeDirectory: async () => profile } },
      () => false,
    ),
  ).resolves.toMatchObject({ ok: true, quotaSource: "unavailable" });
  const commands = readFileSync(join(dir, "args"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)[0]);
  expect(commands).toEqual([
    ["usage", "--json"],
    [
      "acp",
      "--stdio",
      "--process-per-session",
      "--gemini-dir",
      profile,
      "--include-default-customizations=false",
    ],
  ]);
});

it("プロファイル切替で認証を即時初期化し、旧プローブの成功を破棄する", async () => {
  let finish = () => {};
  const old = new Promise<"session_new">((resolve) => {
    finish = () => resolve("session_new");
  });
  let calls = 0;
  const tracker = new EngineAuthTracker(
    env,
    async () => (++calls === 1 ? old : "rpc_auth_required"),
    vi.fn(),
  );
  const state = () => tracker.snapshot(createEmptyEngineUsageSnapshot()).auth?.antigravity;
  tracker.record("antigravity", "session_new");
  const pending = tracker.recheck("antigravity");
  await Promise.resolve();
  tracker.changeAntigravityProfile(true);
  expect(state()).toMatchObject({
    state: "unknown",
    checking: true,
    profilePath: "antigravity-profile/antigravity-cli",
  });
  await vi.waitFor(() => expect(state()?.state).toBe("login_required"));
  finish();
  await pending;
  expect(state()?.state).toBe("login_required");
  tracker.changeAntigravityProfile(false);
  expect(state()?.profilePath).toBe(join("~", ".gemini", "antigravity-cli"));
});

it.skipIf(process.platform === "win32")(
  "アカウント切替は待機中の ACP と保存済み世代を破棄し、次のターン・認証・残量に新しいホームを使う",
  async () => {
    const gate = join(dir, "ready");
    const log = join(dir, "profiles");
    writeFileSync(gate, "");
    writeFileSync(
      join(dir, "grok"),
      `#!/bin/sh
exec "${process.execPath}" "${script}" "$@"
`,
      { mode: 0o755 },
    );
    const dataDir = join(dir, "data");
    const server = await startAnyProjectsServer({
      port: 0,
      dataDir,
      scanThreadMarkersOnStartup: false,
      evergreenAdapters: {
        env: {
          ...env,
          LOG_PROFILE: log,
          MODE: "chat",
          GATE: gate,
          OUT: '{"isAuthenticated":false}',
        },
        localDirs: [dir],
      },
      spawnStagger: stagger,
    });
    const ws = new WebSocket(server.wsUrl);
    const frames: ServerFrame[] = [];
    let usage: EngineUsageSnapshot | undefined;
    ws.on("message", (data) => {
      const frame: ServerFrame = JSON.parse(data.toString());
      frames.push(frame);
      if (frame.t === "system" && frame.event.type === "EngineUsageUpdated")
        usage = frame.event.usage;
    });
    let seq = 0;
    const request = async (action: EngineAccountAction) => {
      const requestId = String(++seq);
      ws.send(JSON.stringify({ t: "engineAuth.request", requestId, action }));
      return vi.waitUntil(
        () => frames.find((f) => f.t === "engineAuth.result" && f.requestId === requestId),
        5000,
      );
    };
    const finished = (id: string) =>
      vi.waitFor(() => {
        expect(server.commandQueue.getState().turns[id]?.status).toBe("completed");
        expect(server.sessionManager.hasActiveTurnForEngine("grok")).toBe(false);
      }, 5000);
    try {
      await once(ws, "open");
      ws.send(JSON.stringify({ t: "subscribe", projectId: "", liveThreads: [] }));
      await vi.waitUntil(() => frames.some((f) => f.t === "snapshot"), 5000);
      await server.commandQueue.enqueueClientCommand("start", {
        type: "StartChat",
        threadId: "chat",
        turnId: "first",
        engine: "grok",
        userMessageId: "m1",
        text: "hello",
      });
      await finished("first");
      expect(server.sessionManager.getActiveSessionGeneration("chat")).not.toBeNull();
      const create = { kind: "create_account", engine: "grok", label: "仕事" } as const;
      const busy = vi.spyOn(server.sessionManager, "hasActiveTurnForEngine").mockReturnValue(true);
      expect(await request(create)).toMatchObject({ failure: "engine_busy" });
      busy.mockRestore();
      expect(await request(create)).toMatchObject({ ok: true });
      expect(server.sessionManager.getActiveSessionGeneration("chat")).toBeNull();
      expect(server.mainDb.getLatestEngineSession("chat")?.status).toBe("superseded");
      await vi.waitFor(() => {
        expect(usage?.auth?.grok.state).toBe("login_required");
        expect(usage?.engines.grok.quotaSource).toBe("cli_usage");
      }, 5000);
      const group = usage?.accounts?.grok;
      const id = group?.activeAccountId;
      expect(group?.accounts[0]?.authState).toBe("authenticated");
      expect(id).toBeTruthy();
      expect(usage?.auth?.grok.profilePath).toBe(`engine-accounts/grok/${id}`);
      await server.commandQueue.enqueueClientCommand("next", {
        type: "SendPrompt",
        projectId: CHAT_SCOPE,
        threadId: "chat",
        turnId: "second",
        userMessageId: "m2",
        text: "again",
      });
      await finished("second");
      const path = join(dataDir, "engine-accounts", "grok", String(id));
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      for (const first of ["agent", "whoami", "usage"])
        expect(calls).toContainEqual([expect.arrayContaining([first]), path]);
      expect(
        await request({ kind: "select_account", engine: "grok", accountId: "default" }),
      ).toMatchObject({ ok: true });
      expect(server.sessionManager.getActiveSessionGeneration("chat")).toBeNull();
      expect(usage?.accounts?.grok.activeAccountId).toBe("default");
      expect(usage?.accounts?.grok.accounts[1]?.authState).toBe("authenticated");
      await vi.waitFor(() => expect(usage?.refreshingEngines).toEqual([]), 5000);
    } finally {
      ws.close();
      await server.shutdown();
    }
  },
);

it("プロジェクトの固定をエンジン単位で更新・解除し、再生と SQLite の再読込を一致させる", async () => {
  const path = join(dir, "pins.db");
  const previous = new MainDb(path);
  const queue = new CommandQueue({ mainDb: previous, eventSink: new EventSink(previous) });
  await queue.enqueueClientCommand("create", {
    type: "CreateProject",
    name: "移行元",
    projectId: "p",
    primaryThreadId: "t",
  });
  previous.writer.exec(`
    ALTER TABLE projects DROP COLUMN engine_account_overrides_json;
    ALTER TABLE engine_sessions DROP COLUMN account_id;
    INSERT INTO engine_sessions(id,thread_id,engine,generation,status,created_at,cli_version)
      VALUES ('legacy','t','claude',1,'active',0,'old');
    CREATE INDEX sentinel ON projects(name);
  `);
  previous.close();
  const db = new MainDb(path);
  try {
    expect(db.getLatestEngineSession("t")?.status).toBe("superseded");
    expect(
      db.writer.prepare("SELECT name FROM sqlite_schema WHERE name='sentinel'").get(),
    ).toBeTruthy();
    const q = new CommandQueue({ mainDb: db, eventSink: new EventSink(db) });
    const cmd = (
      engineAccountOverrides: EngineAccountOverridesPatch,
    ): UpdateProjectSettingsCommand => ({
      type: "UpdateProjectSettings",
      projectId: "p",
      engineAccountOverrides,
    });
    const account = "a500f4df-ce77-4076-b1c8-5ee45a5917b4";
    expect(
      isClientFrameAllowedForAuthContext(
        { t: "command", commandId: "blocked", payload: cmd({ claude: account }) },
        { mode: "remote", scope: "supervisor", deviceId: "d", deviceName: "remote" },
      ),
    ).toBe(false);
    let state = q.getState();
    for (const [patch, expected] of [
      [{ claude: account }, { claude: account }],
      [{ codex: "default" }, { claude: account, codex: "default" }],
      [{ claude: null }, { codex: "default" }],
      [{ codex: null }, undefined],
    ] as const) {
      const { events } = await q.enqueueClientCommand(randomUUID(), cmd(patch));
      state = events.reduce(applyEventToState, state);
      for (const project of [
        state.projects.p,
        q.getState().projects.p,
        db.readWorkspaceSnapshot("p").state.projects.p,
      ]) {
        expect(project?.engineAccountOverrides).toEqual(expected);
        expect(Object.hasOwn(project ?? {}, "engineAccountOverrides")).toBe(!!expected);
      }
    }
    for (const patch of [
      { antigravity: "default" },
      { other: null },
      { claude: account.toUpperCase() },
      { codex: "../profile" },
      { grok: 1 },
      [],
      null,
    ]) {
      const command = cmd(patch as EngineAccountOverridesPatch);
      await expect(q.enqueue({ command, source: "runtime" })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      await expect(q.enqueueClientCommand(randomUUID(), command)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
  } finally {
    db.close();
  }
  const reopened = new MainDb(path);
  try {
    expect(
      reopened.readWorkspaceSnapshot("p").state.projects.p?.engineAccountOverrides,
    ).toBeUndefined();
  } finally {
    reopened.close();
  }
});

it("固定先のモデルと RPC 認証拒否がホスト選択中の状態を変更しない", async () => {
  const accounts = new EngineAccountService(dir);
  await accounts.update({ kind: "create_account", engine: "grok", label: "仕事" }, env, () => {});
  const auth = new EngineAuthTracker(
    env,
    async () => undefined,
    () => {},
    false,
    accounts,
  );
  auth.record("grok", "session_new", undefined, "default");
  auth.record("grok", "rpc_auth_required", undefined, "default");
  const snapshot = auth.snapshot(createEmptyEngineUsageSnapshot());
  expect(snapshot.auth?.grok.state).toBe("unknown");
  expect(snapshot.accounts?.grok.accounts[0]?.authState).toBe("reauth_required");
  const catalog = createModelCatalog(undefined, {
    accounts,
    runCli: async (_cmd, _args, options) => ({
      stdout: options?.envOverrides?.GROK_HOME ? "- host" : "- pinned",
      stderr: "",
    }),
  });
  const binary = {
    source: "local_cli",
    generationKey: "same",
    envOverrides: {},
    release() {},
  } as const;
  const [host, pinned] = await Promise.all([
    catalog("grok", binary),
    catalog("grok", binary, false, "default"),
  ]);
  expect(host.grok?.models[0]?.id).toBe("host");
  expect(pinned.grok?.models[0]?.id).toBe("pinned");
  expect(catalog.getCachedCatalog().grok?.models[0]?.id).toBe("host");
});

it.each([
  ["claude", "CLAUDE_CONFIG_DIR"],
  ["codex", "CODEX_HOME"],
  ["grok", "GROK_HOME"],
] as const)(
  "%s の並行プロジェクトで認証と高速 fork を分離し、ホスト切替後も固定先を再開し、削除時はホストに従う",
  async (engine, key) => {
    const dataDir = join(dir, "data");
    mkdirSync(dataDir);
    const accounts = new EngineAccountService(dataDir);
    const add = async (label: string) => {
      await accounts.update({ kind: "create_account", engine, label }, env, () => {});
      return accounts.activeId(engine);
    };
    const work = await add("仕事");
    const host = await add("ホスト");
    const gate = join(dir, "gate");
    const calls = join(dir, "sessions");
    const home = join(dir, "base");
    mkdirSync(home);
    const path = (id: string) =>
      id === "default" ? home : join(dataDir, "engine-accounts", engine, id);
    writeFileSync(
      script,
      `
      const fs = require("node:fs");
      const profile = process.env[${JSON.stringify(key)}];
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {id,method,params}=JSON.parse(line);
        if(id == null)return;
        const reply=result=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
        if(method==="initialize")return reply({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{fork:{}}}});
        if(method==="session/new"||method==="session/load"){
          fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify([method,profile])+"\\n");
          return reply({sessionId:params.sessionId||String(process.pid)});
        }
        if(method==="session/prompt"){
          const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(timer);reply({stopReason:"end_turn"});}},10);
        } else reply({});
      });
    `,
    );
    // 削除時のログアウトも実機の CLI に接続しない。
    vi.spyOn(EngineBinaryResolver.prototype, "resolveForSession").mockResolvedValue({
      source: "unresolved",
      generationKey: "mock",
      envOverrides: {},
      release() {},
    });
    const server = await startAnyProjectsServer({
      port: 0,
      dataDir,
      scanThreadMarkersOnStartup: false,
      spawnStagger: stagger,
      evergreenAdapters: { env: { ...env, [key]: home, PATH: dir }, localDirs: [] },
      engineSpecs: { [engine]: { engine, command: process.execPath, args: [script] } },
    });
    // fork した Worker の完了通知からテスト対象外の Coordinator ターンを起動しない。
    server.inboxScheduler.setCanDispatchAutonomousTurn(() => false);
    const { commandQueue: q, mainDb: db, sessionManager: manager } = server;
    const ws = new WebSocket(server.wsUrl);
    const frames: ServerFrame[] = [];
    let usage: EngineUsageSnapshot | undefined;
    ws.on("message", (data) => {
      const f: ServerFrame = JSON.parse(data.toString());
      frames.push(f);
      if (f.t === "system" && f.event.type === "EngineUsageUpdated") usage = f.event.usage;
    });
    const pin = (projectId: string, id: string) =>
      q.enqueueClientCommand(randomUUID(), {
        type: "UpdateProjectSettings",
        projectId,
        engineAccountOverrides: { [engine]: id },
      });
    const prompt = (projectId: string, turnId: string, threadId = projectId) =>
      q.enqueueClientCommand(randomUUID(), {
        type: "SendPrompt",
        projectId,
        threadId,
        turnId,
        userMessageId: randomUUID(),
        text: "こんにちは",
      });
    const log = () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
    const request = async (kind: "select_account" | "delete_account", accountId: string) => {
      const requestId = randomUUID();
      ws.send(
        JSON.stringify({ t: "engineAuth.request", requestId, action: { kind, engine, accountId } }),
      );
      return vi.waitUntil(
        () => frames.find((f) => f.t === "engineAuth.result" && f.requestId === requestId),
        5000,
      );
    };
    const done = (...ids: string[]) =>
      vi.waitFor(() => {
        for (const id of ids) expect(q.getState().turns[id]?.status).toBe("completed");
        expect(manager.hasActiveTurnForEngine(engine)).toBe(false);
      }, 6000);
    try {
      await once(ws, "open");
      for (const projectId of ["a", "b"])
        await q.enqueueClientCommand(randomUUID(), {
          type: "CreateProject",
          projectId,
          primaryThreadId: projectId,
          name: projectId,
          defaultCoordinatorEngine: engine,
          defaultWorkerEngine: engine,
        });
      ws.send(JSON.stringify({ t: "subscribe", projectId: "a", liveThreads: [] }));
      await vi.waitUntil(() => frames.some((f) => f.t === "snapshot"), 5000);
      for (const [id, code] of [
        [randomUUID(), "NOT_FOUND"],
        ["bad", "INVALID_INPUT"],
        [work, "ok"],
      ] as const) {
        ws.send(
          JSON.stringify({
            t: "command",
            commandId: code,
            payload: {
              type: "UpdateProjectSettings",
              projectId: "a",
              engineAccountOverrides: { [engine]: id },
            },
          }),
        );
        const frame = await vi.waitUntil(
          () =>
            frames.find(
              (f) => (f.t === "command.error" || f.t === "command.ack") && f.commandId === code,
            ),
          3000,
        );
        expect(frame).toMatchObject(
          code === "ok" ? { t: "command.ack" } : { t: "command.error", code },
        );
      }
      await pin("b", "default");
      await Promise.all([prompt("a", "first"), prompt("b", "second")]);
      await vi.waitFor(() => expect(log()).toHaveLength(2), 6000);
      expect(log()).toEqual(
        expect.arrayContaining([
          ["session/new", path(work)],
          ["session/new", home],
        ]),
      );
      await pin("b", work);
      expect(await request("delete_account", work)).toMatchObject({ failure: "engine_busy" });
      writeFileSync(gate, "");
      await done("first", "second");
      expect(db.getLatestEngineSession("a")).toMatchObject({ accountId: work });
      expect(db.getLatestEngineSession("b")).toMatchObject({ accountId: "default" });
      await vi.waitFor(() => expect(manager.getActiveSessionGeneration("b")).toBeNull());
      await vi.waitFor(() =>
        expect(usage?.accounts?.[engine].accounts.find((a) => a.id === work)?.authState).toBe(
          "authenticated",
        ),
      );
      expect(usage?.auth?.[engine].state).not.toBe("authenticated");
      const original = db.getActiveEngineSession("a");
      expect(original).toMatchObject({ accountId: work });
      // ホストを既定に戻し、さらに別アカウントへ切り替えても、同じ固定先の世代を再開する。
      for (const accountId of ["default", host]) {
        expect(await request("select_account", accountId)).toMatchObject({ ok: true });
        expect(manager.getActiveSessionGeneration("a")).toBeNull();
        expect(db.getActiveEngineSession("a")?.id).toBe(original?.id);
        const turn = `resume-${accountId}`;
        const before = log().length;
        await prompt("a", turn);
        await done(turn);
        expect(log().slice(before)).toEqual([["session/load", path(work)]]);
        expect(db.getActiveEngineSession("a")?.id).toBe(original?.id);
      }
      await pin("a", "default");
      expect(manager.getActiveSessionGeneration("a")).toBeNull();
      await q.enqueue({
        source: "runtime",
        command: { type: "ForkThread", projectId: "a", sourceThreadId: "a", newThreadId: "fork" },
      });
      await prompt("a", "fork-turn", "fork");
      await done("fork-turn");
      expect(log().at(-1)).toEqual(["session/new", home]);
      await prompt("a", "default");
      await done("default");
      expect(log().at(-1)).toEqual(["session/new", home]);
      await pin("a", work);
      await prompt("a", "again");
      await done("again");
      expect(log().at(-1)).toEqual(["session/new", path(work)]);
      expect(manager.getActiveSessionGeneration("fork")).toBeNull();
      await pin("b", "default");
      await prompt("b", "other");
      await done("other");
      const other = manager.getActiveSessionGeneration("b");
      expect(other).not.toBeNull();
      expect(await request("delete_account", work)).toMatchObject({ ok: true });
      expect(db.getLatestEngineSession("a")?.status).toBe("superseded");
      expect(db.getLatestEngineSession("b")?.status).toBe("active");
      expect(manager.getActiveSessionGeneration("b")).toBe(other);
      expect(manager.getActiveSessionGeneration("a")).toBeNull();
      await prompt("a", "fallback");
      await done("fallback");
      expect(log().at(-1)).toEqual(["session/new", path(host)]);
      expect(q.getState().projects.a?.engineAccountOverrides?.[engine]).toBe(work);
      await pin("a", host);
      expect(await request("delete_account", host)).toMatchObject({ ok: true });
      expect(db.getLatestEngineSession("a")?.status).toBe("superseded");
      expect(db.getLatestEngineSession("b")?.status).toBe("active");
      await prompt("b", "resume-after-delete");
      await done("resume-after-delete");
      expect(log().at(-1)).toEqual(["session/load", home]);
    } finally {
      writeFileSync(gate, "");
      ws.close();
      await server.shutdown();
    }
  },
  30000,
);
