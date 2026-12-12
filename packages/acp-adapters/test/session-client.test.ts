import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AcpEngineError,
  type AcpProcessSpawner,
  AcpSessionClient,
  type AcpSessionEvent,
  AuthExpiredError,
  classifyAcpError,
  type EngineSpawnSpec,
  ProcessCrashedError,
  QuotaExceededError,
  UnknownEngineError,
} from "../src/index.js";

/**
 * Deterministic mock ACP v1 subprocess script driven via stdin/stdout JSON-RPC 2.0.
 * Behavior can be customized via MOCK_SCENARIO env var.
 */
const MOCK_ACP_SERVER_SCRIPT = String.raw`
const readline = require("node:readline");

const scenario = process.env.MOCK_SCENARIO || "default";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

let activePromptId = null;
let waitingForExtReply = false;
let pendingInitId = null;
let waitingPermissionId = null;
let permissionMode = null;
let recordedMcpServers = null;

if (scenario === "pre_init_vendor") {
  process.stdout.write("Starting mock grok engine banner...\n");
  process.stdout.write("Debug: loading config\n");
  send({
    jsonrpc: "2.0",
    method: "_x.ai/settings/update",
    params: { dock_enabled: true, version: "2.0.5" },
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Handle response from client to agent-initiated request
  if (msg.id !== undefined && !msg.method) {
    if (msg.id === 9001 && waitingForExtReply) {
      waitingForExtReply = false;
      send({
        jsonrpc: "2.0",
        id: pendingInitId,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "mock-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
          _meta: {
            extReplyCode: msg.error ? msg.error.code : null,
          },
        },
      });
      return;
    }

    if (msg.id === 9002) {
      // Response to unknown non-underscore request (e.g. terminal/create)
      if (activePromptId !== null) {
        const pid = activePromptId;
        activePromptId = null;
        send({
          jsonrpc: "2.0",
          id: pid,
          result: {
            stopReason: "end_turn",
            _meta: { unknownReqErrorCode: msg.error ? msg.error.code : null },
          },
        });
      }
      return;
    }

    if (msg.id === waitingPermissionId) {
      const outcome = msg.result && msg.result.outcome ? msg.result.outcome : null;
      waitingPermissionId = null;

      if (permissionMode === "shutdown_observe") {
        // Emit vendor notification reporting what outcome arrived before shutdown
        send({
          jsonrpc: "2.0",
          method: "_mock/permission_outcome",
          params: { outcome },
        });
        return;
      }

      if (activePromptId !== null) {
        const pid = activePromptId;
        activePromptId = null;
        if (outcome && outcome.outcome === "cancelled") {
          send({
            jsonrpc: "2.0",
            id: pid,
            result: { stopReason: "cancelled", _meta: { permissionOutcome: outcome } },
          });
        } else if (outcome && outcome.outcome === "selected" && outcome.optionId === "reject_once") {
          send({
            jsonrpc: "2.0",
            id: pid,
            result: { stopReason: "refusal", _meta: { permissionOutcome: outcome } },
          });
        } else {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "sess-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Approved: " + (outcome ? outcome.optionId : "none") },
              },
            },
          });
          send({
            jsonrpc: "2.0",
            id: pid,
            result: { stopReason: "end_turn", _meta: { permissionOutcome: outcome } },
          });
        }
      }
      return;
    }
    return;
  }

  switch (msg.method) {
    case "initialize": {
      if (scenario === "unknown_ext_request") {
        pendingInitId = msg.id;
        waitingForExtReply = true;
        send({
          jsonrpc: "2.0",
          id: 9001,
          method: "_vendor/secretHandshake",
          params: { challenge: "abc" },
        });
        return;
      }
      if (scenario === "pre_init_vendor") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              mcpCapabilities: { http: true, sse: true },
              sessionCapabilities: { list: {}, resume: {}, close: {} },
            },
            _meta: { agentVersion: "2.0.5", cancelRewind: true },
          },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "mock-acp-agent", version: "1.2.3" },
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true, sse: false },
            sessionCapabilities: { fork: {}, resume: {}, additionalDirectories: {} },
          },
          _meta: { steering: { supported: true } },
        },
      });
      return;
    }

    case "session/new": {
      recordedMcpServers = msg.params ? msg.params.mcpServers : null;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-1",
          _meta: { receivedMcpServers: recordedMcpServers },
        },
      });
      return;
    }

    case "session/load": {
      const sid = msg.params.sessionId;
      // Replay 5 historical updates before responding to session/load
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "old thought" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "old-tc-1",
            name: "read_file",
            title: "Read old file",
            kind: "read",
            status: "in_progress",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "old-tc-1",
            status: "completed",
            rawOutput: { lines: 10 },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "old reply" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "usage_update",
            used: 500,
            size: 100000,
          },
        },
      });

      // Send session/load response AND immediately follow with a live notification
      // in the exact same stdout write to test chunk-boundary replay flag reset!
      const loadResponse = JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { modes: { currentModeId: "default" } },
      });
      const immediateLive = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "live-after-load" },
          },
        },
      });
      process.stdout.write(loadResponse + "\n" + immediateLive + "\n");
      return;
    }

    case "session/prompt": {
      const sid = msg.params.sessionId;
      const text =
        msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text
          ? msg.params.prompt[0].text
          : "";

      if (text === "STREAM_ALL") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Thinking..." },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-42",
              name: "read_file",
              title: "Read package.json",
              kind: "read",
              status: "in_progress",
              rawInput: { path: "package.json" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-42",
              status: "in_progress",
              content: [{ type: "text", text: "reading..." }],
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-42",
              status: "completed",
              rawOutput: { ok: true },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Hello, " },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "world!" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "usage_update",
              used: 1234,
              size: 200000,
              cost: { amount: 0.015, currency: "USD" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
        return;
      }

      if (text === "NEED_PERMISSION" || text === "NEED_PERMISSION_SHUTDOWN") {
        activePromptId = msg.id;
        waitingPermissionId = 500;
        permissionMode = text === "NEED_PERMISSION_SHUTDOWN" ? "shutdown_observe" : "normal";
        send({
          jsonrpc: "2.0",
          id: 500,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-perm-1",
              name: "bash",
              title: "Run rm -rf /tmp/demo",
              kind: "execute",
              rawInput: { command: "rm -rf /tmp/demo" },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return;
      }

      if (text === "AUTO_ALLOW_MCP") {
        activePromptId = msg.id;
        waitingPermissionId = 501;
        permissionMode = "normal";
        send({
          jsonrpc: "2.0",
          id: 501,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-mcp-1",
              name: "mcp__anyprojects__spawn_worker",
              title: "Spawn worker",
              kind: "other",
              _meta: { mcpServer: "anyprojects" },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return;
      }

      if (text === "UNKNOWN_CLIENT_REQUEST") {
        activePromptId = msg.id;
        send({
          jsonrpc: "2.0",
          id: 9002,
          method: "terminal/create",
          params: { sessionId: sid, command: "echo hi" },
        });
        return;
      }

      if (text === "FAIL_QUOTA_EXIT") {
        process.stderr.write("Error 429 Too Many Requests: API quota exceeded\n");
        process.exit(1);
      }

      if (text === "FAIL_AUTH_EXIT") {
        process.stderr.write("Authentication failed: OAuth token expired. Please run agy acp --login\n");
        process.exit(1);
      }

      if (text === "FAIL_CRASH_EXIT") {
        process.stderr.write("fatal: unexpected runtime failure\n");
        process.exit(139);
      }

      if (text === "FAIL_UNKNOWN_RPC") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32099,
            message: "opaque engine internal state mismatch",
          },
        });
        return;
      }

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "echo:" + text },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    case "session/cancel": {
      // If prompt is still active and NOT blocked on permission, end it as cancelled
      if (activePromptId !== null && waitingPermissionId === null) {
        const pid = activePromptId;
        activePromptId = null;
        send({
          jsonrpc: "2.0",
          id: pid,
          result: { stopReason: "cancelled" },
        });
      }
      return;
    }
  }
});
`;

