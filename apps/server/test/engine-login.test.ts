import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineSpawnStagger } from "@anyprojects/acp-adapters";
import {
  createEmptyEngineUsageSnapshot,
  type EngineAuthAction,
  type EngineId,
  type EngineLoginView,
  isEngineAuthAction,
  isEngineAuthorizationUrl,
  isEngineUserCode,
  isValidEngineInput,
  type ServerFrame,
} from "@anyprojects/contracts";
import { PROCESS_SCOPE_ENV, spawnWithShim } from "@anyprojects/mcp-bridge";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import * as runner from "../src/review-guide/runner.js";
import { EngineAccountService } from "../src/runtime/engine-accounts.js";
import { EngineAuthTracker, probeEngineAuth } from "../src/runtime/engine-auth.js";
import { EngineBinaryResolver } from "../src/runtime/engine-binary-resolver.js";
import { EngineLoginService } from "../src/runtime/engine-login.js";
import { SecretInputBroker } from "../src/runtime/secret-input-broker.js";
import { startAnyProjectsServer } from "../src/server.js";

const url =
  "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test&code_challenge=abc&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fexample.invalid&response_type=code&scope=test&state=private-marker";
const deviceCode = "test-K3x9";
const links = {
  codex: "https://auth.openai.com/codex/device",
  claude: "https://claude.ai/oauth/authorize?z-aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0_-ab",
  grok: "https://cursor.com/loginDeepControl?challenge=aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0_-ab&uuid=aaaaaaaa-2222-3333-4444-555555555555&mode=login&redirectTarget=cli&surface=grok-build&supportsSelectedTeamLogin=true",
};
const secret = "test-only-authorization-code";
const start = { kind: "start", engine: "antigravity" } as const;
const stagger = new EngineSpawnStagger({ minSpacingMs: 0, maxSpacingMs: 0 });
let dir: string;
let script: string;
let service: EngineLoginService | undefined;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ap-login-")));
  script = join(dir, "cli.cjs");
  writeFileSync(
    script,
    `
const fs=require("node:fs");
const args=process.argv.slice(2);
const {MODE,HOME}=process.env;
const gate=HOME+"/gate";
if (MODE==="remove") fs.writeFileSync(HOME+"/logout-log",JSON.stringify([args,process.env.CLAUDE_CONFIG_DIR,fs.existsSync(process.env.CLAUDE_CONFIG_DIR)]));
if (MODE==="account") fs.appendFileSync(HOME+"/account-log",process.env.GROK_HOME+"\\n");
fs.appendFileSync(HOME+"/args",JSON.stringify(args)+"\\n");
const input=require("node:readline").createInterface({input:process.stdin});
if (MODE==="managed"||MODE==="unsupported"||MODE==="rpc-error") {
  input.on("line",line=>{
    const {id,method}=JSON.parse(line);
    fs.appendFileSync(HOME+"/methods",method+"\\n");
    const response=method==="initialize"
      ?{result:{protocolVersion:1,agentCapabilities:MODE==="unsupported"?{}:{auth:{logout:{}}}}}
      :method==="logout"&&MODE==="managed"?{result:{}}:{error:{code:-32601,message:"unsupported"}};
    console.log(JSON.stringify({jsonrpc:"2.0",id,...response}));
  });
} else if (args.includes("logout")) {
  if(MODE==="hang") { process.on("SIGTERM",()=>{}); setInterval(()=>{},500); }
  else if(MODE==="pause") {
    fs.writeFileSync(HOME+"/paused","1");
    setInterval(()=>{ if(fs.existsSync(HOME+"/release")) { fs.unlinkSync(gate); process.exit(0); } },10);
  } else process.exit(0);
} else if(args.join(" ")==="login status"){
  console.error("Not logged in");
  process.exit(1);
} else if(args.includes("login")){
  const codex=!!process.env.CODEX_HOME;
  if(codex) {
    if(process.env.CODEX_HOME!==__dirname) process.exit(2);
    fs.rmSync(__dirname+"/auth.json",{force:true});
  }
  if(MODE==="early") process.exit(0);
  const url=process.env.URL;
  const stream=MODE==="split"?process.stdout:process.stderr;
  stream.write("\\x1b[36m"+url.slice(0,12));
  setTimeout(()=>{
    stream.write(url.slice(12)+"\\x1b[0m\\r\\n");
    if(!codex) return;
    if(MODE==="double-url") process.stderr.write(url+"\\n");
    process.stderr.write("2. Enter this one-ti");
    setTimeout(()=>{
      process.stderr.write("me code (expires soon)\\n\\n");
      if(MODE==="missing") return;
      process.stderr.write("   \\x1b[1mtest-");
      setTimeout(()=>process.stderr.write((MODE==="invalid"?"%":"K3x9")+"\\x1b[0m\\n"+(MODE==="duplicate"?"OTHER-1234\\n":"")),10);
    },10);
  },10);
  process.stdin.on("end",()=>process.exit(2));
  if (args[0]==="auth") input.on("line",line=>process.exit(line===${JSON.stringify(secret)}?0:1));
  setInterval(()=>{if(fs.existsSync(HOME+"/release")) process.exit(MODE==="fail"?1:0)},10);
} else if(args.includes("--login")){
  process.on("SIGTERM",()=>{});
  if (MODE==="overflow") process.stdout.write("x".repeat(65537));
  else if (MODE!=="hang") {
    const url=process.env.URL;
    process.stdout.write("\\x1b[36m"+url.slice(0,15));
    setTimeout(()=>process.stdout.write(url.slice(15)+"\\x1b[0m"+(MODE==="space"?" Enter code: ":"\\n")),10);
  }
  input.on("line",line=>{
    if(MODE==="wait") return;
    console.error(line);
    if(MODE==="error" || line!==${JSON.stringify(secret)}) process.exit(1);
    fs.writeFileSync(gate,"ok");
    process.exit(0);
  });
} else {
  input.on("line",line=>{
    if(MODE==="hang") return;
    const {method,id}=JSON.parse(line);
    const response=method==="initialize"?{result:{protocolVersion:1,agentCapabilities:{}}}:
      fs.existsSync(gate)?{result:{sessionId:"active"}}:{error:{code:-32000,message:"Authentication required"}};
    console.log(JSON.stringify({jsonrpc:"2.0",id,...response}));
  });
}
`,
  );
});
afterEach(async () => {
  await service?.shutdown();
  service = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("受付枠の全属性、期限、同時送信、処理中の終了、消費失敗とゼロ化", async () => {
  const broker = new SecretInputBroker();
  const binding = {
    sessionId: "s",
    hostId: "h",
    engine: "antigravity",
    purpose: "engine_login",
    owner: "a",
    expiresAt: Date.now() + 10000,
  } as const;
  const buffers: Buffer[] = [];
  let finish = () => {};
  const consume = vi.fn(
    (bytes: Buffer) =>
      new Promise<void>((resolve) => {
        buffers.push(bytes);
        finish = resolve;
      }),
  );
  broker.open(binding, consume);
  for (const key of Object.keys(binding))
    expect(await broker.submit({ ...binding, [key]: "wrong" }, secret)).toBe("input_unavailable");
  const first = broker.submit(binding, ` ${secret} `);
  expect(await broker.submit(binding, secret)).toBe("input_unavailable");
  broker.closeAll();
  expect(buffers[0]?.toString()).toBe(secret);
  finish();
  expect(await first).toBeUndefined();
  expect(consume).toHaveBeenCalledOnce();
  broker.open(binding, async (bytes) => {
    buffers.push(bytes);
    throw new Error(secret);
  });
  expect(await broker.submit(binding, secret)).toBe("input_unavailable");
  expect(await broker.submit(binding, secret)).toBe("input_unavailable");
  for (const buffer of buffers) expect(buffer.equals(Buffer.alloc(buffer.length))).toBe(true);
  const expired = { ...binding, expiresAt: Date.now() };
  broker.open(expired, consume);
  expect(await broker.submit(expired, secret)).toBe("input_unavailable");
});

it("URL と入力の境界を厳密に検証する", () => {
  expect(isEngineAuthorizationUrl("antigravity", url)).toBe(true);
  for (const bad of [
    `${url}#`,
    `${url}&state=b`,
    `${url}&new=1`,
    url.replace("com/", "com:443/"),
    url.replace("accounts", "a@accounts"),
    url.replace("auth?", "auth/../auth?"),
    url.replace("abc", ""),
    url.replace("S256", "plain"),
    url + "x".repeat(4100),
  ])
    expect(isEngineAuthorizationUrl("antigravity", bad)).toBe(false);
  expect(isValidEngineInput("~".repeat(8192))).toBe(true);
  for (const bad of ["", "  ", "x y", "x\ny", "x\0", "x\x7f", "あ", "a".repeat(8193)])
    expect(isValidEngineInput(bad)).toBe(false);
});

it("世代の古いプローブはログアウト後の再確認を上書きしない", async () => {
  let resolveOld = () => {};
  const tracker = new EngineAuthTracker(
    {},
    vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = () => resolve("session_new");
          }),
      )
      .mockResolvedValue(undefined),
    () => {},
  );
  tracker.record("grok", "turn_completed");
  const old = tracker.recheck("grok");
  await tracker.recheck("grok", true);
  resolveOld();
  await old;
  expect(tracker.snapshot(createEmptyEngineUsageSnapshot()).auth?.grok).toMatchObject({
    reason: "logged_out",
    state: "login_required",
    checking: false,
  });
});

