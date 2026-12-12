import type { ClientFrame, ServerFrame } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceStore } from "../src/store.js";
import {
  createWorkspaceWsClient,
  type WebSocketLike,
} from "../src/ws-client.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: ClientFrame[] = [];

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientFrame);
  }

  close(): void {
    this.readyState = 3; // CLOSED
  }

  simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({} as Event);
  }

  simulateMessage(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }

  simulateClose(): void {
    this.readyState = 3;
    this.onclose?.({} as CloseEvent);
  }
}

describe("WorkspaceWsClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("subscribes on open, sends typed Phase 1 commands, and reconnects with epoch/lastSeq", () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    let clientRef: ReturnType<typeof createWorkspaceWsClient> | null = null;

    const store = createWorkspaceStore({
      resubscribe: () => {
        clientRef?.resubscribe();
      },
      requestBody: (mid) => {
        clientRef?.requestBody(mid);
      },
    });

    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      initialProjectId: "proj-1",
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    clientRef = client;

    expect(sockets).toHaveLength(1);
    expect(client.status()).toBe("connecting");

    const ws1 = sockets[0]!;
    ws1.simulateOpen();
    expect(client.status()).toBe("connected");
    expect(ws1.sent[0]).toEqual({
      t: "subscribe",
      projectId: "proj-1",
      liveThreads: [],
    });

    // Server sends initial snapshot
    ws1.simulateMessage({
      t: "snapshot",
      epoch: "ep-100",
      seq: 3,
      state: {
        projectId: "proj-1",
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: { "t-1": [] },
        items: {},
      },
    });

    client.setLiveThreads(["t-1"]);
    expect(ws1.sent[1]).toEqual({
      t: "subscribe",
      projectId: "proj-1",
      epoch: "ep-100",
      lastSeq: 3,
      liveThreads: ["t-1"],
    });

    // SendPrompt creates optimistic user message with same client ULID
    const promptRes = client.sendPrompt({
      projectId: "proj-1",
      threadId: "t-1",
      text: "Hello Claude",
    });
    expect(promptRes.sent).toBe(true);
    expect(store.state.items[promptRes.userMessageId]).toBeDefined();

    const promptFrame = ws1.sent[2];
    expect(promptFrame?.t).toBe("command");
    if (promptFrame?.t === "command" && promptFrame.payload.type === "SendPrompt") {
      expect(promptFrame.payload.userMessageId).toBe(promptRes.userMessageId);
      expect(promptFrame.payload.text).toBe("Hello Claude");
    }

    // ResolvePermission, CancelTurn, SwitchEngine
    client.resolvePermission({
      projectId: "proj-1",
      permissionId: "perm-9",
      decision: "approved",
    });
    client.cancelTurn({
      projectId: "proj-1",
      threadId: "t-1",
      turnId: promptRes.turnId,
    });
    client.switchEngine({
      projectId: "proj-1",
      threadId: "t-1",
      engine: "codex",
    });

    expect(ws1.sent.map((f) => (f.t === "command" ? f.payload.type : f.t))).toEqual([
      "subscribe",
      "subscribe",
      "SendPrompt",
      "ResolvePermission",
      "CancelTurn",
      "SwitchEngine",
    ]);

    // Disconnect triggers exponential backoff reconnect and resubscribes with epoch/lastSeq
    ws1.simulateClose();
    expect(client.status()).toBe("reconnecting");

    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1]!;
    ws2.simulateOpen();

    expect(client.status()).toBe("connected");
    expect(ws2.sent[0]).toEqual({
      t: "subscribe",
      projectId: "proj-1",
      epoch: "ep-100",
      lastSeq: 3,
      liveThreads: ["t-1"],
    });

    client.dispose();
  });
});
