import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineId } from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import {
  canDispatchEngine,
  createEmptyOrchestratorState,
  decide,
  effectiveCircuitState,
  OrchestratorError,
  type OrchestratorState,
  selectHealthyFallbackEngine,
} from "../src/orchestrator/state-machine.js";
import { composeBriefPacket } from "../src/prompt/composer.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { ReminderScheduler } from "../src/runtime/reminder-scheduler.js";
import { WsGateway } from "../src/ws/gateway.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCtx(commandId: string, now: number) {
  let n = 0;
  return {
    now,
    commandId,
    nextId: () => `${commandId}-id-${++n}`,
  };
}

function seedProjectState(now = 1_000): OrchestratorState {
  const created = decide(
    createEmptyOrchestratorState(),
    {
      type: "CreateProject",
      projectId: "proj-1",
      repoId: "repo-1",
      primaryThreadId: "coord-1",
      name: "Phase4Demo",
      rootPath: "/tmp/repo",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
      worktreeSetupScript: "cp .env.example .env",
    },
    makeCtx("cmd-proj", now),
  );
  return created.nextState;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 4 Pure Orchestrator — /btw, /fork Arena, Reminders, Circuit Breaker & Failover", () => {
  it("BtwRequested never invokes a Coordinator turn, emits btwChip + wakes=false inbox + CREATE_WORKTREE + START_TURN, and supports readOnly & max_concurrent_workers queueing", () => {
    let state = seedProjectState(1_000);

    // Start an active turn on Coordinator to prove /btw NEVER blocks or touches Coordinator turns
    const coordPrompt = decide(
      state,
      {
        type: "SendPrompt",
        projectId: "proj-1",
        threadId: "coord-1",
        turnId: "coord-turn-1",
        userMessageId: "coord-msg-1",
        text: "Long architecture discussion",
      },
      makeCtx("cmd-coord", 1_100),
    );
    state = coordPrompt.nextState;

    // 1. Standard /btw while Coordinator is running
    const btw1 = decide(
      state,
      {
        type: "BtwRequested",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        workerThreadId: "btw-w1",
        chipId: "chip-1",
        initialTurnId: "btw-turn-1",
        initialUserMessageId: "btw-msg-1",
        taskId: "btw-task-1",
        inboxItemId: "inbox-btw-1",
        text: "Fix typo in @src/login.ts",
        mentions: ["@src/login.ts"],
        engine: "codex",
      },
      makeCtx("cmd-btw-1", 1_200),
    );
    state = btw1.nextState;

    // Coordinator turn is untouched; zero TurnRequested/START_TURN on coord-1
    expect(
      btw1.events.some(
        (e) => e.eventType === "TurnRequested" && e.payload.turn.threadId === "coord-1",
      ),
    ).toBe(false);
    expect(
      btw1.outboxEffects.some(
        (o) => o.effectType === "START_TURN" && o.payload.threadId === "coord-1",
      ),
    ).toBe(false);

    // Worker created with origin="btw", task created, btwChip emitted on coord-1, inbox wakes=false
    expect(state.threads["btw-w1"]?.origin).toBe("btw");
    expect(state.threads["btw-w1"]?.status).toBe("running");
    expect(state.tasks["btw-task-1"]?.status).toBe("in_progress");
    expect(state.btwChips["chip-1"]?.workerThreadId).toBe("btw-w1");
    expect(state.btwChips["chip-1"]?.threadId).toBe("coord-1");
    expect(state.inboxItems["inbox-btw-1"]?.kind).toBe("btw_spawned");
    expect(state.inboxItems["inbox-btw-1"]?.wakes).toBe(false);

    const createWt = btw1.outboxEffects.find((o) => o.effectType === "CREATE_WORKTREE");
    expect(createWt).toBeDefined();
    expect(createWt?.effectType === "CREATE_WORKTREE" && createWt.payload.setupScript).toBe(
      "cp .env.example .env",
    );
    const startTurn = btw1.outboxEffects.find((o) => o.effectType === "START_TURN");
    expect(startTurn?.idempotencyClass).toBe("at-most-once");
    expect(startTurn?.effectType === "START_TURN" && startTurn.payload.threadId).toBe("btw-w1");

    // 2. Read-only /btw (--read-only / /ask): NO TaskUpserted and NO CREATE_WORKTREE
    const btwRo = decide(
      state,
      {
        type: "BtwRequested",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        workerThreadId: "btw-ro-1",
        chipId: "chip-ro-1",
        initialTurnId: "btw-ro-turn-1",
        initialUserMessageId: "btw-ro-msg-1",
        text: "Where is retry logic?",
        readOnly: true,
      },
      makeCtx("cmd-btw-ro", 1_300),
    );
    state = btwRo.nextState;

    expect(state.threads["btw-ro-1"]?.readOnly).toBe(true);
    expect(btwRo.events.some((e) => e.eventType === "TaskUpserted")).toBe(false);
    expect(btwRo.outboxEffects.some((o) => o.effectType === "CREATE_WORKTREE")).toBe(false);
    expect(btwRo.outboxEffects.some((o) => o.effectType === "START_TURN")).toBe(true);
    expect(state.btwChips["chip-ro-1"]?.readOnly).toBe(true);

    // 3. Respects max_concurrent_workers queueing
    state = decide(
      state,
      {
        type: "UpdateProjectSettings",
        projectId: "proj-1",
        maxConcurrentWorkers: 2,
      },
      makeCtx("cmd-limit", 1_350),
    ).nextState;

    const btwQueued = decide(
      state,
      {
        type: "BtwRequested",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        workerThreadId: "btw-queued-1",
        chipId: "chip-q-1",
        initialTurnId: "btw-q-turn-1",
        initialUserMessageId: "btw-q-msg-1",
        taskId: "btw-q-task-1",
        text: "Queued task",
      },
      makeCtx("cmd-btw-q", 1_400),
    );
    expect(btwQueued.nextState.threads["btw-queued-1"]?.status).toBe("queued");
    expect(btwQueued.nextState.tasks["btw-q-task-1"]?.status).toBe("queued");
    expect(btwQueued.outboxEffects.some((o) => o.effectType === "START_TURN")).toBe(false);
  });

  it("ForkThread & StartArena share identical snapshot metadata, enforce unique winner on AdoptArenaWinner, archive & clean losers, and reject double adoption", () => {
    let state = seedProjectState(2_000);

    // ForkThread from coordinator with explicit checkpoint commit
    const forked = decide(
      state,
      {
        type: "ForkThread",
        projectId: "proj-1",
        sourceThreadId: "coord-1",
        newThreadId: "fork-1",
        fromSeq: 12,
        fromCommit: "abc123def456",
        engine: "grok",
        title: "Explore Alt Approach",
      },
      makeCtx("cmd-fork", 2_100),
    );
    state = forked.nextState;
    expect(state.threads["fork-1"]?.origin).toBe("fork");
    expect(state.threads["fork-1"]?.forkFromSeq).toBe(12);
    expect(state.threads["fork-1"]?.latestCheckpointRef).toBe("abc123def456");
    const forkWt = forked.outboxEffects.find((o) => o.effectType === "CREATE_WORKTREE");
    expect(forkWt?.effectType === "CREATE_WORKTREE" && forkWt.payload.fromCommit).toBe(
      "abc123def456",
    );

    // StartArena with 3 engines sharing identical (baseCommit, contextVersion, prompt)
    const arenaStart = decide(
      state,
      {
        type: "StartArena",
        projectId: "proj-1",
        arenaGroupId: "arena-1",
        sourceThreadId: "coord-1",
        sourceSeq: 20,
        title: "Auth Middleware",
        prompt: "Implement JWT middleware",
        baseCommit: "1111222233334444555566667777888899990000",
        contextVersion: 4,
        engines: ["claude", "codex", "grok"],
        workerThreadIds: ["aw-1", "aw-2", "aw-3"],
        initialTurnIds: ["at-1", "at-2", "at-3"],
        initialUserMessageIds: ["am-1", "am-2", "am-3"],
      },
      makeCtx("cmd-arena", 2_200),
    );
    state = arenaStart.nextState;

    const arena = state.arenas["arena-1"];
    expect(arena?.status).toBe("running");
    expect(arena?.baseCommit).toBe("1111222233334444555566667777888899990000");
    expect(arena?.contextVersion).toBe(4);
    expect(arena?.workerThreadIds).toEqual(["aw-1", "aw-2", "aw-3"]);

    const wtEffects = arenaStart.outboxEffects.filter((o) => o.effectType === "CREATE_WORKTREE");
    expect(wtEffects).toHaveLength(3);
    for (const wt of wtEffects) {
      expect(wt.payload.fromCommit).toBe("1111222233334444555566667777888899990000");
      expect(wt.payload.setupScript).toBe("cp .env.example .env");
    }

    // Complete all 3 workers -> Arena transitions automatically from "running" -> "ready"
    const arenaTurnPairs: ReadonlyArray<readonly [string, string]> = [
      ["aw-1", "at-1"],
      ["aw-2", "at-2"],
      ["aw-3", "at-3"],
    ];
    for (const [wid, tid] of arenaTurnPairs) {
      state = decide(
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: wid,
          turnId: tid,
          engineSessionId: `es-${tid}`,
        },
        makeCtx(`cmd-disp-${wid}`, 2_250),
      ).nextState;
      state = decide(
        state,
        {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: wid,
          status: "done",
          summary: `${wid} done`,
        },
        makeCtx(`cmd-fin-${wid}`, 2_300),
      ).nextState;
      state = decide(
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: wid,
          turnId: tid,
        },
        makeCtx(`cmd-cmp-${wid}`, 2_310),
      ).nextState;
    }
    expect(state.arenas["arena-1"]?.status).toBe("ready");

    // Adopt winner aw-2 -> aw-2 completed, aw-1 & aw-3 archived + REMOVE_WORKTREE emitted
    const adopted = decide(
      state,
      {
        type: "AdoptArenaWinner",
        projectId: "proj-1",
        arenaGroupId: "arena-1",
        winnerThreadId: "aw-2",
        strategy: "merge",
      },
      makeCtx("cmd-adopt-1", 2_400),
    );
    state = adopted.nextState;

    expect(state.arenas["arena-1"]?.status).toBe("adopted");
    expect(state.arenas["arena-1"]?.winnerThreadId).toBe("aw-2");
    expect(state.threads["aw-2"]?.status).toBe("completed");
    expect(state.threads["aw-1"]?.status).toBe("archived");
    expect(state.threads["aw-3"]?.status).toBe("archived");

    const removals = adopted.outboxEffects.filter((o) => o.effectType === "REMOVE_WORKTREE");
    expect(removals.map((r) => r.payload.threadId).sort()).toEqual(["aw-1", "aw-3"]);

    // Double adoption MUST be rejected
    expect(() =>
      decide(
        state,
        {
          type: "AdoptArenaWinner",
          projectId: "proj-1",
          arenaGroupId: "arena-1",
          winnerThreadId: "aw-1",
        },
        makeCtx("cmd-adopt-dup", 2_500),
      ),
    ).toThrow(OrchestratorError);

    // Discarding an already adopted arena MUST be rejected
    expect(() =>
      decide(
        state,
        {
          type: "DiscardArena",
          projectId: "proj-1",
          arenaGroupId: "arena-1",
        },
        makeCtx("cmd-discard-adopted", 2_600),
      ),
    ).toThrow(OrchestratorError);

    // DiscardArena on a fresh arena archives all workers & removes all worktrees
    const arena2 = decide(
      state,
      {
        type: "StartArena",
        projectId: "proj-1",
        arenaGroupId: "arena-2",
        sourceThreadId: "coord-1",
        sourceSeq: 30,
        title: "Experiment",
        prompt: "Try refactor",
        baseCommit: "aaaa1111",
        contextVersion: 4,
        engines: ["claude", "codex"],
        workerThreadIds: ["bw-1", "bw-2"],
        initialTurnIds: ["bt-1", "bt-2"],
        initialUserMessageIds: ["bm-1", "bm-2"],
      },
      makeCtx("cmd-arena-2", 2_700),
    ).nextState;

    const discarded = decide(
      arena2,
      {
        type: "DiscardArena",
        projectId: "proj-1",
        arenaGroupId: "arena-2",
      },
      makeCtx("cmd-discard-2", 2_800),
    );
    expect(discarded.nextState.arenas["arena-2"]?.status).toBe("discarded");
    expect(discarded.nextState.threads["bw-1"]?.status).toBe("archived");
    expect(discarded.nextState.threads["bw-2"]?.status).toBe("archived");
    expect(
      discarded.outboxEffects
        .filter((o) => o.effectType === "REMOVE_WORKTREE")
        .map((r) => r.payload.threadId)
        .sort(),
    ).toEqual(["bw-1", "bw-2"]);
  });

  it("ScheduleReminder / CancelReminder / TriggerDueReminder and wall-clock ReminderScheduler handle due evaluation, cancel, and sleep/restart recovery", async () => {
    const dir = makeTempDir("anyprojects-p4-rem-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    let clock = 10_000;
    const queue = new CommandQueue({ mainDb: db, eventSink: sink, now: () => clock });

    try {
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "RemTest",
          rootPath: dir,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-1",
          threadId: "w-1",
          role: "worker",
          origin: "spawned",
          title: "Review PR #42",
          preferredEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-1",
          threadId: "w-2",
          role: "worker",
          origin: "spawned",
          title: "Follow up later",
          preferredEngine: "claude",
        },
      });

      // Schedule w-1 for t=15_000 and w-2 for t=50_000
      await queue.enqueue({
        source: "external",
        command: {
          type: "ScheduleReminder",
          projectId: "proj-1",
          threadId: "w-1",
          remindAt: 15_000,
          note: "Check CI status",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "ScheduleReminder",
          projectId: "proj-1",
          threadId: "w-2",
          remindAt: 50_000,
        },
      });

      expect(queue.getState().threads["w-1"]?.status).toBe("reminded");
      expect(queue.getState().threads["w-1"]?.remindAt).toBe(15_000);
      expect(queue.getState().threads["w-1"]?.remindNote).toBe("Check CI status");

      // Cancel w-2 before it becomes due
      await queue.enqueue({
        source: "external",
        command: {
          type: "CancelReminder",
          projectId: "proj-1",
          threadId: "w-2",
        },
      });
      expect(queue.getState().threads["w-2"]?.status).toBe("idle");
      expect(queue.getState().threads["w-2"]?.remindAt).toBeNull();

      // Simulate host sleep past 15_000 -> wall-clock jumps to 20_000
      clock = 20_000;
      const triggeredNotices: string[] = [];
      const scheduler = new ReminderScheduler({
        commandQueue: queue,
        pollIntervalMs: 5_000,
        now: () => clock,
        onReminderTriggered: (notice) => triggeredNotices.push(notice.threadId),
      });

      const fired = await scheduler.evaluateDueReminders();
      scheduler.close();

      expect(fired).toEqual(["w-1"]);
      expect(triggeredNotices).toEqual(["w-1"]);
      expect(queue.getState().threads["w-1"]?.status).toBe("idle");
      expect(queue.getState().threads["w-1"]?.remindAt).toBeNull();

      const inboxItems = Object.values(queue.getState().inboxItems).filter(
        (i) => i.kind === "reminder" && i.refId === "w-1",
      );
      expect(inboxItems).toHaveLength(1);
      expect(inboxItems[0]?.wakes).toBe(true);
      expect(inboxItems[0]?.summary).toContain("Check CI status");
    } finally {
      db.close();
    }
  });

  it("Circuit Breaker opens on RecordQuotaFailure, selects only healthy fallback, supports default one-click AcceptFailover, opt-in autoFailoverEnabled, and all-open escalation", () => {
    let state = seedProjectState(3_000);
    state = decide(
      state,
      {
        type: "CreateThread",
        projectId: "proj-1",
        threadId: "w-1",
        role: "worker",
        origin: "spawned",
        title: "Build Feature",
        preferredEngine: "claude",
      },
      makeCtx("cmd-w1", 3_100),
    ).nextState;

    // 1. Default autoFailoverEnabled === false -> opens claude circuit & emits pending FailoverSuggested(codex)
    const q1 = decide(
      state,
      {
        type: "RecordQuotaFailure",
        projectId: "proj-1",
        threadId: "w-1",
        engine: "claude",
        errorDetail: "HTTP 429 rate limit exceeded",
        suggestionId: "sugg-1",
        cooldownMs: 60_000,
      },
      makeCtx("cmd-q1", 3_200),
    );
    state = q1.nextState;

    expect(state.engineCircuits.claude?.state).toBe("open");
    expect(state.engineCircuits.claude?.cooldownUntil).toBe(63_200);
    expect(canDispatchEngine(state.engineCircuits, "claude")).toBe(false);
    expect(state.failoverSuggestions["sugg-1"]?.status).toBe("pending");
    expect(state.failoverSuggestions["sugg-1"]?.suggestedEngine).toBe("codex");
    // Thread did NOT auto-switch while autoFailoverEnabled is false
    expect(state.threads["w-1"]?.preferredEngine).toBe("claude");
    expect(q1.outboxEffects).toHaveLength(0);

    // User clicks AcceptFailover -> switches engine to codex & queues handover START_TURN
    const accepted = decide(
      state,
      {
        type: "AcceptFailover",
        projectId: "proj-1",
        suggestionId: "sugg-1",
        failoverTurnId: "handover-t1",
        failoverUserMessageId: "handover-m1",
      },
      makeCtx("cmd-accept", 3_300),
    );
    state = accepted.nextState;

    expect(state.failoverSuggestions["sugg-1"]?.status).toBe("accepted");
    expect(state.threads["w-1"]?.preferredEngine).toBe("codex");
    expect(state.turns["handover-t1"]?.triggerKind).toBe("handover");
    expect(accepted.outboxEffects.some((o) => o.effectType === "START_TURN")).toBe(true);

    // Complete handover turn so thread is idle again
    state = decide(
      state,
      {
        type: "DispatchTurn",
        projectId: "proj-1",
        threadId: "w-1",
        turnId: "handover-t1",
        engineSessionId: "es-1",
      },
      makeCtx("cmd-disp", 3_350),
    ).nextState;
    state = decide(
      state,
      {
        type: "FailTurn",
        projectId: "proj-1",
        threadId: "w-1",
        turnId: "handover-t1",
        errorKind: "QuotaExceededError",
        errorDetail: "codex 429",
      },
      makeCtx("cmd-fail-codex", 3_400),
    ).nextState;

    // 2. Opt-in autoFailoverEnabled === true -> quota failure on codex auto-switches to antigravity!
    state = decide(
      state,
      {
        type: "UpdateProjectSettings",
        projectId: "proj-1",
        autoFailoverEnabled: true,
      },
      makeCtx("cmd-auto-on", 3_450),
    ).nextState;

    const q2 = decide(
      state,
      {
        type: "RecordQuotaFailure",
        projectId: "proj-1",
        threadId: "w-1",
        engine: "codex",
        errorDetail: "codex quota exceeded",
        suggestionId: "sugg-2",
        failoverTurnId: "handover-t2",
        failoverUserMessageId: "handover-m2",
      },
      makeCtx("cmd-q2", 3_500),
    );
    state = q2.nextState;

    expect(state.engineCircuits.codex?.state).toBe("open");
    // Skipped failed claude (open) and codex (open), selected healthy antigravity
    expect(state.failoverSuggestions["sugg-2"]?.suggestedEngine).toBe("antigravity");
    expect(state.failoverSuggestions["sugg-2"]?.status).toBe("accepted");
    expect(state.threads["w-1"]?.preferredEngine).toBe("antigravity");
    expect(q2.outboxEffects.some((o) => o.effectType === "START_TURN")).toBe(true);

    // 3. Open antigravity and grok too -> ALL engines open -> selectHealthyFallbackEngine returns null!
    for (const eng of ["antigravity", "grok"] as const) {
      state = decide(
        state,
        {
          type: "ResetCircuitBreaker",
          projectId: "proj-1",
          engine: eng,
          state: "open",
        },
        makeCtx(`cmd-open-${eng}`, 3_600),
      ).nextState;
    }

    for (const eng of ["claude", "codex", "antigravity", "grok"] as readonly EngineId[]) {
      expect(selectHealthyFallbackEngine(state.engineCircuits, eng)).toBeNull();
    }

    const qAllOpen = decide(
      state,
      {
        type: "RecordQuotaFailure",
        projectId: "proj-1",
        threadId: "w-1",
        engine: "antigravity",
        errorDetail: "all quota gone",
        suggestionId: "sugg-all-open",
      },
      makeCtx("cmd-q-all", 3_700),
    );
    state = qAllOpen.nextState;
    expect(state.failoverSuggestions["sugg-all-open"]?.suggestedEngine).toBeNull();
    expect(state.failoverSuggestions["sugg-all-open"]?.status).toBe("pending");
    expect(qAllOpen.outboxEffects).toHaveLength(0);

    // Attempting to accept failover targeting an open engine MUST throw
    expect(() =>
      decide(
        state,
        {
          type: "AcceptFailover",
          projectId: "proj-1",
          suggestionId: "sugg-all-open",
          targetEngine: "claude",
        },
        makeCtx("cmd-bad-accept", 3_800),
      ),
    ).toThrow(OrchestratorError);

    // DismissFailover works cleanly
    const dismissed = decide(
      state,
      {
        type: "DismissFailover",
        projectId: "proj-1",
        suggestionId: "sugg-all-open",
      },
      makeCtx("cmd-dismiss", 3_900),
    );
    expect(dismissed.nextState.failoverSuggestions["sugg-all-open"]?.status).toBe("dismissed");
  });

  it("persists and hydrates arenas, engineCircuits, failoverSuggestions, btwChips, and project settings across DB reopen", async () => {
    const dir = makeTempDir("anyprojects-p4-db-");
    const dbPath = join(dir, "main.db");

    {
      const db = new MainDb(dbPath);
      const sink = new EventSink(db);
      const queue = new CommandQueue({ mainDb: db, eventSink: sink, now: () => 5_000 });
      try {
        await queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-1",
            repoId: "repo-1",
            primaryThreadId: "coord-1",
            name: "PersistTest",
            rootPath: dir,
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        await queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-1",
            autoFailoverEnabled: true,
            worktreeSetupScript: "echo ready",
          },
        });
        await queue.enqueue({
          source: "external",
          command: {
            type: "BtwRequested",
            projectId: "proj-1",
            coordinatorThreadId: "coord-1",
            workerThreadId: "btw-1",
            chipId: "chip-1",
            initialTurnId: "t-btw-1",
            initialUserMessageId: "m-btw-1",
            text: "Quick read-only check",
            readOnly: true,
          },
        });
        await queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-1",
            arenaGroupId: "arena-1",
            sourceThreadId: "coord-1",
            sourceSeq: 1,
            title: "Bench",
            prompt: "Compare",
            baseCommit: "deadbeef",
            contextVersion: 0,
            engines: ["claude", "codex"],
            workerThreadIds: ["aw-1", "aw-2"],
            initialTurnIds: ["at-1", "at-2"],
            initialUserMessageIds: ["am-1", "am-2"],
          },
        });
        await queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-1",
            threadId: "aw-1",
            engine: "claude",
            errorDetail: "429 limit",
            suggestionId: "sugg-1",
          },
        });
      } finally {
        db.close();
      }
    }

    // Reopen fresh MainDb and verify both readOrchestratorState() and readWorkspaceSnapshot()
    const db2 = new MainDb(dbPath);
    try {
      const orch = db2.readOrchestratorState();
      expect(orch.projects["proj-1"]?.autoFailoverEnabled).toBe(true);
      expect(orch.projects["proj-1"]?.worktreeSetupScript).toBe("echo ready");
      expect(orch.threads["btw-1"]?.readOnly).toBe(true);
      expect(orch.btwChips["chip-1"]?.workerThreadId).toBe("btw-1");
      expect(orch.arenas["arena-1"]?.baseCommit).toBe("deadbeef");
      expect(orch.engineCircuits.claude?.state).toBe("open");
      expect(orch.failoverSuggestions["sugg-1"]?.failedEngine).toBe("claude");

      const snap = db2.readWorkspaceSnapshot("proj-1");
      expect(snap.state.arenas?.["arena-1"]?.workerThreadIds).toEqual(["aw-1", "aw-2"]);
      expect(snap.state.engineCircuits?.claude?.state).toBe("open");
      expect(snap.state.failoverSuggestions?.["sugg-1"]?.id).toBe("sugg-1");
      expect(snap.state.items["chip-1"]?.kind).toBe("btwChip");
      expect(snap.state.timeline["coord-1"]).toContain("chip-1");
    } finally {
      db2.close();
    }
  });

  it("composeBriefPacket covers all 7 sections cleanly", () => {
    const brief = composeBriefPacket({
      workerThreadId: "w-btw",
      workerTitle: "Side fix",
      contractVersion: 1,
      contextVersion: 2,
      contextSnapshotText: "Architecture: pure state machine.",
      btwPrompt: "Inspect @README.md",
      resolvedMentions: [{ mention: "@README.md", resolvedPath: "/repo/README.md" }],
      coordinatorMessages: [
        { id: "m1", turnId: "t1", role: "user", text: "Hello", ordinal: 0, seq: 1 },
      ],
      selectedWorker: {
        threadId: "w-sel",
        title: "Selected",
        latestCheckpointSummary: "Halfway done",
      },
      activeWorkers: [
        {
          threadId: "w-act",
          title: "Active",
          engine: "codex",
          status: "running",
          modifiedFiles: ["src/a.ts"],
        },
      ],
      baseCommit: "0123456789abcdef",
    });
    expect(brief.packet).toContain("## 1. Worker Role Contract");
    expect(brief.packet).toContain("## 2. Shared Context Snapshot");
    expect(brief.packet).toContain("## 3. /btw Instruction & Resolved @file Mentions");
    expect(brief.packet).toContain("## 4. Recent Coordinator Conversation Excerpt");
    expect(brief.packet).toContain("## 5. Selected Worker Checkpoint Summary");
    expect(brief.packet).toContain("## 6. Active Workers & Modified Files (Conflict Awareness)");
    expect(brief.packet).toContain("## 7. Base Commit & Completion Contract");
  });

  it("covers CodeRabbit hardening: InterruptTurn Arena readiness, mid-turn finish waiting, ScheduleReminder/TriggerDueReminder guards, cooldown expiry, /btw wakes=false, btw chip engine sync, StartArena dedup/untrusted/concurrency, and WsGateway UNSUPPORTED", async () => {
    const dir = makeTempDir("anyprojects-p4-cr-regressions-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    let clock = 50_000;
    const queue = new CommandQueue({ mainDb: db, eventSink: sink, now: () => clock });

    try {
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-cr",
          repoId: "repo-cr",
          primaryThreadId: "coord-cr",
          name: "CR-Test",
          rootPath: "/tmp/repo-cr",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpdateProjectSettings",
          projectId: "proj-cr",
          maxConcurrentWorkers: 2,
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: "proj-cr",
          threadId: "coord-cr",
          turnId: "turn-coord-cr",
          userMessageId: "msg-coord-cr",
          text: "Coordinate",
        },
      });

      // 1. Arena readiness waits for active turn completion even after mid-turn `finish`, AND fires on `InterruptTurn`
      await queue.enqueue({
        source: "external",
        command: {
          type: "StartArena",
          projectId: "proj-cr",
          arenaGroupId: "arena-ready-test",
          sourceThreadId: "coord-cr",
          sourceSeq: 1,
          title: "Ready Race",
          prompt: "Build",
          baseCommit: "abc1234",
          contextVersion: 1,
          engines: ["claude", "codex"],
          workerThreadIds: ["aw-1", "aw-2"],
          initialTurnIds: ["at-1", "at-2"],
          initialUserMessageIds: ["am-1", "am-2"],
        },
      });
      // Worker 1 finishes its turn cleanly
      db.createEngineSession({
        id: "es-at-1",
        threadId: "aw-1",
        engine: "claude",
        acpSessionId: "acp-at-1",
        generation: 1,
        syncedThroughSeq: 0,
        contractVersionInjected: 1,
        contextVersionInjected: 1,
        cliVersion: "1.0.0",
        status: "active",
        createdAt: clock,
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: "proj-cr",
          threadId: "aw-1",
          turnId: "at-1",
          engineSessionId: "es-at-1",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorkerFinished",
          projectId: "proj-cr",
          workerThreadId: "aw-1",
          turnId: "at-1",
          status: "done",
          summary: "Done",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: { type: "CompleteTurn", projectId: "proj-cr", threadId: "aw-1", turnId: "at-1" },
      });
      expect(queue.getState().arenas["arena-ready-test"]?.status).toBe("running");

      // Worker 2 reports `finish` mid-turn BEFORE CompleteTurn -> Arena must NOT become ready yet!
      db.createEngineSession({
        id: "es-at-2",
        threadId: "aw-2",
        engine: "codex",
        acpSessionId: "acp-at-2",
        generation: 1,
        syncedThroughSeq: 0,
        contractVersionInjected: 1,
        contextVersionInjected: 1,
        cliVersion: "1.0.0",
        status: "active",
        createdAt: clock,
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: "proj-cr",
          threadId: "aw-2",
          turnId: "at-2",
          engineSessionId: "es-at-2",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorkerFinished",
          projectId: "proj-cr",
          workerThreadId: "aw-2",
          turnId: "at-2",
          status: "done",
          summary: "Done early",
        },
      });
      expect(queue.getState().arenas["arena-ready-test"]?.status).toBe("running");

      // Cancelling Worker 2's active turn (`InterruptTurn`) settles the Arena -> status becomes `ready`
      await queue.enqueue({
        source: "external",
        command: {
          type: "InterruptTurn",
          projectId: "proj-cr",
          threadId: "aw-2",
          turnId: "at-2",
          reason: "user_cancel",
        },
      });
      expect(queue.getState().arenas["arena-ready-test"]?.status).toBe("ready");

      // 2. /btw needs_input must NEVER wake Coordinator (`wakes: false`), and btw_chips engine syncs on ThreadEngineSwitched
      const btwRes = await queue.enqueue({
        source: "external",
        command: {
          type: "BtwRequested",
          projectId: "proj-cr",
          coordinatorThreadId: "coord-cr",
          workerThreadId: "btw-cr-1",
          chipId: "chip-cr-1",
          initialTurnId: "t-btw-cr-1",
          initialUserMessageId: "m-btw-cr-1",
          text: "Quick check",
          engine: "claude",
        },
      });
      expect(btwRes.state.inboxItems).toBeDefined();
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorkerFinished",
          projectId: "proj-cr",
          workerThreadId: "btw-cr-1",
          turnId: "t-btw-cr-1",
          status: "needs_input",
          summary: "Need clarification",
        },
      });
      const btwQuestionInbox = Object.values(queue.getState().inboxItems).find(
        (i) => i.refId === "btw-cr-1" && i.kind === "worker_question",
      );
      expect(btwQuestionInbox?.wakes).toBe(false);

      const switchRes = await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: "proj-cr",
          threadId: "btw-cr-1",
          engine: "grok",
        },
      });
      expect(switchRes.state.btwChips["chip-cr-1"]?.engine).toBe("grok");
      const btwUpdatedOp = switchRes.ops.find((op) => op.op === "btw.updated");
      expect(btwUpdatedOp?.op).toBe("btw.updated");
      if (btwUpdatedOp?.op === "btw.updated") {
        expect(btwUpdatedOp.chip.engine).toBe("grok");
      }

      // 3. Untrusted StartArena gates behind single PermissionRequest with zero immediate worktrees/turns; dedupKey retries are no-op
      const untrustedArenaRes = await queue.enqueue({
        source: "external",
        command: {
          type: "StartArena",
          projectId: "proj-cr",
          arenaGroupId: "arena-untrusted",
          sourceThreadId: "coord-cr",
          sourceSeq: 5,
          title: "Untrusted Arena",
          prompt: "Do work",
          baseCommit: "abc1234",
          contextVersion: 1,
          engines: ["claude", "codex"],
          workerThreadIds: ["au-1", "au-2"],
          initialTurnIds: ["atu-1", "atu-2"],
          initialUserMessageIds: ["amu-1", "amu-2"],
          dedupKey: "dedup-arena-1",
          trustLevel: "untrusted",
          permissionId: "perm-arena-1",
          sourceTurnId: "turn-coord-cr",
        },
      });
      expect(untrustedArenaRes.outboxEffects).toHaveLength(0);
      expect(untrustedArenaRes.state.threads["au-1"]?.status).toBe("awaiting_permission");
      expect(untrustedArenaRes.state.threads["au-2"]?.status).toBe("awaiting_permission");
      expect(untrustedArenaRes.state.permissions["perm-arena-1"]?.status).toBe("pending");

      const dedupRetry = await queue.enqueue({
        source: "external",
        command: {
          type: "StartArena",
          projectId: "proj-cr",
          arenaGroupId: "arena-untrusted-dup",
          sourceThreadId: "coord-cr",
          sourceSeq: 5,
          title: "Untrusted Arena",
          prompt: "Do work",
          baseCommit: "abc1234",
          contextVersion: 1,
          engines: ["claude", "codex"],
          workerThreadIds: ["au-dup-1", "au-dup-2"],
          initialTurnIds: ["atu-dup-1", "atu-dup-2"],
          initialUserMessageIds: ["amu-dup-1", "amu-dup-2"],
          dedupKey: "dedup-arena-1",
        },
      });
      expect(dedupRetry.events).toHaveLength(0);

      // 4. ScheduleReminder rejects running worker; stale expectedRemindAt rejects TriggerDueReminder
      await expect(
        queue.enqueue({
          source: "external",
          command: {
            type: "ScheduleReminder",
            projectId: "proj-cr",
            threadId: "btw-cr-1",
            remindAt: clock + 1_000,
          },
        }),
      ).rejects.toThrow(OrchestratorError);

      db.createEngineSession({
        id: "es-btw-cr-1",
        threadId: "btw-cr-1",
        engine: "grok",
        acpSessionId: "acp-btw-cr-1",
        generation: 1,
        syncedThroughSeq: 0,
        contractVersionInjected: 1,
        contextVersionInjected: 1,
        cliVersion: "1.0.0",
        status: "active",
        createdAt: clock,
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: "proj-cr",
          threadId: "btw-cr-1",
          turnId: "t-btw-cr-1",
          engineSessionId: "es-btw-cr-1",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteTurn",
          projectId: "proj-cr",
          threadId: "btw-cr-1",
          turnId: "t-btw-cr-1",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "ScheduleReminder",
          projectId: "proj-cr",
          threadId: "btw-cr-1",
          remindAt: clock + 500,
          note: "First",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "ScheduleReminder",
          projectId: "proj-cr",
          threadId: "btw-cr-1",
          remindAt: clock + 10_000,
          note: "Rescheduled",
        },
      });
      await expect(
        queue.enqueue({
          source: "runtime",
          command: {
            type: "TriggerDueReminder",
            projectId: "proj-cr",
            threadId: "btw-cr-1",
            triggeredAt: clock + 600,
            expectedRemindAt: clock + 500,
          },
        }),
      ).rejects.toThrow(/rescheduled/i);
      expect(queue.getState().threads["btw-cr-1"]?.remindAt).toBe(clock + 10_000);

      // 5. Cooldown expiry transitions effective state to half_open and allows dispatch
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordQuotaFailure",
          projectId: "proj-cr",
          threadId: "aw-1",
          engine: "claude",
          errorDetail: "429",
          suggestionId: "sug-cd-1",
          cooldownMs: 2_000,
        },
      });
      expect(canDispatchEngine(queue.getState().engineCircuits, "claude", clock + 1_000)).toBe(
        false,
      );
      expect(effectiveCircuitState(queue.getState().engineCircuits.claude, clock + 2_000)).toBe(
        "half_open",
      );
      expect(canDispatchEngine(queue.getState().engineCircuits, "claude", clock + 2_000)).toBe(
        true,
      );

      // 6. PendingWorkerLaunches table round-trips queued launch rows
      db.upsertPendingWorkerLaunch({
        workerThreadId: "btw-cr-1",
        projectId: "proj-cr",
        taskId: "task-btw-cr",
        prompt: "Restored prompt",
        baseBranch: "main",
        fromCommit: null,
        reason: "queued",
        permissionId: null,
        btwMetaJson: JSON.stringify({
          coordinatorThreadId: "coord-cr",
          mentions: [],
          selectedWorkerThreadId: null,
          fromThreadId: null,
          readOnly: true,
        }),
        createdAt: clock,
      });
      expect(db.listPendingWorkerLaunches()).toHaveLength(1);
      db.deletePendingWorkerLaunch("btw-cr-1");
      expect(db.listPendingWorkerLaunches()).toHaveLength(0);

      // 7. WsGateway must NOT fall back to raw queue for AdoptArenaWinner when adoptArenaWinnerHandler is unset
      const gateway = new WsGateway({ epoch: "e-test", mainDb: db, commandQueue: queue });
      await expect(
        (
          gateway as unknown as {
            executeAdoptArenaWinner: (cmdId: string, payload: unknown) => Promise<unknown>;
          }
        ).executeAdoptArenaWinner("cmd-unconfigured", {
          type: "AdoptArenaWinner",
          projectId: "proj-cr",
          arenaGroupId: "arena-ready-test",
          winnerThreadId: "aw-1",
        }),
      ).rejects.toThrow(/not configured/i);
    } finally {
      db.close();
    }
  });
});