function fixture(mode = "", link = url, deadlines: Record<string, number> = {}) {
  const env: NodeJS.ProcessEnv = { HOME: dir, USERPROFILE: dir, MODE: mode, URL: link };
  const resolver = new EngineBinaryResolver(dir, { env, localDirs: [] });
  const release = vi.fn();
  const resolve = vi.spyOn(resolver, "resolveForSession").mockResolvedValue({
    source: "local_cli",
    commandOverride: process.execPath,
    commandArgs: [script],
    generationKey: "test",
    envOverrides: {},
    release,
  });
  const rows = new Set<number>();
  const pids: number[] = [];
  const views: EngineLoginView[] = [];
  const busy = vi.fn<(engine: EngineId) => boolean>(() => false);
  const releaseChange = vi.fn();
  const beginChange = vi.fn<() => (() => void) | undefined>(() => releaseChange);
  const recycle = vi.fn<(engine: EngineId) => Promise<void>>(async () => {});
  const recheck = vi.fn<EngineAuthTracker["recheck"]>().mockResolvedValue(undefined);
  let profile = ["managed", "unsupported", "rpc-error"].includes(mode)
    ? join(dir, "managed profile")
    : undefined;
  const login = new EngineLoginService({
    accounts: new EngineAccountService(dir),
    antigravityMcp: {
      captureAuthTarget: () => ({ geminiDir: profile, release: vi.fn() }),
      probeDirectory: async () => profile,
    },
    resolver,
    cwd: dir,
    stagger,
    hostId: "h",
    hostName: "test",
    processScope: "test-scope",
    deadlines,
    db: {
      recordProcess: ({ pid }) => {
        rows.add(pid);
        pids.push(pid);
      },
      deleteProcess: (pid) => {
        rows.delete(pid);
      },
    },
    busy,
    beginChange,
    recycle,
    tracker: { recheck },
    notify: (_, view) => {
      views.push(view);
    },
    running: () => true,
  });
  service = login;
  const request = (action: EngineAuthAction) => login.request("local", "local", action);
  const wait = async (state: EngineLoginView["state"]) => {
    await vi.waitFor(() => expect(views.at(-1)?.state).toBe(state), 5000);
    return views.at(-1);
  };
  function clean() {
    expect(rows.size).toBe(0);
    expect(release).toHaveBeenCalledOnce();
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  }
  return {
    login,
    unlink: () => {
      profile = undefined;
    },
    env,
    request,
    wait,
    clean,
    resolve,
    busy,
    beginChange,
    releaseChange,
    recycle,
    recheck,
    views,
  };
}

it.each([
  url.replace("google.com", "google.com.attacker.test"),
  "javascript:alert(1)",
  `${url}&unknown=1`,
  `${url} ${url}`,
  "overflow",
])("不正な CLI 出力を拒否する %#", async (link) => {
  const f = fixture(link === "overflow" ? link : "", link);
  await f.request(start);
  expect((await f.wait("failed"))?.failure).toBe("unexpected_output");
  f.clean();
});

it("Antigravity は改行のない入力案内でも空白で URL を確定する", async () => {
  const f = fixture("space");
  await f.request(start);
  const view = await f.wait("awaiting_input");
  expect(view?.authorizationUrl).toBe(url);
  await f.request({ kind: "cancel", sessionId: view?.sessionId ?? "" });
  expect(f.recheck).toHaveBeenCalledWith("antigravity", false);
  f.clean();
});

