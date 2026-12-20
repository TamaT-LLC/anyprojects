import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  attachNdjsonLineSplitter,
  buildEngineSpawnSpec,
  classifyAcpStdoutLine,
  DEFAULT_SPAWN_STAGGER_MAX_MS,
  DEFAULT_SPAWN_STAGGER_MIN_MS,
  DiagnosticRingBuffer,
  deriveEngineCaps,
  EngineSpawnStagger,
  getDefaultEngineSpawnSpec,
  NdjsonLineSplitter,
} from "../src/index.js";

describe("ACP Transport Filter", () => {
  it("strips non-JSON banners cleanly", () => {
    const res = classifyAcpStdoutLine("grok", "Starting agent engine...");
    expect(res).toEqual({
      kind: "non_json",
      rawLine: "Starting agent engine...",
    });
  });

  it("captures pre-initialize vendor extension notifications (_x.ai/...)", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "_x.ai/settings/update",
      params: { dock_enabled: true },
    });
    const res = classifyAcpStdoutLine("grok", line);
    expect(res).toEqual({
      kind: "ext_notification",
      notification: {
        engine: "grok",
        method: "_x.ai/settings/update",
        params: { dock_enabled: true },
      },
    });
  });

  it("replies immediately with -32601 to unknown vendor extension requests", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: 42,
      method: "_vendor/customPrompt",
      params: {},
    });
    const res = classifyAcpStdoutLine("claude", line);
    expect(res).toEqual({
      kind: "ext_request",
      method: "_vendor/customPrompt",
      reply: {
        jsonrpc: "2.0",
        id: 42,
        error: {
          code: -32601,
          message: "Unsupported vendor extension request: _vendor/customPrompt",
        },
      },
    });
  });

  it("handles whitespace, BOM, malformed brace lines, and id:null vendor requests", () => {
    expect(classifyAcpStdoutLine("claude", "   \t\r ")).toEqual({ kind: "empty" });
    expect(classifyAcpStdoutLine("claude", "  {not valid json}  ")).toEqual({
      kind: "non_json",
      rawLine: "{not valid json}",
    });
    expect(
      classifyAcpStdoutLine("grok", '\uFEFF{"jsonrpc":"2.0","id":null,"method":"_vendor/ping"}'),
    ).toEqual({
      kind: "ext_request",
      method: "_vendor/ping",
      reply: {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32601,
          message: "Unsupported vendor extension request: _vendor/ping",
        },
      },
    });
    // Trailing NBSP and leading vertical tab / form feed must trim cleanly before JSON.parse
    expect(
      classifyAcpStdoutLine("claude", '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\u00A0'),
    ).toEqual({
      kind: "acp_message",
      message: { jsonrpc: "2.0", id: 1, result: { ok: true } },
    });
    expect(
      classifyAcpStdoutLine("claude", '\f{"jsonrpc":"2.0","id":2,"result":{"ok":true}}'),
    ).toEqual({
      kind: "acp_message",
      message: { jsonrpc: "2.0", id: 2, result: { ok: true } },
    });
    expect(
      classifyAcpStdoutLine("claude", '\v{"jsonrpc":"2.0","id":3,"result":{"ok":true}}\f\u3000'),
    ).toEqual({
      kind: "acp_message",
      message: { jsonrpc: "2.0", id: 3, result: { ok: true } },
    });
    expect(classifyAcpStdoutLine("claude", "\f\v\u00A0")).toEqual({ kind: "empty" });
  });

  it("NdjsonLineSplitter enforces maxLineLength on both Buffer and string paths and recovers on next newline", () => {
    const bufLines: string[] = [];
    const bufOversized: number[] = [];
    const bufSplitter = new NdjsonLineSplitter((line) => bufLines.push(line), {
      maxLineLength: 10,
      onOversizedLine: (n) => bufOversized.push(n),
    });

    // Exact boundary with split CRLF stays valid
    bufSplitter.push(Buffer.from("0123456789\r", "utf8"));
    bufSplitter.push(Buffer.from("\n", "utf8"));
    // Multi-chunk newline-less overflow triggers onOversizedLine immediately on crossing limit,
    // discards until newline without buffering, then recovers cleanly for the next line
    bufSplitter.push(Buffer.from("abcdef", "utf8"));
    bufSplitter.push(Buffer.from("ghijklmno", "utf8"));
    expect(bufOversized).toEqual([15]);
    bufSplitter.push(Buffer.from("pqrst\nvalid\n", "utf8"));
    // Single-chunk oversized line followed by valid trailing line
    bufSplitter.push(Buffer.from("12345678901\nok", "utf8"));
    bufSplitter.flush();

    expect(bufLines).toEqual(["0123456789", "valid", "ok"]);
    expect(bufOversized).toEqual([15, 11]);

    // Unterminated oversized line reports immediately once and does not emit a truncated line on flush
    const eofLines: string[] = [];
    const eofOversized: number[] = [];
    const eofSplitter = new NdjsonLineSplitter((line) => eofLines.push(line), {
      maxLineLength: 8,
      onOversizedLine: (n) => eofOversized.push(n),
    });
    eofSplitter.push(Buffer.from("1234567890", "utf8"));
    expect(eofOversized).toEqual([10]);
    eofSplitter.flush();
    expect(eofLines).toEqual([]);
    expect(eofOversized).toEqual([10]);

    // String path enforces the exact same maxLineLength + immediate signal + recovery behavior
    const strLines: string[] = [];
    const strOversized: number[] = [];
    const strSplitter = new NdjsonLineSplitter((line) => strLines.push(line), {
      maxLineLength: 10,
      onOversizedLine: (n) => strOversized.push(n),
    });
    strSplitter.push("0123456789\r");
    strSplitter.push("\n");
    strSplitter.push("aaaaaa");
    strSplitter.push("bbbbbb");
    expect(strOversized).toEqual([12]);
    strSplitter.push("cc\nafter\n123456789012\ntail");
    strSplitter.flush();

    expect(strLines).toEqual(["0123456789", "after", "tail"]);
    expect(strOversized).toEqual([12, 12]);

    // Mixed string -> Buffer and Buffer -> string CRLF boundary parity at maxLineLength
    const mixedLines: string[] = [];
    const mixedOversized: number[] = [];
    const mixedSplitter = new NdjsonLineSplitter((line) => mixedLines.push(line), {
      maxLineLength: 10,
      onOversizedLine: (n) => mixedOversized.push(n),
    });
    // Exact 10 chars + trailing CR in string, followed by LF in Buffer -> accepted
    mixedSplitter.push("0123456789\r");
    mixedSplitter.push(Buffer.from("\n", "utf8"));
    // Exact 10 chars + trailing CR in Buffer, followed by LF in string -> accepted
    mixedSplitter.push(Buffer.from("abcdefghij\r", "utf8"));
    mixedSplitter.push("\n");
    // Exact 10 chars + CR in string, followed by non-LF byte in Buffer -> 12 bytes > 10 -> discarded
    mixedSplitter.push("0123456789\r");
    mixedSplitter.push(Buffer.from("x\nafter-mix\n", "utf8"));
    // 11 non-CR chars in string (multi-byte UTF-8 > 10 bytes even with CR) -> discarded
    mixedSplitter.push("あいうえ\r");
    mixedSplitter.push(Buffer.from("\nok-final\n", "utf8"));
    mixedSplitter.flush();

    expect(mixedLines).toEqual(["0123456789", "abcdefghij", "after-mix", "ok-final"]);
    expect(mixedOversized).toEqual([12, 13]);
  });

  it("NdjsonLineSplitter reassembles split UTF-8 bytes, split CRLF, and trailing flush", () => {
    const lines: string[] = [];
    const splitter = new NdjsonLineSplitter((line) => lines.push(line));
    const payload = Buffer.from('{"text":"日本語🚀"}\r\n{"n":2}\n{"tail":true}', "utf8");
    // Split directly inside a multi-byte UTF-8 sequence and right between \r and \n.
    const crIdx = payload.indexOf(0x0d);
    const utf8Mid = payload.indexOf(Buffer.from("本", "utf8")) + 1;
    splitter.push(payload.subarray(0, utf8Mid));
    splitter.push(payload.subarray(utf8Mid, crIdx + 1));
    splitter.push(payload.subarray(crIdx + 1));
    splitter.flush();
    expect(lines).toEqual(['{"text":"日本語🚀"}', '{"n":2}', '{"tail":true}']);
  });

  it("attachNdjsonLineSplitter aborts remaining lines in the same chunk when detached synchronously", () => {
    const stream = new PassThrough();
    const received: string[] = [];
    let detach: (() => void) | undefined;
    detach = attachNdjsonLineSplitter(stream, (line) => {
      received.push(line);
      if (line === "stop-here") {
        detach?.();
      }
    });

    stream.write(Buffer.from("first\nstop-here\nmust-not-fire\ntrailing", "utf8"));
    stream.end();
    expect(received).toEqual(["first", "stop-here"]);
  });

  it("DiagnosticRingBuffer preserves chronological order across circular wrap-around", () => {
    const ring = new DiagnosticRingBuffer(3);
    expect(ring.entries()).toEqual([]);
    ring.push("a");
    ring.push("b");
    expect(ring.entries()).toEqual(["a", "b"]);
    ring.push("c");
    ring.push("d");
    ring.push("e");
    expect(ring.entries()).toEqual(["c", "d", "e"]);

    const empty = new DiagnosticRingBuffer(0);
    empty.push("ignored");
    expect(empty.entries()).toEqual([]);

    // Truncates huge diagnostic entries without splitting UTF-16 surrogate pairs
    const capped = new DiagnosticRingBuffer(4, 10);
    capped.push("short");
    capped.push("0123456789abcdef");
    capped.push("01234567🚀tail");
    const entries = capped.entries();
    expect(entries[0]).toBe("short");
    expect(entries[1]).toBe("012345678…");
    expect(entries[1]?.length).toBeLessThanOrEqual(10);
    expect(entries[2]).toBe("01234567…");
    expect(entries[2]?.length).toBeLessThanOrEqual(10);
  });
});

