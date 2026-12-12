import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineId } from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import {
  canDispatchEngine,
  countRunningWorkers,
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

  async function createPowerUxTestHarness(initialClock = 50_000): Promise<{
    readonly dir: string;
    readonly db: MainDb;
    readonly sink: EventSink;
    readonly queue: CommandQueue;
    readonly getClock: () => number;
    readonly advanceClock: (deltaMs: number) => void;
  }> {
    const dir = makeTempDir("anyprojects-p4-cr-regressions-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    let clock = initialClock;
    const queue = new CommandQueue({ mainDb: db, eventSink: sink, now: () => clock });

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

    return {
      dir,
      db,
      sink,
      queue,
      getClock: () => clock,
      advanceClock: (deltaMs: number) => {
        clock += deltaMs;
      },
    };
  }

  describe("CodeRabbit regressions", () => {
    it("waits for active turn completion before Arena readiness and supports InterruptTurn", async () => {
      const h = await createPowerUxTestHarness();
      try {
        await h.queue.enqueue({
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
          beforeCommitHook: (nextState) => {
            if (nextState.threads["aw-1"]?.status === "queued") {
              h.db.upsertPendingWorkerLaunch({
                workerThreadId: "aw-1",
                projectId: "proj-cr",
                taskId: "task-aw-1",
                prompt: "Build",
                baseBranch: "main",
                fromCommit: "abc1234",
                reason: "queued",
                permissionId: null,
                btwMetaJson: null,
                createdAt: h.getClock(),
              });
            }
          },
        });
        h.db.createEngineSession({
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
          createdAt: h.getClock(),
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "aw-1",
            turnId: "at-1",
            engineSessionId: "es-at-1",
          },
        });
        await h.queue.enqueue({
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
        // Even though status is "completed", turn at-1 is still active: must count toward concurrency & block AdoptArenaWinner!
        expect(h.queue.getState().threads["aw-1"]?.status).toBe("completed");
        expect(countRunningWorkers(h.queue.getState(), "proj-cr")).toBe(2);
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "AdoptArenaWinner",
              projectId: "proj-cr",
              arenaGroupId: "arena-ready-test",
              winnerThreadId: "aw-1",
              strategy: "merge",
            },
          }),
        ).rejects.toThrow(/still active/i);
        await h.queue.enqueue({
          source: "runtime",
          command: { type: "CompleteTurn", projectId: "proj-cr", threadId: "aw-1", turnId: "at-1" },
        });
        expect(countRunningWorkers(h.queue.getState(), "proj-cr")).toBe(1);
        expect(h.queue.getState().arenas["arena-ready-test"]?.status).toBe("running");

        h.db.createEngineSession({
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
          createdAt: h.getClock(),
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "aw-2",
            turnId: "at-2",
            engineSessionId: "es-at-2",
          },
        });
        await h.queue.enqueue({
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
        expect(h.queue.getState().arenas["arena-ready-test"]?.status).toBe("running");

        await h.queue.enqueue({
          source: "external",
          command: {
            type: "InterruptTurn",
            projectId: "proj-cr",
            threadId: "aw-2",
            turnId: "at-2",
            reason: "user_cancel",
          },
        });
        expect(h.queue.getState().arenas["arena-ready-test"]?.status).toBe("ready");
      } finally {
        h.db.close();
      }
    });

    it("enforces untrusted gating only from active/explicit turns, deduplicates StartArena, and counts awaiting_permission active workers", async () => {
      const h = await createPowerUxTestHarness();
      try {
        // Untrusted StartArena gates behind single PermissionRequest with zero immediate worktrees/turns
        const untrustedArenaRes = await h.queue.enqueue({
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
        // Unstarted Arena participants awaiting launch approval must NOT consume running concurrency slots
        expect(countRunningWorkers(untrustedArenaRes.state, "proj-cr")).toBe(0);

        const dedupRetry = await h.queue.enqueue({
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

        // Historical completed untrusted turn on manual UI source thread must NOT gate StartArena
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "manual-src",
            role: "worker",
            origin: "spawned",
            title: "Manual Src",
            preferredEngine: "claude",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "manual-src",
            turnId: "turn-untrusted-hist",
            userMessageId: "msg-untrusted-hist",
            text: "Untrusted past turn",
            trustLevel: "untrusted",
          },
        });
        // Active worker blocked on tool permission counts toward concurrency slots
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RequestPermission",
            projectId: "proj-cr",
            threadId: "manual-src",
            turnId: "turn-untrusted-hist",
            permissionId: "perm-tool-active",
            engineGeneration: 1,
            acpRequestId: "acp-tool-1",
            toolName: "bash",
            toolKind: "execute",
            inputSummary: "ls",
          },
        });
        expect(h.queue.getState().threads["manual-src"]?.status).toBe("awaiting_permission");
        expect(countRunningWorkers(h.queue.getState(), "proj-cr")).toBe(1);

        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CancelTurn",
            projectId: "proj-cr",
            threadId: "manual-src",
            turnId: "turn-untrusted-hist",
          },
        });
        expect(h.queue.getState().threads["manual-src"]?.status).toBe("idle");

        const manualArena = await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-manual-after-hist",
            sourceThreadId: "manual-src",
            sourceSeq: 8,
            title: "Manual UI Arena",
            prompt: "Run trusted",
            baseCommit: "abc1234",
            contextVersion: 1,
            engines: ["claude"],
            workerThreadIds: ["am-clean-1"],
            initialTurnIds: ["amt-clean-1"],
            initialUserMessageIds: ["amm-clean-1"],
          },
        });
        expect(manualArena.state.threads["am-clean-1"]?.status).toBe("running");
      } finally {
        h.db.close();
      }
    });

    it("keeps reminders valid across work turns, defers while running, re-evaluates on CompleteTurn, and delivers committed note", async () => {
      const h = await createPowerUxTestHarness();
      const notices: Array<{ remindNote: string | null; triggeredAt: number }> = [];
      const scheduler = new ReminderScheduler({
        commandQueue: h.queue,
        pollIntervalMs: 60_000,
        now: () => h.getClock(),
        onReminderTriggered: (n) => {
          notices.push({ remindNote: n.remindNote, triggeredAt: n.triggeredAt });
        },
      });
      scheduler.start();

      try {
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-rem-decouple",
            role: "worker",
            origin: "spawned",
            title: "Reminder Worker",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "ScheduleReminder",
              projectId: "proj-cr",
              threadId: "w-rem-decouple",
              remindAt: h.getClock() + 500,
              note: "Initial note",
            },
          }),
        ).resolves.toBeDefined();

        // Update note while keeping same remindAt, then test stale expectedRemindAt after reschedule
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "ScheduleReminder",
            projectId: "proj-cr",
            threadId: "w-rem-decouple",
            remindAt: h.getClock() + 500,
            note: "Committed note B",
          },
        });
        await expect(
          h.queue.enqueue({
            source: "runtime",
            command: {
              type: "TriggerDueReminder",
              projectId: "proj-cr",
              threadId: "w-rem-decouple",
              triggeredAt: h.getClock() + 600,
              expectedRemindAt: h.getClock() + 400,
            },
          }),
        ).rejects.toThrow(/rescheduled/i);

        // Resume work on thread BEFORE reminder is due
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-rem-decouple",
            turnId: "t-rem-work",
            userMessageId: "m-rem-work",
            text: "Do extra check",
          },
        });
        expect(h.queue.getState().threads["w-rem-decouple"]?.status).toBe("running");

        // Advance clock past due time while running -> TriggerDueReminder rejects and scheduler defers
        h.advanceClock(1_000);
        await expect(
          h.queue.enqueue({
            source: "runtime",
            command: {
              type: "TriggerDueReminder",
              projectId: "proj-cr",
              threadId: "w-rem-decouple",
              triggeredAt: h.getClock(),
            },
          }),
        ).rejects.toThrow(/cannot trigger reminder while running/i);
        expect(await scheduler.evaluateDueReminders()).toEqual([]);

        // CompleteTurn finishes worker with explicit completed status -> scheduler auto-triggers without clobbering status!
        h.db.createEngineSession({
          id: "es-rem-work",
          threadId: "w-rem-decouple",
          engine: "codex",
          acpSessionId: "acp-rem-work",
          generation: 1,
          syncedThroughSeq: 0,
          contractVersionInjected: 1,
          contextVersionInjected: 1,
          cliVersion: "1.0.0",
          status: "active",
          createdAt: h.getClock(),
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "w-rem-decouple",
            turnId: "t-rem-work",
            engineSessionId: "es-rem-work",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorkerFinished",
            projectId: "proj-cr",
            workerThreadId: "w-rem-decouple",
            turnId: "t-rem-work",
            status: "done",
            summary: "Work complete",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "w-rem-decouple",
            turnId: "t-rem-work",
          },
        });
        await h.queue.drain();
        await new Promise((r) => setTimeout(r, 20));

        expect(h.queue.getState().threads["w-rem-decouple"]?.status).toBe("completed");
        expect(h.queue.getState().threads["w-rem-decouple"]?.remindAt).toBeNull();
        expect(notices.some((n) => n.remindNote === "Committed note B")).toBe(true);
      } finally {
        scheduler.close();
        h.db.close();
      }
    });

    it("handles circuit cooldown expiry and rejects AcceptFailover on archived Arena threads", async () => {
      const h = await createPowerUxTestHarness();
      try {
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-fo-arch",
            sourceThreadId: "coord-cr",
            sourceSeq: 1,
            title: "Arch FO",
            prompt: "Build",
            baseCommit: "abc1234",
            contextVersion: 1,
            engines: ["claude", "codex"],
            workerThreadIds: ["afo-1", "afo-2"],
            initialTurnIds: ["atfo-1", "atfo-2"],
            initialUserMessageIds: ["amfo-1", "amfo-2"],
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "afo-1",
            engine: "claude",
            errorDetail: "429",
            suggestionId: "sug-arch-1",
            cooldownMs: 2_000,
          },
        });
        expect(
          canDispatchEngine(h.queue.getState().engineCircuits, "claude", h.getClock() + 1_000),
        ).toBe(false);
        expect(
          effectiveCircuitState(h.queue.getState().engineCircuits.claude, h.getClock() + 2_000),
        ).toBe("half_open");
        expect(
          canDispatchEngine(h.queue.getState().engineCircuits, "claude", h.getClock() + 2_000),
        ).toBe(true);

        // Discard Arena -> archives afo-1; AcceptFailover must reject archived thread!
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "DiscardArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-fo-arch",
          },
        });
        expect(h.queue.getState().threads["afo-1"]?.status).toBe("archived");
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "AcceptFailover",
              projectId: "proj-cr",
              suggestionId: "sug-arch-1",
              targetEngine: "codex",
            },
          }),
        ).rejects.toThrow(/archived/i);
      } finally {
        h.db.close();
      }
    });

    it("keeps /btw wakes=false, syncs btw chip engines, rejects read-only context proposals, and enforces WsGateway UNSUPPORTED", async () => {
      const h = await createPowerUxTestHarness();
      try {
        await h.queue.enqueue({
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
            readOnly: true,
          },
        });
        await h.queue.enqueue({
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
        const btwQuestionInbox = Object.values(h.queue.getState().inboxItems).find(
          (i) => i.refId === "btw-cr-1" && i.kind === "worker_question",
        );
        expect(btwQuestionInbox?.wakes).toBe(false);

        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "ProposeContextUpdate",
              projectId: "proj-cr",
              proposalId: "prop-ro-deny",
              workerThreadId: "btw-cr-1",
              targetDoc: "decisions",
              title: "Should be denied",
              body: "Read-only workers cannot propose context updates",
            },
          }),
        ).rejects.toThrow(/Read-only threads cannot propose context updates/);

        const switchRes = await h.queue.enqueue({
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

        // WsGateway must reject both AdoptArenaWinner and DiscardArena with UNSUPPORTED when handlers are unset,
        // and must honor options.discardArena when configured in constructor.
        const gateway = new WsGateway({ epoch: "e-test", mainDb: h.db, commandQueue: h.queue });
        await expect(
          (
            gateway as unknown as {
              executeAdoptArenaWinner: (cmdId: string, payload: unknown) => Promise<unknown>;
            }
          ).executeAdoptArenaWinner("cmd-unconfigured-adopt", {
            type: "AdoptArenaWinner",
            projectId: "proj-cr",
            arenaGroupId: "missing",
            winnerThreadId: "w-1",
          }),
        ).rejects.toThrow(/not configured/i);
        await expect(
          (
            gateway as unknown as {
              executeDiscardArena: (cmdId: string, payload: unknown) => Promise<unknown>;
            }
          ).executeDiscardArena("cmd-unconfigured-discard", {
            type: "DiscardArena",
            projectId: "proj-cr",
            arenaGroupId: "missing",
          }),
        ).rejects.toThrow(/not configured/i);

        let discardCalled = false;
        const configuredGateway = new WsGateway({
          epoch: "e-test-2",
          mainDb: h.db,
          commandQueue: h.queue,
          discardArena: async (cmdId, payload) => {
            discardCalled = true;
            return h.queue.enqueueClientCommand(cmdId, payload);
          },
        });
        await expect(
          (
            configuredGateway as unknown as {
              executeDiscardArena: (cmdId: string, payload: unknown) => Promise<unknown>;
            }
          ).executeDiscardArena("cmd-configured-discard", {
            type: "DiscardArena",
            projectId: "proj-cr",
            arenaGroupId: "nonexistent",
          }),
        ).rejects.toThrow(/not found/i);
        expect(discardCalled).toBe(true);
      } finally {
        h.db.close();
      }
    });

    it("atomically promotes queued task and deletes pending_worker_launches inside SendPrompt transaction", async () => {
      const h = await createPowerUxTestHarness();
      try {
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "BtwRequested",
            projectId: "proj-cr",
            coordinatorThreadId: "coord-cr",
            workerThreadId: "btw-q-1",
            chipId: "chip-q-1",
            initialTurnId: "t-q-busy",
            initialUserMessageId: "m-q-busy",
            taskId: "task-q-1",
            text: "First",
            engine: "codex",
          },
        });
        // Simulate queued launch row for btw-q-1 while it is running/queued
        h.db.upsertPendingWorkerLaunch({
          workerThreadId: "btw-q-1",
          projectId: "proj-cr",
          taskId: "task-q-1",
          prompt: "Queued prompt",
          baseBranch: "main",
          fromCommit: null,
          reason: "queued",
          permissionId: null,
          btwMetaJson: null,
          createdAt: h.getClock(),
        });

        // Failed SendPrompt (thread busy) must NOT delete pending_worker_launches row
        await expect(
          h.queue.enqueue({
            source: "runtime",
            command: {
              type: "SendPrompt",
              projectId: "proj-cr",
              threadId: "btw-q-1",
              turnId: "t-q-2",
              userMessageId: "m-q-2",
              text: "Queued prompt",
              promoteTaskId: "task-q-1",
            },
            beforeCommitHook: () => {
              h.db.deletePendingWorkerLaunch("btw-q-1");
            },
          }),
        ).rejects.toThrow(/active turn/i);
        expect(h.db.listPendingWorkerLaunches()).toHaveLength(1);

        // Once active turn completes and SendPrompt succeeds, pending row deletion + TurnRequested commit atomically
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CancelTurn",
            projectId: "proj-cr",
            threadId: "btw-q-1",
            turnId: "t-q-busy",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "btw-q-1",
            turnId: "t-q-2",
            userMessageId: "m-q-2",
            text: "Queued prompt",
            promoteTaskId: "task-q-1",
          },
          beforeCommitHook: () => {
            h.db.deletePendingWorkerLaunch("btw-q-1");
          },
        });
        expect(h.db.listPendingWorkerLaunches()).toHaveLength(0);
        expect(h.queue.getState().turns["t-q-2"]?.status).toBe("requested");

        // StartArena at capacity=2 (1 running -> 1st running, 2nd queued) persists queued row in same tx
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-tx-persist",
            sourceThreadId: "coord-cr",
            sourceSeq: 5,
            title: "TX Persist Arena",
            prompt: "Run",
            baseCommit: "abc1234",
            contextVersion: 1,
            engines: ["claude", "codex"],
            workerThreadIds: ["aw-tx-1", "aw-tx-2"],
            initialTurnIds: ["att-1", "att-2"],
            initialUserMessageIds: ["amt-1", "amt-2"],
          },
          beforeCommitHook: (nextState, events) => {
            if (events.length === 0) return;
            for (const wid of ["aw-tx-1", "aw-tx-2"]) {
              if (nextState.threads[wid]?.status === "queued") {
                const assignedTask = Object.values(nextState.tasks).find(
                  (t) => t.assignedThreadId === wid,
                );
                if (!assignedTask) {
                  throw new Error(`Missing assigned task for queued arena worker ${wid}`);
                }
                h.db.upsertPendingWorkerLaunch({
                  workerThreadId: wid,
                  projectId: "proj-cr",
                  taskId: assignedTask.id,
                  prompt: "Run",
                  baseBranch: "main",
                  fromCommit: "abc1234",
                  reason: "queued",
                  permissionId: null,
                  btwMetaJson: null,
                  createdAt: h.getClock(),
                });
              }
            }
          },
        });
        const txRows = h.db.listPendingWorkerLaunches();
        expect(txRows).toHaveLength(1);
        expect(txRows[0]?.workerThreadId).toBe("aw-tx-2");
        const assignedTask = Object.values(h.queue.getState().tasks).find(
          (t) => t.assignedThreadId === "aw-tx-2",
        );
        expect(txRows[0]?.taskId).toBe(assignedTask?.id);
        expect(txRows[0]?.taskId).toBeTruthy();
      } finally {
        h.db.close();
      }
    });

    it("reserves Arena winner against concurrent SendPrompt/AcceptFailover, dismisses stale failovers on SwitchEngine, and skips auto-failover on archived threads", async () => {
      const h = await createPowerUxTestHarness();
      try {
        // 1. Setup idle Arena workers + verify reserveArenaWinner blocks SendPrompt & AcceptFailover with THREAD_BUSY
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-res-lock",
            sourceThreadId: "coord-cr",
            sourceSeq: 6,
            title: "Reserve Lock",
            prompt: "Compare",
            baseCommit: "abc1234",
            contextVersion: 1,
            engines: ["claude", "codex"],
            workerThreadIds: ["w-res-1", "w-res-2"],
            initialTurnIds: ["t-res-1", "t-res-2"],
            initialUserMessageIds: ["m-res-1", "m-res-2"],
          },
        });
        for (const [tid, turnId] of [
          ["w-res-1", "t-res-1"],
          ["w-res-2", "t-res-2"],
        ] as const) {
          await h.queue.enqueue({
            source: "external",
            command: {
              type: "InterruptTurn",
              projectId: "proj-cr",
              threadId: tid,
              turnId,
              reason: "user_cancel",
            },
          });
        }
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-res-1",
            engine: "claude",
            errorDetail: "429",
            suggestionId: "sug-res-lock",
            cooldownMs: 5_000,
          },
        });

        const releaseWinner = await h.queue.reserveArenaWinner(
          "proj-cr",
          "arena-res-lock",
          "w-res-1",
        );
        try {
          await expect(
            h.queue.enqueue({
              source: "external",
              command: {
                type: "SendPrompt",
                projectId: "proj-cr",
                threadId: "w-res-1",
                turnId: "t-res-blocked",
                userMessageId: "m-res-blocked",
                text: "Must be blocked during adoption",
              },
            }),
          ).rejects.toMatchObject({ code: "THREAD_BUSY" });
          await expect(
            h.queue.enqueue({
              source: "external",
              command: {
                type: "AcceptFailover",
                projectId: "proj-cr",
                suggestionId: "sug-res-lock",
                targetEngine: "codex",
              },
            }),
          ).rejects.toMatchObject({ code: "THREAD_BUSY" });
        } finally {
          releaseWinner();
          releaseWinner(); // Idempotent release
        }

        // Unblocked once released
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-res-1",
            turnId: "t-res-after",
            userMessageId: "m-res-after",
            text: "Allowed after release",
          },
        });
        expect(h.queue.getState().turns["t-res-after"]?.status).toBe("requested");
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "InterruptTurn",
            projectId: "proj-cr",
            threadId: "w-res-1",
            turnId: "t-res-after",
            reason: "user_cancel",
          },
        });

        // 2. SwitchEngine dismisses pending FailoverSuggestion; AcceptFailover rejects mismatched failedEngine
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-res-2",
            engine: "codex",
            errorDetail: "429",
            suggestionId: "sug-sw-1",
            cooldownMs: 5_000,
          },
        });
        expect(h.queue.getState().failoverSuggestions["sug-sw-1"]?.status).toBe("pending");
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SwitchEngine",
            projectId: "proj-cr",
            threadId: "w-res-2",
            engine: "antigravity",
          },
        });
        expect(h.queue.getState().failoverSuggestions["sug-sw-1"]?.status).toBe("dismissed");

        // RecordQuotaFailure against mismatched engine ("codex" while thread is now "antigravity") -> AcceptFailover rejects stale suggestion!
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-res-2",
            engine: "codex",
            errorDetail: "429",
            suggestionId: "sug-stale-mismatch",
            cooldownMs: 5_000,
          },
        });
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "AcceptFailover",
              projectId: "proj-cr",
              suggestionId: "sug-stale-mismatch",
              targetEngine: "grok",
            },
          }),
        ).rejects.toMatchObject({ code: "INVALID_STATE" });

        // 3. RecordQuotaFailure on archived thread with autoFailoverEnabled: true MUST NOT auto-failover or restart turn
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cr",
            autoFailoverEnabled: true,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "DiscardArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-res-lock",
          },
        });
        const turnCountBefore = Object.values(h.queue.getState().turns).filter(
          (t) => t.threadId === "w-res-2",
        ).length;
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-res-2",
            engine: "antigravity",
            errorDetail: "429",
            suggestionId: "sug-arch-auto",
            cooldownMs: 5_000,
          },
        });
        const archivedAfter = h.queue.getState().threads["w-res-2"];
        expect(archivedAfter?.status).toBe("archived");
        expect(archivedAfter?.preferredEngine).toBe("antigravity");
        const turnCountAfter = Object.values(h.queue.getState().turns).filter(
          (t) => t.threadId === "w-res-2",
        ).length;
        expect(turnCountAfter).toBe(turnCountBefore);
      } finally {
        h.db.close();
      }
    });

    it("clears baseCommit on explicit StartArena baseBranch fallback, guards ResetCircuitBreaker against stale probes, and half-opens expired circuits", async () => {
      const h = await createPowerUxTestHarness(10_000);
      try {
        // 1. Coordinator has latestCheckpointRef, but fallback StartArena with explicit baseBranch clears baseCommit
        h.db.createEngineSession({
          id: "es-coord-cr",
          threadId: "coord-cr",
          engine: "claude",
          acpSessionId: "acp-coord-cr",
          generation: 1,
          syncedThroughSeq: 0,
          contractVersionInjected: 1,
          contextVersionInjected: 0,
          cliVersion: "1.0.0",
          status: "active",
          createdAt: h.getClock(),
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "coord-cr",
            turnId: "turn-coord-cr",
            engineSessionId: "es-coord-cr",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "coord-cr",
            turnId: "turn-coord-cr",
            endCheckpointRef: "refs/anyprojects/checkpoints/coord-cr/1",
          },
        });
        expect(h.queue.getState().threads["coord-cr"]?.latestCheckpointRef).toBe(
          "refs/anyprojects/checkpoints/coord-cr/1",
        );

        const fallbackRes = await h.queue.enqueueClientCommand("cmd-fallback-basebranch", {
          type: "StartArena",
          projectId: "proj-cr",
          sourceThreadId: "coord-cr",
          title: "Explicit Branch Fallback",
          prompt: "Run on release branch",
          engines: ["claude", "codex"],
          baseBranch: "release-base",
        });
        const fallbackArena = Object.values(fallbackRes.state.arenas).find(
          (a) => a.title === "Explicit Branch Fallback",
        );
        expect(fallbackArena?.baseCommit).toBe("");
        const worktreeEffects = fallbackRes.outboxEffects.filter(
          (e) => e.effectType === "CREATE_WORKTREE",
        );
        expect(worktreeEffects).toHaveLength(2);
        for (const effect of worktreeEffects) {
          expect(effect.payload).toMatchObject({ baseBranch: "release-base" });
          expect(effect.payload).not.toHaveProperty("fromCommit");
        }

        // 2. ResetCircuitBreaker rejects stale episode metadata and preserves open circuit; matching metadata closes it
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "coord-cr",
            engine: "claude",
            errorDetail: "429-ep1",
            suggestionId: "sug-ep1",
            cooldownMs: 5_000,
          },
        });
        const ep1 = h.queue.getState().engineCircuits.claude;
        expect(ep1?.state).toBe("open");
        expect(ep1?.openedAt).toBe(10_000);
        if (!ep1) {
          throw new Error("Expected claude circuit to be recorded");
        }

        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cr",
            engine: "claude",
            state: "closed",
            expectedOpenedAt: 9_999,
            expectedConsecutiveQuotaErrors: ep1.consecutiveQuotaErrors,
          },
        });
        expect(h.queue.getState().engineCircuits.claude?.state).toBe("open");

        // 3. ReminderScheduler advances expired open circuit to half_open on evaluation tick
        h.advanceClock(6_000); // now = 16_000 >= cooldownUntil (15_000)
        const scheduler = new ReminderScheduler({
          commandQueue: h.queue,
          now: h.getClock,
        });
        await scheduler.evaluateDueReminders();
        const halfOpenCircuit = h.queue.getState().engineCircuits.claude;
        expect(halfOpenCircuit?.state).toBe("half_open");
        if (!halfOpenCircuit) {
          throw new Error("Expected claude circuit after half-open transition");
        }

        // Stale consecutiveQuotaErrors check still rejects even when half_open
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cr",
            engine: "claude",
            state: "closed",
            expectedOpenedAt: halfOpenCircuit.openedAt,
            expectedConsecutiveQuotaErrors: halfOpenCircuit.consecutiveQuotaErrors + 99,
          },
        });
        expect(h.queue.getState().engineCircuits.claude?.state).toBe("half_open");

        // Matching episode metadata closes circuit cleanly
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cr",
            engine: "claude",
            state: "closed",
            expectedOpenedAt: halfOpenCircuit.openedAt,
            expectedConsecutiveQuotaErrors: halfOpenCircuit.consecutiveQuotaErrors,
          },
        });
        expect(h.queue.getState().engineCircuits.claude?.state).toBe("closed");
      } finally {
        h.db.close();
      }
    });
  });
});