it.each([
  "cancel",
  "drain",
  "shutdown",
  "starting",
  "awaiting_input",
  "submitting",
  "revoke",
  "shutdown-submit",
  "drain-submit",
  "error",
  "success",
  "rpc",
  "unknown",
])("ログイン終了時に回収する %s", async (mode) => {
  const f = fixture(mode === "starting" ? "hang" : mode.includes("submit") ? "wait" : mode, url, {
    starting: mode === "starting" ? 400 : 5000,
    awaiting_input: mode === "awaiting_input" ? 400 : 5000,
    submitting: 500,
    shutdown: 100,
  });
  const pending = f.request(start);
  expect(await f.request(start)).toMatchObject({ failure: "in_progress" });
  const sessionId = (await pending).session?.sessionId ?? "";
  if (mode !== "starting") {
    expect((await f.wait("awaiting_input"))?.authorizationUrl).toBe(url);
    if (mode === "cancel") await f.request({ kind: "cancel", sessionId });
    else if (mode === "revoke") f.login.revoke("local");
    else if (mode === "drain") f.login.drain();
    else if (mode === "shutdown") await f.login.shutdown();
    else if (mode !== "awaiting_input") {
      if (mode === "rpc") f.recheck.mockResolvedValue("rpc_auth_required");
      if (mode === "success") f.recheck.mockResolvedValue("session_new");
      await f.request({ kind: "submit", sessionId, input: secret });
      if (mode === "shutdown-submit") await f.login.shutdown();
      if (mode === "drain-submit") f.login.drain();
    }
  }
  if (["success", "unknown"].includes(mode)) {
    expect((await f.wait("succeeded"))?.verified).toBe(mode === "success");
    expect(f.recycle).toHaveBeenCalledOnce();
  } else if (mode === "error" || mode === "rpc")
    expect((await f.wait("failed"))?.failure).toBe(
      mode === "rpc" ? "not_authenticated" : "process_exited",
    );
  else
    await f.wait(
      ["starting", "awaiting_input", "submitting", "drain-submit"].includes(mode)
        ? "timed_out"
        : "cancelled",
    );
  expect(JSON.stringify(f.views)).not.toContain(secret);
  expect(f.views.at(-1)?.authorizationUrl).toBeUndefined();
  f.clean();
});

it.each(["cancel", "revoke", "timeout", "rpc"] as const)(
  "ログイン確定後の再確認中に %s が重なっても取消済みと通知しない",
  async (mode) => {
    const f = fixture("", url, { submitting: mode === "timeout" ? 1500 : 5000 });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    f.recheck.mockImplementation(async () => {
      await gate;
      return mode === "rpc" ? "rpc_auth_required" : "session_new";
    });
    await f.request(start);
    const sessionId = (await f.wait("awaiting_input"))?.sessionId ?? "";
    expect(f.beginChange).not.toHaveBeenCalled();
    await f.request({ kind: "submit", sessionId, input: secret });
    await vi.waitFor(() => expect(f.recheck).toHaveBeenCalledOnce(), 4000);
    expect(f.views.at(-1)).toMatchObject({ state: "submitting", committed: true });
    expect(f.beginChange).toHaveBeenCalledOnce();
    expect(f.releaseChange).not.toHaveBeenCalled();
    if (mode === "revoke") f.login.revoke("local");
    const cancel =
      mode === "cancel" || mode === "rpc" ? f.request({ kind: "cancel", sessionId }) : undefined;
    if (mode !== "timeout") resume();
    const result = await f.wait(mode === "rpc" ? "failed" : "succeeded");
    resume();
    if (cancel) expect((await cancel).session).toEqual(result);
    if (mode === "rpc") expect(result?.failure).toBe("not_authenticated");
    else expect(result?.verified).toBe(mode !== "timeout");
    expect(f.views.some((v) => v.state === "cancelled" || v.state === "timed_out")).toBe(false);
    expect(f.releaseChange).toHaveBeenCalledOnce();
    f.clean();
  },
);