describe("Golden EngineCaps Derivation", () => {
  it("normalizes claude-agent-acp initialize capabilities", () => {
    const caps = deriveEngineCaps("claude", {
      protocolVersion: 1,
      agentCapabilities: {
        _meta: { claudeCode: { promptQueueing: true } },
        mcpCapabilities: { http: true, sse: true },
        loadSession: true,
        sessionCapabilities: {
          additionalDirectories: {},
          fork: {},
          resume: {},
          systemPrompt: { mode: { override: {} } },
        },
      },
      agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.117.1" },
      _meta: { steering: { supported: true } },
    });

    expect(caps.fork).toBe(true);
    expect(caps.resume).toBe(true);
    expect(caps.load).toBe(true);
    expect(caps.additionalDirs).toBe(true);
    expect(caps.systemPrompt).toBe("override");
    expect(caps.midTurnInject).toBe(true);
    expect(caps.promptQueueing).toBe(true);
    expect(caps.cancelSemantics).toBe("keep");
  });

  it("normalizes agy acp initialize capabilities", () => {
    const caps = deriveEngineCaps("antigravity", {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: {
          resume: {},
          load: {},
          additionalDirectories: {},
          fork: {},
        },
        mcpCapabilities: { http: true },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
    });

    expect(caps.systemPrompt).toBe("append");
    expect(caps.fork).toBe(true);
    expect(caps.resume).toBe(true);
    expect(caps.mcp).toEqual({ stdio: true, http: true, sse: false });
  });

  it("normalizes codex-acp v2.14.0 initialize capabilities", () => {
    const caps = deriveEngineCaps("codex", {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: {
          additionalDirectories: {},
          fork: {},
          resume: {},
        },
      },
      agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.14.0" },
      _meta: { steering: { supported: true } },
    });

    expect(caps.load).toBe(true);
    expect(caps.resume).toBe(true);
    expect(caps.fork).toBe(true);
    expect(caps.additionalDirs).toBe(true);
    expect(caps.systemPrompt).toBe("none");
    expect(caps.midTurnInject).toBe(true);
  });

  it("normalizes grok agent stdio initialize capabilities (no fork, cancelRewind)", () => {
    const caps = deriveEngineCaps("grok", {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: { list: {}, resume: {}, close: {} },
      },
      _meta: { agentVersion: "2.0.5", cancelRewind: true },
    });

    expect(caps.fork).toBe(false);
    expect(caps.additionalDirs).toBe(false);
    expect(caps.systemPrompt).toBe("none");
    expect(caps.cancelSemantics).toBe("rewind");
    expect(caps.modelSwitch).toBe("spawn-arg");
  });
});

