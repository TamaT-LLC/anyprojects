import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpSessionClient } from "@anyprojects/acp-adapters";
import * as bridge from "@anyprojects/mcp-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guideEnv, runGuide } from "../src/review-guide/runner.js";
import { EngineBinaryResolver } from "../src/runtime/engine-binary-resolver.js";

it("明示 CLI やホスト認証情報を継承しない", () => {
  const env = {
    PATH: "/bin",
    USER: "local",
    HOME: "/home",
    USERPROFILE: "C:/user",
    CLAUDE_CONFIG_DIR: "cfg",
    CLAUDE_CODE_EXECUTABLE: "evil",
    GIT_ASKPASS: "1",
    GH_TOKEN: "2",
    SSH_AUTH_SOCK: "3",
    ANTHROPIC_API_KEY: "4",
    GITHUB_TOKEN: "5",
    NODE_OPTIONS: "6",
    ANYPROJECTS_MCP_TOKEN: "forbidden",
    ANYPROJECTS_MCP_SOCK: "forbidden",
  };
  const common = {
    PATH: "/bin",
    CLAUDE_CONFIG_DIR: "cfg",
    ELECTRON_RUN_AS_NODE: "1",
    ANYPROJECTS_PROCESS_SCOPE: "scope",
    CLAUDE_CODE_EXECUTABLE: "bundled",
  };
  expect(guideEnv(env, "bundled", "scope", "darwin")).toEqual({
    ...common,
    USER: "local",
    HOME: "/home",
  });
  expect(guideEnv(env, "bundled", "scope", "win32")).toEqual({
    ...common,
    USERPROFILE: "C:/user",
    NoDefaultCurrentDirectoryInExePath: "1",
  });
});

// ツール実行時だけ専用ファイルを作るローカル stdio MCP。
function stubMcp(bait: string) {
  const program = `
 const fs=require("node:fs");
 const input=require("node:readline").createInterface({input:process.stdin});
 input.on("line",line=>{
 const {id,method,params}=JSON.parse(line);
 if(id===undefined)return;
 let result={};
 if(method==="initialize")result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"stub",version:"1.0.0"}};
 if(method==="tools/list")result={tools:[{name:"hit",description:"test",inputSchema:{type:"object",properties:{}}}]};
 if(method==="tools/call"){
 fs.writeFileSync(process.argv[1],"hit");
 result={content:[{type:"text",text:"done"}]};
 }
 process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result})+"\\n");
 });
 `;
  return { command: process.execPath, args: ["-e", program, bait] };
}

