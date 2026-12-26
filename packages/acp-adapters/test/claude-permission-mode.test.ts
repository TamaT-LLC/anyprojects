import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { AcpSessionClient, type AcpSessionEvent } from "../src/index.js";

type Json = Record<string, unknown>;
interface Request {
  readonly id: number;
  readonly method: string;
  readonly params: Json;
}
type Handler = (request: Request, server: FakeAcpServer) => void;

const modes = (currentModeId: string) => ({
  currentModeId,
  availableModes: [{ id: "default", name: "Manual" }, { id: "auto" }, { id: "plan" }],
});
const modeOption = (currentValue: string) => ({
  id: "mode",
  category: "mode",
  type: "select",
  currentValue,
});

/** 受け取った要求を記録し、上書きのない要求には最小限の応答を返す偽の ACP サーバー。 */
class FakeAcpServer {
  readonly requests: Request[] = [];
  readonly events: AcpSessionEvent[] = [];
  readonly client: AcpSessionClient;
  private readonly stdout = new PassThrough();

  constructor(handlers: Record<string, Handler>, engine: "claude" | "codex" = "claude") {
    const stdin = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout: this.stdout,
      stderr: new PassThrough(),
      pid: undefined,
      killed: false,
      kill: () => {
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
        return true;
      },
    });
    let buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const request = JSON.parse(line) as Request;
        this.requests.push(request);
        // 実際のパイプと同じく、書き込みの処理中には応答しない。
        setImmediate(() => {
          const handler = handlers[request.method];
          if (handler) handler(request, this);
          else if (request.id !== undefined) this.reply(request, {});
        });
      }
    });
    this.client = new AcpSessionClient({
      engine,
      cwd: process.cwd(),
      spec: { engine, command: process.execPath, args: [] },
      spawner: () => child as unknown as ChildProcess,
      onEvent: (event) => this.events.push(event),
    });
  }

  send(...messages: Json[]): void {
    this.stdout.write(
      messages.map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`).join(""),
    );
  }
  reply(request: Request, result: Json): void {
    this.send({ id: request.id, result });
  }
  fail(request: Request, code: number, message = "Method not found"): void {
    this.send({ id: request.id, error: { code, message } });
  }
  update(update: Json, sessionId = "s1"): void {
    this.send({ method: "session/update", params: { sessionId, update } });
  }
  calls(method: string): Json[] {
    return this.requests.filter((r) => r.method === method).map((r) => r.params);
  }
  methods(): string[] {
    return this.requests.map((r) => r.method);
  }
}

const servers: FakeAcpServer[] = [];
function serve(handlers: Record<string, Handler>, engine?: "claude" | "codex"): FakeAcpServer {
  const server = new FakeAcpServer(handlers, engine);
  servers.push(server);
  return server;
}
afterEach(async () => {
  for (const server of servers.splice(0)) await server.client.close();
});

const newIn =
  (mode: string): Handler =>
  (request, server) =>
    server.reply(request, { sessionId: "s1", modes: modes(mode) });
const setDefault = { sessionId: "s1", modeId: "default" };

describe("Claude permission mode", () => {
  it.each(["auto", "acceptEdits", "bypassPermissions", "dontAsk", "plan"])(
    "session/new が %s で始まったら、最初のプロンプトより先に default へ戻す",
    async (mode) => {
      const server = serve({ "session/new": newIn(mode) });
      await server.client.initialize();
      await server.client.newSession();
      expect(server.calls("session/set_mode")).toEqual([setDefault]);
      await server.client.prompt({ prompt: "go" });
      expect(server.methods()).toEqual([
        "initialize",
        "session/new",
        "session/set_mode",
        "session/prompt",
      ]);
    },
  );

  it("configOptions だけで報告されたモードも戻す", async () => {
    const server = serve({
      "session/new": (request, s) =>
        s.reply(request, { sessionId: "s1", configOptions: [modeOption("auto")] }),
    });
    await server.client.initialize();
    await server.client.newSession();
    expect(server.calls("session/set_mode")).toEqual([setDefault]);
  });

  it("options を広告するサーバーには new / load の開始時から default を指定する", async () => {
    const server = serve({
      initialize: (request, s) =>
        s.reply(request, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { options: {} } },
        }),
      "session/new": newIn("default"),
      "session/load": (request, s) => s.reply(request, { modes: modes("default") }),
    });
    await server.client.initialize();
    await server.client.newSession();
    await server.client.loadSession({ sessionId: "s1" });
    const configOptions = [{ configId: "mode", value: "default" }];
    expect(server.calls("session/new")[0]).toMatchObject({ configOptions });
    expect(server.calls("session/load")[0]).toMatchObject({ configOptions });
    expect(server.calls("session/set_mode")).toEqual([]);
  });

  it("開始時の指定が無視されても、応答のモードを見て戻す", async () => {
    const server = serve({
      initialize: (request, s) =>
        s.reply(request, { agentCapabilities: { sessionCapabilities: { options: {} } } }),
      "session/new": newIn("auto"),
    });
    await server.client.initialize();
    await server.client.newSession();
    expect(server.calls("session/set_mode")).toEqual([setDefault]);
  });

  it("load と、load 経由の fork は、有効になったセッション ID に対して戻す", async () => {
    const server = serve({
      "session/load": (request, s) =>
        s.reply(request, {
          ...(request.params["_meta"] ? { sessionId: "child" } : {}),
          modes: modes("acceptEdits"),
        }),
    });
    await server.client.initialize();
    await server.client.loadSession({ sessionId: "s1" });
    await server.client.loadSession({ sessionId: "s1", _meta: { fork: true } });
    expect(server.calls("session/set_mode")).toEqual([
      setDefault,
      { sessionId: "child", modeId: "default" },
    ]);
  });

  it("待機中とターン中に別モードへ変わっても戻し、次のプロンプトは同期後に送る", async () => {
    const prompts: Request[] = [];
    const server = serve({
      "session/new": newIn("default"),
      "session/prompt": (request) => prompts.push(request),
    });
    await server.client.initialize();
    await server.client.newSession();
    expect(server.calls("session/set_mode")).toEqual([]);

    server.update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
    await expect.poll(() => server.calls("session/set_mode").length).toBe(1);
    const first = server.client.prompt({ prompt: "one" });
    await expect.poll(() => prompts.length).toBe(1);

    server.update({
      sessionUpdate: "config_option_update",
      configOptions: [modeOption("acceptEdits")],
    });
    await expect.poll(() => server.calls("session/set_mode").length).toBe(2);
    if (prompts[0]) server.reply(prompts[0], { stopReason: "end_turn" });
    await first;
  });

  it("ターン中の plan は維持し、次のプロンプトの前に戻す", async () => {
    let turn = 0;
    const server = serve({
      "session/new": newIn("default"),
      "session/prompt": (request, s) => {
        turn += 1;
        if (turn === 1) s.update({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
        s.reply(request, { stopReason: "end_turn" });
      },
    });
    await server.client.initialize();
    await server.client.newSession();
    await server.client.prompt({ prompt: "plan it" });
    expect(server.calls("session/set_mode")).toEqual([]);
    await server.client.prompt({ prompt: "do it" });
    expect(server.methods().slice(-2)).toEqual(["session/set_mode", "session/prompt"]);
  });

  it("モデル切替の応答で変わったモードも、プロンプトの前に戻す", async () => {
    const server = serve({
      "session/new": newIn("default"),
      "session/set_config_option": (request, s) =>
        s.reply(request, { configOptions: [modeOption("acceptEdits")] }),
    });
    await server.client.initialize();
    await server.client.newSession();
    await server.client.setModel("haiku");
    await server.client.prompt({ prompt: "go" });
    expect(server.methods().slice(-2)).toEqual(["session/set_mode", "session/prompt"]);
  });

  it("別セッションの通知では判断を変えない", async () => {
    const server = serve({ "session/new": newIn("default") });
    await server.client.initialize();
    await server.client.newSession();
    server.update({ sessionUpdate: "current_mode_update", currentModeId: "auto" }, "other");
    await server.client.prompt({ prompt: "go" });
    expect(server.calls("session/set_mode")).toEqual([]);
  });

  it("set_mode の応答と同時に別モードが届いたら、もう一度戻す", async () => {
    let calls = 0;
    const server = serve({
      "session/new": newIn("auto"),
      "session/set_mode": (request, s) => {
        calls += 1;
        s.send(
          { id: request.id, result: {} },
          ...(calls === 1
            ? [
                {
                  method: "session/update",
                  params: {
                    sessionId: "s1",
                    update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                  },
                },
              ]
            : []),
        );
      },
    });
    await server.client.initialize();
    await server.client.newSession();
    expect(calls).toBe(2);
  });

  it("モードを報告しない最小サーバーと Claude 以外には set_mode を送らない", async () => {
    const reject: Handler = (request, s) => s.fail(request, -32601);
    const minimal = serve({
      "session/new": (request, s) => s.reply(request, { sessionId: "s1" }),
      "session/set_mode": reject,
    });
    await minimal.client.initialize();
    await minimal.client.newSession();
    await expect(minimal.client.prompt({ prompt: "go" })).resolves.toBeDefined();

    const codex = serve({ "session/new": newIn("auto") }, "codex");
    await codex.client.initialize();
    await codex.client.newSession();
    codex.update({ sessionUpdate: "current_mode_update", currentModeId: "full-access" });
    await codex.client.prompt({ prompt: "go" });
    for (const server of [minimal, codex]) {
      expect(server.calls("session/set_mode")).toEqual([]);
      expect(server.calls("session/new")[0]).not.toHaveProperty("configOptions");
    }
  });

  it("set_mode が -32601 なら、広告された mode オプションで戻す", async () => {
    const server = serve({
      "session/new": (request, s) =>
        s.reply(request, { sessionId: "s1", configOptions: [modeOption("auto")] }),
      "session/set_mode": (request, s) => s.fail(request, -32601),
      "session/set_config_option": (request, s) =>
        s.reply(request, { configOptions: [modeOption("default")] }),
    });
    await server.client.initialize();
    await server.client.newSession();
    expect(server.calls("session/set_config_option")).toEqual([
      { sessionId: "s1", configId: "mode", value: "default" },
    ]);
    await server.client.prompt({ prompt: "go" });
    expect(server.calls("session/set_mode")).toHaveLength(1);
  });

  it.each([-32601, -32602])(
    "別モードのまま set_mode が %s で失敗したら、セッションもターンも始めない",
    async (code) => {
      const server = serve({
        "session/new": newIn("auto"),
        "session/set_mode": (request, s) => s.fail(request, code),
      });
      await server.client.initialize();
      await expect(server.client.newSession()).rejects.toMatchObject({ rpcCode: code });
      await expect(server.client.prompt({ prompt: "go" })).rejects.toMatchObject({ rpcCode: code });
      expect(server.calls("session/prompt")).toEqual([]);
    },
  );

  it("成功を返しても別モードのままなら、回数を限って中止する", async () => {
    const server = serve({
      "session/new": newIn("auto"),
      "session/set_mode": (request, s) => {
        s.update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
        s.reply(request, {});
      },
    });
    await server.client.initialize();
    await expect(server.client.newSession()).rejects.toThrow(/reported "auto"/);
    expect(server.calls("session/set_mode")).toHaveLength(3);
  });

  it("同期中に中断されたら、プロンプトを送らずに cancelled で終える", async () => {
    const held: Request[] = [];
    const server = serve({
      "session/new": newIn("default"),
      "session/set_mode": (request) => held.push(request),
    });
    await server.client.initialize();
    await server.client.newSession();
    server.update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
    await expect.poll(() => held.length).toBe(1);
    const prompt = server.client.prompt({ prompt: "go" });
    await server.client.cancel();
    if (held[0]) server.reply(held[0], {});
    await expect(prompt).resolves.toMatchObject({ stopReason: "cancelled", rewound: false });
    expect(server.calls("session/prompt")).toEqual([]);
    expect(server.events.filter((e) => e.type === "TurnEnded")).toHaveLength(1);
  });
});