describe("buildEngineSpawnSpec & getDefaultEngineSpawnSpec", () => {
  it("preserves claude and codex binary resolution without unsupported CLI flags", () => {
    const claudeDefault = getDefaultEngineSpawnSpec("claude");
    const claudeBuilt = buildEngineSpawnSpec("claude", {
      model: "claude-opus-4-6",
      effort: "high",
      additionalDirs: ["/tmp/extra"],
    });
    expect(claudeBuilt).toEqual(claudeDefault);
    expect(claudeBuilt.command).toContain("claude-agent-acp");
    expect(claudeBuilt.args).toEqual([]);
    expect(claudeBuilt.args).not.toContain("--bare");

    const codexDefault = getDefaultEngineSpawnSpec("codex");
    const codexBuilt = buildEngineSpawnSpec("codex", {
      model: "o3",
      effort: "medium",
    });
    expect(codexBuilt).toEqual(codexDefault);
    expect(codexBuilt.command).toContain("codex-acp");
    expect(codexBuilt.args).toEqual([]);
  });

  it("builds antigravity spawn args with --process-per-session and repeatable --add-dir", () => {
    const base = getDefaultEngineSpawnSpec("antigravity");
    expect(base).toEqual({
      engine: "antigravity",
      command: "agy",
      args: ["acp", "--stdio", "--process-per-session"],
    });

    const withDirs = buildEngineSpawnSpec("antigravity", {
      additionalDirs: ["/repo/shared", "  /repo/docs  ", ""],
    });
    expect(withDirs).toEqual({
      engine: "antigravity",
      command: "agy",
      args: [
        "acp",
        "--stdio",
        "--process-per-session",
        "--add-dir",
        "/repo/shared",
        "--add-dir",
        "/repo/docs",
      ],
    });
  });

  it("places grok --no-leader, -m, and --reasoning-effort strictly BEFORE stdio", () => {
    const base = getDefaultEngineSpawnSpec("grok");
    expect(base).toEqual({
      engine: "grok",
      command: "grok",
      args: ["agent", "--no-leader", "stdio"],
    });

    const withModelOnly = buildEngineSpawnSpec("grok", { model: "grok-4" });
    expect(withModelOnly.args).toEqual(["agent", "--no-leader", "-m", "grok-4", "stdio"]);

    const withEffortOnly = buildEngineSpawnSpec("grok", { effort: "high" });
    expect(withEffortOnly.args).toEqual([
      "agent",
      "--no-leader",
      "--reasoning-effort",
      "high",
      "stdio",
    ]);

    const withBoth = buildEngineSpawnSpec("grok", {
      model: " grok-4-fast ",
      effort: " medium ",
      additionalDirs: ["/ignored/by/grok"],
    });
    expect(withBoth).toEqual({
      engine: "grok",
      command: "grok",
      args: ["agent", "--no-leader", "-m", "grok-4-fast", "--reasoning-effort", "medium", "stdio"],
    });
    expect(withBoth.args.at(-1)).toBe("stdio");
    expect(withBoth.args.indexOf("--no-leader")).toBeLessThan(withBoth.args.indexOf("stdio"));
    expect(withBoth.args.indexOf("-m")).toBeLessThan(withBoth.args.indexOf("stdio"));
    expect(withBoth.args.indexOf("--reasoning-effort")).toBeLessThan(
      withBoth.args.indexOf("stdio"),
    );
  });
});

