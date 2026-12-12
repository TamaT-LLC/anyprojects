import { describe, expect, it } from "vitest";
import {
  buildEngineSpawnSpec,
  classifyAcpStdoutLine,
  DEFAULT_SPAWN_STAGGER_MAX_MS,
  DEFAULT_SPAWN_STAGGER_MIN_MS,
  deriveEngineCaps,
  EngineSpawnStagger,
  getDefaultEngineSpawnSpec,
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