function createMockSpec(
  engine: "claude" | "codex" | "antigravity" | "grok" = "claude",
): EngineSpawnSpec {
  return {
    engine,
    command: process.execPath,
    args: ["-e", MOCK_ACP_SERVER_SCRIPT],
  };
}

const activeClients: AcpSessionClient[] = [];

function trackClient(client: AcpSessionClient): AcpSessionClient {
  activeClients.push(client);
  return client;
}

afterEach(async () => {
  while (activeClients.length > 0) {
    const client = activeClients.pop();
    if (client) {
      await client.close();
    }
  }
});

describe("AcpSessionClient", () => {
  it("absorbs pre-initialize non-JSON banners and _x.ai/... vendor notifications without failing", async () => {
    const events: AcpSessionEvent[] = [];
    const client = trackClient(
      new AcpSessionClient({
        engine: "grok",
        cwd: process.cwd(),
        spec: createMockSpec("grok"),
        env: { MOCK_SCENARIO: "pre_init_vendor" },
        onEvent: (event) => events.push(event),
      }),
    );

    const { caps } = await client.initialize();

    expect(caps.engine).toBe("grok");
    expect(caps.agentVersion).toBe("2.0.5");
    expect(caps.cancelSemantics).toBe("rewind");
    expect(caps.fork).toBe(false);
    expect(caps.load).toBe(true);
    expect(caps.modelSwitch).toBe("spawn-arg");

    expect(client.getDiagnostics()).toEqual([
      "Starting mock grok engine banner...",
      "Debug: loading config",
    ]);

    expect(events).toContainEqual({
      type: "ExtNotification",
      engine: "grok",
      method: "_x.ai/settings/update",
      params: { dock_enabled: true, version: "2.0.5" },
    });
  });

  it("immediately replies -32601 to unknown _-prefixed vendor requests and unknown client requests", async () => {
    const client = trackClient(
      new AcpSessionClient({
        engine: "claude",
        cwd: process.cwd(),
        spec: createMockSpec("claude"),
        env: { MOCK_SCENARIO: "unknown_ext_request" },
      }),
    );

    const init = await client.initialize();
    const meta = init.rawResult["_meta"] as Record<string, unknown>;
    expect(meta["extReplyCode"]).toBe(-32601);

    await client.newSession();
    const promptRes = await client.prompt({ prompt: "UNKNOWN_CLIENT_REQUEST" });
    expect(promptRes.stopReason).toBe("end_turn");
    expect((promptRes.rawResult["_meta"] as Record<string, unknown>)["unknownReqErrorCode"]).toBe(
      -32601,
    );
  });

  it("streams text, thought, tool calls, usage, and TurnEnded across session/new + session/prompt", async () => {
    const events: AcpSessionEvent[] = [];
    const client = trackClient(
      new AcpSessionClient({
        engine: "codex",
        cwd: process.cwd(),
        spec: createMockSpec("codex"),
        onEvent: (event) => events.push(event),
      }),
    );

    await client.initialize();
    const session = await client.newSession({
      mcpServers: [
        {
          name: "anyprojects",
          command: "/usr/local/bin/mcp-bridge",
          args: ["--stdio"],
          env: {
            ANYPROJECTS_CONTROL_SOCK: "/tmp/control.sock",
            ANYPROJECTS_CAP_TOKEN: "secret-token",
          },
        },
      ],
    });

    expect(session.sessionId).toBe("sess-1");
    expect(client.getSessionId()).toBe("sess-1");
    // Verify MCP server env Record was normalized into ACP v1 EnvVariable[] format
    const receivedMcp = (session.rawResult["_meta"] as Record<string, unknown>)[
      "receivedMcpServers"
    ];
    expect(receivedMcp).toEqual([
      {
        name: "anyprojects",
        command: "/usr/local/bin/mcp-bridge",
        args: ["--stdio"],
        env: [
          { name: "ANYPROJECTS_CONTROL_SOCK", value: "/tmp/control.sock" },
          { name: "ANYPROJECTS_CAP_TOKEN", value: "secret-token" },
        ],
      },
    ]);

    const result = await client.prompt({ prompt: "STREAM_ALL" });
    expect(result.stopReason).toBe("end_turn");

    expect(events).toEqual([
      { type: "ThoughtDelta", sessionId: "sess-1", text: "Thinking..." },
      {
        type: "ToolCallStarted",
        sessionId: "sess-1",
        toolCallId: "tc-42",
        toolName: "read_file",
        title: "Read package.json",
        toolKind: "read",
        status: "in_progress",
        rawInput: { path: "package.json" },
      },
      {
        type: "ToolCallUpdated",
        sessionId: "sess-1",
        toolCallId: "tc-42",
        toolName: "read_file",
        title: "Read package.json",
        toolKind: "read",
        status: "in_progress",
        content: [{ type: "text", text: "reading..." }],
      },
      {
        type: "ToolCallCompleted",
        sessionId: "sess-1",
        toolCallId: "tc-42",
        toolName: "read_file",
        title: "Read package.json",
        toolKind: "read",
        status: "completed",
        rawOutput: { ok: true },
      },
      { type: "TextDelta", sessionId: "sess-1", text: "Hello, " },
      { type: "TextDelta", sessionId: "sess-1", text: "world!" },
      {
        type: "UsageUpdated",
        sessionId: "sess-1",
        used: 1234,
        size: 200000,
        cost: { amount: 0.015, currency: "USD" },
      },
      { type: "TurnEnded", sessionId: "sess-1", stopReason: "end_turn" },
    ]);
  });

  it("handles session/request_permission approve, deny, auto-allow for anyprojects MCP, and auto-cancel on session/cancel", async () => {
    const events: AcpSessionEvent[] = [];
    const client = trackClient(
      new AcpSessionClient({
        engine: "claude",
        cwd: process.cwd(),
        spec: createMockSpec("claude"),
        onEvent: (event) => events.push(event),
      }),
    );

    await client.initialize();
    await client.newSession();

    // 1. Approve flow
    const approveWait = new Promise<string>((resolve) => {
      const off = client.onEvent((event) => {
        if (event.type === "PermissionRequested") {
          off();
          resolve(event.requestId);
        }
      });
    });

    const approvePrompt = client.prompt({ prompt: "NEED_PERMISSION" });
    const approveReqId = await approveWait;
    expect(client.getPendingPermissionIds()).toEqual([approveReqId]);
    expect(client.resolvePermission(approveReqId, { decision: "approve" })).toBe(true);
    expect(client.getPendingPermissionIds()).toEqual([]);

    const approveResult = await approvePrompt;
    expect(approveResult.stopReason).toBe("end_turn");
    expect(
      (approveResult.rawResult["_meta"] as Record<string, unknown>)["permissionOutcome"],
    ).toEqual({
      outcome: "selected",
      optionId: "allow_once",
    });

    // 2. Deny flow
    const denyWait = new Promise<string>((resolve) => {
      const off = client.onEvent((event) => {
        if (event.type === "PermissionRequested") {
          off();
          resolve(event.requestId);
        }
      });
    });

    const denyPrompt = client.prompt({ prompt: "NEED_PERMISSION" });
    const denyReqId = await denyWait;
    expect(client.resolvePermission(denyReqId, { decision: "deny" })).toBe(true);

    const denyResult = await denyPrompt;
    expect(denyResult.stopReason).toBe("refusal");
    expect((denyResult.rawResult["_meta"] as Record<string, unknown>)["permissionOutcome"]).toEqual(
      {
        outcome: "selected",
        optionId: "reject_once",
      },
    );

    // 3. Auto-cancel pending permission on session/cancel (agent must not hang!)
    const cancelWait = new Promise<string>((resolve) => {
      const off = client.onEvent((event) => {
        if (event.type === "PermissionRequested") {
          off();
          resolve(event.requestId);
        }
      });
    });

    const cancelPrompt = client.prompt({ prompt: "NEED_PERMISSION" });
    const cancelReqId = await cancelWait;
    expect(client.getPendingPermissionIds()).toEqual([cancelReqId]);

    await client.cancel();
    expect(client.getPendingPermissionIds()).toEqual([]);

    const cancelResult = await cancelPrompt;
    expect(cancelResult.stopReason).toBe("cancelled");
    expect(
      (cancelResult.rawResult["_meta"] as Record<string, unknown>)["permissionOutcome"],
    ).toEqual({
      outcome: "cancelled",
    });

    // 4. Built-in "anyprojects" MCP server auto-allow (does not emit PermissionRequested)
    const permEventsBefore = events.filter((e) => e.type === "PermissionRequested").length;
    const mcpResult = await client.prompt({ prompt: "AUTO_ALLOW_MCP" });
    expect(mcpResult.stopReason).toBe("end_turn");
    expect((mcpResult.rawResult["_meta"] as Record<string, unknown>)["permissionOutcome"]).toEqual({
      outcome: "selected",
      optionId: "allow_once",
    });
    expect(events.filter((e) => e.type === "PermissionRequested").length).toBe(permEventsBefore);
  });

  it("auto-cancels pending permissions during shutdown/close", async () => {
    const events: AcpSessionEvent[] = [];
    const client = trackClient(
      new AcpSessionClient({
        engine: "claude",
        cwd: process.cwd(),
        spec: createMockSpec("claude"),
        onEvent: (event) => events.push(event),
      }),
    );

    await client.initialize();
    await client.newSession();

    const permArrived = new Promise<string>((resolve) => {
      const off = client.onEvent((event) => {
        if (event.type === "PermissionRequested") {
          off();
          resolve(event.requestId);
        }
      });
    });

    const promptPromise = client.prompt({ prompt: "NEED_PERMISSION_SHUTDOWN" });
    // Prevent unhandled rejection warning when close() rejects in-flight prompt
    promptPromise.catch(() => {});

    const reqId = await permArrived;
    expect(client.getPendingPermissionIds()).toEqual([reqId]);

    await client.shutdown();
    expect(client.getPendingPermissionIds()).toEqual([]);
    expect(client.isClosed()).toBe(true);
    expect(events).toContainEqual({
      type: "ExtNotification",
      engine: "claude",
      method: "_mock/permission_outcome",
      params: { outcome: { outcome: "cancelled" } },
    });
    await expect(promptPromise).rejects.toBeInstanceOf(ProcessCrashedError);
  });

  it("suppresses replayed session/update notifications during session/load and resumes live events immediately after", async () => {
    const events: AcpSessionEvent[] = [];
    const client = trackClient(
      new AcpSessionClient({
        engine: "claude",
        cwd: process.cwd(),
        spec: createMockSpec("claude"),
        onEvent: (event) => events.push(event),
      }),
    );

    await client.initialize();
    const loadResult = await client.loadSession({ sessionId: "existing-sess-99" });

    expect(loadResult.sessionId).toBe("existing-sess-99");
    expect(loadResult.replayedUpdateCount).toBe(5);
    expect(client.getSessionId()).toBe("existing-sess-99");

    // Only the live event sent AFTER session/load response in the same stdout chunk should appear;
    // all 5 replayed historical notifications must be suppressed!
    expect(events).toEqual([
      { type: "TextDelta", sessionId: "existing-sess-99", text: "live-after-load" },
    ]);

    // Subsequent prompt emits normally
    const promptRes = await client.prompt({ prompt: "follow-up" });
    expect(promptRes.stopReason).toBe("end_turn");
    expect(events).toEqual([
      { type: "TextDelta", sessionId: "existing-sess-99", text: "live-after-load" },
      { type: "TextDelta", sessionId: "existing-sess-99", text: "echo:follow-up" },
      { type: "TurnEnded", sessionId: "existing-sess-99", stopReason: "end_turn" },
    ]);
  });

  it("supports custom process spawner injection (spec, env, cwd) => ChildProcess", async () => {
    const spawnerSpy = vi.fn<AcpProcessSpawner>((spec, env, cwd) =>
      spawn(spec.command, [...spec.args], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );

    const spec = createMockSpec("antigravity");
    const client = trackClient(
      new AcpSessionClient({
        engine: "antigravity",
        cwd: process.cwd(),
        spec,
        env: { CUSTOM_SHIM_MARKER: "yes" },
        spawner: spawnerSpy,
      }),
    );

    await client.initialize();
    expect(spawnerSpy).toHaveBeenCalledTimes(1);
    const callArgs = spawnerSpy.mock.calls[0];
    expect(callArgs?.[0]).toEqual(spec);
    expect(callArgs?.[1]["CUSTOM_SHIM_MARKER"]).toBe("yes");
    expect(callArgs?.[2]).toBe(process.cwd());
    expect(client.getPid()).toBeTypeOf("number");
  });

  it("classifies subprocess and JSON-RPC errors into QuotaExceededError, AuthExpiredError, ProcessCrashedError, and UnknownEngineError", async () => {
    // 1. Subprocess QuotaExceededError (stderr + exit 1)
    {
      const errors: AcpEngineError[] = [];
      const client = trackClient(
        new AcpSessionClient({
          engine: "claude",
          cwd: process.cwd(),
          spec: createMockSpec("claude"),
          onError: (err) => errors.push(err),
        }),
      );
      await client.initialize();
      await client.newSession();
      await expect(client.prompt({ prompt: "FAIL_QUOTA_EXIT" })).rejects.toBeInstanceOf(
        QuotaExceededError,
      );
      expect(errors[0]?.kind).toBe("QuotaExceededError");
    }

    // 2. Subprocess AuthExpiredError (stderr + exit 1)
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "antigravity",
          cwd: process.cwd(),
          spec: createMockSpec("antigravity"),
        }),
      );
      await client.initialize();
      await client.newSession();
      await expect(client.prompt({ prompt: "FAIL_AUTH_EXIT" })).rejects.toBeInstanceOf(
        AuthExpiredError,
      );
    }

    // 3. Subprocess ProcessCrashedError (non-zero exit 139 without quota/auth stderr)
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "codex",
          cwd: process.cwd(),
          spec: createMockSpec("codex"),
        }),
      );
      await client.initialize();
      await client.newSession();
      await expect(client.prompt({ prompt: "FAIL_CRASH_EXIT" })).rejects.toBeInstanceOf(
        ProcessCrashedError,
      );
    }

    // 4. JSON-RPC UnknownEngineError
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "grok",
          cwd: process.cwd(),
          spec: createMockSpec("grok"),
        }),
      );
      await client.initialize();
      await client.newSession();
      await expect(client.prompt({ prompt: "FAIL_UNKNOWN_RPC" })).rejects.toBeInstanceOf(
        UnknownEngineError,
      );
    }
  });

  it("unit-tests classifyAcpError directly across all four error kinds", () => {
    const quota = classifyAcpError({
      engine: "claude",
      stderr: "HTTP 429 rate_limit_error: please try again later",
      exitCode: 1,
    });
    expect(quota).toBeInstanceOf(QuotaExceededError);
    expect(quota.kind).toBe("QuotaExceededError");

    const auth = classifyAcpError({
      engine: "antigravity",
      stderr: "401 Unauthorized: refresh token expired",
      exitCode: 1,
    });
    expect(auth).toBeInstanceOf(AuthExpiredError);
    expect(auth.kind).toBe("AuthExpiredError");

    const crash = classifyAcpError({
      engine: "codex",
      message: "Process terminated",
      signal: "SIGSEGV",
    });
    expect(crash).toBeInstanceOf(ProcessCrashedError);
    expect(crash.kind).toBe("ProcessCrashedError");

    const unknown = classifyAcpError({
      engine: "grok",
      message: "Unexpected schema mismatch",
      rpcCode: -32603,
    });
    expect(unknown).toBeInstanceOf(UnknownEngineError);
    expect(unknown.kind).toBe("UnknownEngineError");
  });
});
