import { fileURLToPath } from "node:url";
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
import { renderToString } from "solid-js/web";
import { createServer } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it, vi } from "vitest";
import { matchesArenaDraft, outcome, reviewCautions } from "../src/arena-review.js";
import {
  buildArenaWorkerEntries,
  compareTurnsNewestFirst,
  computeArenaDiffTotals,
  isArenaAdoptionDisabled,
  isArenaDiffStale,
} from "../src/components/ArenaSplitView.js";
import { resolveDraftRepository } from "../src/components/ChatTimeline.js";
import { formatReminderTime, partitionWorkerThreads } from "../src/components/LeftSidebar.js";
import {
  computeReminderTimestamp,
  formatCircuitStateLabel,
  reconcileSetupScriptSync,
  resolveEffectiveCircuitState,
  reviewWorkspacePath,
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
  it("ローカルフォルダを作業先にでき、Compare の対象は Git のみに絞る", () => {
    const folder = { id: "docs", kind: "folder" as const, isPrimary: true };
    const git = { id: "app", isPrimary: false };
    const arena = "/arena claude,codex Compare";
    expect(resolveDraftRepository(undefined, [folder], undefined, "/btw Write")).toMatchObject({
      showTarget: true,
      repoId: "docs",
    });
    expect(resolveDraftRepository(undefined, [folder], undefined, arena)).toMatchObject({
      showTarget: false,
      arenaRepoId: undefined,
    });
    expect(resolveDraftRepository(undefined, [folder, git], "docs", arena)).toMatchObject({
      showTarget: true,
      arenaRepoId: "app",
    });
  });

  it("切断した Worker は再開せず、新しい下書きの作業先だけを選び直す", () => {
    const worker = { id: "w", repoId: "old" };
    for (const text of ["continue", "/fork copy", "/btw --from w copy"]) {
      expect(resolveDraftRepository(worker, [], null, text).needsReconnect).toBe(true);
    }
    for (const text of ["/btw Draft", "/ASK Read"]) {
      expect(resolveDraftRepository(worker, [], undefined, text)).toMatchObject({
        showTarget: true,
        repoId: "old",
      });
      expect(resolveDraftRepository(worker, [], null, text)).toMatchObject({
        showTarget: true,
        repoId: null,
        needsReconnect: false,
      });
    }
    expect(resolveDraftRepository(worker, [], undefined, "/btw --from w copy").showTarget).toBe(
      false,
    );
    const connected = [{ id: "new", isPrimary: true }];
    expect(
      resolveDraftRepository(worker, connected, "new", "/ARENA claude,codex Compare"),
    ).toMatchObject({
      showTarget: true,
      arenaRepoId: "new",
      needsReconnect: false,
    });
    expect(worker.repoId).toBe("old");
  });

  it("only consumes a matching comparison draft, independent of engine order", () => {
    const input = { prompt: "Test", engines: ["claude", "codex"] } as const;
    expect(matchesArenaDraft(" Test ", input)).toBe(true);
    expect(matchesArenaDraft("/arena codex,claude Test", input)).toBe(true);
    expect(matchesArenaDraft("/arena claude,agy Test", input)).toBe(false);
    expect(matchesArenaDraft("/arena claude,codex,grok Test", input)).toBe(false);
    expect(matchesArenaDraft("/arena claude,codex Other", input)).toBe(false);
    expect(matchesArenaDraft("/ask Test", { ...input, prompt: "/ask Test" })).toBe(false);
  });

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

    expect(parseSlashCommand("/arena claude,codex -- ,grok style refactor")).toEqual({
      kind: "arena",
      engines: ["claude", "codex"],
      prompt: ",grok style refactor",
    });

    expect(parseSlashCommand("/arena claude,codex ,please refactor carefully")).toMatchObject({
      kind: "error",
      command: "/arena",
    });
    expect(parseSlashCommand("/arena claude,codex -- ,please refactor carefully")).toEqual({
      kind: "arena",
      engines: ["claude", "codex"],
      prompt: ",please refactor carefully",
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
    expect(parseSlashCommand("/arena claude,codex ,grok,agy Compare")).toMatchObject({
      kind: "error",
      command: "/arena",
    });
    expect(parseSlashCommand("/arena claude,codex ,unknown Compare")).toMatchObject({
      kind: "error",
      command: "/arena",
    });
    expect(parseSlashCommand("/arena claude,codex ,grok.ts Compare")).toMatchObject({
      kind: "error",
      command: "/arena",
    });
    expect(parseSlashCommand("/arena claude,codex -- ,grok.ts Compare")).toEqual({
      kind: "arena",
      engines: ["claude", "codex"],
      prompt: ",grok.ts Compare",
    });
    expect(parseSlashCommand("/arena claude,codex -- ,grok,agy")).toEqual({
      kind: "arena",
      engines: ["claude", "codex"],
      prompt: ",grok,agy",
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
    expect(entries[1]?.hasAdoptableWorktree).toBe(true);
    const candidate = entries[1];
    if (!candidate?.thread) throw new Error("Worker がありません");
    for (const [startup, label] of [
      [{ phase: "waiting_on_lock" }, "Waiting on lock"],
      [{ phase: "running_setup" }, "Running setup"],
      [
        { phase: "launch_failed", reason: "setup", exitCode: 7 },
        "Setup failed · Setup exited with code 7",
      ],
      [{ phase: "launch_failed", reason: "engine" }, "Launch failed · Could not start the engine"],
    ] as const) {
      expect(
        outcome({
          ...candidate,
          thread: {
            ...candidate.thread,
            startup,
            finishSummary: null,
            latestCheckpointSummary: null,
          },
        }),
      ).toBe(label);
    }
    expect(
      outcome({
        ...candidate,
        thread: {
          ...candidate.thread,
          startup: { phase: "launch_failed", reason: "setup", exitCode: 7 },
          finishSummary: "完了",
        },
      }),
    ).toBe("Setup failed · Setup exited with code 7 · 完了");
    expect(
      outcome({
        ...candidate,
        hasActiveTurn: true,
        thread: {
          ...candidate.thread,
          startup: null,
          finishSummary: null,
          latestCheckpointSummary: null,
          status: "running",
        },
      }),
    ).toBe("Work is in progress.");
    const worktreeGatedEntries = buildArenaWorkerEntries(
      initialArena,
      store.state.threads,
      { [sampleTurn.id]: sampleTurn },
      {},
      {},
      {
        "t-arena-codex": {
          threadId: "t-arena-codex",
          repoId: "repo-1",
          worktreePath: "/tmp/wt-codex",
          branchName: "ap/arena-codex",
          baseBranch: "main",
          baseCommit: "abc123",
        },
      },
    );
    expect(worktreeGatedEntries[0]?.hasAdoptableWorktree).toBe(false);
    expect(worktreeGatedEntries[1]?.hasAdoptableWorktree).toBe(true);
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

    // Zero-flicker completion: streaming text length matches `len`, status flips without calling requestBody or clobbering text
    store.onDelta({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [
        {
          op: "message.started",
          item: {
            kind: "message",
            id: "m-zf-1",
            threadId: "t-coord",
            turnId: "turn-zf-1",
            role: "assistant",
            status: "streaming",
            text: "",
            ordinal: 10,
            createdAt: 3100,
          },
        },
      ],
    });
    store.onStream({ t: "stream", mid: "m-zf-1", off: 0, text: "streamed hello" });
    store.onDelta({
      t: "delta",
      prevSeq: 3,
      seq: 4,
      ops: [
        { op: "message.completed", id: "m-zf-1", model: "opus", len: "streamed hello".length },
        { op: "message.modelUpdated", id: "m-zf-1", model: "actual" },
      ],
    });
    const completedMsg = store.state.items["m-zf-1"];
    expect(completedMsg?.kind).toBe("message");
    if (completedMsg?.kind === "message") {
      expect(completedMsg.model).toBe("actual");
      expect(completedMsg.status).toBe("complete");
      expect(completedMsg.text).toBe("streamed hello");
    }
    expect(requestBody).not.toHaveBeenCalled();

    const snapshot = (seq: number, id: string) =>
      store.onSnapshot({
        t: "snapshot",
        epoch: "ep-p4",
        seq,
        state: makeSnapshot({
          arenas: {},
          libraryItems: [
            {
              projectId: initialArena.projectId,
              name: "比較",
              target: { kind: "arena", arenaGroupId: id },
              library: { status: "trashed", changedAt: now, version: 1 },
            },
          ],
        }),
      });
    const now = Date.now();
    store.selectThread("t-coord");
    store.selectArena("arena-1");
    expect(store.state.selectedArenaId).toBe("arena-1");
    snapshot(5, "arena-1");
    expect(store.state.selectedArenaId).toBeNull();
    expect(store.state.selectedThreadId).toBe("t-coord");
    snapshot(6, "arena-2");
    expect(store.state.libraryItems[0]?.target).toEqual({ kind: "arena", arenaGroupId: "arena-2" });
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-p4",
      seq: 7,
      state: makeSnapshot({ arenas: { "arena-1": initialArena } }),
    });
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

    // connect() also resets stale diffLoading state
    store.markDiffLoading("w-arena-1", true);
    client.connect();
    expect(store.state.diffLoading["w-arena-1"]).toBeUndefined();

    client.dispose();
  });

  it("advances store.circuitNowMs() automatically when an open circuit cooldown expires", () => {
    vi.useFakeTimers();
    try {
      const store = createWorkspaceStore(
        { resubscribe: () => {}, requestBody: () => {} },
        { now: () => Date.now() },
      );
      const startMs = Date.now();
      store.applyFrame({
        t: "delta",
        prevSeq: 0,
        seq: 1,
        ops: [
          {
            op: "circuit.updated",
            circuit: {
              engine: "codex",
              state: "open",
              consecutiveQuotaErrors: 1,
              cooldownUntil: startMs + 5_000,
              openedAt: startMs,
              lastError: "429",
            },
          },
        ],
      });
      expect(
        resolveEffectiveCircuitState(store.state.engineCircuits.codex, store.circuitNowMs()),
      ).toBe("open");

      vi.advanceTimersByTime(5_100);
      expect(
        resolveEffectiveCircuitState(store.state.engineCircuits.codex, store.circuitNowMs()),
      ).toBe("half_open");
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires explicit -- separator for comma-prefixed /arena prompts and rejects space-before-comma typos", () => {
    const missingSeparator = parseSlashCommand("/arena claude,codex ,grok.ts を確認");
    expect(missingSeparator).toMatchObject({ kind: "error", command: "/arena" });
    const okFileWithSeparator = parseSlashCommand("/arena claude,codex -- ,grok.ts を確認");
    expect(okFileWithSeparator).toEqual({
      kind: "arena",
      engines: ["claude", "codex"],
      prompt: ",grok.ts を確認",
    });

    const badSpaceBeforeComma = parseSlashCommand("/arena claude,codex ,grok Compare");
    expect(badSpaceBeforeComma).toMatchObject({ kind: "error", command: "/arena" });

    const badMixedWhitespaceCommas = parseSlashCommand("/arena claude,codex ,,grok Compare");
    expect(badMixedWhitespaceCommas).toMatchObject({ kind: "error", command: "/arena" });

    const badOnlyCommasAndSpaces = parseSlashCommand("/arena claude,codex ,, ");
    expect(badOnlyCommasAndSpaces).toMatchObject({ kind: "error", command: "/arena" });

    const okExplicitSeparator = parseSlashCommand("/arena claude,codex -- ,grok Compare");
    expect(okExplicitSeparator).toEqual({
      kind: "arena",
      engines: ["claude", "codex"],
      prompt: ",grok Compare",
    });
  });

  it("orders equal-startedAt Arena turns deterministically by higher turn ordinal", () => {
    const arena: ArenaGroup = {
      id: "arena-tie",
      projectId: "proj-1",
      title: "Tie Break",
      prompt: "Compare",
      baseCommit: "abc123",
      contextVersion: 1,
      sourceThreadId: "coord-1",
      sourceSeq: 1,
      engines: ["claude"],
      workerThreadIds: ["w-tie-1"],
      status: "running",
      winnerThreadId: null,
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const worker: Thread = {
      id: "w-tie-1",
      projectId: "proj-1",
      role: "worker",
      origin: "arena",
      arenaGroupId: "arena-tie",
      parentThreadId: "coord-1",
      forkFromSeq: 1,
      title: "Tie Worker",
      preferredEngine: "claude",
      preferredModel: null,
      preferredEffort: null,
      status: "completed",
      remindAt: null,
      remindNote: null,
      finishSummary: null,
      finishNextSteps: null,
      latestCheckpointSummary: null,
      latestCheckpointRef: null,
      conflictThreadIds: [],
      revision: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const olderSameMs: Turn = {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FB1",
      threadId: "w-tie-1",
      engineSessionId: "s-1",
      ordinal: 1,
      triggerKind: "user",
      trustLevel: "trusted",
      status: "completed",
      preambleBlobSha256: null,
      startCheckpointRef: null,
      endCheckpointRef: null,
      errorKind: null,
      errorDetail: null,
      startedAt: 5_000,
      endedAt: 5_001,
    };
    const newerSameMs: Turn = {
      ...olderSameMs,
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA0",
      ordinal: 2,
      triggerKind: "handover",
      status: "completed",
    };

    const entries = buildArenaWorkerEntries(
      arena,
      { "w-tie-1": worker },
      {
        [olderSameMs.id]: olderSameMs,
        [newerSameMs.id]: newerSameMs,
      },
      {},
      {},
    );
    expect(entries[0]?.latestTurn?.id).toBe(newerSameMs.id);
  });

  it("tracks diffReceivedCount and preserves prior cached diff when markDiffError fires", () => {
    const store = createWorkspaceStore({
      resubscribe: () => undefined,
      requestBody: () => undefined,
    });
    const firstDiff: ThreadDiffPayload = {
      threadId: "w-diff-err",
      repoId: "repo-1",
      baseCommit: "abc123",
      headRef: "refs/heads/ap/w-diff-err",
      files: [
        {
          path: "src/app.ts",
          status: "modified",
          binary: false,
          additions: 1,
          deletions: 0,
          patch: "+export const ok = true;",
        },
      ],
      truncated: false,
    };
    store.onDiff({ t: "diff", diff: firstDiff });
    expect(store.state.diffReceivedCount["w-diff-err"]).toBe(1);
    expect(store.state.diffError["w-diff-err"]).toBeNull();
    expect(store.state.diffLoading["w-diff-err"]).toBe(false);

    store.markDiffLoading("w-diff-err", true);
    store.markDiffError("w-diff-err", "Diff refresh timed out");
    expect(store.state.diffLoading["w-diff-err"]).toBe(false);
    expect(store.state.diffError["w-diff-err"]).toBe("Diff refresh timed out");
    expect(store.state.diffReceivedCount["w-diff-err"]).toBe(1);
    expect(store.state.diffs["w-diff-err"]?.files[0]?.path).toBe("src/app.ts");

    store.onDiff({
      t: "diff",
      diff: { ...firstDiff, baseCommit: "def456" },
    });
    expect(store.state.diffReceivedCount["w-diff-err"]).toBe(2);
    expect(store.state.diffError["w-diff-err"]).toBeNull();
    expect(store.state.diffs["w-diff-err"]?.baseCommit).toBe("def456");

    // Run-15 Finding #10: stale checkpoint diff detection for ArenaSplitView
    const baseStaleEntry = {
      threadId: "w-stale",
      engine: "codex" as const,
      thread: {
        id: "w-stale",
        projectId: "proj-1",
        role: "worker" as const,
        origin: "arena" as const,
        arenaGroupId: "arena-1",
        parentThreadId: "coord-1",
        forkFromSeq: 1,
        title: "Worker",
        preferredEngine: "codex" as const,
        preferredModel: null,
        preferredEffort: null,
        status: "idle" as const,
        remindAt: null,
        remindNote: null,
        finishSummary: null,
        finishNextSteps: null,
        latestCheckpointSummary: null,
        latestCheckpointRef: "refs/anyprojects/checkpoints/w-stale/t2-end",
        conflictThreadIds: [],
        revision: 2,
        createdAt: 1,
        updatedAt: 2,
      },
      latestTurn: {
        id: "t2",
        threadId: "w-stale",
        engineSessionId: "es-1",
        triggerKind: "user" as const,
        trustLevel: "trusted" as const,
        status: "completed" as const,
        preambleBlobSha256: null,
        startCheckpointRef: "refs/anyprojects/checkpoints/w-stale/t2-start",
        endCheckpointRef: "refs/anyprojects/checkpoints/w-stale/t2-end",
        errorKind: null,
        errorDetail: null,
        startedAt: 20,
        endedAt: 30,
      },
      hasActiveTurn: false,
      diff: {
        threadId: "w-stale",
        baseCommit: "base-0",
        headRef: "refs/anyprojects/checkpoints/w-stale/t1-end",
        files: [],
        truncated: false,
      },
      diffLoading: false,
      diffError: null,
      hasAdoptableWorktree: true,
      isWinner: false,
    };
    expect(reviewCautions(baseStaleEntry, []).map((item) => item.label)).toEqual([
      "No file changes",
    ]);
    expect(reviewCautions({ ...baseStaleEntry, hasActiveTurn: true }, [])).toEqual([]);
    expect(
      reviewCautions(
        {
          ...baseStaleEntry,
          thread: { ...baseStaleEntry.thread, conflictThreadIds: ["other"] },
          latestTurn: { ...baseStaleEntry.latestTurn, status: "interrupted" },
          diff: { ...baseStaleEntry.diff, truncated: true },
        },
        [],
      ).map((item) => item.label),
    ).toEqual(["Conflicts detected", "Run interrupted", "Partial diff"]);
    expect(isArenaDiffStale(baseStaleEntry, "t1:completed")).toBe(true);
    expect(isArenaDiffStale(baseStaleEntry)).toBe(true);
    expect(isArenaDiffStale(baseStaleEntry, "t2:completed")).toBe(false);
    expect(
      isArenaDiffStale({
        ...baseStaleEntry,
        diff: {
          ...baseStaleEntry.diff,
          headRef: "refs/anyprojects/checkpoints/w-stale/t2-end",
        },
      }),
    ).toBe(false);

    // Run-16 Finding #14: Adopt Winner disabled when worktree exists but diff failed/has not loaded yet
    expect(
      isArenaAdoptionDisabled({
        isConnected: true,
        isFinalized: false,
        entry: { ...baseStaleEntry, diff: undefined, hasAdoptableWorktree: true },
        isDiffStale: false,
      }),
    ).toBe(true);
    expect(
      isArenaAdoptionDisabled({
        isConnected: true,
        isFinalized: false,
        entry: {
          ...baseStaleEntry,
          diff: { ...baseStaleEntry.diff, files: [] },
          hasAdoptableWorktree: true,
        },
        isDiffStale: false,
      }),
    ).toBe(false);

    // Run-18 Finding #3: queued / awaiting_permission unstarted candidates cannot be adopted
    expect(
      isArenaAdoptionDisabled({
        isConnected: true,
        isFinalized: false,
        entry: {
          ...baseStaleEntry,
          thread: { ...baseStaleEntry.thread, status: "queued" },
          diff: { ...baseStaleEntry.diff, headRef: baseStaleEntry.latestTurn.endCheckpointRef },
          hasAdoptableWorktree: true,
        },
        isDiffStale: false,
      }),
    ).toBe(true);
    expect(
      isArenaAdoptionDisabled({
        isConnected: true,
        isFinalized: false,
        entry: {
          ...baseStaleEntry,
          thread: { ...baseStaleEntry.thread, status: "awaiting_permission" },
          diff: { ...baseStaleEntry.diff, headRef: baseStaleEntry.latestTurn.endCheckpointRef },
          hasAdoptableWorktree: true,
        },
        isDiffStale: false,
      }),
    ).toBe(true);
    expect(
      isArenaAdoptionDisabled({
        isConnected: true,
        isFinalized: false,
        entry: {
          ...baseStaleEntry,
          latestTurn: undefined,
          thread: { ...baseStaleEntry.thread, status: "failed" },
          diff: { ...baseStaleEntry.diff, files: [] },
          hasAdoptableWorktree: true,
        },
        isDiffStale: false,
      }),
    ).toBe(true);

    // Run-16 Finding #15: setupScriptDirty stays set until server confirms matching script, preserving in-flight edits
    const staleInFlight = reconcileSetupScriptSync({
      projectChanged: false,
      serverScript: "",
      currentDraft: "pnpm install",
      isDirty: true,
      pendingSavedScript: "pnpm install",
    });
    expect(staleInFlight).toEqual({
      draft: "pnpm install",
      isDirty: true,
      pendingSavedScript: "pnpm install",
    });
    const confirmedNoExtraEdits = reconcileSetupScriptSync({
      projectChanged: false,
      serverScript: "pnpm install",
      currentDraft: "pnpm install",
      isDirty: true,
      pendingSavedScript: "pnpm install",
    });
    expect(confirmedNoExtraEdits).toEqual({
      draft: "pnpm install",
      isDirty: false,
      pendingSavedScript: null,
    });
    const confirmedWithNewEdits = reconcileSetupScriptSync({
      projectChanged: false,
      serverScript: "pnpm install",
      currentDraft: "pnpm install && pnpm build",
      isDirty: true,
      pendingSavedScript: "pnpm install",
    });
    expect(confirmedWithNewEdits).toEqual({
      draft: "pnpm install && pnpm build",
      isDirty: true,
      pendingSavedScript: null,
    });

    // Run-19 Finding #9: fetchedKey=null marks cached diff stale on terminal turn & diffLoading blocks adoption
    expect(
      isArenaDiffStale(
        {
          ...baseStaleEntry,
          diff: {
            ...baseStaleEntry.diff,
            headRef: baseStaleEntry.latestTurn.endCheckpointRef,
          },
        },
        null,
      ),
    ).toBe(true);
    expect(
      isArenaAdoptionDisabled({
        isConnected: true,
        isFinalized: false,
        entry: {
          ...baseStaleEntry,
          diff: {
            ...baseStaleEntry.diff,
            headRef: baseStaleEntry.latestTurn.endCheckpointRef,
          },
          diffLoading: true,
          hasAdoptableWorktree: true,
        },
        isDiffStale: false,
      }),
    ).toBe(true);
    expect(
      isArenaAdoptionDisabled({
        isConnected: true,
        isFinalized: false,
        entry: {
          ...baseStaleEntry,
          diff: {
            ...baseStaleEntry.diff,
            headRef: baseStaleEntry.latestTurn.endCheckpointRef,
          },
          diffError: "Diff request timed out",
          hasAdoptableWorktree: true,
        },
        isDiffStale: false,
      }),
    ).toBe(true);

    // Run-20 Finding #9: compareTurnsNewestFirst prefers ordinal over startedAt on backward clock jumps
    const turnOlderOrdinalHigherClock: Turn = {
      ...baseStaleEntry.latestTurn,
      id: "turn-t1",
      ordinal: 1,
      startedAt: 5000,
    };
    const turnNewerOrdinalLowerClock: Turn = {
      ...baseStaleEntry.latestTurn,
      id: "turn-t2",
      ordinal: 2,
      startedAt: 4900,
    };
    expect(
      compareTurnsNewestFirst(turnOlderOrdinalHigherClock, turnNewerOrdinalLowerClock),
    ).toBeGreaterThan(0);
    expect(
      compareTurnsNewestFirst(turnNewerOrdinalLowerClock, turnOlderOrdinalHigherClock),
    ).toBeLessThan(0);
    const orderedArenaEntries = buildArenaWorkerEntries(
      {
        id: "arena-r20-clock",
        projectId: "proj-1",
        title: "Clock Skew Arena",
        prompt: "Check turn ordering",
        baseCommit: "abc123",
        contextVersion: 0,
        sourceThreadId: "th-coord",
        sourceSeq: 0,
        engines: ["codex"],
        workerThreadIds: ["w-stale"],
        status: "ready",
        winnerThreadId: null,
        createdAt: 1000,
        updatedAt: 5000,
      },
      { "w-stale": baseStaleEntry.thread },
      {
        "turn-t1": turnOlderOrdinalHigherClock,
        "turn-t2": turnNewerOrdinalLowerClock,
      },
      {},
      {},
    );
    expect(orderedArenaEntries[0]?.latestTurn?.id).toBe("turn-t2");
  });
});

it("隔離 Compare と通常の Worker で実行先のパスを区別する", () => {
  const reviewThread = makeThread("w", "候補", "worker", { origin: "arena", repoId: null });
  const input = { reviewThread, localProjectsPath: "/data/projects", localChatsPath: null };
  expect(reviewWorkspacePath(input)).toBe("/data/workspaces/proj-1/w");
  expect(reviewWorkspacePath({ ...input, localProjectsPath: "C:\\data\\projects" })).toBe(
    "C:\\data\\workspaces\\proj-1\\w",
  );
  expect(reviewWorkspacePath({ ...input, localProjectsPath: null })).toBeUndefined();
  expect(
    reviewWorkspacePath({ ...input, reviewThread: { ...reviewThread, origin: "spawned" } }),
  ).toBe("/data/projects/proj-1/workers/w");
});

it("隔離 Compare の結果と採用ボタンの表示・読み上げが日英で一致する", async () => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [
      {
        name: "stub-icons",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith("/Icon.js")) return "\0icon";
        },
        load(id) {
          if (id === "\0icon") return "export function Icon(){return null}";
        },
      },
      solidPlugin({ ssr: true }),
    ],
  });
  try {
    const { ArenaSplitView } = await server.ssrLoadModule("/src/components/ArenaSplitView.tsx");
    const { setLocalePreference } = await server.ssrLoadModule("/src/i18n/index.ts");
    const workerThreadIds = ["a", "b"];
    const threads = Object.fromEntries(
      workerThreadIds.map((id) => [
        id,
        makeThread(id, id, "worker", {
          origin: "arena",
          repoId: null,
          arenaGroupId: "compare",
          status: "completed",
          finishSummary: `回答${id}`,
        }),
      ]),
    );
    for (const [locale, badge, label] of [
      ["ja", "隔離ワークスペース", "この結果を採用"],
      ["en", "Isolated Workspace", "Select this result"],
    ] as const) {
      setLocalePreference(locale);
      const html = renderToString(() =>
        ArenaSplitView({
          arena: {
            id: "compare",
            repoId: null,
            baseCommit: "",
            workerThreadIds,
            engines: ["claude", "codex"],
            status: "ready",
            prompt: "Compare",
            contextVersion: 1,
          },
          threads,
          repositories: [],
          items: {},
          turns: {},
          diffs: {},
          diffLoading: {},
          safeMode: { active: false },
          isConnected: true,
          canManage: true,
          canPreview: false,
        }),
      );
      expect(html).toContain(badge);
      for (const id of workerThreadIds) {
        expect(html).toContain(`回答${id}`);
        const button = html.match(
          new RegExp(`<button[^>]*data-arena-adopt="${id}"[^>]*>.*?</button>`, "s"),
        )?.[0];
        expect(button).toContain(`aria-label="${label}"`);
        expect(button?.replace(/<[^>]+>/g, "").trim()).toBe(label);
      }
    }
  } finally {
    await server.close();
  }
});