it.skipIf(process.platform === "win32").each(["antigravity", "codex"] as const)(
  "%s の認証変更と再確認が完了するまで別スレッドの ACP 起動を待たせる",
  async (engine) => {
    const codex = engine === "codex";
    const cli = join(dir, "agy");
    writeFileSync(
      cli,
      `#!/bin/sh
exec "${process.execPath}" "${script}" "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(join(dir, "gate"), "old");
    const server = await startAnyProjectsServer({
      port: 0,
      dataDir: join(dir, "data"),
      scanThreadMarkersOnStartup: false,
      evergreenAdapters: {
        env: {
          HOME: dir,
          MODE: "pause",
          ...(codex ? { CODEX_PATH: cli, CODEX_HOME: dir, URL: links.codex } : {}),
        },
        localDirs: [dir],
      },
      spawnStagger: stagger,
    });
    const ws = new WebSocket(server.wsUrl);
    const frames: ServerFrame[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const recheck = vi
      .spyOn(EngineAuthTracker.prototype, "recheck")
      .mockImplementation(async () => {
        await gate;
        return "rpc_auth_required";
      });
    try {
      await once(ws, "open");
      ws.send(JSON.stringify({ t: "subscribe", projectId: "", liveThreads: [] }));
      await vi.waitUntil(() => frames.some((f) => f.t === "snapshot"), 4000);
      ws.send(
        JSON.stringify({
          t: "engineAuth.request",
          requestId: "change",
          action: { kind: codex ? "start" : "logout", engine },
        }),
      );
      await vi.waitUntil(
        () =>
          codex
            ? frames.some(
                (f) => f.t === "engineAuth.session" && f.session.state === "awaiting_browser",
              )
            : existsSync(join(dir, "paused")),
        5000,
      );
      // 解放後は解決までを観測し、実アダプターを起動しない。
      const resolve = vi
        .spyOn(EngineBinaryResolver.prototype, "resolveForSession")
        .mockRejectedValue(new Error("fixture"));
      const turn = () => server.commandQueue.getState().turns.first?.status;
      await server.commandQueue.enqueueClientCommand("start", {
        type: "StartChat",
        threadId: "chat",
        turnId: "first",
        engine,
        userMessageId: "m1",
        text: "hello",
      });
      await vi.waitUntil(() => server.sessionManager.hasActiveTurnForEngine(engine), 3000);
      expect(turn()).toBe("requested");
      expect(resolve).not.toHaveBeenCalled();
      const other = server.sessionManager.tryBeginAuthChange("grok");
      expect(other).toBeDefined();
      other?.();
      writeFileSync(join(dir, "release"), "go");
      await vi.waitFor(
        () => expect(recheck).toHaveBeenCalledWith(engine, !codex, expect.any(AbortSignal)),
        5000,
      );
      expect(turn()).toBe("requested");
      expect(resolve).not.toHaveBeenCalled();
      resume();
      await vi.waitUntil(
        () =>
          frames.some((f) =>
            codex
              ? f.t === "engineAuth.session" && f.session.state === "failed" && f.session.committed
              : f.t === "engineAuth.result" && f.requestId === "change" && f.ok,
          ),
        5000,
      );
      await vi.waitFor(() => expect(turn()).toBe("failed"), 5000);
      expect(resolve).toHaveBeenCalledWith(engine, expect.anything());
    } finally {
      resume();
      ws.close();
      await server.shutdown();
    }
  },
  20000,
);

it.each(["antigravity", "claude", "codex", "grok"] as EngineId[])(
  "ログアウト引数と再確認 %s",
  async (engine) => {
    const f = fixture();
    await f.request({ kind: "logout", engine });
    expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))).toEqual(
      engine === "claude" ? ["auth", "logout"] : ["logout"],
    );
    expect(f.recycle).toHaveBeenCalledWith(engine);
    expect(f.recheck).toHaveBeenCalledWith(engine, true, expect.any(AbortSignal));
    f.clean();
  },
);
it("使用中、存在しない CODEX_HOME、ログアウト期限切れ", async () => {
  const f = fixture("hang", url, { logout: 300 });
  f.busy.mockReturnValue(true);
  expect(await f.request(start)).toMatchObject({ failure: "engine_busy" });
  expect(await f.request({ kind: "logout", engine: "claude" })).toMatchObject({
    failure: "engine_busy",
  });
  f.busy.mockReturnValue(false);
  f.env.CODEX_HOME = join(dir, "never-create");
  expect(await f.request({ kind: "logout", engine: "codex" })).toMatchObject({
    failure: "profile_dir_missing",
  });
  expect(existsSync(f.env.CODEX_HOME)).toBe(false);
  expect(f.resolve).not.toHaveBeenCalled();
  expect(await f.request({ kind: "logout", engine: "claude" })).toMatchObject({
    failure: "logout_failed",
  });
  f.clean();
});

it.skipIf(process.platform === "win32")(
  "同一 Full 端末だけが再開でき、失効で取消し、秘密を永続化・配信しない",
  async () => {
    const dataDir = join(dir, "data");
    const logs = [
      vi.spyOn(console, "error"),
      vi.spyOn(console, "log"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "debug"),
    ];
    writeFileSync(
      join(dir, "agy"),
      `#!/bin/sh
exec "${process.execPath}" "${script}" "$@"
`,
      { mode: 0o755 },
    );
    const fakeCodex = join(dir, "fake-codex");
    writeFileSync(
      fakeCodex,
      `#!/bin/sh\nexport URL="${links.codex}"\nexec "${process.execPath}" "${script}" "$@"\n`,
      { mode: 0o755 },
    );
    const server = await startAnyProjectsServer({
      port: 0,
      dataDir,
      scanThreadMarkersOnStartup: false,
      evergreenAdapters: {
        env: { HOME: dir, URL: url, CODEX_PATH: fakeCodex, CODEX_HOME: dir },
        localDirs: [dir],
      },
      spawnStagger: stagger,
    });
    const device = (scope: "full" | "supervisor") =>
      server.devicePairing.issueToken({ deviceName: "test", scope }).device;
    const all: ServerFrame[][] = [];
    const connect = (
      paired: ReturnType<typeof device> | null,
      transport: "local" | "direct_remote" | "e2ee" = "e2ee",
    ) => {
      const frames: ServerFrame[] = [];
      all.push(frames);
      const ws = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        close() {},
        terminate() {},
        ping() {},
        send(raw: string) {
          frames.push(JSON.parse(raw));
        },
      });
      const detach = server.wsGateway.attachExternalAuthenticatedClient(
        ws as unknown as WebSocket,
        paired
          ? {
              mode: "remote",
              scope: paired.scope,
              deviceId: paired.id,
              deviceName: paired.deviceName,
            }
          : { mode: "local", scope: "local" },
        { deliveryTransport: transport },
      );
      const send = (frame: unknown) => ws.emit("message", Buffer.from(JSON.stringify(frame)));
      send({ t: "subscribe", projectId: "", liveThreads: [] });
      let seq = 0;
      const request = async (action: EngineAuthAction) => {
        const requestId = String(++seq);
        send({ t: "engineAuth.request", requestId, action });
        return vi.waitUntil(
          () =>
            frames.find(
              (f): f is Extract<ServerFrame, { t: "engineAuth.result" }> =>
                f.t === "engineAuth.result" && f.requestId === requestId,
            ),
          4000,
        );
      };
      return { frames, request, detach };
    };
    try {
      const resolver = new EngineBinaryResolver(dir, {
        env: { HOME: dir, URL: url },
        localDirs: [dir],
      });
      expect(await probeEngineAuth("antigravity", { resolver, cwd: dataDir, stagger })).toBe(
        "rpc_auth_required",
      );
      const a = device("full");
      const owner = connect(a);
      const direct = connect(a, "direct_remote");
      const other = connect(device("full"));
      const local = connect(null, "local");
      const supervisor = connect(device("supervisor"));
      for (const blocked of [direct, supervisor]) {
        expect((await blocked.request(start)).failure).toBe("forbidden");
        for (const action of [
          { kind: "create_account", engine: "codex", label: "Work" },
          { kind: "select_account", engine: "codex", accountId: "default" },
          { kind: "rename_account", engine: "codex", accountId: "work", label: "New" },
          { kind: "delete_account", engine: "codex", accountId: "work" },
        ] as const)
          expect((await blocked.request(action)).failure).toBe("forbidden");
        expect((await blocked.request({ kind: "logout", engine: "codex" })).failure).toBe(
          "forbidden",
        );
      }
      const sessionId = (await owner.request(start)).session?.sessionId ?? "";
      await vi.waitFor(() => expect(JSON.stringify(owner.frames)).toContain(url), 5000);
      expect(server.mainDb.listProcesses()).toHaveLength(1);
      owner.detach();
      for (const observer of [other, local]) {
        expect((await observer.request({ kind: "resume" })).session).toBeNull();
        expect((await observer.request({ kind: "submit", sessionId, input: secret })).failure).toBe(
          "input_unavailable",
        );
      }
      const resumed = connect(a);
      expect((await resumed.request({ kind: "resume" })).session?.authorizationUrl).toBe(url);
      expect((await resumed.request({ kind: "submit", sessionId, input: secret })).ok).toBe(true);
      await vi.waitFor(
        () =>
          expect(
            resumed.frames.some((f) => f.t === "engineAuth.session" && f.session.verified),
          ).toBe(true),
        5000,
      );
      expect(
        resumed.frames.some(
          (f) =>
            f.t === "system" &&
            f.event.type === "EngineUsageUpdated" &&
            f.event.usage.auth?.antigravity.state === "authenticated",
        ),
      ).toBe(true);
      const again = (await resumed.request(start)).session?.sessionId;
      await vi.waitFor(
        () =>
          expect(
            resumed.frames.some(
              (f) =>
                f.t === "engineAuth.session" &&
                f.session.sessionId === again &&
                f.session.state === "awaiting_input",
            ),
          ).toBe(true),
        5000,
      );
      await resumed.request({ kind: "submit", sessionId: again ?? "", input: `${secret}-invalid` });
      await vi.waitFor(
        () =>
          expect(
            resumed.frames.some(
              (f) =>
                f.t === "engineAuth.session" &&
                f.session.sessionId === again &&
                f.session.failure === "process_exited",
            ),
          ).toBe(true),
        5000,
      );
      const deviceSession = (await resumed.request({ kind: "start", engine: "codex" })).session;
      await vi.waitUntil(
        () =>
          resumed.frames.some(
            (f) => f.t === "engineAuth.session" && f.session.userCode === deviceCode,
          ),
        5000,
      );
      expect((await other.request({ kind: "resume" })).session).toBeNull();
      expect((await resumed.request({ kind: "resume" })).session).toMatchObject({
        sessionId: deviceSession?.sessionId,
        authorizationUrl: links.codex,
        userCode: deviceCode,
      });
      await vi.waitFor(() => expect(server.mainDb.listProcesses()).toHaveLength(1), 5000);
      server.devicePairing.revokeDevice(a.id);
      server.wsGateway.disconnectDevice(a.id);
      await vi.waitFor(() => expect(server.mainDb.listProcesses()).toHaveLength(0), 5000);
      const revoked = connect(a);
      const count = revoked.frames.length;
      await vi.waitFor(() =>
        expect(
          server.wsGateway
            .listClientAuthContexts()
            .some((c) => c.mode === "remote" && c.deviceId === a.id),
        ).toBe(false),
      );
      expect(revoked.frames).toHaveLength(count);
      const markers = ["private-marker", links.codex, deviceCode];
      for (const observer of [other, local, supervisor, direct, revoked])
        for (const marker of markers) expect(JSON.stringify(observer.frames)).not.toContain(marker);
      expect(JSON.stringify(all)).not.toContain(secret);
      const files = readdirSync(dataDir).filter((file) => /^(main|journal)\.db(-wal)?$/.test(file));
      expect(files).toEqual(
        expect.arrayContaining(["main.db", "journal.db", "main.db-wal", "journal.db-wal"]),
      );
      for (const file of files) {
        const data = readFileSync(join(dataDir, file));
        for (const value of [secret, ...markers]) expect(data.includes(value)).toBe(false);
      }
      for (const log of logs)
        for (const value of [secret, ...markers])
          expect(JSON.stringify(log.mock.calls)).not.toContain(value);
    } finally {
      await server.shutdown();
    }
  },
);