describe("EngineSpawnStagger", () => {
  it("defaults to 250-500ms spacing per engine", async () => {
    const nowMs = 1_000;
    const sleeps: number[] = [];
    const stagger = new EngineSpawnStagger({
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
    });

    const first = await stagger.waitTurn("antigravity");
    const second = await stagger.waitTurn("antigravity");

    expect(first).toBe(0);
    expect(second).toBeGreaterThanOrEqual(DEFAULT_SPAWN_STAGGER_MIN_MS);
    expect(second).toBeLessThanOrEqual(DEFAULT_SPAWN_STAGGER_MAX_MS);
    expect(sleeps).toEqual([second]);
  });

  it("spaces concurrent launches for the same engine without blocking other engines", async () => {
    let nowMs = 5_000;
    const sleeps: number[] = [];
    const stagger = new EngineSpawnStagger({
      minSpacingMs: 300,
      maxSpacingMs: 300,
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const [a1, a2, a3, g1, g2] = await Promise.all([
      stagger.waitTurn("antigravity"),
      stagger.waitTurn("antigravity"),
      stagger.waitTurn("antigravity"),
      stagger.waitTurn("grok"),
      stagger.waitTurn("grok"),
    ]);

    expect([a1, a2, a3]).toEqual([0, 300, 600]);
    expect([g1, g2]).toEqual([0, 300]);
    expect(sleeps).toEqual([300, 600, 300]);

    // Advancing clock beyond the reserved window yields zero delay again
    nowMs = 10_000;
    expect(await stagger.waitTurn("antigravity")).toBe(0);

    // run() and reset() helpers
    const result = await stagger.run("claude", () => "spawned");
    expect(result).toBe("spawned");
    expect(await stagger.waitTurn("claude")).toBe(300);
    stagger.reset("claude");
    expect(await stagger.waitTurn("claude")).toBe(0);
  });
});

it.each(["promptCapabilities", "prompt_capabilities"])("%s の送信能力を読み取る", (key) => {
  expect(
    deriveEngineCaps("codex", {
      agentCapabilities: { [key]: { image: true, audio: false, embedded_context: true } },
    }).promptCapabilities,
  ).toEqual({ image: true, audio: false, embeddedContext: true });
});
