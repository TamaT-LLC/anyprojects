import type {
  ArenaGroup,
  BtwChipItem,
  ClientFrame,
  EngineCircuitStatus,
  FailoverSuggestion,
  Project,
  ServerFrame,
  Thread,
  ThreadDiffPayload,
  Turn,
  WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  buildArenaWorkerEntries,
  computeArenaDiffTotals,
} from "../src/components/ArenaSplitView.js";
import { formatReminderTime, partitionWorkerThreads } from "../src/components/LeftSidebar.js";
import {
  computeReminderTimestamp,
  formatCircuitStateLabel,
  resolveEffectiveCircuitState,
} from "../src/components/RightInspector.js";
import {
  normalizeEngineToken,
  parseSlashCommand,
  SLASH_COMMAND_HINTS,
} from "../src/slash-commands.js";
import { createWorkspaceStore } from "../src/store.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";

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
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  simulateMessage(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

function makeProject(id = "proj-1", overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: "AnyProjects",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
    autoFailoverEnabled: false,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: 6,
    worktreeSetupScript: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeThread(
  id: string,
  title: string,
  role: "coordinator" | "worker" = "worker",
  overrides: Partial<Thread> = {},
): Thread {
  return {
    id,
    projectId: "proj-1",
    role,
    origin: role === "coordinator" ? "primary" : "spawned",
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    title,
    preferredEngine: role === "coordinator" ? "claude" : "codex",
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
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<WorkspaceProjectionSnapshot> = {},
): WorkspaceProjectionSnapshot {
  const project = makeProject();
  const coord = makeThread("t-coord", "Coordinator", "coordinator");
  const worker = makeThread("t-worker", "Worker — Auth", "worker");
  return {
    projectId: project.id,
    projects: { [project.id]: project },
    repositories: {},
    threads: { [coord.id]: coord, [worker.id]: worker },
    turns: {},
    permissions: {},
    timeline: { [coord.id]: [], [worker.id]: [] },
    items: {},
    safeMode: { active: false },
    ...overrides,
  };
}

describe("Phase 4 Slash Command Parser", () => {
  it("parses /btw with optional --engine, --read-only, and --from flags", () => {
    expect(parseSlashCommand("/btw Fix typo in README")).toEqual({
      kind: "btw",
      commandName: "btw",
      prompt: "Fix typo in README",
      readOnly: false,
    });

    expect(
      parseSlashCommand("/btw --engine codex --read-only --from thread-w1 Check token expiry"),
    ).toEqual({
      kind: "btw",
      commandName: "btw",
      engine: "codex",
      readOnly: true,
      fromThreadId: "thread-w1",
      prompt: "Check token expiry",
    });

    expect(parseSlashCommand("/btw --engine=agy --from=t-42 Inspect\nmultiline prompt")).toEqual({
      kind: "btw",
      commandName: "btw",
      engine: "antigravity",
      readOnly: false,
      fromThreadId: "t-42",
      prompt: "Inspect\nmultiline prompt",
    });
  });

  it("parses /ask as read-only /btw alias", () => {
    expect(parseSlashCommand("/ask Why does reconnect use backoff?")).toEqual({
      kind: "btw",
      commandName: "ask",
      readOnly: true,
      prompt: "Why does reconnect use backoff?",
    });

    expect(parseSlashCommand("/ask --engine grok Summarize the DB schema")).toEqual({
      kind: "btw",
      commandName: "ask",
      engine: "grok",
      readOnly: true,
      prompt: "Summarize the DB schema",
    });
  });

  it("parses /fork with optional --engine and title", () => {
    expect(parseSlashCommand("/fork")).toEqual({ kind: "fork" });
    expect(parseSlashCommand("/fork Alternative token store")).toEqual({
      kind: "fork",
      title: "Alternative token store",
    });
    expect(parseSlashCommand("/fork --engine claude Explore pure reducer")).toEqual({
      kind: "fork",
      engine: "claude",
      title: "Explore pure reducer",
    });
  });

  it("parses /arena with 2 to 4 engines and deduplicates aliases", () => {
    expect(parseSlashCommand("/arena claude,codex Implement JWT validation")).toEqual({
      kind: "arena",
      engines: ["claude", "codex"],
      prompt: "Implement JWT validation",
    });

    expect(parseSlashCommand("/arena claude,codex,agy,grok Compare parser designs")).toEqual({
      kind: "arena",
      engines: ["claude", "codex", "antigravity", "grok"],
      prompt: "Compare parser designs",
    });
  });

  it("returns structured errors for malformed commands and passes normal text/paths through", () => {
    expect(parseSlashCommand("/btw")).toMatchObject({ kind: "error", command: "/btw" });
    expect(parseSlashCommand("/btw --engine unknown do work")).toMatchObject({
      kind: "error",
      command: "/btw",
    });
    expect(parseSlashCommand("/ask --from t-1 question")).toMatchObject({
      kind: "error",
      command: "/ask",
    });
    expect(parseSlashCommand("/arena claude Only one engine")).toMatchObject({
      kind: "error",
      command: "/arena",
    });
    expect(parseSlashCommand("/arena claude,codex")).toMatchObject({
      kind: "error",
      command: "/arena",
    });
    expect(parseSlashCommand("/arena claude,codex, grok Compare")).toMatchObject({
      kind: "error",
      command: "/arena",
    });
    expect(parseSlashCommand("/arena claude,codex ,grok Compare")).toMatchObject({
      kind: "error",
      command: "/arena",
    });
    expect(parseSlashCommand("/etc/hosts check file")).toEqual({
      kind: "prompt",
      text: "/etc/hosts check file",
    });
    expect(parseSlashCommand("Regular user prompt")).toEqual({
      kind: "prompt",
      text: "Regular user prompt",
    });
    expect(normalizeEngineToken("AGY")).toBe("antigravity");
    expect(normalizeEngineToken("constructor")).toBeNull();
    expect(normalizeEngineToken("toString")).toBeNull();
    expect(parseSlashCommand("/btw --from --read-only Check")).toMatchObject({
      kind: "error",
      command: "/btw",
    });
    expect(parseSlashCommand("/btw --from=--read-only Check")).toMatchObject({
      kind: "error",
      command: "/btw",
    });
    expect(parseSlashCommand("/btw --from t-42 --read-only Check")).toEqual({
      kind: "btw",
      commandName: "btw",
      readOnly: true,
      fromThreadId: "t-42",
      prompt: "Check",
    });
    expect(SLASH_COMMAND_HINTS.map((h) => h.command)).toEqual(["/btw", "/ask", "/fork", "/arena"]);
  });
});

describe("Phase 4 Arena, Reminders, Circuit Breaker & Failover Store", () => {
  it("hydrates Arenas, Circuits, and Failovers, applies Phase 4 ops, and preserves zero-flicker", () => {
    const requestBody = vi.fn();
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody,
    });

    const arenaClaude = makeThread("t-arena-claude", "Arena (Claude)", "worker", {
      origin: "arena",
      arenaGroupId: "arena-1",
      preferredEngine: "claude",
      status: "completed",
      finishSummary: "Implemented middleware with strict HMAC verification.",
    });
    const arenaCodex = makeThread("t-arena-codex", "Arena (Codex)", "worker", {
      origin: "arena",
      arenaGroupId: "arena-1",
      preferredEngine: "codex",
      status: "completed",
      latestCheckpointSummary: "Added JWT parser with 12 unit tests.",
    });

    const initialArena: ArenaGroup = {
      id: "arena-1",
      projectId: "proj-1",
      title: "Arena: JWT Middleware",
      prompt: "Implement JWT auth middleware",
      baseCommit: "abcdef1234567890",
      contextVersion: 4,
      sourceThreadId: "t-coord",
      sourceSeq: 12,
      engines: ["claude", "codex"],
      workerThreadIds: ["t-arena-claude", "t-arena-codex"],
      status: "ready",
      winnerThreadId: null,
      createdAt: 2000,
      updatedAt: 2100,
    };

    const grokOpen: EngineCircuitStatus = {
      engine: "grok",
      state: "open",
      consecutiveQuotaErrors: 2,
      openedAt: 2000,
      cooldownUntil: 302_000,
      lastError: "429 quota exceeded",
    };

    const pendingFailover: FailoverSuggestion = {
      id: "fo-1",
      projectId: "proj-1",
      threadId: "t-worker",
      failedEngine: "grok",
      suggestedEngine: "codex",
      reason: "Grok rate limit reached",
      status: "pending",
      createdAt: 2050,
      resolvedAt: null,
    };

    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-p4",
      seq: 1,
      state: makeSnapshot({
        threads: {
          "t-coord": makeThread("t-coord", "Coordinator", "coordinator"),
          "t-worker": makeThread("t-worker", "Worker — Auth", "worker"),
          "t-arena-claude": arenaClaude,
          "t-arena-codex": arenaCodex,
        },
        arenas: { "arena-1": initialArena },
        engineCircuits: { grok: grokOpen },
        failoverSuggestions: { "fo-1": pendingFailover },
      }),
    });

    expect(store.state.arenas["arena-1"]?.status).toBe("ready");
    expect(store.state.engineCircuits.grok?.state).toBe("open");
    expect(store.state.failoverSuggestions["fo-1"]?.suggestedEngine).toBe("codex");

    // Arena selection vs thread selection
    store.selectArena("arena-1");
    expect(store.state.selectedArenaId).toBe("arena-1");
    store.selectThread("t-worker");
    expect(store.state.selectedArenaId).toBeNull();
    expect(store.state.selectedThreadId).toBe("t-worker");

    // Verify Arena helper builders & diff totals
    const sampleDiff: ThreadDiffPayload = {
      threadId: "t-arena-codex",
      baseCommit: "abcdef12",
      headRef: "refs/anyprojects/checkpoints/t-arena-codex/1",
      truncated: false,
      files: [
        {
          path: "src/jwt.ts",
          status: "added",
          additions: 24,
          deletions: 0,
          binary: false,
          patch: "",
        },
        {
          path: "src/app.ts",
          status: "modified",
          additions: 3,
          deletions: 1,
          binary: false,
          patch: "",
        },
      ],
    };
    const sampleTurn: Turn = {
      id: "turn-codex-1",
      threadId: "t-arena-codex",
      engineSessionId: "sess-1",
      triggerKind: "user",
      trustLevel: "trusted",
      status: "completed",
      preambleBlobSha256: null,
      startCheckpointRef: null,
      endCheckpointRef: null,
      errorKind: null,
      errorDetail: null,
      startedAt: 2010,
      endedAt: 2090,
    };
    const entries = buildArenaWorkerEntries(
      initialArena,
      store.state.threads,
      { [sampleTurn.id]: sampleTurn },
      { "t-arena-codex": sampleDiff },
      {},
    );
    expect(entries).toHaveLength(2);
    expect(entries[1]?.latestTurn?.status).toBe("completed");
    expect(entries[1]?.hasActiveTurn).toBe(false);
    for (const activeStatus of ["requested", "dispatched", "streaming"] as const) {
      const activeEntries = buildArenaWorkerEntries(
        initialArena,
        store.state.threads,
        { "turn-active": { ...sampleTurn, id: "turn-active", status: activeStatus } },
        {},
        {},
      );
      expect(activeEntries[1]?.hasActiveTurn).toBe(true);
      expect(activeEntries[0]?.hasActiveTurn).toBe(false);
    }
    expect(computeArenaDiffTotals(sampleDiff)).toEqual({
      fileCount: 2,
      additions: 27,
      deletions: 1,
    });

    // Apply Phase 4 delta ops: btw.spawned, btw.updated, arena.upserted (adopted), circuit.updated, failover.upserted
    const btwChip: BtwChipItem = {
      kind: "btwChip",
      id: "btw-chip-1",
      threadId: "t-coord",
      workerThreadId: "t-btw-1",
      title: "Check CORS headers",
      engine: "codex",
      readOnly: true,
      status: "running",
    };

    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        { op: "btw.spawned", chip: btwChip },
        { op: "btw.updated", chip: { ...btwChip, status: "completed" } },
        {
          op: "arena.upserted",
          arena: {
            ...initialArena,
            status: "adopted",
            winnerThreadId: "t-arena-codex",
            updatedAt: 3000,
          },
        },
        {
          op: "thread.upserted",
          thread: { ...arenaClaude, status: "archived", updatedAt: 3000 },
        },
        {
          op: "circuit.updated",
          circuit: {
            ...grokOpen,
            state: "half_open",
            cooldownUntil: null,
          },
        },
        {
          op: "failover.upserted",
          suggestion: {
            ...pendingFailover,
            status: "accepted",
            resolvedAt: 3000,
          },
        },
      ],
    });

    expect(store.state.timeline["t-coord"]).toContain("btw-chip-1");
    const chip = store.state.items["btw-chip-1"];
    expect(chip?.kind).toBe("btwChip");
    if (chip?.kind === "btwChip") {
      expect(chip.readOnly).toBe(true);
      expect(chip.engine).toBe("codex");
      expect(chip.status).toBe("completed");
    }
    expect(store.state.arenas["arena-1"]?.status).toBe("adopted");
    expect(store.state.arenas["arena-1"]?.winnerThreadId).toBe("t-arena-codex");
    expect(store.state.threads["t-arena-claude"]?.status).toBe("archived");
    expect(store.state.engineCircuits.grok?.state).toBe("half_open");
    expect(store.state.failoverSuggestions["fo-1"]?.status).toBe("accepted");
    expect(formatCircuitStateLabel("open")).toBe("Open (Cooldown)");
    expect(formatCircuitStateLabel("half_open")).toBe("Half-Open");
    expect(formatCircuitStateLabel("closed")).toBe("Closed");

    // Epoch reset clears selectedArenaId and replaces arenas cleanly
    store.selectArena("arena-1");
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-p4-next",
      seq: 1,
      state: makeSnapshot(),
    });
    expect(store.state.selectedArenaId).toBeNull();
    expect(Object.keys(store.state.arenas)).toHaveLength(0);
    expect(requestBody).not.toHaveBeenCalled();
  });

  it("partitions active, reminded, and archived workers and computes reminder presets", () => {
    const coord = makeThread("t-coord", "Coordinator", "coordinator");
    const active = makeThread("t-active", "Active Worker", "worker", { status: "running" });
    const remindedLate = makeThread("t-rem-2", "Later Reminder", "worker", {
      status: "reminded",
      remindAt: 5_000_000,
    });
    const remindedEarly = makeThread("t-rem-1", "Soon Reminder", "worker", {
      status: "reminded",
      remindAt: 2_000_000,
    });
    const runningReminded = makeThread("t-rem-running", "Running With Reminder", "worker", {
      status: "running",
      remindAt: 3_000_000,
    });
    const archived = makeThread("t-arch", "Archived Loser", "worker", {
      status: "archived",
      remindAt: 1_000_000,
    });

    const partitioned = partitionWorkerThreads([
      coord,
      active,
      remindedLate,
      runningReminded,
      remindedEarly,
      archived,
    ]);
    expect(partitioned.activeWorkers.map((t) => t.id)).toEqual(["t-active", "t-rem-running"]);
    expect(partitioned.remindedWorkers.map((t) => t.id)).toEqual([
      "t-rem-1",
      "t-rem-running",
      "t-rem-2",
    ]);
    expect(partitioned.archivedWorkers.map((t) => t.id)).toEqual(["t-arch"]);

    expect(
      resolveEffectiveCircuitState(
        {
          engine: "claude",
          state: "open",
          consecutiveQuotaErrors: 1,
          openedAt: 1_000,
          cooldownUntil: 5_000,
          lastError: "429",
        },
        4_999,
      ),
    ).toBe("open");
    expect(
      resolveEffectiveCircuitState(
        {
          engine: "claude",
          state: "open",
          consecutiveQuotaErrors: 1,
          openedAt: 1_000,
          cooldownUntil: 5_000,
          lastError: "429",
        },
        5_000,
      ),
    ).toBe("half_open");

    const baseNow = new Date(2026, 4, 10, 14, 30, 0, 0).getTime();
    expect(computeReminderTimestamp("15m", baseNow)).toBe(baseNow + 15 * 60 * 1000);
    expect(computeReminderTimestamp("1h", baseNow)).toBe(baseNow + 60 * 60 * 1000);
    const tomorrow = new Date(computeReminderTimestamp("tomorrow_9am", baseNow));
    expect(tomorrow.getDate()).toBe(11);
    expect(tomorrow.getHours()).toBe(9);
    expect(tomorrow.getMinutes()).toBe(0);

    expect(formatReminderTime(null)).toBe("Scheduled");
    expect(formatReminderTime(Number.NaN)).toBe("Scheduled");
    expect(formatReminderTime(baseNow)).toBe("05/10 14:30");
  });

  it("dispatches all 10 Phase 4 WebSocket commands cleanly", () => {
    const sockets: MockWebSocket[] = [];
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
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

    const ws = sockets[0];
    expect(ws).toBeDefined();
    if (!ws) {
      return;
    }
    ws.simulateOpen();

    client.requestBtw({
      projectId: "proj-1",
      coordinatorThreadId: "t-coord",
      text: "Verify CSP headers",
      engine: "codex",
      readOnly: true,
    });
    client.forkThread({
      projectId: "proj-1",
      sourceThreadId: "t-worker",
      engine: "claude",
      title: "Forked exploration",
    });
    client.startArena({
      projectId: "proj-1",
      sourceThreadId: "t-coord",
      title: "Arena: Cache Layer",
      prompt: "Implement LRU cache",
      engines: ["claude", "codex"],
    });
    client.adoptArenaWinner({
      projectId: "proj-1",
      arenaGroupId: "arena-1",
      winnerThreadId: "t-arena-codex",
      strategy: "merge",
    });
    client.discardArena({
      projectId: "proj-1",
      arenaGroupId: "arena-2",
    });
    client.scheduleReminder({
      projectId: "proj-1",
      threadId: "t-worker",
      remindAt: 1_900_000_000_000,
      note: "Check after CI completes",
    });
    client.cancelReminder({
      projectId: "proj-1",
      threadId: "t-worker",
    });
    client.acceptFailover({
      projectId: "proj-1",
      suggestionId: "fo-1",
      targetEngine: "codex",
    });
    client.dismissFailover({
      projectId: "proj-1",
      suggestionId: "fo-2",
    });
    client.updateProjectSettings({
      projectId: "proj-1",
      autoFailoverEnabled: true,
      worktreeSetupScript: "cp .env.example .env",
    });

    const commandTypes = ws.sent.map((frame) =>
      frame.t === "command" ? frame.payload.type : frame.t,
    );
    expect(commandTypes).toEqual([
      "subscribe",
      "BtwRequested",
      "ForkThread",
      "StartArena",
      "AdoptArenaWinner",
      "DiscardArena",
      "ScheduleReminder",
      "CancelReminder",
      "AcceptFailover",
      "DismissFailover",
      "UpdateProjectSettings",
    ]);

    const settingsFrame = ws.sent[10];
    expect(settingsFrame?.t).toBe("command");
    if (settingsFrame?.t === "command" && settingsFrame.payload.type === "UpdateProjectSettings") {
      expect(settingsFrame.payload.autoFailoverEnabled).toBe(true);
      expect(settingsFrame.payload.worktreeSetupScript).toBe("cp .env.example .env");
    }

    client.dispose();
  });

  it("clearDiffLoading clears in-flight diff loading state on WebSocket disconnect and invalidates old socket first", () => {
    const sockets: MockWebSocket[] = [];
    const store = createWorkspaceStore({
      resubscribe: () => {},
      requestBody: () => {},
    });
    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      autoConnect: true,
      createSocket: (url) => {
        const socket = new MockWebSocket(url);
        sockets.push(socket);
        return socket;
      },
    });

    const ws = sockets[0];
    expect(ws).toBeDefined();
    if (!ws) {
      return;
    }
    ws.simulateOpen();
    client.requestDiff("w-arena-1");
    expect(store.state.diffLoading["w-arena-1"]).toBe(true);

    // Unexpected close must clear diffLoading so Arena auto-fetch retries on reconnect
    ws.readyState = 3;
    ws.onclose?.({ code: 1006, reason: "network drop" } as CloseEvent);
    expect(store.state.diffLoading["w-arena-1"]).toBeUndefined();

    // Explicit disconnect() must invalidate old socket BEFORE clearing diffLoading / status
    client.connect();
    const ws2 = sockets[1];
    expect(ws2).toBeDefined();
    if (!ws2) {
      return;
    }
    ws2.simulateOpen();
    client.requestDiff("w-arena-1");
    const sentCountBefore = ws2.sent.length;
    const callOrder: string[] = [];

    const origClose = ws2.close.bind(ws2);
    ws2.close = () => {
      expect(ws2.onclose).toBeNull();
      origClose();
      callOrder.push("socket.close");
    };
    const origClear = store.clearDiffLoading.bind(store);
    const clearSpy = vi.spyOn(store, "clearDiffLoading").mockImplementation(() => {
      callOrder.push(`clearDiffLoading:ready=${ws2.readyState}:status=${client.status()}`);
      origClear();
    });

    client.disconnect();
    clearSpy.mockRestore();
    expect(ws2.readyState).toBe(3);
    expect(ws2.onclose).toBeNull();
    expect(store.state.diffLoading["w-arena-1"]).toBeUndefined();
    expect(client.status()).toBe("disconnected");
    expect(ws2.sent.length).toBe(sentCountBefore);
    expect(callOrder).toEqual(["socket.close", "clearDiffLoading:ready=3:status=disconnected"]);

    client.dispose();
  });
});
