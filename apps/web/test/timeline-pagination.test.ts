import { resolve } from "node:path";
import type {
  ClientFrame,
  CoordinatorViolation,
  Elicitation,
  MediaArtifact,
  MessageItem,
  Permission,
  ServerFrame,
  Thread,
  TimelineItem,
  Turn,
  WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkspaceStore } from "../src/store.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";
import {
  collectNodes,
  findOne,
  getText,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0;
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
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "" } as CloseEvent);
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  simulateMessage(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

function makeThread(id: string, projectId = "proj-1"): Thread {
  return {
    id,
    projectId,
    role: "coordinator",
    origin: "primary",
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    title: `Thread ${id}`,
    preferredEngine: "claude",
    preferredModel: null,
    preferredEffort: null,
    status: "idle",
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    revision: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeMessage(
  id: string,
  threadId: string,
  turnId: string,
  ordinal: number,
  overrides?: Partial<MessageItem>,
): MessageItem {
  return {
    kind: "message",
    id,
    threadId,
    turnId,
    role: "assistant",
    status: "complete",
    text: `text-${ordinal}`,
    ordinal,
    createdAt: 10_000 + ordinal,
    ...overrides,
  };
}

function makeTurn(id: string, threadId: string, startedAt: number): Turn {
  return {
    id,
    threadId,
    engineSessionId: null,
    triggerKind: "user",
    trustLevel: "trusted",
    status: "completed",
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    startedAt,
    endedAt: startedAt + 5,
  };
}

function makeSnapshot(
  overrides?: Partial<WorkspaceProjectionSnapshot>,
): WorkspaceProjectionSnapshot {
  const th = makeThread("th-1", overrides?.projectId ?? "proj-1");
  return {
    projectId: overrides?.projectId ?? "proj-1",
    projects: {},
    repositories: {},
    threads: { [th.id]: th },
    turns: { "turn-2": makeTurn("turn-2", th.id, 2000) },
    permissions: {},
    timeline: { [th.id]: ["m-2", "m-3"] },
    items: {
      "m-2": makeMessage("m-2", th.id, "turn-2", 2),
      "m-3": makeMessage("m-3", th.id, "turn-2", 3),
    },
    timelinePagination: {
      [th.id]: { hasMore: true, oldestOrdinal: 2 },
    },
    ...overrides,
  };
}

describe("Web store & WS client bounded timeline pagination", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("prepends older pages without duplicates and preserves existing streaming items & turns (Zero-Flicker)", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const streamingMsg = makeMessage("m-stream", "th-1", "turn-stream", 0, {
      status: "streaming",
      text: "live-stream-ahead",
    });
    const snap = makeSnapshot({
      turns: {
        "turn-stream": {
          ...makeTurn("turn-stream", "th-1", 1000),
          status: "streaming",
          endedAt: null,
        },
        "turn-2": makeTurn("turn-2", "th-1", 2000),
      },
      timeline: { "th-1": ["m-stream", "m-2", "m-3"] },
      items: {
        "m-stream": streamingMsg,
        "m-2": makeMessage("m-2", "th-1", "turn-2", 2),
        "m-3": makeMessage("m-3", "th-1", "turn-2", 3),
      },
      timelinePagination: { "th-1": { hasMore: true, oldestOrdinal: 2 } },
    });

    store.onSnapshot({ t: "snapshot", epoch: "ep-1", seq: 1, state: snap });
    const existingM2Ref = store.state.items["m-2"];

    // Prepend page covering ordinal 0..1 (including m-stream with shorter stale text)
    store.prependTimelinePage({
      t: "timelinePage",
      requestId: "req-1",
      threadId: "th-1",
      itemIds: ["m-stream", "m-1"],
      items: {
        "m-stream": makeMessage("m-stream", "th-1", "turn-stream", 0, {
          status: "streaming",
          text: "shorter-stale",
        }),
        "m-1": makeMessage("m-1", "th-1", "turn-1", 1),
      },
      turns: {
        "turn-stream": { ...makeTurn("turn-stream", "th-1", 1000), status: "completed" },
        "turn-1": makeTurn("turn-1", "th-1", 1500),
      },
      hasMore: false,
      oldestOrdinal: 0,
    });

    // Order is strictly monotonic with zero duplicates
    expect(store.state.timeline["th-1"]).toEqual(["m-stream", "m-1", "m-2", "m-3"]);
    // Existing streaming message text and existing item reference are NEVER overwritten
    expect((store.state.items["m-stream"] as MessageItem).text).toBe("live-stream-ahead");
    expect(store.state.items["m-2"]).toBe(existingM2Ref);
    // Existing live turn is NOT overwritten; newly fetched older turn IS added
    expect(store.state.turns["turn-stream"]?.status).toBe("streaming");
    expect(store.state.turns["turn-1"]).toBeDefined();
    expect(store.state.timelinePagination["th-1"]).toEqual({ hasMore: false, oldestOrdinal: 0 });
    store.dispose();
  });

  it("merges older elicitations & permissions non-destructively and confirms prompts pushed past the 80-item window during disconnect", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const initialSnap = makeSnapshot({
      timeline: { "th-1": ["m-1"] },
      items: { "m-1": makeMessage("m-1", "th-1", "turn-1", 1) },
      timelinePagination: { "th-1": { hasMore: false, oldestOrdinal: 1 } },
    });
    store.onSnapshot({ t: "snapshot", epoch: "ep-1", seq: 1, state: initialSnap });

    // 1. User sends a prompt, then disconnects before ack; server processes >80 items while offline
    store.addOptimisticUserMessage({
      commandId: "cmd-prompt-1",
      projectId: "proj-1",
      threadId: "th-1",
      turnId: "turn-delivered",
      userMessageId: "msg-prompt-delivered",
      text: "run big refactor",
    });
    expect(store.releaseDisconnectedCommands()).toBe(true);

    // Reconnect snapshot is bounded to ordinals 85..164 (msg-prompt-delivered is at ordinal 2, listed in olderUserMessageIds)
    const boundedReconnectSnap = makeSnapshot({
      timeline: { "th-1": ["m-85", "m-86"] },
      items: {
        "m-85": makeMessage("m-85", "th-1", "turn-85", 85),
        "m-86": makeMessage("m-86", "th-1", "turn-86", 86),
      },
      timelinePagination: {
        "th-1": {
          hasMore: true,
          oldestOrdinal: 85,
          olderUserMessageIds: ["msg-prompt-delivered"],
        },
      },
    });
    store.onSnapshot({ t: "snapshot", epoch: "ep-1", seq: 90, state: boundedReconnectSnap });
    // Delivered prompt MUST NOT trigger false CONNECTION_LOST error
    expect(store.state.lastError).toBeNull();

    // 2. Genuine undelivered prompt on a bounded thread (not in items and not in exhaustive olderUserMessageIds)
    store.addOptimisticUserMessage({
      commandId: "cmd-prompt-lost",
      projectId: "proj-1",
      threadId: "th-1",
      turnId: "turn-lost",
      userMessageId: "msg-prompt-never-arrived",
      text: "this never reached server",
    });
    expect(store.releaseDisconnectedCommands()).toBe(true);
    store.onSnapshot({ t: "snapshot", epoch: "ep-1", seq: 91, state: boundedReconnectSnap });
    expect(store.state.lastError?.code).toBe("CONNECTION_LOST");

    // 3. Same-epoch snapshot with still-pending prompt already pushed past window settles cleanly without re-appending duplicate
    store.clearError();
    store.addOptimisticUserMessage({
      commandId: "cmd-prompt-same-epoch",
      projectId: "proj-1",
      threadId: "th-1",
      turnId: "turn-se",
      userMessageId: "msg-prompt-delivered",
      text: "run big refactor",
    });
    store.onSnapshot({ t: "snapshot", epoch: "ep-1", seq: 92, state: boundedReconnectSnap });
    expect(store.state.pendingCommands["cmd-prompt-same-epoch"]).toBeUndefined();
    expect(store.state.timeline["th-1"]).toEqual(["m-85", "m-86"]);

    // 4. prependTimelinePage merges elicitations & permissions without overwriting existing live ones
    const existingElicit: Elicitation = {
      id: "elicit-keep",
      threadId: "th-1",
      turnId: "turn-85",
      engineGeneration: 1,
      acpRequestId: "acp-e1",
      toolCallId: null,
      sourceKind: "ask_user_question",
      delivery: "sync",
      trustLevel: "trusted",
      message: "Live question",
      requestedSchema: { type: "object", properties: {} },
      hasSecretField: false,
      hasFreeformField: false,
      autoResolutionAt: null,
      status: "pending",
      deliveryStatus: "pending",
      responseAction: null,
      responseContent: null,
      createdAt: 5000,
      resolvedAt: null,
    };
    const olderElicit: Elicitation = {
      ...existingElicit,
      id: "elicit-old",
      turnId: "turn-2",
      message: "Old settled question",
      status: "accepted",
      deliveryStatus: "delivered",
      responseAction: "accept",
      responseContent: { choice: "A" },
      createdAt: 1000,
      resolvedAt: 1010,
    };
    const olderPerm: Permission = {
      id: "perm-old",
      threadId: "th-1",
      turnId: "turn-2",
      engineGeneration: 1,
      acpRequestId: "acp-p1",
      toolName: "bash",
      toolKind: "execute",
      inputSummary: "ls",
      status: "approved",
      createdAt: 1000,
      resolvedAt: 1005,
    };
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-1",
      seq: 93,
      state: { ...boundedReconnectSnap, elicitations: { [existingElicit.id]: existingElicit } },
    });
    store.prependTimelinePage({
      t: "timelinePage",
      requestId: "req-merge-ep",
      threadId: "th-1",
      itemIds: ["msg-prompt-delivered"],
      items: {
        "msg-prompt-delivered": makeMessage("msg-prompt-delivered", "th-1", "turn-2", 2, {
          role: "user",
        }),
      },
      turns: { "turn-2": makeTurn("turn-2", "th-1", 1000) },
      elicitations: {
        [existingElicit.id]: { ...existingElicit, status: "declined" },
        [olderElicit.id]: olderElicit,
      },
      permissions: { [olderPerm.id]: olderPerm },
      hasMore: false,
      oldestOrdinal: 2,
    });
    expect(store.state.elicitations[existingElicit.id]?.status).toBe("pending");
    expect(store.state.elicitations[olderElicit.id]?.status).toBe("accepted");
    expect(store.state.permissions[olderPerm.id]?.status).toBe("approved");

    store.dispose();
  });

  it("deduplicates in-flight requests, enforces timeout retry, and discards stale responses on project/thread/endpoint/snapshot/epoch changes", () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const client = createWorkspaceWsClient({
      url: "ws://127.0.0.1:43120/ws",
      store,
      initialProjectId: "proj-1",
      timelinePageTimeoutMs: 100,
      createSocket: (url) => {
        const s = new MockWebSocket(url);
        sockets.push(s);
        return s;
      },
    });
    const sock1 = sockets[0];
    if (!sock1) throw new Error("Expected first socket");
    sock1.simulateOpen();

    const snap1 = makeSnapshot({
      threads: { "th-1": makeThread("th-1", "proj-1"), "th-2": makeThread("th-2", "proj-1") },
    });
    sock1.simulateMessage({ t: "snapshot", epoch: "ep-1", seq: 10, state: snap1 });

    // 1. In-flight deduplication + timeout -> retry works; late response for timed-out req is ignored
    expect(client.requestTimelinePage("th-1")).toBe(true);
    expect(client.requestTimelinePage("th-1")).toBe(false);
    expect(store.state.loadingTimelinePage["th-1"]).toBe(true);
    const req1 = sock1.sent.find((f) => f.t === "requestTimelinePage");
    if (req1?.t !== "requestTimelinePage") throw new Error("Expected requestTimelinePage");
    expect(req1.beforeOrdinal).toBe(2);

    vi.advanceTimersByTime(110);
    expect(store.state.loadingTimelinePage["th-1"]).toBeUndefined();
    expect(store.state.timelinePageError["th-1"]).toContain("Timed out");

    // Stale late reply to req1 must be discarded
    sock1.simulateMessage({
      t: "timelinePage",
      requestId: req1.requestId,
      threadId: "th-1",
      itemIds: ["m-0"],
      items: { "m-0": makeMessage("m-0", "th-1", "turn-0", 0) },
      turns: {},
      hasMore: false,
      oldestOrdinal: 0,
    });
    expect(store.state.timeline["th-1"]).toEqual(["m-2", "m-3"]);

    // 2. Retry succeeds cleanly
    expect(client.requestTimelinePage("th-1")).toBe(true);
    const req2 = sock1.sent.filter((f) => f.t === "requestTimelinePage")[1];
    if (req2?.t !== "requestTimelinePage") throw new Error("Expected retry frame");
    sock1.simulateMessage({
      t: "timelinePage",
      requestId: req2.requestId,
      threadId: "th-1",
      itemIds: ["m-1"],
      items: { "m-1": makeMessage("m-1", "th-1", "turn-1", 1) },
      turns: { "turn-1": makeTurn("turn-1", "th-1", 1500) },
      hasMore: true,
      oldestOrdinal: 1,
    });
    expect(store.state.timeline["th-1"]).toEqual(["m-1", "m-2", "m-3"]);
    expect(store.state.timelinePageError["th-1"]).toBeUndefined();

    // 3. Stale response discarded on thread switch (setLiveThreads)
    expect(client.requestTimelinePage("th-1")).toBe(true);
    const reqThreadSwitch = sock1.sent.filter((f) => f.t === "requestTimelinePage")[2];
    if (reqThreadSwitch?.t !== "requestTimelinePage") throw new Error("Expected frame");
    client.setLiveThreads(["th-2"]);
    expect(store.state.loadingTimelinePage["th-1"]).toBeUndefined();
    sock1.simulateMessage({
      t: "timelinePage",
      requestId: reqThreadSwitch.requestId,
      threadId: "th-1",
      itemIds: ["m-0"],
      items: { "m-0": makeMessage("m-0", "th-1", "turn-0", 0) },
      turns: {},
      hasMore: false,
      oldestOrdinal: 0,
    });
    expect(store.state.timeline["th-1"]).toEqual(["m-1", "m-2", "m-3"]);

    // 4. Stale response discarded on re-snapshot / epoch change
    expect(client.requestTimelinePage("th-1")).toBe(true);
    const reqEpoch = sock1.sent.filter((f) => f.t === "requestTimelinePage")[3];
    if (reqEpoch?.t !== "requestTimelinePage") throw new Error("Expected frame");
    sock1.simulateMessage({ t: "snapshot", epoch: "ep-2", seq: 11, state: snap1 });
    sock1.simulateMessage({
      t: "timelinePage",
      requestId: reqEpoch.requestId,
      threadId: "th-1",
      itemIds: ["m-0"],
      items: { "m-0": makeMessage("m-0", "th-1", "turn-0", 0) },
      turns: {},
      hasMore: false,
      oldestOrdinal: 0,
    });
    expect(store.state.timeline["th-1"]).toEqual(["m-2", "m-3"]);

    // 5. Stale response discarded on project switch
    expect(client.requestTimelinePage("th-1")).toBe(true);
    const reqProjSwitch = sock1.sent.filter((f) => f.t === "requestTimelinePage")[4];
    if (reqProjSwitch?.t !== "requestTimelinePage") throw new Error("Expected frame");
    client.setSubscription("proj-2", ["th-other"]);
    sock1.simulateMessage({
      t: "timelinePage",
      requestId: reqProjSwitch.requestId,
      threadId: "th-1",
      itemIds: ["m-0"],
      items: { "m-0": makeMessage("m-0", "th-1", "turn-0", 0) },
      turns: {},
      hasMore: false,
      oldestOrdinal: 0,
    });
    expect(store.state.timeline["th-1"]).toEqual(["m-2", "m-3"]);

    // 6. Stale response discarded on switchEndpoint (route handoff)
    client.setSubscription("proj-1", ["th-1"]);
    sock1.simulateMessage({ t: "snapshot", epoch: "ep-2", seq: 12, state: snap1 });
    expect(client.requestTimelinePage("th-1")).toBe(true);
    const reqHandoff = sock1.sent.filter((f) => f.t === "requestTimelinePage")[5];
    if (reqHandoff?.t !== "requestTimelinePage") throw new Error("Expected frame");
    client.switchEndpoint({ url: "ws://127.0.0.1:43121/ws" });
    const sock2 = sockets[1];
    if (!sock2) throw new Error("Expected second socket");
    sock2.simulateOpen();
    sock2.simulateMessage({
      t: "timelinePage",
      requestId: reqHandoff.requestId,
      threadId: "th-1",
      itemIds: ["m-0"],
      items: { "m-0": makeMessage("m-0", "th-1", "turn-0", 0) },
      turns: {},
      hasMore: false,
      oldestOrdinal: 0,
    });
    expect(store.state.timeline["th-1"]).toEqual(["m-2", "m-3"]);

    client.dispose();
    store.dispose();
  });
});

