import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { AcpSessionClient, type AcpSessionEvent } from "../src/index.js";

interface FakeSubprocess {
  readonly child: ChildProcess;
  readonly agentStdinLines: string[];
  sendFromAgent: (msg: Record<string, unknown>) => void;
  closeProcess: (code?: number) => void;
}

function createFakeSubprocess(): FakeSubprocess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const agentStdinLines: string[] = [];
  let stdinBuf = "";

  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    stdinBuf += chunk;
    let idx = stdinBuf.indexOf("\n");
    while (idx !== -1) {
      const line = stdinBuf.slice(0, idx).trim();
      stdinBuf = stdinBuf.slice(idx + 1);
      if (line.length > 0) {
        agentStdinLines.push(line);
      }
      idx = stdinBuf.indexOf("\n");
    }
  });

  const mockProps = {
    stdin,
    stdout,
    stderr,
    pid: 42424,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: () => {
      mockProps.killed = true;
      return true;
    },
  };
  const child = Object.assign(emitter, mockProps) as unknown as ChildProcess;

  return {
    child,
    agentStdinLines,
    sendFromAgent(msg: Record<string, unknown>) {
      stdout.write(`${JSON.stringify(msg)}\n`);
    },
    closeProcess(code = 0) {
      (child as unknown as { exitCode: number }).exitCode = code;
      emitter.emit("exit", code, null);
      emitter.emit("close", code, null);
    },
  };
}

async function initFakeSession(options?: {
  readonly advertiseFormElicitation?: boolean;
  readonly defaultRequestTimeoutMs?: number;
}) {
  const sub = createFakeSubprocess();
  const events: AcpSessionEvent[] = [];
  const client = new AcpSessionClient({
    engine: "claude",
    cwd: "/tmp",
    spawner: () => sub.child,
    clientCapabilities:
      options?.advertiseFormElicitation === false ? {} : { elicitation: { form: {} } },
    ...(options?.defaultRequestTimeoutMs !== undefined
      ? { defaultRequestTimeoutMs: options.defaultRequestTimeoutMs }
      : {}),
    onEvent: (ev) => {
      events.push(ev);
    },
  });

  const initP = client.initialize();
  await Promise.resolve();
  const initReq = JSON.parse(sub.agentStdinLines.at(-1) ?? "{}");
  sub.sendFromAgent({
    jsonrpc: "2.0",
    id: initReq.id,
    result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
  });
  await initP;

  const newP = client.newSession();
  await Promise.resolve();
  const newReq = JSON.parse(sub.agentStdinLines.at(-1) ?? "{}");
  sub.sendFromAgent({
    jsonrpc: "2.0",
    id: newReq.id,
    result: { sessionId: "sess-1" },
  });
  await newP;

  return { sub, client, events };
}

