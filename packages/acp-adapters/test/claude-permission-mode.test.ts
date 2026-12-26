import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpSessionClient,
  type AcpSessionEvent,
  PermissionModeRecoveryError,
  ProcessCrashedError,
} from "../src/index.js";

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
const modeUpdate = (mode: string) => ({
  sessionUpdate: "current_mode_update",
  currentModeId: mode,
});
const optionUpdate = (mode: string) => ({
  sessionUpdate: "config_option_update",
  configOptions: [modeOption(mode)],
});
const notice = (update: Json, sessionId = "s1") => ({
  method: "session/update",
  params: { sessionId, update },
});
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
    await expect(prompt).resolves.toMatchObject({
      stopReason: "cancelled",
      rewound: false,
      promptSent: false,
    });
    expect(server.calls("session/prompt")).toEqual([]);
    expect(server.events.filter((e) => e.type === "TurnEnded")).toHaveLength(1);
  });

  it("送信した後の中断は、送信済みとして返す", async () => {
    const prompts: Request[] = [];
    const server = serve({
      "session/new": newIn("default"),
      "session/prompt": (request) => prompts.push(request),
      "session/cancel": (_request, s) =>
        s.reply(prompts[0] as Request, { stopReason: "cancelled" }),
    });
    await server.client.initialize();
    await server.client.newSession();
    const prompt = server.client.prompt({ prompt: "go" });
    await expect.poll(() => prompts.length).toBe(1);
    await server.client.cancel();
    await expect(prompt).resolves.toMatchObject({ stopReason: "cancelled", promptSent: true });
  });

  it("同期待ちのプロンプトは、同じセッションの cancel だけで中断する", async () => {
    let created = 0;
    const held: Request[] = [];
    const server = serve({
      "session/new": (request, s) => {
        created += 1;
        s.reply(request, { sessionId: `s${created}`, modes: modes("default") });
      },
      "session/prompt": (request, s) => s.reply(request, { stopReason: "end_turn" }),
      "session/set_mode": (request) => held.push(request),
    });
    await server.client.initialize();
    await server.client.newSession();
    await server.client.newSession();
    for (const sessionId of ["s1", "s2"]) server.update(modeUpdate("auto"), sessionId);
    const first = server.client.prompt({ sessionId: "s1", prompt: "one" });
    const second = server.client.prompt({ sessionId: "s2", prompt: "two" });
    await expect.poll(() => held.length).toBe(2);
    // 引数なしの cancel は、現在のセッション（s2）だけを対象とする。
    await server.client.cancel();
    for (const request of held) server.reply(request, {});
    await expect(first).resolves.toMatchObject({ stopReason: "end_turn", promptSent: true });
    await expect(second).resolves.toMatchObject({ stopReason: "cancelled", promptSent: false });
    expect(server.calls("session/prompt")).toMatchObject([{ sessionId: "s1" }]);
  });

  describe.each(["session/new", "session/load"])("%s の応答と前後する通知", (method) => {
    const setModeCalls = async (
      order: readonly ("notice" | "response")[],
      update: Json,
      responseMode: string,
      sessionId = "s1",
    ) => {
      const server = serve({
        [method]: (request, s) =>
          s.send(
            ...order.map((item) =>
              item === "notice"
                ? notice(update, sessionId)
                : { id: request.id, result: { sessionId: "s1", modes: modes(responseMode) } },
            ),
          ),
      });
      await server.client.initialize();
      if (method === "session/new") await server.client.newSession();
      else await server.client.loadSession({ sessionId: "s1" });
      return server.calls("session/set_mode");
    };
    const before = ["notice", "response"] as const;
    const after = ["response", "notice"] as const;

    it.each([
      ["current_mode_update", modeUpdate],
      ["config_option_update", optionUpdate],
    ] as const)("%s を取りこぼさず、応答の default で巻き戻さない", async (_kind, update) => {
      for (const order of [before, after]) {
        expect(await setModeCalls(order, update("auto"), "default"), order.join()).toEqual([
          setDefault,
        ]);
      }
    });

    it("通知が default でも、応答が別モードなら戻す", async () => {
      expect(await setModeCalls(before, modeUpdate("default"), "auto")).toEqual([setDefault]);
    });

    it("別セッションの通知は、開始するセッションに影響しない", async () => {
      expect(await setModeCalls(before, modeUpdate("auto"), "default", "other")).toEqual([]);
    });
  });

  it("fork の応答前に届いた子セッションの通知も戻す", async () => {
    const server = serve({
      "session/load": (request, s) =>
        s.send(notice(modeUpdate("auto"), "child"), {
          id: request.id,
          result: { sessionId: "child", modes: modes("default") },
        }),
    });
    await server.client.initialize();
    await server.client.loadSession({ sessionId: "s1", _meta: { fork: true } });
    expect(server.calls("session/set_mode")).toEqual([{ sessionId: "child", modeId: "default" }]);
  });

  it("set_config_option を待つ間に別モードが届いたら、応答の default で見逃さない", async () => {
    let calls = 0;
    const server = serve({
      "session/new": (request, s) =>
        s.reply(request, { sessionId: "s1", configOptions: [modeOption("auto")] }),
      "session/set_mode": (request, s) => s.fail(request, -32601),
      "session/set_config_option": (request, s) => {
        calls += 1;
        s.send(...(calls === 1 ? [notice(modeUpdate("auto"))] : []), {
          id: request.id,
          result: { configOptions: [modeOption("default")] },
        });
      },
    });
    await server.client.initialize();
    await server.client.newSession();
    expect(calls).toBe(2);
  });

  it("モデル切替中に届いた別モードを、切替の古い応答で打ち消さない", async () => {
    const server = serve({
      "session/new": newIn("default"),
      "session/set_config_option": (request, s) =>
        s.send(notice(modeUpdate("auto")), {
          id: request.id,
          result: { configOptions: [modeOption("default")] },
        }),
      "session/set_mode": (request, s) => s.fail(request, -32603, "refused"),
    });
    await server.client.initialize();
    await server.client.newSession();
    await server.client.setModel("haiku");
    // 通知をきっかけにした同期が失敗し終わってから、次のプロンプトを送る。
    await expect.poll(() => server.calls("session/set_mode").length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(server.client.prompt({ prompt: "go" })).rejects.toThrow("refused");
    expect(server.calls("session/prompt")).toEqual([]);
  });

  describe("ターン中に戻せない場合", () => {
    const refuse: Handler = (request, s) => s.fail(request, -32603, "refused");
    const ignore: Handler = (request, s) => {
      s.update(modeUpdate("bypassPermissions"));
      s.reply(request, {});
    };

    it.each([
      ["拒否された", refuse],
      ["成功を返しても変わらない", ignore],
    ])("%s ときは、cancel に従わないエージェントでもターンを失敗させる", async (_name, setMode) => {
      const server = serve({
        "session/new": newIn("default"),
        "session/prompt": (_request, s) => {
          s.send({
            id: "perm",
            method: "session/request_permission",
            params: {
              sessionId: "s1",
              toolCall: { toolCallId: "t" },
              options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }],
            },
          });
          s.update(modeUpdate("bypassPermissions"));
        },
        "session/set_mode": setMode,
      });
      await server.client.initialize();
      await server.client.newSession();
      await expect(server.client.prompt({ prompt: "go" })).rejects.toBeInstanceOf(
        PermissionModeRecoveryError,
      );
      await expect.poll(() => server.calls("session/cancel")).toEqual([{ sessionId: "s1" }]);
      expect(server.requests).toContainEqual(
        expect.objectContaining({ id: "perm", result: { outcome: { outcome: "cancelled" } } }),
      );
      await expect(server.client.prompt({ prompt: "again" })).rejects.toThrow();
      expect(server.calls("session/prompt")).toHaveLength(1);
    });

    it("待機中の失敗では cancel せず、次のプロンプトを送らない", async () => {
      const server = serve({ "session/new": newIn("default"), "session/set_mode": refuse });
      await server.client.initialize();
      await server.client.newSession();
      server.update(modeUpdate("auto"));
      await expect.poll(() => server.calls("session/set_mode").length).toBe(1);
      await expect(server.client.prompt({ prompt: "go" })).rejects.toThrow("refused");
      expect(server.calls("session/cancel")).toEqual([]);
      expect(server.calls("session/prompt")).toEqual([]);
    });
  });

  it.each(["成功", "失敗"])(
    "auto から戻す途中で plan に入ったら、要求が%sしても次のターンまで plan を保つ",
    async (outcome) => {
      const prompts: Request[] = [];
      const held: Request[] = [];
      const server = serve({
        "session/new": newIn("default"),
        "session/prompt": (request) => prompts.push(request),
        "session/set_mode": (request) => held.push(request),
      });
      await server.client.initialize();
      await server.client.newSession();
      const first = server.client.prompt({ prompt: "plan it" });
      await expect.poll(() => prompts.length).toBe(1);
      server.update(modeUpdate("auto"));
      await expect.poll(() => held.length).toBe(1);
      server.update(modeUpdate("plan"));
      const [prompt, setMode] = [prompts[0] as Request, held[0] as Request];
      if (outcome === "成功") server.reply(setMode, {});
      else server.fail(setMode, -32603);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(held).toHaveLength(1);
      expect(server.calls("session/cancel")).toEqual([]);
      server.reply(prompt, { stopReason: "end_turn" });
      await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });

      const second = server.client.prompt({ prompt: "do it" });
      await expect.poll(() => held.length).toBe(2);
      expect(prompts).toHaveLength(1);
      server.reply(held[1] as Request, {});
      await expect.poll(() => prompts.length).toBe(2);
      server.reply(prompts[1] as Request, { stopReason: "end_turn" });
      await second;
    },
  );

  /** ターンを始めて auto へ移し、`session/prompt` と `session/set_mode` の要求を保留する。 */
  const driftDuringTurn = async (handlers: Record<string, Handler> = {}) => {
    const prompts: Request[] = [];
    const modeRequests: Request[] = [];
    const server = serve({
      "session/new": (request, s) =>
        s.reply(request, { sessionId: "s1", configOptions: [modeOption("default")] }),
      "session/prompt": (request) => prompts.push(request),
      "session/set_mode": (request) => modeRequests.push(request),
      ...handlers,
    });
    await server.client.initialize();
    await server.client.newSession();
    const turn = server.client.prompt({ prompt: "go" });
    await expect.poll(() => prompts.length).toBe(1);
    server.update(modeUpdate("auto"));
    await expect.poll(() => modeRequests.length).toBe(1);
    return {
      server,
      turn,
      modeRequests,
      refused: { id: modeRequests[0]?.id, error: { code: -32603, message: "refused" } },
      restored: { id: modeRequests[0]?.id, result: {} },
      ended: { id: prompts[0]?.id, result: { stopReason: "end_turn" } },
      failed: { id: prompts[0]?.id, error: { code: -32000, message: "prompt failed" } },
    };
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

  describe("復旧の結果とターンの完了が前後する場合", () => {
    it.each(["拒否、完了", "完了、拒否", "完了の後に拒否"])(
      "%s の順に届いても、ターンを正常終了にしない",
      async (order) => {
        const { server, turn, refused, ended } = await driftDuringTurn();
        const rejected = expect(turn).rejects.toBeInstanceOf(PermissionModeRecoveryError);
        if (order === "拒否、完了") server.send(refused, ended);
        else if (order === "完了、拒否") server.send(ended, refused);
        else {
          server.send(ended);
          await pause();
          server.send(refused);
        }
        await rejected;
        expect(server.events.filter((event) => event.type === "TurnEnded")).toEqual([]);
      },
    );

    it("完了が先に届いても、復旧を確認してから正常終了にする", async () => {
      const { server, turn, restored, ended } = await driftDuringTurn();
      server.send(ended);
      await pause();
      expect(server.events.filter((event) => event.type === "TurnEnded")).toEqual([]);
      server.send(restored);
      await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
    });
  });

  describe("プロンプト自体がエラーで終わる場合", () => {
    it.each(["拒否、エラー", "エラー、拒否", "エラーの後に拒否"])(
      "%s の順に届いても、復旧の失敗として伝える",
      async (order) => {
        const { server, turn, refused, failed } = await driftDuringTurn();
        const rejected = expect(turn).rejects.toBeInstanceOf(PermissionModeRecoveryError);
        if (order === "拒否、エラー") server.send(refused, failed);
        else if (order === "エラー、拒否") server.send(failed, refused);
        else {
          server.send(failed);
          await pause();
          server.send(refused);
        }
        await rejected;
      },
    );

    it("プロンプトのタイムアウトでも、復旧の失敗を優先する", async () => {
      const modeRequests: Request[] = [];
      const server = serve({
        "session/new": newIn("default"),
        "session/prompt": (_request, s) => s.update(modeUpdate("auto")),
        "session/set_mode": (request) => modeRequests.push(request),
      });
      await server.client.initialize();
      await server.client.newSession();
      let settled = false;
      const turn = server.client.prompt({ prompt: "go", timeoutMs: 50 }).finally(() => {
        settled = true;
      });
      const rejected = expect(turn).rejects.toBeInstanceOf(PermissionModeRecoveryError);
      await expect.poll(() => modeRequests.length).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(settled).toBe(false);
      server.fail(modeRequests[0] as Request, -32603, "refused");
      await rejected;
    });

    it("復旧できたとき、または plan のときは、元のエラーを伝える", async () => {
      const recovered = await driftDuringTurn();
      recovered.server.send(recovered.failed, recovered.restored);
      await expect(recovered.turn).rejects.toMatchObject({ rpcCode: -32000 });

      const planning = await driftDuringTurn();
      planning.server.send(notice(modeUpdate("plan")), planning.failed, planning.restored);
      await expect(planning.turn).rejects.toMatchObject({ rpcCode: -32000 });
    });

    it("プロセスを閉じたときは、元の終了エラーを伝える", async () => {
      const { server, turn } = await driftDuringTurn();
      const rejected = expect(turn).rejects.toBeInstanceOf(ProcessCrashedError);
      await server.client.close();
      await rejected;
    });
  });

  describe("設定変更を待つ間に届いた通知", () => {
    const modelOption = (currentValue: string) => ({
      id: "model",
      category: "model",
      type: "select",
      currentValue,
    });

    /** 設定一覧を返さない応答でモデルを切り替える。`update` は応答の直前に届く通知。 */
    const switchModel = async (method: string, update?: Json) => {
      const respond: Handler = (request, s) =>
        s.send(...(update ? [notice(update)] : []), { id: request.id, result: {} });
      const server = serve({
        "session/new": (request, s) =>
          s.reply(request, { sessionId: "s1", configOptions: [modelOption("initial")] }),
        "session/set_config_option": (request, s) => s.fail(request, -32601),
        [method]: respond,
      });
      await server.client.initialize();
      await server.client.newSession();
      await expect(server.client.setModel("requested")).resolves.toMatchObject({
        methodUsed: method,
      });
      const { sessionSettings, sessionConfigOptions } = server.client as unknown as {
        sessionSettings: Map<string, { configOptions: unknown }>;
        sessionConfigOptions: unknown;
      };
      expect(sessionSettings.get("s1")?.configOptions).toEqual(sessionConfigOptions);
      return { currentModel: server.client.getModelOptions().currentModel, sessionConfigOptions };
    };

    it.each(["session/set_config_option", "session/set_model"])(
      "%s の応答に設定一覧がなくても、新しい通知のモデルを巻き戻さない",
      async (method) => {
        const newer = [modelOption("newer")];
        expect(
          await switchModel(method, {
            sessionUpdate: "config_option_update",
            configOptions: newer,
          }),
        ).toEqual({ currentModel: "newer", sessionConfigOptions: newer });
        expect(await switchModel(method)).toEqual({
          currentModel: "requested",
          sessionConfigOptions: [modelOption("requested")],
        });
        // モデルを含まない通知とは競合しないため、切り替えたモデルを記録する。
        expect(await switchModel(method, optionUpdate("default"))).toEqual({
          currentModel: "requested",
          sessionConfigOptions: [modeOption("default")],
        });
      },
    );

    it("古い応答で、モードも設定の一覧も巻き戻さない", async () => {
      const server = serve({
        "session/new": newIn("default"),
        "session/set_config_option": (request, s) =>
          s.send(
            notice({
              sessionUpdate: "config_option_update",
              configOptions: [modelOption("newer"), modeOption("default")],
            }),
            {
              id: request.id,
              result: { configOptions: [modelOption("older"), modeOption("auto")] },
            },
          ),
      });
      await server.client.initialize();
      await server.client.newSession();
      await server.client.setModel("older");
      await server.client.prompt({ prompt: "go" });
      expect(server.client).toHaveProperty(
        "sessionConfigOptions",
        expect.arrayContaining([modelOption("newer")]),
      );
      expect(server.calls("session/set_mode")).toEqual([]);
    });
  });

  it("load の再生通知だけで広告された mode オプションでも戻す", async () => {
    const server = serve({
      "session/load": (request, s) =>
        s.send(notice(optionUpdate("auto")), { id: request.id, result: {} }),
      "session/set_mode": (request, s) => s.fail(request, -32601),
      "session/set_config_option": (request, s) =>
        s.reply(request, { configOptions: [modeOption("default")] }),
    });
    await server.client.initialize();
    await server.client.loadSession({ sessionId: "s1" });
    expect(server.calls("session/set_config_option")).toEqual([
      { sessionId: "s1", configId: "mode", value: "default" },
    ]);
  });

  describe("ターン中の plan", () => {
    it("set_mode が使えなくても、代わりの要求で解除しない", async () => {
      const { server, turn, modeRequests, ended } = await driftDuringTurn();
      server.update(modeUpdate("plan"));
      server.fail(modeRequests[0] as Request, -32601);
      await pause();
      server.send(ended);
      await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(server.calls("session/set_config_option")).toEqual([]);
      expect(modeRequests).toHaveLength(1);
    });

    it("復旧の応答より先にターンが完了しても、そのターンでは解除しない", async () => {
      const { server, turn, modeRequests, restored, ended } = await driftDuringTurn();
      server.send(notice(modeUpdate("plan")), ended, restored);
      await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(modeRequests).toHaveLength(1);
      void server.client.prompt({ prompt: "next" }).catch(() => undefined);
      await expect.poll(() => modeRequests.length).toBe(2);
    });

    it("同じセッションの別のプロンプトが先に終わっても維持する", async () => {
      const prompts: Request[] = [];
      const server = serve({
        "session/new": newIn("default"),
        "session/prompt": (request) => prompts.push(request),
      });
      await server.client.initialize();
      await server.client.newSession();
      const first = server.client.prompt({ prompt: "one" });
      const second = server.client.prompt({ prompt: "two" });
      await expect.poll(() => prompts.length).toBe(2);
      server.reply(prompts[1] as Request, { stopReason: "end_turn" });
      await second;
      server.update(modeUpdate("plan"));
      await pause();
      expect(server.calls("session/set_mode")).toEqual([]);
      server.reply(prompts[0] as Request, { stopReason: "end_turn" });
      await first;
    });
  });

  const trackedSessions = (server: FakeAcpServer) => [
    ...(
      server.client as unknown as { sessionSettings: Map<string, unknown> }
    ).sessionSettings.keys(),
  ];

  it("開始していないときに届いた未知のセッションの通知は記録しない", async () => {
    const prompts: Request[] = [];
    const server = serve({
      "session/new": newIn("default"),
      "session/prompt": (request) => prompts.push(request),
    });
    await server.client.initialize();
    await server.client.newSession();
    const turn = server.client.prompt({ prompt: "go" });
    await expect.poll(() => prompts.length).toBe(1);
    server.update(modeUpdate("plan"));
    for (let i = 0; i < 200; i += 1) server.update(modeUpdate("auto"), `other-${i}`);
    server.reply(prompts[0] as Request, { stopReason: "end_turn" });
    await turn;
    expect(trackedSessions(server)).toEqual(["s1"]);
    void server.client.prompt({ prompt: "next" }).catch(() => undefined);
    await expect.poll(() => server.calls("session/set_mode")).toEqual([setDefault]);
  });

  describe.each(["session/new", "session/load"])("%s の応答前に大量の通知が届く場合", (method) => {
    /** 開始するセッションの auto の後に、別の 200 セッションの通知を挟んでから応答する。 */
    const startWithNoise = async (noiseMode: string) => {
      let noisy = true;
      let peak = 0;
      const server = serve({
        [method]: (request, s) => {
          if (noisy) {
            s.update(modeUpdate("auto"));
            for (let i = 0; i < 200; i += 1) s.update(modeUpdate(noiseMode), `other-${i}`);
          }
          noisy = false;
          peak = trackedSessions(s).length;
          s.reply(request, { sessionId: "s1", modes: modes("default") });
        },
      });
      await server.client.initialize();
      const start = () =>
        method === "session/new"
          ? server.client.newSession()
          : server.client.loadSession({ sessionId: "s1" });
      return { server, start, peak: () => peak };
    };

    it("開始するセッションの別モードを失わず、終わったら他の記録を消す", async () => {
      const { server, start, peak } = await startWithNoise("default");
      await start();
      expect(server.calls("session/set_mode")).toEqual([setDefault]);
      expect(peak()).toBe(64);
      expect(trackedSessions(server)).toEqual(["s1"]);
    });

    it("別モードの記録だけで上限を超えたら開始を拒否し、次の開始には影響しない", async () => {
      const { server, start, peak } = await startWithNoise("auto");
      await expect(start()).rejects.toThrow("Cannot confirm the Claude permission mode");
      expect(peak()).toBe(64);
      expect(trackedSessions(server)).toEqual([]);
      await expect(server.client.prompt({ prompt: "go" })).rejects.toThrow();
      expect(server.calls("session/prompt")).toEqual([]);
      await expect(start()).resolves.toMatchObject({ sessionId: "s1" });
    });
  });
});