describe("ChatTimeline pagination UI & scroll preservation", () => {
  let mountChatTimeline: (props: Record<string, unknown>) => {
    readonly root: TestNode;
    readonly setProps: (patch: Record<string, unknown>) => void;
    readonly dispose: () => void;
  };
  let cleanupMount: (() => void) | undefined;

  afterEach(() => {
    cleanupMount?.();
    cleanupMount = undefined;
    vi.unstubAllGlobals();
  });

  beforeAll(async () => {
    const entry = "virtual:chat-timeline-pagination-entry";
    const renderer = "virtual:chat-timeline-pagination-renderer";
    const iconStub = "\0pagination-icon-stub";
    const modelPickerStub = "\0pagination-model-picker-stub";
    const compareDialogStub = "\0pagination-compare-dialog-stub";
    const shikiStub = "\0pagination-shiki-stub";
    const built = await build({
      root: resolve(import.meta.dirname, ".."),
      configFile: false,
      logLevel: "silent",
      resolve: { conditions: ["browser"] },
      plugins: [
        {
          name: "chat-timeline-pagination-test",
          enforce: "pre",
          resolveId(id) {
            if (id.endsWith(entry)) return `\0${entry}`;
            if (id === renderer) return `\0${renderer}`;
            if (id.endsWith("/Icon.js") || id === "./Icon.js") return iconStub;
            if (id.endsWith("/ModelPicker.js") || id === "./ModelPicker.js") return modelPickerStub;
            if (id.endsWith("/CompareDialog.js") || id === "./CompareDialog.js")
              return compareDialogStub;
            if (id.endsWith("/shiki-client.js") || id === "../shiki-client.js") return shikiStub;
            return null;
          },
          load(id) {
            if (id === `\0${renderer}`) return universalRendererSource;
            if (id === iconStub) return "export function Icon() { return []; }";
            if (id === modelPickerStub) return "export function ModelPicker() { return []; }";
            if (id === compareDialogStub) return "export function CompareDialog() { return []; }";
            if (id === shikiStub) {
              return `
                export function releaseSharedShikiResources() {}
                export function createPlainTokens(lines) { return lines.map((l) => [{ content: l }]); }
                export function getSharedShikiHighlightClient() {
                  return {
                    highlight(_code, _lang, cb) { return () => {}; },
                    dispose() {},
                  };
                }
              `;
            }
            if (id === `\0${entry}`) {
              return `
                import { render, createElement } from "${renderer}";
                import { createComponent, createSignal } from "solid-js";
                import { ChatTimeline } from "/src/components/ChatTimeline.tsx";
                import { setLocalePreference } from "/src/i18n/index.ts";
                export function mountChatTimeline(initial) {
                  setLocalePreference("en");
                  const root = createElement("div");
                  const [state, setState] = createSignal(initial);
                  const proxy = new Proxy({}, {
                    get(_, prop) { return state()[prop]; },
                    ownKeys() { return Reflect.ownKeys(state()); },
                    getOwnPropertyDescriptor(_, prop) {
                      return { enumerable: true, configurable: true, value: state()[prop] };
                    },
                  });
                  const dispose = render(() => createComponent(ChatTimeline, proxy), root);
                  return {
                    root,
                    setProps(patch) { setState((prev) => ({ ...prev, ...patch })); },
                    dispose,
                  };
                }
              `;
            }
            return null;
          },
        },
        solidPlugin({
          solid: {
            moduleName: renderer,
            generate: "universal",
          },
        }),
      ],
      build: {
        write: false,
        lib: {
          entry,
          formats: ["es"],
        },
        rollupOptions: {
          external: [/^node:/],
        },
      },
    });
    const output = Array.isArray(built) ? built[0] : built;
    const chunk =
      output && "output" in output
        ? output.output.find((item) => item.type === "chunk")
        : undefined;
    if (chunk?.type !== "chunk") {
      throw new Error("Failed to bundle ChatTimeline test harness");
    }
    const mod = (await import(
      `data:text/javascript;base64,${Buffer.from(chunk.code, "utf8").toString("base64")}`
    )) as {
      readonly mountChatTimeline: typeof mountChatTimeline;
    };
    mountChatTimeline = mod.mountChatTimeline;
  });

  it("renders Load earlier history / loading / error retry controls and preserves scrollTop from real DOM child count at both scrollTop === 0 and scrollTop > 0", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const thread = makeThread("th-ui-1", "proj-1");
    const items: Record<string, TimelineItem> = {
      "m-10": makeMessage("m-10", thread.id, "turn-10", 10),
      "m-11": makeMessage("m-11", thread.id, "turn-11", 11),
    };
    const onLoadOlderHistory = vi.fn(() => true);

    const mounted = mountChatTimeline({
      activity: {
        tasks: [],
        independent: [],
        comparing: [],
        ready: [],
        permissions: [],
        privilegedCommands: [],
        pendingPrivileged: [],
        attention: 0,
        byId: new Map(),
        arenaIds: new Set(),
        manualWorkerCount: 0,
      },
      onOpenPanel: vi.fn(),
      onSelectArena: vi.fn(),
      onOpenDiff: vi.fn(),
      onSelectThread: vi.fn(),
      showApprovalNotice: false,
      startingComparison: false,
      onReconnect: vi.fn(),
      canResolvePermissions: true,
      onResolvePermission: vi.fn(),
      onApproveAndEnableAutoWorktree: vi.fn(),
      thread,
      threads: { [thread.id]: thread },
      activeTurn: undefined,
      itemIds: ["m-10", "m-11"],
      items,
      timelineVersion: 1,
      hasMoreHistory: true,
      loadingOlderHistory: false,
      olderHistoryError: null,
      onLoadOlderHistory,
      pendingMessageIds: new Set<string>(),
      safeMode: { active: false },
      engineCircuits: {},
      autonomousPaused: false,
      autonomousTurnsSinceUser: 0,
      autonomousPauseReason: null,
      lastError: null,
      isConnected: true,
      focusComposer: false,
      onComposerFocused: vi.fn(),
      hasProjectGoal: false,
      loadingProject: false,
      onOpenTour: vi.fn(),
      repositories: [],
      onSendPrompt: vi.fn(() => true),
      onBtwRequested: vi.fn(),
      onForkThread: vi.fn(),
      onStartArena: vi.fn(),
      onCancelTurn: vi.fn(),
      modelHistory: {
        recentModels: [],
        catalog: {},
        loading: {},
        load: vi.fn(),
      },
      switchingModel: false,
      onSwitchEngine: vi.fn(),
      onResumeAutonomousLoop: vi.fn(),
      onDismissError: vi.fn(),
      onResolveElicitation: vi.fn(),
    });
    cleanupMount = mounted.dispose;

    // Button renders when hasMoreHistory is true
    const loadBtn = findOne(mounted.root, (n) => n.props["data-load-older-history"] === "true");
    expect(getText(loadBtn)).toContain("Load earlier history");
    expect(loadBtn.props["disabled"]).toBeFalsy();

    // Real DOM-coupled scrollHeight: computed dynamically from actual rendered <For> message nodes!
    // If scroll restoration runs BEFORE <For> inserts new nodes, delta will be 0 and this test will fail.
    const scrollEl = findOne(
      mounted.root,
      (n) => typeof n.props["class"] === "string" && n.props["class"].includes("ap-history"),
    ) as unknown as {
      scrollHeight: number;
      clientHeight: number;
      scrollTop: number;
      style: { overflowAnchor?: string; removeProperty: ReturnType<typeof vi.fn> };
    };
    Object.defineProperty(scrollEl, "scrollHeight", {
      get: () => {
        const renderedCount = collectNodes(
          mounted.root,
          (n) => typeof n.props["data-message-id"] === "string",
        ).length;
        return 400 + renderedCount * 200; // 2 msgs = 800px, 4 msgs = 1200px, 6 msgs = 1600px
      },
      configurable: true,
    });
    scrollEl.clientHeight = 400;
    // Case 1: User at very top (scrollTop === 0) clicks Load earlier history
    scrollEl.scrollTop = 0;
    scrollEl.style = { removeProperty: vi.fn() };

    (loadBtn.props["onClick"] as () => void)();
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // Loading state disables button and sets aria-busy
    mounted.setProps({ loadingOlderHistory: true });
    const loadingBtn = findOne(mounted.root, (n) => n.props["data-load-older-history"] === "true");
    expect(loadingBtn.props["disabled"]).toBe(true);
    expect(loadingBtn.props["aria-busy"]).toBe(true);
    expect(getText(loadingBtn)).toContain("Loading earlier history");

    // Error state shows alert + retry button
    mounted.setProps({
      loadingOlderHistory: false,
      olderHistoryError: "Failed to load earlier history.",
    });
    const errEl = findOne(mounted.root, (n) => n.props["data-older-history-error"] === "true");
    expect(getText(errEl)).toContain("Failed to load earlier history.");
    const retryBtn = findOne(mounted.root, (n) => n.props["data-retry-older-history"] === "true");
    (retryBtn.props["onClick"] as () => void)();
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);

    // Page 1 arrives (+2 messages -> DOM grows +400px -> scrollTop shifts 0 -> 400)
    const page1Items: Record<string, TimelineItem> = {
      "m-8": makeMessage("m-8", thread.id, "turn-8", 8),
      "m-9": makeMessage("m-9", thread.id, "turn-9", 9),
      ...items,
    };
    mounted.setProps({
      items: page1Items,
      itemIds: ["m-8", "m-9", "m-10", "m-11"],
      timelineVersion: 2,
      loadingOlderHistory: false,
      olderHistoryError: null,
      hasMoreHistory: true,
    });
    await Promise.resolve();
    expect(scrollEl.scrollTop).toBe(400);
    expect(scrollEl.style.removeProperty).toHaveBeenCalledWith("overflow-anchor");

    // Case 2: User scrolls near top (scrollTop = 120 > 0) and loads Page 2 (+2 messages -> +400px -> scrollTop = 520)
    scrollEl.scrollTop = 120;
    const loadBtn2 = findOne(mounted.root, (n) => n.props["data-load-older-history"] === "true");
    (loadBtn2.props["onClick"] as () => void)();
    const page2Items: Record<string, TimelineItem> = {
      "m-6": makeMessage("m-6", thread.id, "turn-6", 6),
      "m-7": makeMessage("m-7", thread.id, "turn-7", 7),
      ...page1Items,
    };
    mounted.setProps({
      items: page2Items,
      itemIds: ["m-6", "m-7", "m-8", "m-9", "m-10", "m-11"],
      timelineVersion: 3,
      loadingOlderHistory: false,
      olderHistoryError: null,
      hasMoreHistory: false,
    });
    await Promise.resolve();
    expect(scrollEl.scrollTop).toBe(520);

    const renderedMsgs = collectNodes(
      mounted.root,
      (n) => typeof n.props["data-message-id"] === "string",
    );
    expect(renderedMsgs.map((n) => n.props["data-message-id"])).toEqual([
      "m-6",
      "m-7",
      "m-8",
      "m-9",
      "m-10",
      "m-11",
    ]);
    // Button disappears when hasMoreHistory becomes false
    expect(
      collectNodes(mounted.root, (n) => n.props["data-load-older-history"] === "true"),
    ).toHaveLength(0);
  });

  it("suppresses unloaded-past-turn media, settled elicitations, and violations from bottom orphans while hasMoreHistory is true, preserves pending prompts, and restores inline after loading older page", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const thread = makeThread("th-orphan-1", "proj-1");
    const oldMedia: MediaArtifact = {
      id: "art-old-turn",
      projectId: "proj-1",
      repoId: null,
      threadId: thread.id,
      source: { kind: "turn", turnId: "turn-old" },
      kind: "image",
      relativePath: "old.png",
      mimeType: "image/png",
      byteLength: 100,
      sha256: "a".repeat(64),
      trustLevel: "trusted",
      availability: "available",
      createdAt: 1000,
    };
    const oldSettledElicit: Elicitation = {
      id: "elicit-old-settled",
      threadId: thread.id,
      turnId: "turn-old",
      engineGeneration: 1,
      acpRequestId: "acp-old",
      toolCallId: null,
      sourceKind: "ask_user_question",
      delivery: "sync",
      trustLevel: "trusted",
      message: "Unloaded past question",
      requestedSchema: { type: "object", properties: {} },
      hasSecretField: false,
      hasFreeformField: false,
      autoResolutionAt: null,
      status: "accepted",
      deliveryStatus: "delivered",
      responseAction: "accept",
      responseContent: { ok: "yes" },
      createdAt: 1000,
      resolvedAt: 1010,
    };
    const pendingElicit: Elicitation = {
      ...oldSettledElicit,
      id: "elicit-live-pending",
      turnId: "turn-recent",
      message: "Live pending question",
      status: "pending",
      deliveryStatus: "pending",
      responseAction: null,
      responseContent: null,
      createdAt: 9000,
      resolvedAt: null,
    };
    const oldViolation: CoordinatorViolation = {
      id: "viol-old-turn",
      projectId: "proj-1",
      threadId: thread.id,
      turnId: "turn-old",
      kind: "disallowed_tool",
      detail: "blocked old tool",
      createdAt: 1000,
    };

    const recentItems: Record<string, TimelineItem> = {
      "m-recent": makeMessage("m-recent", thread.id, "turn-recent", 90),
    };
    const mounted = mountChatTimeline({
      activity: {
        tasks: [],
        independent: [],
        comparing: [],
        ready: [],
        permissions: [],
        privilegedCommands: [],
        pendingPrivileged: [],
        attention: 0,
        byId: new Map(),
        arenaIds: new Set(),
        manualWorkerCount: 0,
      },
      onOpenPanel: vi.fn(),
      onSelectArena: vi.fn(),
      onOpenDiff: vi.fn(),
      onSelectThread: vi.fn(),
      showApprovalNotice: false,
      startingComparison: false,
      onReconnect: vi.fn(),
      canResolvePermissions: true,
      onResolvePermission: vi.fn(),
      onApproveAndEnableAutoWorktree: vi.fn(),
      thread,
      threads: { [thread.id]: thread },
      activeTurn: makeTurn("turn-recent", thread.id, 9000),
      itemIds: ["m-recent"],
      items: recentItems,
      timelineVersion: 1,
      hasMoreHistory: true,
      loadingOlderHistory: false,
      olderHistoryError: null,
      onLoadOlderHistory: vi.fn(() => true),
      mediaArtifacts: { [oldMedia.id]: oldMedia },
      elicitations: [oldSettledElicit, pendingElicit],
      coordinatorViolations: [oldViolation],
      pendingMessageIds: new Set<string>(),
      safeMode: { active: false },
      engineCircuits: {},
      autonomousPaused: false,
      autonomousTurnsSinceUser: 0,
      autonomousPauseReason: null,
      lastError: null,
      isConnected: true,
      focusComposer: false,
      onComposerFocused: vi.fn(),
      hasProjectGoal: false,
      loadingProject: false,
      onOpenTour: vi.fn(),
      repositories: [],
      onSendPrompt: vi.fn(() => true),
      onBtwRequested: vi.fn(),
      onForkThread: vi.fn(),
      onStartArena: vi.fn(),
      onCancelTurn: vi.fn(),
      modelHistory: { recentModels: [], catalog: {}, loading: {}, load: vi.fn() },
      switchingModel: false,
      onSwitchEngine: vi.fn(),
      onResumeAutonomousLoop: vi.fn(),
      onDismissError: vi.fn(),
      onResolveElicitation: vi.fn(),
    });
    cleanupMount = mounted.dispose;

    // Unloaded turn-old media, settled elicitation, and violation MUST NOT appear as bottom orphans
    expect(
      collectNodes(mounted.root, (n) => n.props["data-turn-media-strip"] === "turn-old"),
    ).toHaveLength(0);
    const initialText = getText(mounted.root);
    expect(initialText).not.toContain("Unloaded past question");
    expect(initialText).not.toContain("blocked old tool");
    // Pending elicitation MUST still be visible!
    expect(initialText).toContain("Live pending question");

    // Once older page containing turn-old is loaded, its media, settled elicitation, and violation render inline
    mounted.setProps({
      items: {
        "m-old": makeMessage("m-old", thread.id, "turn-old", 5),
        ...recentItems,
      },
      itemIds: ["m-old", "m-recent"],
      timelineVersion: 2,
      hasMoreHistory: false,
    });
    expect(
      collectNodes(mounted.root, (n) => n.props["data-turn-media-strip"] === "turn-old"),
    ).toHaveLength(1);
    const loadedText = getText(mounted.root);
    expect(loadedText).toContain("Unloaded past question");
    expect(loadedText).toContain("blocked old tool");
  });
});