it("クラッシュ後に記録されたログイン用 shim と processes 行を回収する", async () => {
  const dataDir = join(dir, "recover");
  const options = { dataDir, port: 0, scanThreadMarkersOnStartup: false };
  const first = await startAnyProjectsServer(options);
  const threadId = "engine-login:test-recovery";
  const scope = createHash("sha256").update(realpathSync(dataDir)).digest("hex");
  const proc = spawnWithShim({
    threadId,
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
    cwd: dir,
    env: { [PROCESS_SCOPE_ENV]: scope },
  });
  try {
    first.mainDb.recordProcess({
      pid: proc.pid,
      pgid: proc.pgid,
      startTime: proc.startTime,
      threadId,
      engine: "antigravity",
      recordedAt: Date.now(),
    });
    await first.simulateCrashForTest();
    const next = await startAnyProjectsServer(options);
    try {
      expect(next.recoveryReport.reapedPids).toContain(proc.pid);
      await proc.exited;
      expect(next.mainDb.listProcesses()).toEqual([]);
      expect(() => process.kill(proc.pid, 0)).toThrow();
    } finally {
      await next.shutdown();
    }
  } finally {
    await proc.stop();
  }
});

it("ログアウト直後も認証済みなら失敗を返す", async () => {
  const f = fixture();
  f.recheck.mockResolvedValue("status_authenticated");
  expect(await f.request({ kind: "logout", engine: "grok" })).toEqual({
    ok: false,
    failure: "logout_failed",
  });
  f.clean();
});

it.each(["grok", "antigravity"] as const)(
  "操作終了時に再確認のプロセスも停止する %s",
  async (engine) => {
    const resolver = new EngineBinaryResolver(dir, {
      env: { HOME: dir, MODE: "hang" },
      localDirs: [],
    });
    const release = vi.fn();
    vi.spyOn(resolver, "resolveForSession").mockResolvedValue({
      source: "local_cli",
      commandOverride: process.execPath,
      commandArgs: [script],
      generationKey: "test",
      envOverrides: {},
      release,
    });
    const abort = new AbortController();
    const result = probeEngineAuth(engine, { resolver, cwd: dir, stagger }, abort.signal);
    await vi.waitFor(() => expect(existsSync(join(dir, "args"))).toBe(true), 5000);
    abort.abort();
    expect(await result).toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
  },
);

it("ログイン対象、エンジン別 URL とデバイスコードの生文字列を検証する", () => {
  for (const engine of ["claude", "grok", "codex"] as const) {
    expect(isEngineAuthAction({ kind: "start", engine })).toBe(true);
    const value = links[engine];
    expect(isEngineAuthorizationUrl(engine, value)).toBe(true);
    for (const bad of [
      null,
      url,
      `${value}\n`,
      ` ${value}`,
      `${value}#`,
      `${value}&mode=login`,
      value.replace(".com/", ".com:443/").replace(".ai/", ".ai:443/"),
      value.replace("https://", "https://me@"),
      value.slice(0, -1),
      `${value}/..`,
    ])
      expect(isEngineAuthorizationUrl(engine, bad)).toBe(false);
  }
  for (const engine of ["constructor", "toString", "__proto__", "unknown", ["claude"]])
    expect(isEngineAuthAction({ kind: "start", engine })).toBe(false);
  expect(isEngineAuthorizationUrl("claude", links.claude.replace("z-", "x-"))).toBe(false);
  for (const bad of [
    links.grok.replace("aaaa", "AAAA"),
    links.grok.replace("mode=login", "mode=other"),
    links.grok.replace("challenge=", "challenge=x"),
  ])
    expect(isEngineAuthorizationUrl("grok", bad)).toBe(false);
  for (const code of ["a0-Z", "0000", "A".repeat(64)]) expect(isEngineUserCode(code)).toBe(true);
  for (const bad of [
    null,
    1234,
    "abc",
    "-abc",
    "xyz-",
    "abcd\n",
    "xy.z",
    "a_b3",
    "Ａbbb",
    "a".repeat(65),
  ])
    expect(isEngineUserCode(bad)).toBe(false);
});