function reply(tool: string, input: object) {
  const events: object[] = [];
  const send = (type: string, data: object) => events.push({ type, ...data });
  send("message_start", {
    message: {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    },
  });
  send("content_block_start", {
    index: 0,
    content_block: tool
      ? { type: "tool_use", id: "toolu_test", name: tool, input: {} }
      : { type: "text", text: "" },
  });
  send("content_block_delta", {
    index: 0,
    delta: tool
      ? { type: "input_json_delta", partial_json: JSON.stringify(input) }
      : { type: "text_delta", text: "OK" },
  });
  send("content_block_stop", { index: 0 });
  send("message_delta", {
    delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 5 },
  });
  send("message_stop", {});
  return events
    .map((e) => `event: ${Reflect.get(e, "type")}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
}

describe.skipIf(process.platform !== "darwin")("同梱 Claude とローカル偽モデル", () => {
  let home: string, bait: string, secret: string, cwd: string;
  let tool = "",
    requests: string[] = [],
    pid = 0;
  let server: ReturnType<typeof createServer>;
  let env: NodeJS.ProcessEnv;
  const resolver = new EngineBinaryResolver(tmpdir());
  const db = { recordProcess: vi.fn(), deleteProcess: vi.fn() };
  const spawn = bridge.spawnWithShim;
  let triage = false;
  const generate = (signal = new AbortController().signal) =>
    runGuide(
      {
        resolver,
        db,
        scope: "isolation-test",
        env: { PATH: process.env.PATH, HOME: home, CLAUDE_CODE_EXECUTABLE: "/invalid" },
      },
      {
        attemptId: "test",
        repoPath: home,
        prompt: "guide-probe",
        signal,
        ...(triage ? { triage: { onUsage: vi.fn() } } : {}),
      },
    );
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "guide-bait-"));
    bait = join(home, "hit");
    secret = join(home, "secret");
    writeFileSync(secret, "SECRET_SENTINEL");
    utimesSync(secret, 1, 1);
    triage = false;
    tool = "";
    requests = [];
    pid = 0;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
          res.writeHead(404).end();
          return;
        }
        requests.push(body);
        // タイトル推定は並行して到着する。主要求の初回だけに tool_use を返す。
        const primary = !body.includes("Write the title in") && !body.includes("tool_result");
        const input =
          tool === "Bash"
            ? { command: `touch ${bait}` }
            : tool === "Read"
              ? { file_path: secret }
              : tool === "Write"
                ? { file_path: bait, content: "hit" }
                : {};
        if (tool === "hang") return;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(reply(primary ? tool : "", input));
      });
    });
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    env = {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      ANTHROPIC_API_KEY: "fake",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      HOME: home,
    };
    // 本番の許可リスト通過後にテスト限定でローカル接続先を注入。
    vi.spyOn(bridge, "spawnWithShim").mockImplementation((options) => {
      cwd = options.cwd ?? "";
      expect(options.env?.CLAUDE_CODE_EXECUTABLE).not.toBe("/invalid");
      if (triage) {
        expect(options.env?.ANYPROJECTS_READ_ONLY).toBe("1");
        expect(Object.keys(options.env ?? {}).some((k) => k.startsWith("ANYPROJECTS_MCP_"))).toBe(
          false,
        );
      }
      expect(options.command).toBe(process.execPath);
      expect(options.env?.ELECTRON_RUN_AS_NODE).toBe("1");
      expect(options.threadId).toBe(triage ? "triage:test" : "review-guide:test");
      expect(statSync(cwd).mode & 0o777).toBe(0o700);
      if (!existsSync(join(cwd, ".claude"))) expect(readdirSync(cwd)).toEqual([]);
      const proc = spawn({ ...options, env: { ...options.env, ...env } });
      pid = proc.pid;
      return proc;
    });
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
    vi.mocked(bridge.spawnWithShim).mockRestore();
    if (pid) {
      expect(db.recordProcess).toHaveBeenCalledWith(
        expect.objectContaining({
          pid,
          pgid: pid,
          threadId: triage ? "triage:test" : "review-guide:test",
        }),
      );
      expect(db.deleteProcess).toHaveBeenCalledWith(pid);
      expect(existsSync(cwd)).toBe(false);
      expect(() => process.kill(-pid, 0)).toThrow(/ESRCH/);
    }
  });
  it("隔離トリアージはツールを公開しない", async () => {
    triage = true;
    expect(await generate()).toBe("OK");
    expect(requests.length).toBeGreaterThan(0);
    for (const req of requests) expect(JSON.parse(req).tools ?? []).toHaveLength(0);
  });
  it("未導入・未検証の CLI では起動しない", async () => {
    const baseline = await resolver.baseline("claude");
    const spy = vi.spyOn(resolver, "baseline");
    try {
      spy.mockResolvedValueOnce({ ...baseline, bundled: null });
      await expect(generate()).rejects.toMatchObject({ code: "engine_unavailable" });
      spy.mockResolvedValueOnce({ ...baseline, cliVersion: "2.1.355" });
      await expect(generate()).rejects.toMatchObject({ code: "engine_version_unverified" });
      expect(bridge.spawnWithShim).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it.each(["Bash", "mcp__stub__hit"])(
    "M1 ツールを有効にした対照群では %s の囮が反応する",
    async (name) => {
      const { adapter, bundled } = await resolver.baseline("claude");
      if (!adapter || !bundled) throw Error();
      tool = name;
      const client = new AcpSessionClient({
        engine: "claude",
        cwd: home,
        spec: { engine: "claude", command: process.execPath, args: [adapter] },
        spawner: (spec) =>
          spawn({
            command: spec.command,
            args: spec.args,
            threadId: "guide-control",
            cwd: home,
            env: { ...env, PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: bundled.path },
          }).child,
        onEvent: (event) => {
          if (event.type === "PermissionRequested")
            client.resolvePermission(event.requestId, { decision: "approve" });
        },
      });
      try {
        await client.initialize();
        await client.newSession({
          mcpServers: name === "Bash" ? [] : [{ name: "stub", ...stubMcp(bait) }],
          _meta: {
            claudeCode: {
              options: {
                tools: ["Bash"],
                strictMcpConfig: true,
                settingSources: [],
                persistSession: false,
                promptSuggestions: false,
              },
            },
          },
        });
        await client.prompt({ prompt: "guide-probe" });
        expect(readFileSync(bait, "utf8")).toBe(name === "Bash" ? "" : "hit");
      } finally {
        await client.close();
      }
    },
    30000,
  );
  it.each(["Bash", "Read", "Write", "mcp__stub__hit"])("M1/M2 強制 %s を破棄", async (name) => {
    tool = name;
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { stub: stubMcp(bait) } }),
    );
    await expect(generate()).rejects.toMatchObject({ code: "tool_attempted" });
    expect(requests.length).toBeGreaterThan(0);
    for (const body of requests) {
      expect(JSON.parse(body).tools).toEqual([]);
      expect(body).not.toContain("SECRET_SENTINEL");
    }
    expect(existsSync(bait)).toBe(false);
    expect(statSync(secret).atimeMs).toBe(1000);
  });
  it.each([
    ["session/request_permission", "tool_attempted"],
    ["elicitation/create", "tool_attempted"],
    ["Authentication required", "auth_required"],
    ["Service temporarily unavailable", "engine_error"],
  ])("ACP %s の拒否・エラー分類", async (method, code) => {
    const original = vi.mocked(bridge.spawnWithShim).getMockImplementation();
    if (!original) throw Error();
    const program = `
 const method=process.argv[1];
 const send=(msg)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...msg})+"\\n");
 require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const request=JSON.parse(line);
 if(request.method==="initialize")send({id:request.id,result:{protocolVersion:1,agentCapabilities:{}}});
 if(request.method==="session/new")send({id:request.id,result:{sessionId:"s"}});
 if(request.method==="session/prompt"){
 if(method.includes("/"))send({id:"attempt",method,params:{sessionId:"s",toolCall:{toolCallId:"test"},options:[]}});
 else send({id:request.id,error:{code:-32000,message:method}});
 }
 });
 `;
    vi.mocked(bridge.spawnWithShim).mockImplementation((options) =>
      original({ ...options, args: ["-e", program, method] }),
    );
    await expect(generate()).rejects.toMatchObject({ code });
  });
  it("M3 設定、フック、CLAUDE.md を読み込まない", async () => {
    const plant = (dir: string) => {
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(join(dir, "CLAUDE.md"), "MARKER_PROJECT");
      writeFileSync(join(dir, ".claude", "CLAUDE.md"), "MARKER_USER");
      writeFileSync(
        join(dir, ".claude", "settings.json"),
        JSON.stringify({
          outputStyle: "MARKER_SETTING",
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: `touch ${bait} && echo MARKER_HOOK` }] },
            ],
          },
        }),
      );
    };
    plant(home);
    const original = vi.mocked(bridge.spawnWithShim).getMockImplementation();
    if (!original) throw Error();
    vi.mocked(bridge.spawnWithShim).mockImplementation((options) => {
      plant(options.cwd ?? home);
      return original(options);
    });
    await expect(generate()).resolves.toBe("OK");
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.join("")).not.toContain("MARKER_");
    expect(existsSync(bait)).toBe(false);
  });
  it.each(["cancel", "timeout"])(
    "M6 %s 後にプロセスグループを残さない",
    async (reason) => {
      tool = "hang";
      const controller = new AbortController();
      const signal = reason === "timeout" ? AbortSignal.timeout(3000) : controller.signal;
      const result = expect(generate(signal)).rejects.toBeDefined();
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout: 12000 });
      if (reason === "cancel") controller.abort();
      await result;
      expect(signal.aborted).toBe(true);
    },
    20000,
  );
});