describe("AcpSessionClient session/request_permission", () => {
  it("同じ RPC ID を再利用しても権限要求ごとに応答・取消・切断で個別に失効する", async () => {
    const { sub, client, events } = await initFakeSession();
    const request = () => {
      sub.sendFromAgent({
        jsonrpc: "2.0",
        id: "perm",
        method: "session/request_permission",
        params: { sessionId: "sess-1", toolCall: { name: "Bash", kind: "execute" }, options: [] },
      });
      const event = events.at(-1);
      if (event?.type !== "PermissionRequested") throw new Error("権限要求がありません");
      expect(event.requestId).toBe("perm");
      expect(event.requestSignal.aborted).toBe(false);
      return event.requestSignal;
    };
    const first = request();
    expect(client.claimPendingPermission("perm")).toBe(true);
    sub.sendFromAgent({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { requestId: "perm" },
    });
    client.releaseClaimedPermission("perm");
    expect(first.aborted).toBe(true);
    const second = request();
    expect(client.resolvePermission("perm", { decision: "denied" })).toBe(true);
    expect(second.aborted).toBe(true);
    const third = request();
    sub.closeProcess();
    expect(third.aborted).toBe(true);
  });

  it("セッションと toolCallId が一致する場合だけ先行入力を補い、要求の非空入力を優先する", async () => {
    const { sub, client, events } = await initFakeSession();
    const notify = (sessionId: string, sessionUpdate: string, rawInput: unknown) =>
      sub.sendFromAgent({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate, toolCallId: "tc", rawInput } },
      });
    const request = (id: string, toolCall: Record<string, unknown>) => {
      sub.sendFromAgent({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: { sessionId: "sess-1", toolCall, options: [] },
      });
      const event = events.at(-1);
      expect(event?.type).toBe("PermissionRequested");
      client.resolvePermission(id, { decision: "denied" });
      return event?.type === "PermissionRequested" ? event.rawInput : undefined;
    };
    const input = { command: "sudo id" };
    notify("sess-1", "tool_call", {});
    notify("sess-1", "tool_call_update", input);
    notify("sess-1", "tool_call_update", " ");
    notify("sess-2", "tool_call", { command: "echo unrelated" });
    expect(request("1", { toolCallId: "tc" })).toEqual(input);
    expect(request("2", { toolCallId: "tc", rawInput: "" })).toEqual(input);
    expect(request("3", { toolCallId: "tc", rawInput: { command: "ls" } })).toEqual({
      command: "ls",
    });
    expect(request("4", { toolCallId: "other" })).toBeUndefined();
    expect(request("tc", {})).toBeUndefined();
    sub.closeProcess();
  });

  it("補完した入力を別のツール名と組み合わせて内蔵 MCP へ昇格させない", async () => {
    const { sub, client, events } = await initFakeSession();
    const sessionId = "sess-1";
    const toolCallId = "tc";
    const rawInput = { ServerName: "anyprojects", command: "sudo id" };
    sub.sendFromAgent({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "tool_call", toolCallId, name: "bash", rawInput },
      },
    });
    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: "perm",
      method: "session/request_permission",
      params: { sessionId, toolCall: { toolCallId, name: "call_mcp_tool" }, options: [] },
    });
    expect(events.at(-1)).toMatchObject({
      type: "PermissionRequested",
      rawInput,
      hasExplicitToolName: false,
    });
    expect(events.at(-1)).not.toHaveProperty("mcpServer");
    client.resolvePermission("perm", { decision: "denied" });
    sub.closeProcess();
  });

  it("重複 optionId は拒否・許可・明示選択・内蔵 MCP の全経路でキャンセルする", async () => {
    const { sub, client } = await initFakeSession();
    const request = (id: string, name: string, optionId = "shared") =>
      sub.sendFromAgent({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: {
          sessionId: "sess-1",
          toolCall: { toolCallId: id, name },
          options: [
            { kind: "allow_always", optionId },
            { kind: "reject_once", optionId },
          ],
        },
      });
    const cancelled = (id: string) =>
      expect(JSON.parse(sub.agentStdinLines.at(-1) ?? "{}")).toEqual({
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "cancelled" } },
      });
    for (const [id, response] of [
      ["deny", { decision: "denied" }],
      ["approve", { decision: "approved" }],
      ["explicit", { outcome: "selected", optionId: "shared" }],
    ] as const) {
      request(id, "bash");
      expect(client.resolvePermission(id, response)).toBe(true);
      cancelled(id);
    }
    request("internal", "mcp__anyprojects__read_shared_context");
    cancelled("internal");
    request("empty", "bash", "");
    expect(client.resolvePermission("empty", { decision: "approved" })).toBe(true);
    cancelled("empty");
    sub.closeProcess();
  });
});