function deviceFixture(engine: keyof typeof links, mode: string) {
  const f = fixture(
    mode,
    links[engine],
    mode === "timeout"
      ? { awaiting_browser: 300, awaiting_input: 300 }
      : mode === "missing"
        ? { starting: 800 }
        : {},
  );
  if (engine === "codex") {
    f.env.CODEX_HOME = dir;
    writeFileSync(join(dir, "auth.json"), "initial");
  }
  return f;
}

for (const engine of ["codex", "grok", "claude"] as const) {
  it.each([
    "split",
    "fail",
    "cancel",
    "timeout",
    "revoke",
    "drain",
    "shutdown",
    "logged-out",
    "early",
  ])(`${engine} ログイン %s`, async (mode) => {
    const f = deviceFixture(engine, mode);
    const open = vi.spyOn(SecretInputBroker.prototype, "open");
    const codex = engine === "codex";
    const tracker = new EngineAuthTracker(
      f.env,
      async () => undefined,
      () => {},
    );
    tracker.record(engine, "turn_completed");
    f.recheck.mockImplementation(tracker.recheck.bind(tracker));
    const sessionId = (await f.request({ kind: "start", engine })).session?.sessionId ?? "";
    const committed = mode === "split" || mode === "logged-out";
    if (mode !== "early") {
      const view = await f.wait(engine === "claude" ? "awaiting_input" : "awaiting_browser");
      expect(view?.authorizationUrl).toBe(links[engine]);
      expect(view?.userCode).toBe(codex ? deviceCode : undefined);
      if (mode !== "timeout") expect((view?.expiresAt ?? 0) - Date.now()).toBeGreaterThan(590000);
      expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))).toEqual(
        engine === "claude" ? ["auth", "login"] : ["login", "--device-auth"],
      );
      expect(f.beginChange).toHaveBeenCalledTimes(codex ? 1 : 0);
      expect(f.releaseChange).not.toHaveBeenCalled();
      expect(f.recycle).toHaveBeenCalledTimes(codex ? 1 : 0);
      expect(open).toHaveBeenCalledTimes(engine === "claude" ? 1 : 0);
      if (codex) expect(existsSync(join(dir, "auth.json"))).toBe(false);
      if (engine !== "claude")
        expect(await f.request({ kind: "submit", sessionId, input: secret })).toEqual({
          ok: false,
          failure: "input_unavailable",
        });
      if (committed || mode === "fail") {
        if (committed)
          f.recheck.mockResolvedValue(
            mode === "split" ? "status_authenticated" : "status_logged_out",
          );
        if (!codex) f.beginChange.mockReturnValue(undefined);
        writeFileSync(join(dir, "release"), "go");
      } else if (mode === "cancel") await f.request({ kind: "cancel", sessionId });
      else if (mode === "revoke") f.login.revoke("local");
      else if (mode === "drain") f.login.drain();
      else if (mode === "shutdown") await f.login.shutdown();
    }
    const failed = mode === "fail" || mode === "early" || mode === "logged-out";
    const result = await f.wait(
      failed
        ? "failed"
        : mode === "split"
          ? "succeeded"
          : mode === "timeout"
            ? "timed_out"
            : "cancelled",
    );
    if (failed)
      expect(result?.failure).toBe(mode === "logged-out" ? "not_authenticated" : "process_exited");
    if (mode === "split") expect(result?.verified).toBe(true);
    if (committed) {
      expect(f.views.at(-2)).toMatchObject({ committed: true, state: "submitting" });
      expect(f.beginChange).toHaveBeenCalledOnce();
      expect(f.recheck).toHaveBeenCalledWith(engine, false, expect.any(AbortSignal));
    } else if (mode === "shutdown") expect(f.recheck).not.toHaveBeenCalled();
    else {
      expect(f.recheck).toHaveBeenCalledWith(engine, codex);
      expect(tracker.snapshot(createEmptyEngineUsageSnapshot()).auth?.[engine].state).toBe(
        codex ? "login_required" : "authenticated",
      );
    }
    expect(f.recycle).toHaveBeenCalledTimes(codex ? 2 : committed ? 1 : 0);
    expect(f.releaseChange).toHaveBeenCalledTimes(codex ? 1 : 0);
    if (codex)
      expect(f.recycle.mock.invocationCallOrder[1]).toBeLessThan(
        f.releaseChange.mock.invocationCallOrder[0] ?? 0,
      );
    for (const view of f.views.filter((v) => !v.state.startsWith("awaiting_"))) {
      expect(view).not.toHaveProperty("authorizationUrl");
      expect(view).not.toHaveProperty("userCode");
    }
    f.clean();
  });
}

it.each(["invalid", "duplicate", "double-url", "missing"])(
  "Codex の不完全な案内を公開しない %s",
  async (mode) => {
    const f = deviceFixture("codex", mode);
    await f.request({ kind: "start", engine: "codex" });
    if (mode === "missing") await f.wait("timed_out");
    else expect((await f.wait("failed"))?.failure).toBe("unexpected_output");
    expect(f.views).toHaveLength(1);
    expect(f.recheck).toHaveBeenCalledWith("codex", true);
    f.clean();
  },
);

it("Claude は対象エンジンの使用中に入力を消費せず、空いてから一度送信できる", async () => {
  const f = deviceFixture("claude", "paste");
  await f.request({ kind: "start", engine: "claude" });
  const sessionId = (await f.wait("awaiting_input"))?.sessionId ?? "";
  const submit = { kind: "submit", sessionId, input: secret } as const;
  f.busy.mockImplementation((id) => id === "claude");
  expect((await f.request(submit)).failure).toBe("engine_busy");
  f.busy.mockImplementation((id) => id === "antigravity");
  f.recheck.mockResolvedValue("status_authenticated");
  expect((await f.request(submit)).ok).toBe(true);
  expect((await f.wait("succeeded"))?.verified).toBe(true);
  expect(f.beginChange).toHaveBeenCalledOnce();
  expect(f.releaseChange).toHaveBeenCalledOnce();
  f.clean();
});

