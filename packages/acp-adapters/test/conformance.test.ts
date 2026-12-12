import { describe, expect, it } from "vitest";
import { classifyAcpStdoutLine, deriveEngineCaps } from "../src/index.js";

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
