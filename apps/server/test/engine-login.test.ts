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
  isEngineAuthorizationUrl,
  isValidEngineInput,
  type ServerFrame,
} from "@anyprojects/contracts";
import { PROCESS_SCOPE_ENV, spawnWithShim } from "@anyprojects/mcp-bridge";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { EngineAuthTracker, probeEngineAuth } from "../src/runtime/engine-auth.js";
import { EngineBinaryResolver } from "../src/runtime/engine-binary-resolver.js";
import { EngineLoginService } from "../src/runtime/engine-login.js";
import { SecretInputBroker } from "../src/runtime/secret-input-broker.js";
import { startAnyProjectsServer } from "../src/server.js";

const url =
  "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test&code_challenge=abc&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fexample.invalid&response_type=code&scope=test&state=private-marker";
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
fs.appendFileSync(HOME+"/args",JSON.stringify(args)+"\\n");
const input=require("node:readline").createInterface({input:process.stdin});
if (args.includes("logout")) {
  if(MODE==="hang") { process.on("SIGTERM",()=>{}); setInterval(()=>{},500); }
  else if(MODE==="pause") {
    fs.writeFileSync(HOME+"/paused","1");
    setInterval(()=>{ if(fs.existsSync(HOME+"/release")) { fs.unlinkSync(gate); process.exit(0); } },10);
  } else process.exit(0);
} else if(args.includes("--login")){
  process.on("SIGTERM",()=>{});
  if (MODE==="overflow") process.stdout.write("x".repeat(65537));
  else if (MODE!=="hang") {
    const url=process.env.URL;
    process.stdout.write("\\x1b[36m"+url.slice(0,15));
    setTimeout(()=>console.log(url.slice(15)+"\\x1b[0m"),10);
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
  expect(isEngineAuthorizationUrl(url)).toBe(true);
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
    expect(isEngineAuthorizationUrl(bad)).toBe(false);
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
  const busy = vi.fn(() => false);
  const releaseChange = vi.fn();
  const beginChange = vi.fn(() => releaseChange);
  const recycle = vi.fn(async () => {});
  const recheck = vi.fn<EngineAuthTracker["recheck"]>().mockResolvedValue(undefined);
  const login = new EngineLoginService({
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
    notify: (_, view) => views.push(view),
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

it.skipIf(process.platform === "win32")(
  "ログアウト CLI と再確認が完了するまで別スレッドの ACP 起動を待たせる",
  async () => {
    writeFileSync(
      join(dir, "agy"),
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
      evergreenAdapters: { env: { HOME: dir, MODE: "pause" }, localDirs: [dir] },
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
          requestId: "signout",
          action: { kind: "logout", engine: "antigravity" },
        }),
      );
      await vi.waitUntil(() => existsSync(join(dir, "paused")), 5000);
      const resolve = vi.spyOn(EngineBinaryResolver.prototype, "resolveForSession");
      const turn = () => server.commandQueue.getState().turns.first?.status;
      await server.commandQueue.enqueueClientCommand("start", {
        type: "StartChat",
        threadId: "chat",
        turnId: "first",
        engine: "antigravity",
        userMessageId: "m1",
        text: "hello",
      });
      await vi.waitUntil(() => server.sessionManager.hasActiveTurnForEngine("antigravity"), 3000);
      expect(turn()).toBe("requested");
      expect(resolve).not.toHaveBeenCalled();
      const other = server.sessionManager.tryBeginAuthChange("grok");
      expect(other).toBeDefined();
      other?.();
      writeFileSync(join(dir, "release"), "go");
      await vi.waitFor(
        () => expect(recheck).toHaveBeenCalledWith("antigravity", true, expect.any(AbortSignal)),
        5000,
      );
      expect(turn()).toBe("requested");
      expect(resolve).not.toHaveBeenCalled();
      resume();
      await vi.waitUntil(
        () => frames.some((f) => f.t === "engineAuth.result" && f.requestId === "signout" && f.ok),
        5000,
      );
      await vi.waitFor(() => expect(turn()).toBe("failed"), 5000);
      expect(resolve).toHaveBeenCalledWith("antigravity", expect.anything());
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
    const server = await startAnyProjectsServer({
      port: 0,
      dataDir,
      scanThreadMarkersOnStartup: false,
      evergreenAdapters: { env: { HOME: dir, URL: url }, localDirs: [dir] },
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
      await resumed.request(start);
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
      for (const observer of [other, local, supervisor, direct, revoked])
        expect(JSON.stringify(observer.frames)).not.toContain("private-marker");
      expect(JSON.stringify(all)).not.toContain(secret);
      const files = readdirSync(dataDir).filter((file) => /^(main|journal)\.db(-wal)?$/.test(file));
      expect(files).toEqual(
        expect.arrayContaining(["main.db", "journal.db", "main.db-wal", "journal.db-wal"]),
      );
      for (const file of files) {
        const data = readFileSync(join(dataDir, file));
        for (const value of [secret, "private-marker"]) expect(data.includes(value)).toBe(false);
      }
      for (const log of logs)
        for (const value of [secret, "private-marker"])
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