it.each(["missing", "non-directory", "removed", "busy", "reserved", "resolver"])(
  "Codex 起動前の失敗は認証を変更しない %s",
  async (mode) => {
    const f = deviceFixture("codex", mode);
    const missing = join(dir, "never-create");
    if (mode === "missing") f.env.CODEX_HOME = missing;
    if (mode === "non-directory") f.env.CODEX_HOME = join(script, "child");
    if (mode === "removed")
      f.recycle.mockImplementation(async () => {
        f.env.CODEX_HOME = missing;
      });
    if (mode === "busy") f.busy.mockReturnValueOnce(false).mockReturnValue(true);
    if (mode === "reserved") f.beginChange.mockReturnValue(undefined);
    if (mode === "resolver") f.resolve.mockRejectedValue(new Error());
    await f.request({ kind: "start", engine: "codex" });
    expect((await f.wait("failed"))?.failure).toBe(
      mode === "resolver"
        ? "binary_unresolved"
        : mode === "reserved" || mode === "busy"
          ? "engine_busy"
          : "profile_dir_missing",
    );
    expect(f.recheck).not.toHaveBeenCalled();
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(join(dir, "args"))).toBe(false);
    expect(readFileSync(join(dir, "auth.json"), "utf8")).toBe("initial");
    expect(f.releaseChange).toHaveBeenCalledTimes(mode === "removed" ? 1 : 0);
  },
);

it("別所有者と別エンジンで並行し、回収完了まで両方の枠を保持する", async () => {
  const f = deviceFixture("codex", "split");
  const other = (action: EngineAuthAction) => f.login.request("other", "device", action);
  const codex = { kind: "start", engine: "codex" } as const;
  await f.request(codex);
  const sessionId = (await f.wait("awaiting_browser"))?.sessionId ?? "";
  expect((await other(codex)).failure).toBe("in_progress");
  expect((await other({ kind: "logout", engine: "codex" })).failure).toBe("in_progress");
  expect((await f.request(start)).failure).toBe("in_progress");
  expect((await other({ kind: "resume" })).session).toBeNull();
  f.env.URL = url;
  expect((await other(start)).ok).toBe(true);
  await f.wait("awaiting_input");
  expect((await other({ kind: "resume" })).session?.engine).toBe("antigravity");
  expect((await f.request({ kind: "resume" })).session?.userCode).toBe(deviceCode);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.recycle.mockReturnValue(gate);
  const cancel = f.request({ kind: "cancel", sessionId });
  try {
    await vi.waitFor(() => expect(f.recycle).toHaveBeenCalledTimes(2));
    expect((await f.request({ kind: "start", engine: "grok" })).failure).toBe("in_progress");
    expect((await other({ kind: "logout", engine: "codex" })).failure).toBe("in_progress");
    expect((await f.request({ kind: "resume" })).session).toBeNull();
    expect(f.releaseChange).not.toHaveBeenCalled();
  } finally {
    release();
    await cancel;
  }
  expect(f.releaseChange).toHaveBeenCalledOnce();
});

it.each(["managed", "unsupported", "rpc-error"])(
  "管理プロファイルのサインアウトは専用 ACP だけを使う %s",
  async (mode) => {
    const f = fixture(mode);
    const response = await f.request({ kind: "logout", engine: "antigravity" });
    expect(response.ok).toBe(mode === "managed");
    expect(JSON.parse(readFileSync(join(dir, "args"), "utf8"))).toEqual([
      "acp",
      "--stdio",
      "--process-per-session",
      "--gemini-dir",
      join(dir, "managed profile"),
      "--include-default-customizations=false",
    ]);
    expect(readFileSync(join(dir, "methods"), "utf8").trim().split("\n")).toEqual(
      mode === "unsupported" ? ["initialize"] : ["initialize", "logout"],
    );
    expect(f.recheck).toHaveBeenCalledTimes(mode === "managed" ? 1 : 0);
    f.clean();
  },
);

it("ログアウトの回収中に管理先が変わっても既定アカウントに切り替えない", async () => {
  const f = fixture("managed");
  f.recycle.mockImplementationOnce(async () => f.unlink());
  expect(await f.request({ kind: "logout", engine: "antigravity" })).toMatchObject({
    ok: false,
    failure: "profile_dir_missing",
  });
  expect(existsSync(join(dir, "args"))).toBe(false);
  expect(f.recheck).not.toHaveBeenCalled();
  f.clean();
});

it("追加した Grok のサインインとログアウトは同じ専用ホームを使い、認証中の切替・削除を拒否する", async () => {
  const f = fixture("account", links.grok);
  const engine = "grok";
  expect(await f.request({ kind: "create_account", engine, label: "仕事" })).toEqual({ ok: true });
  const accounts = new EngineAccountService(dir);
  const accountId = accounts.activeId(engine);
  const { path } = accounts.resolveProfile(engine, f.env);
  await f.request({ kind: "start", engine });
  const view = await f.wait("awaiting_browser");
  expect(await f.request({ kind: "select_account", engine, accountId: "default" })).toMatchObject({
    failure: "in_progress",
  });
  expect(await f.request({ kind: "delete_account", engine, accountId })).toMatchObject({
    failure: "in_progress",
  });
  await f.request({ kind: "cancel", sessionId: view?.sessionId ?? "" });
  expect((await f.request({ kind: "logout", engine })).ok).toBe(true);
  expect(readFileSync(join(dir, "account-log"), "utf8").trim().split("\n")).toEqual([path, path]);
});

async function isolatedClaudeFixture() {
  const dataDir = join(dir, "data");
  const env = { HOME: dir, USERPROFILE: dir };
  const run = vi.spyOn(runner, "runGuide").mockResolvedValue("OK");
  vi.spyOn(EngineBinaryResolver.prototype, "resolveForSession").mockResolvedValue({
    source: "unresolved",
    envOverrides: {},
    generationKey: "test",
    release: vi.fn(),
  });
  const server = await startAnyProjectsServer({
    port: 0,
    dataDir,
    scanThreadMarkersOnStartup: false,
    evergreenAdapters: { env, localDirs: [dir] },
    spawnStagger: stagger,
  });
  const { engineLogin, reviewGuides } = server.wsGateway["state"];
  const triage = server.inboxScheduler["triage"];
  if (!engineLogin || !reviewGuides || !triage) {
    await server.shutdown();
    throw new Error("隔離ジョブの実行環境がありません");
  }
  const job = {
    attemptId: "test",
    signal: new AbortController().signal,
    prompt: "test",
    repoPath: dir,
  };
  const generate = reviewGuides["options"].generate;
  const request = (action: EngineAuthAction) => engineLogin.request("local", "local", action);
  return { server, dataDir, env, run, job, generate, triage, request };
}