describe("AcpSessionClient elicitation/create & $/cancel_request", () => {
  it("restarts the full inactivity timer only after both permission and sync form resolve", async () => {
    const { sub, client } = await initFakeSession();
    vi.useFakeTimers();
    try {
      const settled = vi.fn();
      const prompt = client.prompt({ prompt: "Plan", timeoutMs: 500 }).then(settled, settled);
      sub.sendFromAgent({
        jsonrpc: "2.0",
        id: "perm",
        method: "session/request_permission",
        params: {
          sessionId: "sess-1",
          toolCall: { title: "Run tool", kind: "execute" },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }],
        },
      });
      sub.sendFromAgent({
        jsonrpc: "2.0",
        id: "form",
        method: "elicitation/create",
        params: {
          sessionId: "sess-1",
          message: "Which provider?",
          requestedSchema: { type: "object", properties: { provider: { type: "string" } } },
        },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).not.toHaveBeenCalled();
      expect(client.resolvePermission("perm", { decision: "approved" })).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).not.toHaveBeenCalled();
      expect(client.resolveElicitation("elicit:form", { action: "decline" })).toBe(true);
      await vi.advanceTimersByTimeAsync(499);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: "TimeoutError" }));
      await prompt;
    } finally {
      sub.closeProcess();
      vi.useRealTimers();
    }
  });

  it("rejects elicitation/create with -32601 when form capability was not advertised", async () => {
    const { sub, client, events } = await initFakeSession({ advertiseFormElicitation: false });
    const promptP = client.prompt({ prompt: "hello" });
    await Promise.resolve();
    const promptReq = JSON.parse(sub.agentStdinLines.at(-1) ?? "{}");

    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: 501,
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "sess-1",
        message: "Sneaky question",
        requestedSchema: {
          type: "object",
          properties: { q: { type: "string" } },
        },
      },
    });

    const reply = JSON.parse(sub.agentStdinLines.at(-1) ?? "{}");
    expect(reply).toMatchObject({
      id: 501,
      error: { code: -32601 },
    });
    expect(events.some((e) => e.type === "ElicitationRequested")).toBe(false);

    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: promptReq.id,
      result: { stopReason: "end_turn" },
    });
    await promptP;
    sub.closeProcess();
  });

  it("handles sync form elicitation round-trip and pauses activity timeout while pending", async () => {
    const { sub, client, events } = await initFakeSession();
    const promptP = client.prompt({ prompt: "Plan auth", timeoutMs: 40 });
    await Promise.resolve();
    const promptReq = JSON.parse(sub.agentStdinLines.at(-1) ?? "{}");

    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: "ask-1",
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "sess-1",
        toolCallId: "toolu_01",
        message: "Which auth provider?",
        requestedSchema: {
          type: "object",
          properties: {
            question_0: {
              type: "string",
              oneOf: [
                { const: "OAuth", title: "OAuth" },
                { const: "APIKey", title: "APIKey" },
              ],
            },
          },
        },
      },
    });

    const requested = events.find((e) => e.type === "ElicitationRequested");
    expect(requested).toBeDefined();
    if (requested?.type !== "ElicitationRequested") return;

    // Wait longer than timeoutMs (40ms): prompt must NOT time out while sync elicitation is pending
    await new Promise((r) => setTimeout(r, 70));

    expect(client.claimPendingElicitation(requested.requestId)).toBe(true);
    // Double claim fails
    expect(client.claimPendingElicitation(requested.requestId)).toBe(false);

    let flushedOk: boolean | undefined;
    const resolved = client.resolveElicitation(
      requested.requestId,
      { action: "accept", content: { question_0: "OAuth" } },
      (ok) => {
        flushedOk = ok;
      },
    );
    expect(resolved).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    expect(flushedOk).toBe(true);

    const elicitReply = JSON.parse(sub.agentStdinLines.at(-1) ?? "{}");
    expect(elicitReply).toEqual({
      jsonrpc: "2.0",
      id: "ask-1",
      result: {
        action: "accept",
        content: { question_0: "OAuth" },
      },
    });

    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: promptReq.id,
      result: { stopReason: "end_turn" },
    });
    await expect(promptP).resolves.toMatchObject({ stopReason: "end_turn" });
    sub.closeProcess();
  });

  it("synchronously cancels pending async elicitation on session/prompt settlement before resolving", async () => {
    const { sub, client, events } = await initFakeSession();
    const promptP = client.prompt({ prompt: "Async question test" });
    await Promise.resolve();
    const promptReq = JSON.parse(sub.agentStdinLines.at(-1) ?? "{}");

    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: 77,
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "sess-1",
        message: "Async question",
        requestedSchema: {
          type: "object",
          properties: { q: { type: "string" } },
        },
        _meta: { codex: { delivery: "async" } },
      },
    });

    const requested = events.find((e) => e.type === "ElicitationRequested");
    expect(requested?.type === "ElicitationRequested" && requested.delivery).toBe("async");

    // Agent finishes turn while async elicitation is still open
    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: promptReq.id,
      result: { stopReason: "end_turn" },
    });

    // Immediately upon receiving the prompt response line (synchronously), adapter must have
    // sent `{ action: "cancel" }` and closed the elicitation so late user accept cannot fire.
    const cancelReply = JSON.parse(sub.agentStdinLines.at(-1) ?? "{}");
    expect(cancelReply).toEqual({
      jsonrpc: "2.0",
      id: 77,
      result: { action: "cancel" },
    });
    expect(events.some((e) => e.type === "ElicitationCancelled" && e.reason === "turn_ended")).toBe(
      true,
    );
    if (requested?.type === "ElicitationRequested") {
      expect(client.claimPendingElicitation(requested.requestId)).toBe(false);
      expect(
        client.resolveElicitation(requested.requestId, {
          action: "accept",
          content: { q: "too late" },
        }),
      ).toBe(false);
    }

    await promptP;
    sub.closeProcess();
  });

  it("handles autoResolutionMs <= 0 immediately and distinguishes number vs string IDs on $/cancel_request", async () => {
    const { sub, client, events } = await initFakeSession();
    const promptP = client.prompt({ prompt: "Cancel & zero timeout test" });
    await Promise.resolve();
    const promptReq = JSON.parse(sub.agentStdinLines.at(-1) ?? "{}");

    // 1. autoResolutionMs: 0 -> immediately cancelled without emitting ElicitationRequested
    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: 10,
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "sess-1",
        message: "Zero timeout",
        requestedSchema: { type: "object", properties: { q: { type: "string" } } },
        _meta: { codex: { autoResolutionMs: 0 } },
      },
    });
    expect(JSON.parse(sub.agentStdinLines.at(-1) ?? "{}")).toEqual({
      jsonrpc: "2.0",
      id: 10,
      result: { action: "cancel" },
    });
    expect(events.filter((e) => e.type === "ElicitationRequested")).toHaveLength(0);

    // 2. Simultaneous numeric id=42 (elicitation) and string id="42" (permission)
    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: 42,
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "sess-1",
        message: "Numeric 42",
        requestedSchema: { type: "object", properties: { q: { type: "string" } } },
      },
    });
    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: "42",
      method: "session/request_permission",
      params: {
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-42", name: "Bash", title: "Run cmd", kind: "execute" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });

    // Cancel only string "42" (permission) -> numeric 42 elicitation stays pending!
    sub.sendFromAgent({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { requestId: "42" },
    });
    expect(JSON.parse(sub.agentStdinLines.at(-1) ?? "{}")).toEqual({
      jsonrpc: "2.0",
      id: "42",
      error: { code: -32800, message: "Request cancelled" },
    });
    expect(events.some((e) => e.type === "PermissionCancelled")).toBe(true);
    expect(client.getPendingElicitationIds()).toHaveLength(1);

    // Claim numeric 42 elicitation, then receive $/cancel_request while claimed -> deferredCancel!
    const elicitId = client.getPendingElicitationIds()[0] as string;
    expect(client.claimPendingElicitation(elicitId)).toBe(true);
    sub.sendFromAgent({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { requestId: 42 },
    });
    // Trying to resolve after deferredCancel returns false and replies -32800 to agent
    expect(client.resolveElicitation(elicitId, { action: "accept", content: { q: "late" } })).toBe(
      false,
    );
    expect(JSON.parse(sub.agentStdinLines.at(-1) ?? "{}")).toEqual({
      jsonrpc: "2.0",
      id: 42,
      error: { code: -32800, message: "Request cancelled" },
    });

    sub.sendFromAgent({
      jsonrpc: "2.0",
      id: promptReq.id,
      result: { stopReason: "end_turn" },
    });
    await promptP;
    sub.closeProcess();
  });
});