it("レビューガイドと通知仕分けの隔離実行はジョブごとに選択中の Claude を使う", async () => {
  const { server, dataDir, env, run, job, generate, triage, request } =
    await isolatedClaudeFixture();
  try {
    await generate(job);
    expect(run.mock.calls[0]?.[0].env.CLAUDE_CONFIG_DIR).toBeUndefined();
    const result = await request({
      kind: "create_account",
      engine: "claude",
      label: "仕事",
    });
    expect(result).toEqual({ ok: true });
    const { path } = new EngineAccountService(dataDir).resolveProfile("claude", env);
    await generate(job);
    rmSync(path, { recursive: true });
    await triage({ ...job, triage: { onUsage: vi.fn() } });
    expect(existsSync(path)).toBe(true);
    expect(run).toHaveBeenCalledTimes(3);
    for (const [options] of run.mock.calls.slice(1)) {
      expect(runner.guideEnv(options.env, "cli", "scope").CLAUDE_CONFIG_DIR).toBe(path);
    }
  } finally {
    await server.shutdown();
  }
});

it.each(["delete_account", "select_account"] as const)(
  "Claude の %s 中に開始したガイドと通知仕分けは変更完了後にアカウントを解決する",
  async (kind) => {
    const { server, dataDir, env, run, job, generate, triage, request } =
      await isolatedClaudeFixture();
    try {
      const engine = "claude";
      expect(await request({ kind: "create_account", engine, label: "仕事" })).toEqual({
        ok: true,
      });
      const { accountId, path } = new EngineAccountService(dataDir).resolveProfile(engine, env);
      const resolveAccount = vi.spyOn(EngineAccountService.prototype, "effectiveId");
      // request は最初の await の前に排他を取得する。同じターンで両方のジョブを開始する。
      const change = request({
        kind,
        engine,
        accountId: kind === "delete_account" ? accountId : "default",
      });
      const guide = generate(job);
      const notification = triage({ ...job, triage: { onUsage: vi.fn() } });
      const earlyResolutions = resolveAccount.mock.calls.length;
      const [result] = await Promise.all([change, guide, notification]);
      expect(result).toEqual({ ok: true });
      expect(earlyResolutions).toBe(0);
      expect(existsSync(path)).toBe(kind === "select_account");
      expect(run).toHaveBeenCalledTimes(2);
      for (const [options] of run.mock.calls) expect(options.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    } finally {
      await server.shutdown();
    }
  },
);

it("Claude の排他が再取得されたら待ち直し、待機中のキャンセルでは起動しない", async () => {
  const { server, job, generate, run } = await isolatedClaudeFixture();
  const manager = server.sessionManager;
  const controller = new AbortController();
  let release = manager.tryBeginAuthChange("claude");
  try {
    expect(release).toBeDefined();
    const pending = generate({ ...job, signal: controller.signal });
    release?.();
    release = manager.tryBeginAuthChange("claude");
    expect(release).toBeDefined();
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(run).not.toHaveBeenCalled();
  } finally {
    release?.();
    await server.shutdown();
  }
});

it("並行する Claude 隔離ジョブの最後の1件が終了するまで認証変更を拒否する", async () => {
  const { server, job, generate, triage, request, run } = await isolatedClaudeFixture();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  run.mockImplementation(async (_options, current) => {
    if (current.triage) return "OK";
    await gate;
    throw new Error("ガイド生成失敗");
  });
  const guide = generate(job);
  try {
    const manager = server.sessionManager;
    expect(manager.tryBeginAuthChange("claude")).toBeUndefined();
    const other = manager.tryBeginAuthChange("codex");
    expect(other).toBeDefined();
    other?.();
    await triage({ ...job, triage: { onUsage: vi.fn() } });
    const change = { kind: "create_account", engine: "claude", label: "仕事" } as const;
    expect(await request(change)).toMatchObject({ failure: "engine_busy" });
    finish();
    await expect(guide).rejects.toThrow("ガイド生成失敗");
    expect(await request(change)).toEqual({ ok: true });
  } finally {
    finish();
    await guide.catch(() => undefined);
    await server.shutdown();
  }
});

it("非選択 Claude の削除前に対象の専用ディレクトリでのみログアウトする", async () => {
  const f = fixture("remove");
  const engine = "claude";
  await f.request({ kind: "create_account", engine, label: "仕事" });
  const { path, accountId } = new EngineAccountService(dir).resolveProfile(engine, f.env);
  await f.request({ kind: "select_account", engine, accountId: "default" });
  expect(await f.request({ kind: "delete_account", engine, accountId: "default" })).toMatchObject({
    failure: "account_not_found",
  });
  expect(f.resolve).not.toHaveBeenCalled();
  expect(await f.request({ kind: "delete_account", engine, accountId })).toEqual({ ok: true });
  expect(JSON.parse(readFileSync(join(dir, "logout-log"), "utf8"))).toEqual([
    ["auth", "logout"],
    path,
    true,
  ]);
  expect(existsSync(path)).toBe(false);
  expect(f.recheck).not.toHaveBeenCalled();
  f.clean();
});

it.each(["hang", "unresolved"])(
  "削除時のログアウトが %s でも期限内に解放し削除を完了する",
  async (mode) => {
    const f = fixture(mode, url, { removeLogout: 400 });
    const engine = "codex";
    await f.request({ kind: "create_account", engine, label: "仕事" });
    const { path, accountId } = new EngineAccountService(dir).resolveProfile(engine, f.env);
    const release = vi.fn();
    if (mode === "unresolved")
      f.resolve.mockImplementationOnce(async () => ({
        source: "unresolved",
        generationKey: "missing",
        envOverrides: {},
        release,
      }));
    expect(await f.request({ kind: "delete_account", engine, accountId })).toEqual({ ok: true });
    expect(existsSync(path)).toBe(false);
    expect(new EngineAccountService(dir).activeId(engine)).toBe("default");
    expect(existsSync(join(dir, "args"))).toBe(mode === "hang");
    if (mode === "hang") f.clean();
    else expect(release).toHaveBeenCalledOnce();
  },
);

it("終了時は削除の完了を待ち、期限後に解決した CLI は起動せず解放する", async () => {
  const f = fixture("remove", url, { removeLogout: 300 });
  const engine = "claude";
  await f.request({ kind: "create_account", engine, label: "仕事" });
  const { path, accountId } = new EngineAccountService(dir).resolveProfile(engine, f.env);
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const release = vi.fn();
  f.resolve.mockImplementationOnce(async () => {
    await pending;
    return {
      source: "local_cli",
      commandOverride: process.execPath,
      commandArgs: [script],
      generationKey: "late",
      envOverrides: {},
      release,
    };
  });
  const removal = f.request({ kind: "delete_account", engine, accountId });
  await vi.waitFor(() => expect(f.resolve).toHaveBeenCalledOnce());
  await f.login.shutdown();
  expect(existsSync(path)).toBe(false);
  expect(await removal).toEqual({ ok: true });
  resume();
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(existsSync(join(dir, "args"))).toBe(false);
});
