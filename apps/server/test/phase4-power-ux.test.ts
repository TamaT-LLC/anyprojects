import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineId, ProjectionOp, ServerFrame } from "@anyprojects/contracts";
import { forwardUdsRequest } from "@anyprojects/mcp-bridge/cli";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { createIsolatedGitEnv, GitWorktreeService } from "../src/git/index.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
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
import { evaluatePermissionPolicy } from "../src/runtime/session-manager.js";
import { WsGateway } from "../src/ws/gateway.js";

async function forkArenaViaBridge(path: string, token: string, args: Record<string, unknown>) {
  const response = await forwardUdsRequest(path, {
    id: 1,
    token,
    method: "tools/call",
    params: { name: "fork_arena", arguments: { newWorkRequestTitle: args["taskTitle"], ...args } },
  });
  const result = response.result as
    | { structuredContent?: { arenaGroupId: string; deduplicated?: boolean }; isError?: boolean }
    | undefined;
  if (response.error || result?.isError || !result?.structuredContent)
    throw new Error(JSON.stringify(response));
  return result.structuredContent;
}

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

  it("Workspace Compare は完了した候補だけを採用し Git 操作を行わない", () => {
    let state = decide(
      seedProjectState(2000),
      {
        type: "StartArena",
        repoId: null,
        projectId: "proj-1",
        arenaGroupId: "a",
        sourceThreadId: "coord-1",
        sourceSeq: 1,
        title: "比較",
        prompt: "提案",
        baseCommit: "",
        contextVersion: 1,
        engines: ["claude", "codex"],
        workerThreadIds: ["w1", "w2"],
        initialTurnIds: ["t1", "t2"],
        initialUserMessageIds: ["m1", "m2"],
      },
      makeCtx("start", 2100),
    ).nextState;
    const adopt = {
      type: "AdoptArenaWinner",
      projectId: "proj-1",
      arenaGroupId: "a",
      winnerThreadId: "w1",
    } as const;
    expect(() => decide(state, adopt, makeCtx("early", 2150))).toThrow(/active/);
    for (const n of [1, 2]) {
      const threadId = `w${n}`,
        turnId = `t${n}`,
        projectId = "proj-1";
      state = decide(
        state,
        { type: "DispatchTurn", projectId, threadId, turnId, engineSessionId: `s${n}` },
        makeCtx(`dispatch${n}`, 2200),
      ).nextState;
      state = decide(
        state,
        {
          type: "RecordWorkerFinished",
          projectId,
          workerThreadId: threadId,
          status: "done",
          summary: `回答${n}`,
        },
        makeCtx(`finish${n}`, 2300),
      ).nextState;
      state = decide(
        state,
        { type: "CompleteTurn", projectId, threadId, turnId },
        makeCtx(`complete${n}`, 2400),
      ).nextState;
    }
    expect(() => decide(state, { ...adopt, strategy: "pr" }, makeCtx("pr", 2500))).toThrow(
      /workspace/,
    );
    const result = decide(state, adopt, makeCtx("select", 2600));
    expect(result.outboxEffects).toMatchObject([
      { effectType: "REMOVE_WORKTREE", payload: { threadId: "w2", repoId: null } },
    ]);
    const discarded = decide(
      state,
      { type: "DiscardArena", projectId: "proj-1", arenaGroupId: "a" },
      makeCtx("discard", 2600),
    );
    expect(discarded.outboxEffects).toMatchObject([
      { effectType: "REMOVE_WORKTREE", payload: { threadId: "w1", repoId: null } },
      { effectType: "REMOVE_WORKTREE", payload: { threadId: "w2", repoId: null } },
    ]);
    expect(result.nextState.arenas.a).toMatchObject({
      status: "adopted",
      winnerThreadId: "w1",
      repoId: null,
    });
    expect(result.nextState.threads.w1).toMatchObject({
      status: "completed",
      finishSummary: "回答1",
    });
    expect(result.nextState.threads.w2?.status).toBe("archived");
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

  async function createPowerUxTestHarness(
    initialClock = 50_000,
    rootPath = "/tmp/repo-cr",
  ): Promise<{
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
        rootPath,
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
            permissionMode: "auto_trusted",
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
        for (const id of ["au-1", "au-2"])
          expect(untrustedArenaRes.state.threads[id]?.permissionMode).toBeNull();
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
      let resolveSecondTrigger:
        | ((notice: { remindNote: string | null; triggeredAt: number }) => void)
        | null = null;
      const scheduler = new ReminderScheduler({
        commandQueue: h.queue,
        pollIntervalMs: 60_000,
        now: () => h.getClock(),
        onReminderTriggered: (n) => {
          const item = { remindNote: n.remindNote, triggeredAt: n.triggeredAt };
          notices.push(item);
          if (resolveSecondTrigger) {
            const resolve = resolveSecondTrigger;
            resolveSecondTrigger = null;
            resolve(item);
          }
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
        const noticeDeliveredPromise = new Promise<{
          remindNote: string | null;
          triggeredAt: number;
        }>((resolve) => {
          resolveSecondTrigger = resolve;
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
        const delivered = await noticeDeliveredPromise;

        expect(h.queue.getState().threads["w-rem-decouple"]?.status).toBe("completed");
        expect(h.queue.getState().threads["w-rem-decouple"]?.remindAt).toBeNull();
        expect(delivered.remindNote).toBe("Committed note B");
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
        ).rejects.toMatchObject({
          code: "UNSUPPORTED",
          message: expect.stringMatching(/not configured/i),
        });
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
        ).rejects.toMatchObject({
          code: "UNSUPPORTED",
          message: expect.stringMatching(/not configured/i),
        });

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

        // Once active turn completes, deleting pending row + throwing in beforeCommitHook rolls back BOTH pending deletion & turn
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CancelTurn",
            projectId: "proj-cr",
            threadId: "btw-q-1",
            turnId: "t-q-busy",
          },
        });
        await expect(
          h.queue.enqueue({
            source: "runtime",
            command: {
              type: "SendPrompt",
              projectId: "proj-cr",
              threadId: "btw-q-1",
              turnId: "t-q-abort",
              userMessageId: "m-q-abort",
              text: "Aborted beforeCommitHook prompt",
              promoteTaskId: "task-q-1",
            },
            beforeCommitHook: () => {
              h.db.deletePendingWorkerLaunch("btw-q-1");
              throw new Error("simulated hook abort");
            },
          }),
        ).rejects.toThrow(/simulated hook abort/);
        expect(h.db.listPendingWorkerLaunches()).toHaveLength(1);
        expect(h.queue.getState().turns["t-q-abort"]).toBeUndefined();
        const reloadedDb = new MainDb(join(h.dir, "main.db"));
        try {
          const reloadedQueue = new CommandQueue({
            mainDb: reloadedDb,
            eventSink: new EventSink(reloadedDb),
          });
          expect(reloadedDb.listPendingWorkerLaunches()).toHaveLength(1);
          expect(reloadedQueue.getState().turns["t-q-abort"]).toBeUndefined();
          expect(reloadedDb.listTurnsForThread("btw-q-1").some((t) => t.id === "t-q-abort")).toBe(
            false,
          );
        } finally {
          reloadedDb.close();
        }

        // Clean SendPrompt deletes pending row + commits TurnRequested atomically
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
            permissionMode: "auto_trusted",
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
        const snapshot = h.db.readWorkspaceSnapshot("proj-cr").state;
        for (const id of ["aw-tx-1", "aw-tx-2"]) {
          const permissionMode = snapshot.threads[id]?.permissionMode;
          expect(permissionMode).toBe("auto_trusted");
          const input = {
            role: "worker",
            trustLevel: "trusted",
            permissionMode: permissionMode ?? "standard",
            toolKind: "execute",
            toolName: "bash",
            worktreePath: tmpdir(),
            rawInput: "node --version",
          } as const;
          expect(evaluatePermissionPolicy(input)).toBe("auto_allow");
          expect(evaluatePermissionPolicy({ ...input, trustLevel: "untrusted" })).toBe("escalate");
          expect(evaluatePermissionPolicy({ ...input, role: "coordinator" })).toBe(
            "deny_coordinator",
          );
          expect(evaluatePermissionPolicy({ ...input, readOnly: true })).toBe("deny_coordinator");
        }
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

    it("fails queued/awaiting_permission Arena workers on UpdateTaskStatus, honors suppressAutoFailover, and reconstructs fork history strictly up to seq", async () => {
      const h = await createPowerUxTestHarness(20_000);
      try {
        // 1. Queued/awaiting_permission Arena worker threads fail cleanly on UpdateTaskStatus and unblock Arena ready transition
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cr",
            maxConcurrentWorkers: 1,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-fail-queued",
            sourceThreadId: "coord-cr",
            sourceSeq: 5,
            title: "Queued Failure",
            prompt: "Compare",
            baseCommit: "abc1234",
            contextVersion: 1,
            engines: ["claude", "codex", "grok"],
            workerThreadIds: ["w-fq-1", "w-fq-2", "w-fq-3"],
            initialTurnIds: ["t-fq-1", "t-fq-2", "t-fq-3"],
            initialUserMessageIds: ["m-fq-1", "m-fq-2", "m-fq-3"],
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "InterruptTurn",
            projectId: "proj-cr",
            threadId: "w-fq-1",
            turnId: "t-fq-1",
            reason: "done",
          },
        });
        const taskFq2 = Object.values(h.queue.getState().tasks).find(
          (t) => t.projectId === "proj-cr" && t.assignedThreadId === "w-fq-2",
        );
        const taskFq3 = Object.values(h.queue.getState().tasks).find(
          (t) => t.projectId === "proj-cr" && t.assignedThreadId === "w-fq-3",
        );
        expect(taskFq2).toBeDefined();
        expect(taskFq3).toBeDefined();
        if (!taskFq2 || !taskFq3) {
          throw new Error("Expected worker tasks for queued Arena threads");
        }
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "UpdateTaskStatus",
            projectId: "proj-cr",
            taskId: taskFq2.id,
            status: "cancelled",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "UpdateTaskStatus",
            projectId: "proj-cr",
            taskId: taskFq3.id,
            status: "cancelled",
          },
        });
        expect(h.queue.getState().threads["w-fq-2"]?.status).toBe("failed");
        expect(h.queue.getState().threads["w-fq-3"]?.status).toBe("failed");
        expect(h.queue.getState().arenas["arena-fail-queued"]?.status).toBe("ready");

        // 2. suppressAutoFailover prevents auto-switching & auto-turn even when autoFailoverEnabled=true
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cr",
            autoFailoverEnabled: true,
          },
        });
        const turnsBeforeSuppressedFailover = Object.values(h.queue.getState().turns).filter(
          (t) => t.threadId === "w-fq-1",
        ).length;
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-fq-1",
            engine: "claude",
            errorDetail: "429 during adoption",
            suggestionId: "sug-suppressed-adopt",
            cooldownMs: 5_000,
            suppressAutoFailover: true,
          },
        });
        expect(h.queue.getState().engineCircuits.claude?.state).toBe("open");
        expect(h.queue.getState().threads["w-fq-1"]?.preferredEngine).toBe("claude");
        expect(h.queue.getState().failoverSuggestions["sug-suppressed-adopt"]?.status).toBe(
          "pending",
        );
        expect(
          Object.values(h.queue.getState().turns).filter((t) => t.threadId === "w-fq-1"),
        ).toHaveLength(turnsBeforeSuppressedFailover);

        // 3. reconstructThreadHistoryUpToSeq excludes message completions and tool updates committed after maxSeq
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-hist-src",
            role: "worker",
            origin: "spawned",
            title: "History Source",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-hist-src",
            turnId: "t-hist-1",
            userMessageId: "m-hist-user-1",
            text: "First prompt",
          },
        });
        h.db.createEngineSession({
          id: "es-hist-1",
          threadId: "th-hist-src",
          engine: "codex",
          acpSessionId: "acp-hist-1",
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
            threadId: "th-hist-src",
            turnId: "t-hist-1",
            engineSessionId: "es-hist-1",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "StartMessage",
            projectId: "proj-cr",
            threadId: "th-hist-src",
            turnId: "t-hist-1",
            messageId: "m-hist-ast-1",
            role: "assistant",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordToolCallStarted",
            projectId: "proj-cr",
            threadId: "th-hist-src",
            turnId: "t-hist-1",
            toolCallId: "tc-hist-1",
            acpToolCallId: "acp-tc-hist-1",
            toolName: "read_file",
            toolKind: "read",
            inputSummary: "README.md",
          },
        });
        const forkPointSeq = h.db.readLatestSeq("proj-cr");

        // Post-fork updates that MUST NOT appear when reconstructing history at forkPointSeq
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteMessage",
            projectId: "proj-cr",
            threadId: "th-hist-src",
            turnId: "t-hist-1",
            messageId: "m-hist-ast-1",
            model: "actual",
            text: "POST_FORK_SECRET_BODY",
          },
        });
        expect(
          h.db.listMessagesForThread("th-hist-src").find((item) => item.id === "m-hist-ast-1")
            ?.model,
        ).toBe("actual");
        const postForkBlob = h.db.putBlob("POST_FORK_TOOL_OUTPUT", "text/plain", h.getClock());
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordToolCallCompleted",
            projectId: "proj-cr",
            threadId: "th-hist-src",
            turnId: "t-hist-1",
            toolCallId: "tc-hist-1",
            status: "completed",
            outputBlobSha256: postForkBlob.sha256,
          },
        });

        const forkSnapshotHistory = h.db.reconstructThreadHistoryUpToSeq(
          "proj-cr",
          "th-hist-src",
          forkPointSeq,
        );
        const astAtFork = forkSnapshotHistory.messages.find((m) => m.id === "m-hist-ast-1");
        const tcAtFork = forkSnapshotHistory.toolCalls.find((tc) => tc.id === "tc-hist-1");
        expect(astAtFork?.text).toBe("");
        expect(astAtFork?.status).toBe("streaming");
        expect(tcAtFork?.outputBlobSha256).toBeNull();
        expect(tcAtFork?.status).toBe("running");

        // 4. RecordWorkerFinished MUST reject archived worker threads
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-arch-finish",
            sourceThreadId: "coord-cr",
            sourceSeq: 6,
            title: "Archived Worker Guard",
            prompt: "Test",
            baseCommit: "abc1234",
            contextVersion: 1,
            engines: ["claude", "codex"],
            workerThreadIds: ["w-af-1", "w-af-2"],
            initialTurnIds: ["t-af-1", "t-af-2"],
            initialUserMessageIds: ["m-af-1", "m-af-2"],
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "DiscardArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-arch-finish",
          },
        });
        expect(h.queue.getState().threads["w-af-1"]?.status).toBe("archived");
        const inboxCountBeforeArchivedFinish = Object.keys(h.queue.getState().inboxItems).length;
        await expect(
          h.queue.enqueue({
            source: "runtime",
            command: {
              type: "RecordWorkerFinished",
              projectId: "proj-cr",
              workerThreadId: "w-af-1",
              turnId: "t-af-1",
              status: "done",
              summary: "Late finish after archive",
            },
          }),
        ).rejects.toThrow(/archived/i);
        expect(h.queue.getState().threads["w-af-1"]?.status).toBe("archived");
        expect(Object.keys(h.queue.getState().inboxItems)).toHaveLength(
          inboxCountBeforeArchivedFinish,
        );

        // 5. Accepting a failover while an active turn is running defers the single handover turn until the active turn ends
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cr",
            maxConcurrentWorkers: 4,
            autoFailoverEnabled: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-def-ho",
            role: "worker",
            origin: "spawned",
            title: "Deferred Handover",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-def-ho",
            turnId: "t-def-1",
            userMessageId: "m-def-1",
            text: "Initial active turn",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "th-def-ho",
            engine: "codex",
            errorDetail: "429 while turn active",
            suggestionId: "sug-def-ho",
            cooldownMs: 5_000,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-cr",
            suggestionId: "sug-def-ho",
            targetEngine: "grok",
          },
        });
        expect(h.queue.getState().threads["th-def-ho"]?.preferredEngine).toBe("grok");
        expect(h.queue.getState().pendingHandoverByThread["th-def-ho"]?.targetEngine).toBe("grok");
        // No handover turn yet while t-def-1 is still active
        expect(
          Object.values(h.queue.getState().turns).filter(
            (t) => t.threadId === "th-def-ho" && t.triggerKind === "handover",
          ),
        ).toHaveLength(0);

        // Replay from SQLite preserves pendingHandoverByThread!
        const replayDb = new MainDb(join(h.dir, "main.db"));
        try {
          const replayed = new CommandQueue({
            mainDb: replayDb,
            eventSink: new EventSink(replayDb),
          });
          expect(replayed.getState().pendingHandoverByThread["th-def-ho"]?.targetEngine).toBe(
            "grok",
          );
        } finally {
          replayDb.close();
        }

        // Internal InterruptTurn triggers the single handover turn immediately and clears pendingHandoverByThread
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "InterruptTurn",
            projectId: "proj-cr",
            threadId: "th-def-ho",
            turnId: "t-def-1",
            reason: "stop_before_handover",
            inflightMessages: [],
          },
        });
        const handoverTurns = Object.values(h.queue.getState().turns).filter(
          (t) => t.threadId === "th-def-ho" && t.triggerKind === "handover",
        );
        expect(handoverTurns).toHaveLength(1);
        expect(h.queue.getState().pendingHandoverByThread["th-def-ho"]).toBeUndefined();
        expect(h.queue.getState().threads["th-def-ho"]?.status).toBe("running");

        // Completing the handover turn must NOT fire a second handover turn
        const hoTurnId = handoverTurns[0]?.id ?? "";
        h.db.createEngineSession({
          id: "es-def-ho",
          threadId: "th-def-ho",
          engine: "grok",
          acpSessionId: "acp-def-ho",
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
            threadId: "th-def-ho",
            turnId: hoTurnId,
            engineSessionId: "es-def-ho",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "th-def-ho",
            turnId: hoTurnId,
          },
        });
        expect(
          Object.values(h.queue.getState().turns).filter(
            (t) => t.threadId === "th-def-ho" && t.triggerKind === "handover",
          ),
        ).toHaveLength(1);

        // 6. SendPrompt on a worker in a `ready` Arena reopens Arena to `running`
        expect(h.queue.getState().arenas["arena-fail-queued"]?.status).toBe("ready");
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-fq-1",
            turnId: "t-reopen-1",
            userMessageId: "m-reopen-1",
            text: "Steer ready participant",
          },
        });
        expect(h.queue.getState().arenas["arena-fail-queued"]?.status).toBe("running");

        // 7. ResetCircuitBreaker fires pending handover preserved after old turn finished while target circuit was open,
        //    and DB replay NEVER resurrects a handover cancelled by manual SwitchEngine!
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-ho-circuit",
            role: "worker",
            origin: "spawned",
            title: "Handover After Circuit Reset",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-ho-circuit",
            turnId: "t-hoc-1",
            userMessageId: "m-hoc-1",
            text: "Active work",
          },
        });
        // Open grok circuit & suggest codex->grok failover while turn active, then accept failover
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "coord-cr",
            engine: "grok",
            errorDetail: "grok 429",
            suggestionId: "sug-open-grok",
            cooldownMs: 5_000,
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "th-ho-circuit",
            engine: "codex",
            errorDetail: "codex 429",
            suggestionId: "sug-hoc-1",
            cooldownMs: 5_000,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-cr",
            suggestionId: "sug-hoc-1",
            targetEngine: "antigravity",
          },
        });
        // Now open antigravity BEFORE old turn ends
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "coord-cr",
            engine: "antigravity",
            errorDetail: "agy 429",
            suggestionId: "sug-open-agy",
            cooldownMs: 5_000,
          },
        });
        const agyOpenedAt = h.queue.getState().engineCircuits.antigravity?.openedAt ?? undefined;
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "InterruptTurn",
            projectId: "proj-cr",
            threadId: "th-ho-circuit",
            turnId: "t-hoc-1",
            reason: "stop",
            inflightMessages: [],
          },
        });
        // Old turn ended while antigravity was open -> no handover yet, pending preserved even across restart!
        expect(h.queue.getState().pendingHandoverByThread["th-ho-circuit"]?.targetEngine).toBe(
          "antigravity",
        );
        const replayOpenDb = new MainDb(join(h.dir, "main.db"));
        try {
          const replayedQueue = new CommandQueue({
            mainDb: replayOpenDb,
            eventSink: new EventSink(replayOpenDb),
          });
          expect(
            replayedQueue.getState().pendingHandoverByThread["th-ho-circuit"]?.targetEngine,
          ).toBe("antigravity");

          // ResetCircuitBreaker immediately dispatches the pending handover turn!
          await replayedQueue.enqueue({
            source: "runtime",
            command: {
              type: "ResetCircuitBreaker",
              projectId: "proj-cr",
              engine: "antigravity",
              state: "closed",
              ...(agyOpenedAt !== undefined ? { expectedOpenedAt: agyOpenedAt } : {}),
            },
          });
          expect(
            Object.values(replayedQueue.getState().turns).filter(
              (t) => t.threadId === "th-ho-circuit" && t.triggerKind === "handover",
            ),
          ).toHaveLength(1);
        } finally {
          replayOpenDb.close();
        }
        h.queue.reloadStateFromDb();

        // Manual SwitchEngine cancels pending handover and DB reload MUST NOT resurrect it when switched back
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cr",
            engine: "claude",
            state: "closed",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-cancel-ho",
            role: "worker",
            origin: "spawned",
            title: "Cancel Handover Check",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-cancel-ho",
            turnId: "t-cho-1",
            userMessageId: "m-cho-1",
            text: "Active",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "th-cancel-ho",
            engine: "codex",
            errorDetail: "codex 429",
            suggestionId: "sug-cho-1",
            cooldownMs: 5_000,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-cr",
            suggestionId: "sug-cho-1",
            targetEngine: "claude",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SwitchEngine",
            projectId: "proj-cr",
            threadId: "th-cancel-ho",
            engine: "codex",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SwitchEngine",
            projectId: "proj-cr",
            threadId: "th-cancel-ho",
            engine: "claude",
          },
        });
        const cancelReplayDb = new MainDb(join(h.dir, "main.db"));
        try {
          const cancelReplayed = new CommandQueue({
            mainDb: cancelReplayDb,
            eventSink: new EventSink(cancelReplayDb),
          });
          expect(cancelReplayed.getState().pendingHandoverByThread["th-cancel-ho"]).toBeUndefined();
        } finally {
          cancelReplayDb.close();
        }
      } finally {
        h.db.close();
      }
    });

    it("handles reminded Arena participants, untrusted failover trustLevel, ResetCircuitBreaker adoption guard & cross-project handover, and StartArena baseBranch UNSUPPORTED", async () => {
      const h = await createPowerUxTestHarness();
      try {
        // 1. Arena with reminded participant A while B completes -> transitions cleanly to ready;
        //    also ReminderCancelled transitions a reminded participant cleanly to ready.
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-rem",
            sourceThreadId: "coord-cr",
            sourceSeq: 0,
            title: "Reminder Arena",
            prompt: "Run checks",
            baseCommit: "abc",
            contextVersion: 0,
            engines: ["claude", "codex"],
            workerThreadIds: ["w-rem-1", "w-rem-2"],
            initialTurnIds: ["t-rem-1", "t-rem-2"],
            initialUserMessageIds: ["m-rem-1", "m-rem-2"],
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CancelTurn",
            projectId: "proj-cr",
            threadId: "w-rem-1",
            turnId: "t-rem-1",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "ScheduleReminder",
            projectId: "proj-cr",
            threadId: "w-rem-1",
            remindAt: h.getClock() + 60_000,
            note: "Snooze A while B finishes",
          },
        });
        expect(h.queue.getState().threads["w-rem-1"]?.status).toBe("reminded");
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CancelTurn",
            projectId: "proj-cr",
            threadId: "w-rem-2",
            turnId: "t-rem-2",
          },
        });
        expect(h.queue.getState().arenas["arena-rem"]?.status).toBe("ready");
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CancelReminder",
            projectId: "proj-cr",
            threadId: "w-rem-1",
          },
        });
        expect(h.queue.getState().threads["w-rem-1"]?.status).toBe("idle");
        expect(h.queue.getState().arenas["arena-rem"]?.status).toBe("ready");

        // 2. Untrusted turn preserves trustLevel across BOTH immediate auto-failover AND deferred pending handover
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
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-untrusted-imm",
            role: "worker",
            origin: "spawned",
            title: "Untrusted Immediate Auto FO",
            preferredEngine: "claude",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-untrusted-imm",
            turnId: "t-u-imm-1",
            userMessageId: "m-u-imm-1",
            text: "Immediate untrusted turn",
            trustLevel: "untrusted",
          },
        });
        h.db.createEngineSession({
          id: "es-u-imm-1",
          threadId: "th-untrusted-imm",
          engine: "claude",
          acpSessionId: "acp-u-imm-1",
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
            threadId: "th-untrusted-imm",
            turnId: "t-u-imm-1",
            engineSessionId: "es-u-imm-1",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId: "proj-cr",
            threadId: "th-untrusted-imm",
            turnId: "t-u-imm-1",
            errorKind: "QuotaExceededError",
            errorDetail: "claude 429",
          },
        });
        const immQuotaRes = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "th-untrusted-imm",
            engine: "claude",
            errorDetail: "claude 429",
            suggestionId: "sug-u-imm",
            turnId: "t-u-imm-1",
            cooldownMs: 5_000,
          },
        });
        const immHandoverReq = immQuotaRes.events.find((e) => e.eventType === "TurnRequested");
        expect(immHandoverReq?.eventType).toBe("TurnRequested");
        if (immHandoverReq?.eventType === "TurnRequested") {
          expect(immHandoverReq.payload.turn.trustLevel).toBe("untrusted");
        }
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cr",
            engine: "claude",
            state: "closed",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-untrusted-fo",
            role: "worker",
            origin: "spawned",
            title: "Untrusted Auto FO",
            preferredEngine: "claude",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-untrusted-fo",
            turnId: "t-u-1",
            userMessageId: "m-u-1",
            text: "Active untrusted turn",
            trustLevel: "untrusted",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "th-untrusted-fo",
            engine: "claude",
            errorDetail: "claude 429",
            suggestionId: "sug-u-1",
            turnId: "t-u-1",
            cooldownMs: 5_000,
          },
        });
        expect(h.queue.getState().pendingHandoverByThread["th-untrusted-fo"]?.trustLevel).toBe(
          "untrusted",
        );

        const untrustedReplayDb = new MainDb(join(h.dir, "main.db"));
        try {
          const untrustedReplayed = new CommandQueue({
            mainDb: untrustedReplayDb,
            eventSink: new EventSink(untrustedReplayDb),
          });
          expect(
            untrustedReplayed.getState().pendingHandoverByThread["th-untrusted-fo"]?.trustLevel,
          ).toBe("untrusted");
          const doneRes = await untrustedReplayed.enqueue({
            source: "runtime",
            command: {
              type: "InterruptTurn",
              projectId: "proj-cr",
              threadId: "th-untrusted-fo",
              turnId: "t-u-1",
              reason: "quota_interrupted_handover",
              inflightMessages: [],
            },
          });
          const handoverTurnReq = doneRes.events.find((e) => e.eventType === "TurnRequested");
          expect(handoverTurnReq?.eventType).toBe("TurnRequested");
          if (handoverTurnReq?.eventType === "TurnRequested") {
            expect(handoverTurnReq.payload.turn.trustLevel).toBe("untrusted");
          }
        } finally {
          untrustedReplayDb.close();
        }
        h.queue.reloadStateFromDb();
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cr",
            engine: "claude",
            state: "closed",
          },
        });

        // 3. ResetCircuitBreaker skips adoptingThreads, FlushPendingFailoverHandover resumes after release,
        //    AND ResetCircuitBreaker re-evaluates cross-project pending handovers without cross-project WS leakage
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cr",
            maxConcurrentWorkers: 4,
            autoFailoverEnabled: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-other",
            repoId: "repo-other",
            primaryThreadId: "coord-other",
            name: "Other Project",
            rootPath: "/tmp/repo-other",
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-other",
            autoFailoverEnabled: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "BtwRequested",
            projectId: "proj-other",
            coordinatorThreadId: "coord-other",
            workerThreadId: "th-other-ho",
            chipId: "chip-other-ho",
            initialTurnId: "t-other-1",
            initialUserMessageId: "m-other-1",
            engine: "codex",
            text: "Open codex while active",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-rem-1",
            turnId: "t-w1-hold",
            userMessageId: "m-w1-hold",
            text: "Hold turn while accepting antigravity failover",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-rem-1",
            engine: "claude",
            errorDetail: "claude 429",
            suggestionId: "sug-w1-block",
            cooldownMs: 5_000,
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-other",
            threadId: "th-other-ho",
            engine: "codex",
            errorDetail: "codex 429",
            suggestionId: "sug-other-codex",
            cooldownMs: 5_000,
          },
        });
        // Accept failover toward antigravity on BOTH active threads while antigravity circuit is still closed
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-cr",
            suggestionId: "sug-w1-block",
            targetEngine: "antigravity",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-other",
            suggestionId: "sug-other-codex",
            targetEngine: "antigravity",
          },
        });
        // Now open antigravity circuit before active turns finish -> pending handovers wait on circuit
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-other",
            threadId: "coord-other",
            engine: "antigravity",
            errorDetail: "agy 429",
            suggestionId: "sug-open-agy",
            cooldownMs: 5_000,
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "InterruptTurn",
            projectId: "proj-cr",
            threadId: "w-rem-1",
            turnId: "t-w1-hold",
            reason: "agy_circuit_open",
            inflightMessages: [],
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "InterruptTurn",
            projectId: "proj-other",
            threadId: "th-other-ho",
            turnId: "t-other-1",
            reason: "agy_circuit_open",
            inflightMessages: [],
          },
        });
        expect(h.queue.getState().pendingHandoverByThread["w-rem-1"]?.targetEngine).toBe(
          "antigravity",
        );
        expect(h.queue.getState().pendingHandoverByThread["th-other-ho"]?.targetEngine).toBe(
          "antigravity",
        );

        // Subscribe BOTH proj-cr and proj-other BEFORE ResetCircuitBreaker so circuit broadcasts and
        // cross-project btw.updated/handover routing are verified simultaneously!
        const gwCross = new WsGateway({
          port: 0,
          epoch: "e-cross-iso",
          mainDb: h.db,
          commandQueue: h.queue,
        });
        const { wsUrl: crossWsUrl } = await gwCross.start();
        const framesA: ServerFrame[] = [];
        const framesB: ServerFrame[] = [];
        let wsCrossA: WebSocket | undefined;
        let wsCrossB: WebSocket | undefined;
        let releaseWinner: (() => void) | undefined;
        const openSubscribedSocket = async (
          projectId: string,
          bucket: ServerFrame[],
        ): Promise<WebSocket> => {
          const sock = new WebSocket(crossWsUrl);
          await new Promise<void>((resolve, reject) => {
            sock.once("open", () => {
              sock.send(
                JSON.stringify({
                  t: "subscribe",
                  projectId,
                  liveThreads: [],
                }),
              );
            });
            sock.on("message", (raw) => {
              const frame = JSON.parse(String(raw)) as ServerFrame;
              bucket.push(frame);
              if (frame.t === "snapshot") {
                resolve();
              }
            });
            sock.once("error", reject);
          });
          return sock;
        };
        try {
          wsCrossA = await openSubscribedSocket("proj-cr", framesA);
          wsCrossB = await openSubscribedSocket("proj-other", framesB);
          framesA.length = 0;
          framesB.length = 0;

          // Reserve Arena winner w-rem-1 BEFORE ResetCircuitBreaker(projectId: "proj-cr", engine: "antigravity")
          releaseWinner = await h.queue.reserveArenaWinner("proj-cr", "arena-rem", "w-rem-1");
          await h.queue.enqueue({
            source: "runtime",
            command: {
              type: "ResetCircuitBreaker",
              projectId: "proj-cr",
              engine: "antigravity",
              state: "closed",
            },
          });

          const collectDeltaOps = (frames: ServerFrame[]): ProjectionOp[] =>
            frames
              .filter((f): f is Extract<ServerFrame, { t: "delta" }> => f.t === "delta")
              .flatMap((f) => f.ops);

          const deadline = Date.now() + 2_000;
          while (Date.now() < deadline) {
            const currentOpsA = collectDeltaOps(framesA);
            const currentOpsB = collectDeltaOps(framesB);
            const readyA = currentOpsA.some(
              (o) =>
                o.op === "circuit.updated" &&
                o.circuit.engine === "antigravity" &&
                o.circuit.state === "closed",
            );
            const readyB =
              currentOpsB.some(
                (o) =>
                  o.op === "circuit.updated" &&
                  o.circuit.engine === "antigravity" &&
                  o.circuit.state === "closed",
              ) &&
              currentOpsB.some(
                (o) =>
                  o.op === "btw.updated" &&
                  o.chip.id === "chip-other-ho" &&
                  o.chip.status === "running",
              ) &&
              currentOpsB.some(
                (o) =>
                  o.op === "turn.upserted" &&
                  o.turn.threadId === "th-other-ho" &&
                  o.turn.triggerKind === "handover",
              );
            if (readyA && readyB) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 5));
          }

          // Commit a follow-up A-side event and wait for wsCrossA to receive it so any earlier leak would already be flushed
          await h.queue.enqueue({
            source: "external",
            command: {
              type: "CreateThread",
              projectId: "proj-cr",
              threadId: "th-proj-a-barrier",
              role: "worker",
              origin: "spawned",
              title: "Proj A Barrier",
              preferredEngine: "codex",
              createWorktree: false,
            },
          });
          const barrierDeadline = Date.now() + 2_000;
          let sawBarrier = false;
          while (Date.now() < barrierDeadline) {
            if (
              collectDeltaOps(framesA).some(
                (o) => o.op === "thread.upserted" && o.thread.id === "th-proj-a-barrier",
              )
            ) {
              sawBarrier = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          expect(sawBarrier).toBe(true);

          const opsA: ProjectionOp[] = collectDeltaOps(framesA);
          const opsB: ProjectionOp[] = collectDeltaOps(framesB);

          expect(
            opsA.some(
              (o) =>
                o.op === "circuit.updated" &&
                o.circuit.engine === "antigravity" &&
                o.circuit.state === "closed",
            ),
          ).toBe(true);
          expect(
            opsB.some(
              (o) =>
                o.op === "circuit.updated" &&
                o.circuit.engine === "antigravity" &&
                o.circuit.state === "closed",
            ),
          ).toBe(true);

          // Project B handover ops (thread, turn, message, btw.updated) MUST reach proj-other ONLY
          expect(
            opsB.some((o) => o.op === "thread.upserted" && o.thread.id === "th-other-ho"),
          ).toBe(true);
          expect(
            opsB.some(
              (o) =>
                o.op === "turn.upserted" &&
                o.turn.threadId === "th-other-ho" &&
                o.turn.triggerKind === "handover",
            ),
          ).toBe(true);
          expect(
            opsB.some((o) => o.op === "message.started" && o.item.threadId === "th-other-ho"),
          ).toBe(true);
          expect(
            opsB.some(
              (o) =>
                o.op === "btw.updated" &&
                o.chip.id === "chip-other-ho" &&
                o.chip.status === "running",
            ),
          ).toBe(true);

          // Project A MUST NOT receive any proj-other thread/turn/message/btw ops
          expect(
            opsA.some(
              (o) =>
                (o.op === "thread.upserted" && o.thread.id === "th-other-ho") ||
                (o.op === "turn.upserted" && o.turn.threadId === "th-other-ho") ||
                (o.op === "message.started" && o.item.threadId === "th-other-ho") ||
                (o.op === "btw.updated" && o.chip.id === "chip-other-ho"),
            ),
          ).toBe(false);

          // Cross-project pending handover in proj-other MUST fire!
          expect(h.queue.getState().pendingHandoverByThread["th-other-ho"]).toBeUndefined();
          expect(
            Object.values(h.queue.getState().turns).some(
              (t) => t.threadId === "th-other-ho" && t.triggerKind === "handover",
            ),
          ).toBe(true);
          // Reserved Arena winner w-rem-1 MUST NOT start handover while reserved!
          expect(h.queue.getState().pendingHandoverByThread["w-rem-1"]?.targetEngine).toBe(
            "antigravity",
          );
        } finally {
          wsCrossA?.close();
          wsCrossB?.close();
          await gwCross.close();
          releaseWinner?.();
        }
        // Flushing after release immediately starts the pending handover for w-rem-1
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "FlushPendingFailoverHandover",
            projectId: "proj-cr",
            threadId: "w-rem-1",
          },
        });
        expect(h.queue.getState().pendingHandoverByThread["w-rem-1"]).toBeUndefined();
        expect(
          Object.values(h.queue.getState().turns).some(
            (t) => t.threadId === "w-rem-1" && t.triggerKind === "handover",
          ),
        ).toBe(true);

        // 4. WsGateway without startArenaHandler MUST reject StartArena (with OR without baseBranch) as UNSUPPORTED
        const gwNoArena = new WsGateway({
          epoch: "e-arena-gw",
          mainDb: h.db,
          commandQueue: h.queue,
        });
        const sentFrames: string[] = [];
        const callGwCommand = async (cmdId: string, cmdPayload: unknown) => {
          await (
            gwNoArena as unknown as {
              handleClientCommand: (
                client: {
                  ws: { readyState: number; send: (s: string) => void };
                  projectId: string;
                },
                commandId: string,
                payload: unknown,
              ) => Promise<void>;
            }
          ).handleClientCommand(
            {
              ws: { readyState: 1, send: (raw) => sentFrames.push(raw) },
              projectId: "proj-cr",
            },
            cmdId,
            cmdPayload,
          );
        };
        await callGwCommand("cmd-start-arena-unsupported-branch", {
          type: "StartArena",
          projectId: "proj-cr",
          sourceThreadId: "coord-cr",
          title: "Explicit branch Arena",
          prompt: "Compare",
          engines: ["claude", "codex"],
          baseBranch: "release",
        });
        await callGwCommand("cmd-start-arena-unsupported-plain", {
          type: "StartArena",
          projectId: "proj-cr",
          sourceThreadId: "coord-cr",
          title: "Plain Arena",
          prompt: "Compare",
          engines: ["claude", "codex"],
        });
        expect(JSON.parse(sentFrames[0] ?? "{}")).toMatchObject({
          t: "command.error",
          commandId: "cmd-start-arena-unsupported-branch",
          code: "UNSUPPORTED",
        });
        expect(JSON.parse(sentFrames[1] ?? "{}")).toMatchObject({
          t: "command.error",
          commandId: "cmd-start-arena-unsupported-plain",
          code: "UNSUPPORTED",
        });

        // 5. Global EngineCircuitUpdated syncs across disconnected Project B reconnect catch-up
        const liveProjBFrames: Array<Record<string, unknown>> = [];
        const wsProjB = {
          readyState: 1,
          send: (raw: string) => {
            liveProjBFrames.push(JSON.parse(raw) as Record<string, unknown>);
          },
        };
        const subProjB = {
          ws: wsProjB,
          subscribed: false,
          projectId: "",
          liveThreads: new Set<string>(),
          sentOff: new Map<string, number>(),
          lastSentSeq: 0,
        };
        const handleSub = (gw: WsGateway, c: unknown, f: unknown) =>
          (
            gw as unknown as {
              handleSubscribe: (client: unknown, frame: unknown) => void;
            }
          ).handleSubscribe(c, f);
        handleSub(gwNoArena, subProjB, {
          t: "subscribe",
          projectId: "proj-other",
          epoch: "e-arena-gw",
          liveThreads: [],
        });
        const snapProjB = liveProjBFrames.find((f) => f["t"] === "snapshot");
        const seqBeforeCircuit = Number(snapProjB?.["seq"] ?? 0);
        // Simulate Project B client disconnected while Project A opens circuit for codex
        wsProjB.readyState = 3;
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "coord-cr",
            engine: "codex",
            errorDetail: "codex circuit open across projects",
            suggestionId: "sug-cross-sync",
            cooldownMs: 5_000,
          },
        });
        liveProjBFrames.length = 0;
        wsProjB.readyState = 1;
        handleSub(gwNoArena, subProjB, {
          t: "subscribe",
          projectId: "proj-other",
          epoch: "e-arena-gw",
          lastSeq: seqBeforeCircuit,
          liveThreads: [],
        });
        const catchUpDelta = liveProjBFrames.find((f) => f["t"] === "delta");
        expect(catchUpDelta).toBeDefined();
        expect(
          (
            catchUpDelta?.["ops"] as Array<{
              op: string;
              circuit?: { engine: string; state: string };
            }>
          )?.some(
            (o) =>
              o.op === "circuit.updated" &&
              o.circuit?.engine === "codex" &&
              o.circuit?.state === "open",
          ),
        ).toBe(true);

        // 6. SendPrompt with promoteTaskId enforces status === "queued", task not cancelled, and maxConcurrentWorkers
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-promote-src",
            role: "worker",
            origin: "spawned",
            title: "Promote Guard Worker",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpsertTask",
            projectId: "proj-cr",
            task: {
              id: "task-promote-guard",
              projectId: "proj-cr",
              title: "Promote Guard",
              assignedThreadId: "w-promote-src",
              arenaGroupId: null,
              status: "cancelled",
              createdAt: 100,
              updatedAt: 100,
            },
          },
        });
        await expect(
          h.queue.enqueue({
            source: "runtime",
            command: {
              type: "SendPrompt",
              projectId: "proj-cr",
              threadId: "w-promote-src",
              turnId: "t-pg-1",
              userMessageId: "m-pg-1",
              text: "Run",
              promoteTaskId: "task-promote-guard",
            },
          }),
        ).rejects.toMatchObject({ code: "INVALID_STATE" });

        // 7. ForkThread with historical fromSeq resolves checkpoint <= fromSeq (NOT future latestCheckpointRef)
        const cpSeq1TurnRes = await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-promote-src",
            turnId: "t-hist-1",
            userMessageId: "m-hist-1",
            text: "First checkpointed turn",
          },
        });
        h.db.createEngineSession({
          id: "es-hist-1",
          threadId: "w-promote-src",
          engine: "codex",
          acpSessionId: "acp-hist-1",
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
            threadId: "w-promote-src",
            turnId: "t-hist-1",
            engineSessionId: "es-hist-1",
            startCheckpointRef: null,
            preambleBlobSha256: null,
          },
        });
        const hist1Done = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "w-promote-src",
            turnId: "t-hist-1",
            endCheckpointRef: "refs/anyprojects/checkpoints/w-promote-src/t-hist-1",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-promote-src",
            turnId: "t-hist-2",
            userMessageId: "m-hist-2",
            text: "Second checkpointed turn",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "w-promote-src",
            turnId: "t-hist-2",
            engineSessionId: "es-hist-1",
            startCheckpointRef: null,
            preambleBlobSha256: null,
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "w-promote-src",
            turnId: "t-hist-2",
            endCheckpointRef: "refs/anyprojects/checkpoints/w-promote-src/t-hist-2",
          },
        });
        expect(h.queue.getState().threads["w-promote-src"]?.latestCheckpointRef).toBe(
          "refs/anyprojects/checkpoints/w-promote-src/t-hist-2",
        );

        const forkAtTurn1 = await h.queue.enqueueClientCommand("cmd-fork-hist-1", {
          type: "ForkThread",
          projectId: "proj-cr",
          sourceThreadId: "w-promote-src",
          fromSeq: hist1Done.seq,
          title: "Fork at Turn 1",
        });
        if (forkAtTurn1.command.type === "ForkThread") {
          expect(
            forkAtTurn1.state.threads[forkAtTurn1.command.newThreadId]?.latestCheckpointRef,
          ).toBe("refs/anyprojects/checkpoints/w-promote-src/t-hist-1");
        }
        await expect(
          h.queue.enqueueClientCommand("cmd-fork-before-cp", {
            type: "ForkThread",
            projectId: "proj-cr",
            sourceThreadId: "w-promote-src",
            fromSeq: cpSeq1TurnRes.seq,
            title: "Fork Before Any Checkpoint",
          }),
        ).rejects.toThrow(/no checkpoint or base commit/i);
      } finally {
        h.db.close();
      }
    });

    it("clears pending handover on explicit CancelTurn, enforces maxConcurrentWorkers on failover, and validates read-only /btw & historical fork/arena fromSeq", async () => {
      // 1. Explicit CancelTurn clears pendingHandoverByThread and NEVER emits START_TURN;
      //    capacity-constrained AcceptFailover defers handover until a slot opens via FlushPendingFailoverHandover
      const h = await createPowerUxTestHarness(25_000);
      try {
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-cap",
            name: "Cap",
            rootPath: "/tmp/cap-repo",
            repoId: "repo-cap",
            primaryThreadId: "coord-cap",
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cap",
            maxConcurrentWorkers: 1,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cap",
            threadId: "w-cancel",
            title: "Cancel Worker",
            preferredEngine: "claude",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cap",
            threadId: "w-cancel",
            turnId: "t-cancel-1",
            userMessageId: "m-cancel-1",
            text: "Working",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cap",
            threadId: "w-cancel",
            turnId: "t-cancel-1",
            engine: "claude",
            errorDetail: "claude 429",
            suggestionId: "sug-cancel-1",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-cap",
            suggestionId: "sug-cancel-1",
            targetEngine: "grok",
          },
        });
        expect(h.queue.getState().pendingHandoverByThread["w-cancel"]?.targetEngine).toBe("grok");

        const cancelRes = await h.queue.enqueue({
          source: "external",
          command: {
            type: "CancelTurn",
            projectId: "proj-cap",
            threadId: "w-cancel",
            turnId: "t-cancel-1",
            reason: "user_changed_mind",
          },
        });
        expect(cancelRes.outboxEffects.some((e) => e.effectType === "START_TURN")).toBe(false);
        expect(h.queue.getState().pendingHandoverByThread["w-cancel"]).toBeUndefined();
        expect(h.queue.getState().threads["w-cancel"]?.status).toBe("idle");

        // Close circuit for Capacity test (claude was opened above; use codex for worker A)
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cap",
            engine: "claude",
            state: "closed",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cap",
            threadId: "w-busy",
            title: "Busy Worker",
            preferredEngine: "codex",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cap",
            threadId: "w-busy",
            turnId: "t-busy-1",
            userMessageId: "m-busy-1",
            text: "Occupying slot 1/1",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cap",
            threadId: "w-fo",
            title: "Failover Worker",
            preferredEngine: "claude",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cap",
            threadId: "w-fo",
            engine: "claude",
            errorDetail: "claude 429",
            suggestionId: "sug-cap-1",
          },
        });
        const acceptWhileFull = await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-cap",
            suggestionId: "sug-cap-1",
            targetEngine: "grok",
          },
        });
        expect(acceptWhileFull.outboxEffects.some((e) => e.effectType === "START_TURN")).toBe(
          false,
        );
        expect(h.queue.getState().pendingHandoverByThread["w-fo"]?.targetEngine).toBe("grok");
        expect(countRunningWorkers(h.queue.getState(), "proj-cap")).toBe(1);

        // Persists across replay while capacity-deferred
        const capReplayDb = new MainDb(join(h.dir, "main.db"));
        try {
          const capReplayed = new CommandQueue({
            mainDb: capReplayDb,
            eventSink: new EventSink(capReplayDb),
          });
          expect(capReplayed.getState().pendingHandoverByThread["w-fo"]?.targetEngine).toBe("grok");
        } finally {
          capReplayDb.close();
        }

        // Complete Busy Worker -> FlushPendingFailoverHandover dispatches w-fo handover turn
        h.db.createEngineSession({
          id: "es-busy-1",
          threadId: "w-busy",
          engine: "codex",
          acpSessionId: "acp-busy-1",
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
            projectId: "proj-cap",
            threadId: "w-busy",
            turnId: "t-busy-1",
            engineSessionId: "es-busy-1",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cap",
            threadId: "w-busy",
            turnId: "t-busy-1",
          },
        });
        const flushed = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "FlushPendingFailoverHandover",
            projectId: "proj-cap",
            threadId: "w-fo",
          },
        });
        expect(flushed.outboxEffects.some((e) => e.effectType === "START_TURN")).toBe(true);
        expect(h.queue.getState().pendingHandoverByThread["w-fo"]).toBeUndefined();
        expect(h.queue.getState().threads["w-fo"]?.status).toBe("running");

        // Free slot held by w-fo before subsequent single-slot worker setup
        const flushedTurnId =
          Object.values(flushed.state.turns).find(
            (t) => t.threadId === "w-fo" && t.status === "requested",
          )?.id ?? "";
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CancelTurn",
            projectId: "proj-cap",
            threadId: "w-fo",
            turnId: flushedTurnId,
            reason: "free slot after handover verification",
          },
        });

        // 2. Read-only /btw --from rejects when source thread has neither checkpoint nor baseCommit
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cap",
            threadId: "w-no-cp",
            title: "No Checkpoint",
            preferredEngine: "claude",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        await expect(
          h.queue.enqueueClientCommand("cmd-btw-ro-missing-cp", {
            type: "BtwRequested",
            projectId: "proj-cap",
            coordinatorThreadId: "coord-cap",
            fromThreadId: "w-no-cp",
            text: "Read missing state",
            readOnly: true,
          }),
        ).rejects.toThrow(/no checkpoint or base commit/i);

        // 3. ForkThread with fromSeq resolves ThreadCreated.latestCheckpointRef, and rejects missing commits when primary repo exists;
        //    StartArena with fromSeq resolves <= fromSeq or rejects when missing.
        const forkedSrc = await h.queue.enqueue({
          source: "external",
          command: {
            type: "ForkThread",
            projectId: "proj-cap",
            sourceThreadId: "coord-cap",
            newThreadId: "w-with-created-cp",
            fromCommit: "commit-created-1",
            engine: "claude",
            title: "Forked with created cp",
          },
        });
        const forkAtCreatedSeq = await h.queue.enqueueClientCommand("cmd-fork-created-cp", {
          type: "ForkThread",
          projectId: "proj-cap",
          sourceThreadId: "w-with-created-cp",
          fromSeq: forkedSrc.seq,
          title: "Fork from ThreadCreated cp",
        });
        if (forkAtCreatedSeq.command.type === "ForkThread") {
          expect(
            forkAtCreatedSeq.state.threads[forkAtCreatedSeq.command.newThreadId]
              ?.latestCheckpointRef,
          ).toBe("commit-created-1");
        }

        await expect(
          h.queue.enqueueClientCommand("cmd-fork-missing-cp", {
            type: "ForkThread",
            projectId: "proj-cap",
            sourceThreadId: "w-no-cp",
            fromSeq: forkedSrc.seq,
            title: "Fork without cp must reject",
          }),
        ).rejects.toThrow(/no checkpoint or base commit/i);

        await expect(
          h.queue.enqueueClientCommand("cmd-arena-missing-cp", {
            type: "StartArena",
            projectId: "proj-cap",
            sourceThreadId: "w-no-cp",
            fromSeq: forkedSrc.seq,
            title: "Arena without cp must reject",
            prompt: "Run",
            engines: ["claude"],
          }),
        ).rejects.toThrow(/no checkpoint or base commit/i);

        // 4. Duplicate AcceptFailover commandId returns duplicate=true via saved receipt instead of INVALID_STATE;
        //    capacity-deferred AcceptFailover after an untrusted turn persists trustLevel across SQLite replay;
        //    WorktreeCreated baseCommit is eligible only when recorded at or before fromSeq.
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cap",
            maxConcurrentWorkers: 1,
            autoFailoverEnabled: false,
          },
        });

        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cap",
            threadId: "w-trusted-then-untrusted",
            title: "Mixed Trust",
            preferredEngine: "claude",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cap",
            threadId: "w-trusted-then-untrusted",
            turnId: "t-mix-trusted",
            userMessageId: "m-mix-trusted",
            text: "Trusted turn",
            trustLevel: "trusted",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cap",
            threadId: "w-trusted-then-untrusted",
            turnId: "t-mix-trusted",
            engine: "claude",
            errorDetail: "claude 429",
            suggestionId: "sug-mix-1",
            cooldownMs: 5_000,
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "FailTurn",
            projectId: "proj-cap",
            threadId: "w-trusted-then-untrusted",
            turnId: "t-mix-trusted",
            errorKind: "QuotaExceededError",
            errorDetail: "429",
          },
        });
        // Later completed untrusted turn makes resolveFailoverTrustLevel -> "untrusted"
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cap",
            threadId: "w-trusted-then-untrusted",
            turnId: "t-mix-untrusted",
            userMessageId: "m-mix-untrusted",
            text: "Untrusted turn",
            trustLevel: "untrusted",
          },
        });
        h.db.createEngineSession({
          id: "es-mix-untrusted",
          threadId: "w-trusted-then-untrusted",
          engine: "claude",
          acpSessionId: "acp-mix-u",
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
            projectId: "proj-cap",
            threadId: "w-trusted-then-untrusted",
            turnId: "t-mix-untrusted",
            engineSessionId: "es-mix-untrusted",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cap",
            threadId: "w-trusted-then-untrusted",
            turnId: "t-mix-untrusted",
          },
        });

        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cap",
            threadId: "w-occupy-1",
            title: "Occupy Cap",
            preferredEngine: "codex",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cap",
            threadId: "w-occupy-1",
            turnId: "t-occupy-1",
            userMessageId: "m-occupy-1",
            text: "Occupy slot",
          },
        });

        const acceptAckFirst = await h.queue.enqueueClientCommand("cmd-accept-retry", {
          type: "AcceptFailover",
          projectId: "proj-cap",
          suggestionId: "sug-mix-1",
          targetEngine: "grok",
        });
        expect(acceptAckFirst.duplicate).toBe(false);
        expect(
          acceptAckFirst.state.pendingHandoverByThread["w-trusted-then-untrusted"]?.trustLevel,
        ).toBe("untrusted");
        // Retry with the same commandId MUST ACK as duplicate instead of throwing INVALID_STATE!
        const acceptAckRetry = await h.queue.enqueueClientCommand("cmd-accept-retry", {
          type: "AcceptFailover",
          projectId: "proj-cap",
          suggestionId: "sug-mix-1",
          targetEngine: "grok",
        });
        expect(acceptAckRetry.duplicate).toBe(true);

        // Reload DB -> persisted trustLevel on FailoverResolved keeps "untrusted"!
        const mixReplayDb = new MainDb(join(h.dir, "main.db"));
        try {
          const mixReplayed = new CommandQueue({
            mainDb: mixReplayDb,
            eventSink: new EventSink(mixReplayDb),
          });
          expect(
            mixReplayed.getState().pendingHandoverByThread["w-trusted-then-untrusted"]?.trustLevel,
          ).toBe("untrusted");
        } finally {
          mixReplayDb.close();
        }

        // Guarded ResetCircuitBreaker half_open rejects mismatched consecutiveQuotaErrors OR premature cooldownUntil
        const openedClaude = h.queue.getState().engineCircuits.claude;
        const mismatchGen = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cap",
            engine: "claude",
            state: "half_open",
            expectedOpenedAt: openedClaude?.openedAt ?? 0,
            expectedConsecutiveQuotaErrors: (openedClaude?.consecutiveQuotaErrors ?? 0) + 99,
          },
        });
        expect(mismatchGen.events).toHaveLength(0);
        const prematureHalfOpen = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cap",
            engine: "claude",
            state: "half_open",
            expectedOpenedAt: openedClaude?.openedAt ?? 0,
            expectedConsecutiveQuotaErrors: openedClaude?.consecutiveQuotaErrors ?? 1,
          },
        });
        expect(prematureHalfOpen.events).toHaveLength(0);
        h.advanceClock(6_000);
        const readyHalfOpen = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-cap",
            engine: "claude",
            state: "half_open",
            expectedOpenedAt: openedClaude?.openedAt ?? 0,
            expectedConsecutiveQuotaErrors: openedClaude?.consecutiveQuotaErrors ?? 1,
          },
        });
        expect(readyHalfOpen.state.engineCircuits.claude?.state).toBe("half_open");

        // Queued /btw persists pending_worker_launches atomically inside beforeCommitHook
        const queuedBtwRes = await h.queue.enqueueClientCommand("cmd-btw-queued-atomic", {
          type: "BtwRequested",
          projectId: "proj-cap",
          coordinatorThreadId: "coord-cap",
          text: "Queued /btw task",
        });
        expect(
          h.db
            .listPendingWorkerLaunches()
            .some(
              (r) =>
                r.workerThreadId ===
                (queuedBtwRes.command.type === "BtwRequested"
                  ? queuedBtwRes.command.workerThreadId
                  : ""),
            ),
        ).toBe(true);

        // WorktreeCreated recorded AFTER seqAfterCreate is ignored for fromSeq=seqAfterCreate, and used at seqAfterWt
        const createdAfter = await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cap",
            threadId: "w-wt-seq",
            title: "Worktree seq test",
            preferredEngine: "codex",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        const seqBeforeWt = createdAfter.seq;
        const wtRecRes = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorktreeCreated",
            projectId: "proj-cap",
            worktree: {
              threadId: "w-wt-seq",
              repoId: "repo-cap",
              worktreePath: "/tmp/wt-seq",
              branchName: "ap/wt-seq",
              baseBranch: "main",
              baseCommit: "wt-base-commit-1",
            },
          },
        });
        await expect(
          h.queue.enqueueClientCommand("cmd-fork-before-wt", {
            type: "ForkThread",
            projectId: "proj-cap",
            sourceThreadId: "w-wt-seq",
            fromSeq: seqBeforeWt,
            title: "Must reject pre-worktree seq",
          }),
        ).rejects.toThrow(/no checkpoint or base commit/i);
        const forkAtWt = await h.queue.enqueueClientCommand("cmd-fork-at-wt", {
          type: "ForkThread",
          projectId: "proj-cap",
          sourceThreadId: "w-wt-seq",
          fromSeq: wtRecRes.seq,
          title: "Uses worktree baseCommit at seq",
        });
        expect(
          forkAtWt.command.type === "ForkThread"
            ? forkAtWt.state.threads[forkAtWt.command.newThreadId]?.latestCheckpointRef
            : null,
        ).toBe("wt-base-commit-1");
      } finally {
        h.db.close();
      }
    });

    it("enforces archived SendPrompt rejection, RecordWorkerFinished handover slot reuse, shutdown preservePendingHandover, taskless read-only /btw promotion, and reminder BTW chip sync", async () => {
      const h = await createPowerUxTestHarness();
      try {
        // 1. SendPrompt rejects archived threads regardless of promoteTaskId
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-arch-send",
            repoId: "repo-arch-send",
            primaryThreadId: "coord-arch-send",
            name: "ArchSend",
            rootPath: "/tmp/arch-send-repo",
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-arch-send",
            arenaGroupId: "arena-arch-send",
            sourceThreadId: "coord-arch-send",
            sourceSeq: 1,
            title: "Archived Worker Arena",
            prompt: "Build",
            baseCommit: "abc1234",
            contextVersion: 1,
            engines: ["codex", "claude"],
            workerThreadIds: ["w-archived-send", "w-archived-send-2"],
            initialTurnIds: ["t-arch-init-1", "t-arch-init-2"],
            initialUserMessageIds: ["m-arch-init-1", "m-arch-init-2"],
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "DiscardArena",
            projectId: "proj-arch-send",
            arenaGroupId: "arena-arch-send",
          },
        });
        expect(h.queue.getState().threads["w-archived-send"]?.status).toBe("archived");
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "SendPrompt",
              projectId: "proj-arch-send",
              threadId: "w-archived-send",
              turnId: "t-arch-send-1",
              userMessageId: "m-arch-send-1",
              text: "Should reject",
            },
          }),
        ).rejects.toThrow(/archived/i);
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "SendPrompt",
              projectId: "proj-arch-send",
              threadId: "w-archived-send",
              turnId: "t-arch-send-2",
              userMessageId: "m-arch-send-2",
              text: "Should reject with promoteTaskId",
              promoteTaskId: "task-arch-send",
            },
          }),
        ).rejects.toThrow(/archived/i);

        // 2. Fresh single-slot project for handover slot reuse, shutdown preservation, taskless /btw, and reminder sync
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-run7",
            repoId: "repo-run7",
            primaryThreadId: "coord-run7",
            name: "Run7",
            rootPath: "/tmp/run7-repo",
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-run7",
            maxConcurrentWorkers: 1,
            autoFailoverEnabled: false,
          },
        });

        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-run7",
            threadId: "w-fin-ho",
            title: "Finished With Pending Handover",
            preferredEngine: "codex",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-run7",
            threadId: "w-fin-ho",
            turnId: "t-fin-ho-1",
            userMessageId: "m-fin-ho-1",
            text: "Will finish then failover",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-run7",
            threadId: "w-fin-ho",
            turnId: "t-fin-ho-1",
            engine: "codex",
            errorDetail: "codex 429",
            suggestionId: "sug-fin-ho",
            cooldownMs: 5_000,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-run7",
            suggestionId: "sug-fin-ho",
            targetEngine: "grok",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorkerFinished",
            projectId: "proj-run7",
            workerThreadId: "w-fin-ho",
            turnId: "t-fin-ho-1",
            status: "done",
            summary: "Done before turn ends",
          },
        });
        expect(h.queue.getState().threads["w-fin-ho"]?.status).toBe("completed");
        h.db.createEngineSession({
          id: "es-fin-ho",
          threadId: "w-fin-ho",
          engine: "codex",
          acpSessionId: "acp-fin-ho",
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
            projectId: "proj-run7",
            threadId: "w-fin-ho",
            turnId: "t-fin-ho-1",
            engineSessionId: "es-fin-ho",
          },
        });
        const finishHandoverRes = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-run7",
            threadId: "w-fin-ho",
            turnId: "t-fin-ho-1",
          },
        });
        expect(finishHandoverRes.outboxEffects.some((e) => e.effectType === "START_TURN")).toBe(
          true,
        );

        // preservePendingHandover on shutdown InterruptTurn leaves pendingHandoverByThread intact
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "ResetCircuitBreaker",
            projectId: "proj-run7",
            engine: "codex",
            state: "closed",
          },
        });
        const handoverTurnFin = Object.values(h.queue.getState().turns).find(
          (t) => t.threadId === "w-fin-ho" && t.triggerKind === "handover",
        );
        expect(handoverTurnFin).toBeDefined();
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-run7",
            threadId: "w-fin-ho",
            turnId: handoverTurnFin?.id ?? "",
            engine: "grok",
            errorDetail: "grok 429",
            suggestionId: "sug-shut-preserve",
            cooldownMs: 5_000,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-run7",
            suggestionId: "sug-shut-preserve",
            targetEngine: "codex",
          },
        });
        const shutdownInt = await h.queue.enqueue({
          source: "shutdown",
          command: {
            type: "InterruptTurn",
            projectId: "proj-run7",
            threadId: "w-fin-ho",
            turnId: handoverTurnFin?.id ?? "",
            reason: "graceful_shutdown",
            preservePendingHandover: true,
            inflightMessages: [],
          },
        });
        expect(shutdownInt.outboxEffects.some((e) => e.effectType === "START_TURN")).toBe(false);
        expect(shutdownInt.state.pendingHandoverByThread["w-fin-ho"]?.targetEngine).toBe("codex");

        // BTW chip status tracks ScheduleReminder -> CancelReminder -> ScheduleReminder -> TriggerDueReminder,
        // and taskless read-only /btw queued worker promotes cleanly once slot is free!
        const roBtwBusy = await h.queue.enqueueClientCommand("cmd-ro-btw-rem", {
          type: "BtwRequested",
          projectId: "proj-run7",
          coordinatorThreadId: "coord-run7",
          text: "Read-only /btw queued while busy",
          readOnly: true,
        });
        const roBtwId =
          roBtwBusy.command.type === "BtwRequested" ? roBtwBusy.command.workerThreadId : "";
        expect(roBtwBusy.state.threads[roBtwId]?.status).toBe("running");

        const queuedRoBtw = await h.queue.enqueueClientCommand("cmd-ro-btw-q", {
          type: "BtwRequested",
          projectId: "proj-run7",
          coordinatorThreadId: "coord-run7",
          text: "Taskless queued ro /btw",
          readOnly: true,
        });
        const queuedRoId =
          queuedRoBtw.command.type === "BtwRequested" ? queuedRoBtw.command.workerThreadId : "";
        expect(queuedRoBtw.state.threads[queuedRoId]?.status).toBe("queued");

        // While roBtwId is still running (1/1), taskless promoteQueued rejects with THREAD_BUSY
        await expect(
          h.queue.enqueue({
            source: "runtime",
            command: {
              type: "SendPrompt",
              projectId: "proj-run7",
              threadId: queuedRoId,
              turnId: "t-ro-q-busy",
              userMessageId: "m-ro-q-busy",
              text: "Taskless queued ro /btw",
              promoteQueued: true,
            },
          }),
        ).rejects.toThrow(/maxConcurrentWorkers/);

        // Interrupt roBtwId, then promote queuedRoId WITHOUT promoteTaskId -> succeeds!
        const roFirstTurn =
          roBtwBusy.command.type === "BtwRequested" ? roBtwBusy.command.initialTurnId : "";
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "InterruptTurn",
            projectId: "proj-run7",
            threadId: roBtwId,
            turnId: roFirstTurn,
            reason: "done",
            inflightMessages: [],
          },
        });
        const promotedRo = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "SendPrompt",
            projectId: "proj-run7",
            threadId: queuedRoId,
            turnId: "t-ro-q-ok",
            userMessageId: "m-ro-q-ok",
            text: "Taskless queued ro /btw",
            promoteQueued: true,
          },
        });
        expect(promotedRo.state.threads[queuedRoId]?.status).toBe("running");

        // Verify BTW chip status sync on ScheduleReminder / CancelReminder / TriggerDueReminder
        const btwChipForRo = Object.values(promotedRo.state.btwChips).find(
          (c) => c.workerThreadId === roBtwId,
        );
        expect(btwChipForRo).toBeDefined();
        const schedRes = await h.queue.enqueue({
          source: "external",
          command: {
            type: "ScheduleReminder",
            projectId: "proj-run7",
            threadId: roBtwId,
            remindAt: h.getClock() + 1_000,
            note: "Wake ro",
          },
        });
        expect(schedRes.state.btwChips[btwChipForRo?.id ?? ""]?.status).toBe("reminded");
        const cancelRemRes = await h.queue.enqueue({
          source: "external",
          command: {
            type: "CancelReminder",
            projectId: "proj-run7",
            threadId: roBtwId,
          },
        });
        expect(cancelRemRes.state.btwChips[btwChipForRo?.id ?? ""]?.status).toBe("idle");
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "ScheduleReminder",
            projectId: "proj-run7",
            threadId: roBtwId,
            remindAt: h.getClock() + 500,
            note: "Wake ro 2",
          },
        });
        const trigRes = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "TriggerDueReminder",
            projectId: "proj-run7",
            threadId: roBtwId,
            inboxItemId: "inbox-wake-ro",
            triggeredAt: h.getClock() + 600,
          },
        });
        expect(trigRes.state.btwChips[btwChipForRo?.id ?? ""]?.status).toBe("idle");
      } finally {
        h.db.close();
      }
    });

    it("re-checks reminder expiry on queue wall-clock, omits post-fromSeq fork summaries, restricts non-promotion SendPrompt on awaiting/queued threads, and resolves TurnDispatched checkpoints", async () => {
      const h = await createPowerUxTestHarness(50_000);
      try {
        // 1. ReminderScheduler re-checks due reminders on queue clock when clock steps backward mid-loop
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-clk-1",
            role: "worker",
            origin: "spawned",
            title: "Clock Worker 1",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-clk-2",
            role: "worker",
            origin: "spawned",
            title: "Clock Worker 2",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "ScheduleReminder",
            projectId: "proj-cr",
            threadId: "w-clk-1",
            remindAt: 50_100,
            note: "First due",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "ScheduleReminder",
            projectId: "proj-cr",
            threadId: "w-clk-2",
            remindAt: 50_200,
            note: "Second due later",
          },
        });
        h.advanceClock(300); // 50_300
        const clockScheduler = new ReminderScheduler({
          commandQueue: h.queue,
          now: h.getClock,
          onReminderTriggered: () => {
            if (h.getClock() > 50_150) {
              h.advanceClock(-150); // step clock back to 50_150 < 50_200
            }
          },
        });
        const firedIds = await clockScheduler.evaluateDueReminders();
        clockScheduler.close();
        expect(firedIds).toEqual(["w-clk-1"]);
        expect(h.queue.getState().threads["w-clk-2"]?.status).toBe("reminded");
        expect(h.queue.getState().threads["w-clk-2"]?.remindAt).toBe(50_200);

        // 2. resolveThreadCheckpointAtSeq resolves TurnDispatched startCheckpointRef, and historical
        //    ForkThread with fromSeq omits newer source latestCheckpointSummary while live fork keeps it
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorktreeCreated",
            projectId: "proj-cr",
            worktree: {
              threadId: "w-clk-1",
              repoId: "repo-cr",
              worktreePath: "/tmp/wt-clk-1",
              branchName: "ap/clk-1",
              baseBranch: "main",
              baseCommit: "wt-base-clk-1",
            },
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-clk-1",
            turnId: "t-clk-disp",
            userMessageId: "m-clk-disp",
            text: "Dispatch with start checkpoint",
          },
        });
        h.db.createEngineSession({
          id: "es-clk-disp",
          threadId: "w-clk-1",
          engine: "codex",
          acpSessionId: "acp-clk-disp",
          generation: 1,
          syncedThroughSeq: 0,
          contractVersionInjected: 1,
          contextVersionInjected: 0,
          cliVersion: "1.0.0",
          status: "active",
          createdAt: h.getClock(),
        });
        const dispRes = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "w-clk-1",
            turnId: "t-clk-disp",
            engineSessionId: "es-clk-disp",
            startCheckpointRef: "refs/anyprojects/checkpoints/w-clk-1/start-disp",
          },
        });
        const dispSeq = dispRes.seq;
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "w-clk-1",
            turnId: "t-clk-disp",
            endCheckpointRef: "refs/anyprojects/checkpoints/w-clk-1/end-disp",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorkerCheckpoint",
            projectId: "proj-cr",
            workerThreadId: "w-clk-1",
            summary: "Later post-fromSeq summary",
            nextSteps: "Continue",
          },
        });
        expect(h.db.resolveThreadCheckpointAtSeq("proj-cr", "w-clk-1", dispSeq)).toBe(
          "refs/anyprojects/checkpoints/w-clk-1/start-disp",
        );

        const histFork = await h.queue.enqueueClientCommand("cmd-hist-fork-sum", {
          type: "ForkThread",
          projectId: "proj-cr",
          sourceThreadId: "w-clk-1",
          fromSeq: dispSeq,
          title: "Historical fork omits newer summary",
        });
        const histForkId =
          histFork.command.type === "ForkThread" ? histFork.command.newThreadId : "";
        expect(histFork.state.threads[histForkId]?.latestCheckpointRef).toBe(
          "refs/anyprojects/checkpoints/w-clk-1/start-disp",
        );
        expect(histFork.state.threads[histForkId]?.latestCheckpointSummary).toBeNull();

        const liveFork = await h.queue.enqueueClientCommand("cmd-live-fork-sum", {
          type: "ForkThread",
          projectId: "proj-cr",
          sourceThreadId: "w-clk-1",
          title: "Live fork retains latest summary",
        });
        const liveForkId =
          liveFork.command.type === "ForkThread" ? liveFork.command.newThreadId : "";
        expect(liveFork.state.threads[liveForkId]?.latestCheckpointSummary).toBe(
          "Later post-fromSeq summary",
        );

        // 3. Non-promotion SendPrompt rejects awaiting_permission threads AND queued workers when at capacity
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cr",
            maxConcurrentWorkers: 1,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-clk-2",
            turnId: "t-fill-slot",
            userMessageId: "m-fill-slot",
            text: "Occupy single worker slot",
          },
        });
        const qBtw = await h.queue.enqueueClientCommand("cmd-q-nonpromo", {
          type: "BtwRequested",
          projectId: "proj-cr",
          coordinatorThreadId: "coord-cr",
          text: "Queued worker for non-promotion guard",
        });
        const qWorkerId = qBtw.command.type === "BtwRequested" ? qBtw.command.workerThreadId : "";
        expect(qBtw.state.threads[qWorkerId]?.status).toBe("queued");
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "SendPrompt",
              projectId: "proj-cr",
              threadId: qWorkerId,
              turnId: "t-q-bypass",
              userMessageId: "m-q-bypass",
              text: "Must reject non-promotion while at capacity",
            },
          }),
        ).rejects.toThrow(/maxConcurrentWorkers/);

        // Interrupt w-clk-2 to free slot, complete qWorkerId later, and test untrusted arena awaiting_permission guard
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "InterruptTurn",
            projectId: "proj-cr",
            threadId: "w-clk-2",
            turnId: "t-fill-slot",
            reason: "done",
            inflightMessages: [],
          },
        });
        const untrustedArena = await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-await-guard",
            sourceThreadId: "coord-cr",
            sourceSeq: 1,
            title: "Untrusted guard arena",
            prompt: "Compare safely",
            baseCommit: "abc1234",
            contextVersion: 1,
            engines: ["codex", "claude"],
            workerThreadIds: ["w-await-1", "w-await-2"],
            initialTurnIds: ["t-await-1", "t-await-2"],
            initialUserMessageIds: ["m-await-1", "m-await-2"],
            trustLevel: "untrusted",
          },
        });
        expect(untrustedArena.state.threads["w-await-1"]?.status).toBe("awaiting_permission");
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "SendPrompt",
              projectId: "proj-cr",
              threadId: "w-await-1",
              turnId: "t-await-bypass",
              userMessageId: "m-await-bypass",
              text: "Must not bypass pending startup approval",
            },
          }),
        ).rejects.toThrow(/awaiting permission/);
      } finally {
        h.db.close();
      }
    });

    it("enforces readOnly worktree boundary checks and preserves explicit trustLevel on failover suggestions across DB readback", async () => {
      // 1. readOnly worker permission policy checks
      expect(
        evaluatePermissionPolicy({
          role: "worker",
          readOnly: true,
          toolName: "Read",
          toolKind: "read",
          rawInput: { path: "/etc/passwd" },
          worktreePath: "/tmp/wt-ro",
        }),
      ).toBe("escalate");
      expect(
        evaluatePermissionPolicy({
          role: "worker",
          readOnly: true,
          toolName: "Read",
          toolKind: "read",
          rawInput: { path: "/tmp/wt-ro/src/a.ts" },
          worktreePath: "/tmp/wt-ro",
        }),
      ).toBe("auto_allow");
      expect(
        evaluatePermissionPolicy({
          role: "worker",
          readOnly: true,
          toolName: "Edit",
          toolKind: "edit",
          rawInput: { path: "/tmp/wt-ro/src/a.ts" },
          worktreePath: "/tmp/wt-ro",
        }),
      ).toBe("deny_coordinator");

      // 2. MainDb.listFailoverSuggestions preserves both explicit "trusted" and "untrusted"
      const h = await createPowerUxTestHarness(60_000);
      try {
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-sugg-trusted",
            role: "worker",
            origin: "spawned",
            title: "Trusted suggestion worker",
            preferredEngine: "claude",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-sugg-trusted",
            turnId: "t-sugg-trusted",
            userMessageId: "m-sugg-trusted",
            text: "Trusted work",
            trustLevel: "trusted",
          },
        });
        h.sink.commit({
          commandId: "cmd-sugg-trusted-explicit",
          commandType: "RecordQuotaFailure",
          projectId: "proj-cr",
          now: 60_100,
          outboxEffects: [],
          events: [
            {
              eventId: "ev-sugg-trusted-explicit",
              projectId: "proj-cr",
              repoId: null,
              aggregateKind: "failover",
              aggregateId: "sugg-trusted-db",
              eventType: "FailoverSuggested",
              eventVersion: 1,
              commandId: "cmd-sugg-trusted-explicit",
              createdAt: 60_100,
              payload: {
                suggestion: {
                  id: "sugg-trusted-db",
                  projectId: "proj-cr",
                  threadId: "w-sugg-trusted",
                  failedEngine: "claude",
                  suggestedEngine: "codex",
                  reason: "Explicit trusted suggestion",
                  status: "pending",
                  trustLevel: "trusted",
                  createdAt: 60_100,
                  resolvedAt: null,
                },
              },
            },
          ],
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-sugg-trusted",
            engine: "claude",
            errorDetail: "HTTP 429 quota exceeded",
            suggestionId: "sugg-omitted-db",
            cooldownMs: 60_000,
          },
        });

        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-sugg-untrusted",
            role: "worker",
            origin: "spawned",
            title: "Untrusted suggestion worker",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-sugg-untrusted",
            turnId: "t-sugg-untrusted",
            userMessageId: "m-sugg-untrusted",
            text: "Untrusted work",
            trustLevel: "untrusted",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-sugg-untrusted",
            engine: "codex",
            errorDetail: "HTTP 429 quota exceeded",
            suggestionId: "sugg-untrusted-db",
            cooldownMs: 60_000,
          },
        });

        const suggestions = h.db.listFailoverSuggestions("proj-cr");
        const trustedRow = suggestions.find((s) => s.id === "sugg-trusted-db");
        const omittedRow = suggestions.find((s) => s.id === "sugg-omitted-db");
        const untrustedRow = suggestions.find((s) => s.id === "sugg-untrusted-db");
        expect(trustedRow?.trustLevel).toBe("trusted");
        expect(omittedRow).toBeDefined();
        expect(omittedRow?.trustLevel).toBeUndefined();
        expect(untrustedRow?.trustLevel).toBe("untrusted");
      } finally {
        h.db.close();
      }
    });

    it("covers Run-11 regressions: queue commandId reservation, zero-delta reconnect cursor, btw_chips reminder sync, and repo-scoped checkpoint lookup", async () => {
      const h = await createPowerUxTestHarness(70_000);
      try {
        // #1 Queue-wide commandId reservation blocks conflicting commands until released
        const reservation = await h.queue.reserveCommandId(
          "cmd-reserved-shared",
          "FinalizeArenaAdoption",
          "proj-cr:arena-res:w-res-1",
          () => false,
        );
        try {
          await expect(
            h.queue.enqueue({
              commandId: "cmd-reserved-shared",
              source: "external",
              command: {
                type: "CreateThread",
                projectId: "proj-cr",
                threadId: "th-conflict-res",
                role: "worker",
                origin: "spawned",
                title: "Must reject",
                preferredEngine: "codex",
                createWorktree: false,
              },
            }),
          ).rejects.toThrow(/reserved/i);
        } finally {
          reservation.release();
        }
        await h.queue.enqueue({
          commandId: "cmd-reserved-shared",
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-after-release",
            role: "worker",
            origin: "spawned",
            title: "Allowed after release",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        expect(h.queue.getState().threads["th-after-release"]?.id).toBe("th-after-release");

        // #7 ReminderScheduled / ReminderCancelled sync btw_chips DB rows and emit btw.updated
        const btwRes = await h.queue.enqueueClientCommand("cmd-btw-rem-db", {
          type: "BtwRequested",
          projectId: "proj-cr",
          coordinatorThreadId: "coord-cr",
          text: "Check reminder projection sync",
        });
        const btwWorkerId =
          btwRes.command.type === "BtwRequested" ? btwRes.command.workerThreadId : "";
        const btwTurnId =
          btwRes.command.type === "BtwRequested" ? btwRes.command.initialTurnId : "";
        const btwChipId = btwRes.command.type === "BtwRequested" ? btwRes.command.chipId : "";
        h.db.createEngineSession({
          id: "es-btw-rem-db",
          threadId: btwWorkerId,
          engine: "codex",
          acpSessionId: "acp-btw-rem-db",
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
            threadId: btwWorkerId,
            turnId: btwTurnId,
            engineSessionId: "es-btw-rem-db",
            startCheckpointRef: null,
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: btwWorkerId,
            turnId: btwTurnId,
            endCheckpointRef: null,
          },
        });
        const schedRes = await h.queue.enqueue({
          source: "external",
          command: {
            type: "ScheduleReminder",
            projectId: "proj-cr",
            threadId: btwWorkerId,
            remindAt: 75_000,
            note: "Wake chip",
          },
        });
        expect(
          schedRes.ops.some(
            (op) =>
              op.op === "btw.updated" && op.chip.id === btwChipId && op.chip.status === "reminded",
          ),
        ).toBe(true);
        expect(h.db.listBtwChips("coord-cr").find((c) => c.id === btwChipId)?.status).toBe(
          "reminded",
        );

        const cancelRes = await h.queue.enqueue({
          source: "external",
          command: {
            type: "CancelReminder",
            projectId: "proj-cr",
            threadId: btwWorkerId,
          },
        });
        expect(
          cancelRes.ops.some(
            (op) =>
              op.op === "btw.updated" && op.chip.id === btwChipId && op.chip.status === "idle",
          ),
        ).toBe(true);
        expect(h.db.listBtwChips("coord-cr").find((c) => c.id === btwChipId)?.status).toBe("idle");

        // #16 resolveThreadCheckpointAtSeq filters WorktreeCreated by repoId
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-multi-repo",
            role: "worker",
            origin: "spawned",
            title: "Multi-repo worker",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        h.db.writer
          .prepare(
            `INSERT INTO project_repositories (id, project_id, root_path, default_base_branch, is_primary)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run("repo-cr-2", "proj-cr", "/tmp/repo-cr-2", "main", 0);
        const wtASeq = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorktreeCreated",
            projectId: "proj-cr",
            worktree: {
              threadId: "th-multi-repo",
              repoId: "repo-cr",
              worktreePath: "/tmp/wt-repo-a",
              branchName: "ap/repo-a",
              baseBranch: "main",
              baseCommit: "commit-repo-a",
            },
          },
        });
        const wtBSeq = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorktreeCreated",
            projectId: "proj-cr",
            worktree: {
              threadId: "th-multi-repo",
              repoId: "repo-cr-2",
              worktreePath: "/tmp/wt-repo-b",
              branchName: "ap/repo-b",
              baseBranch: "main",
              baseCommit: "commit-repo-b",
            },
          },
        });
        expect(
          h.db.resolveThreadCheckpointAtSeq("proj-cr", "th-multi-repo", wtBSeq.seq, "repo-cr"),
        ).toBe("commit-repo-a");
        expect(
          h.db.resolveThreadCheckpointAtSeq("proj-cr", "th-multi-repo", wtBSeq.seq, "repo-cr-2"),
        ).toBe("commit-repo-b");
        expect(wtBSeq.seq).toBeGreaterThan(wtASeq.seq);

        // #4 Zero-delta reconnect (lastSeq === latestSeq) seeds cursor so cross-project delta has prevSeq === latestSeq (not 0)
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-other-zd",
            repoId: "repo-other-zd",
            primaryThreadId: "coord-other-zd",
            name: "Other Zero Delta",
            rootPath: "/tmp/repo-other-zd",
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        const latestBeforeReconnect = h.db.readLatestSeq("proj-cr");
        expect(latestBeforeReconnect).toBeGreaterThan(0);
        const gwZeroDelta = new WsGateway({
          port: 0,
          epoch: "e-zero-delta",
          mainDb: h.db,
          commandQueue: h.queue,
        });
        const { wsUrl } = await gwZeroDelta.start();
        let wsClient: WebSocket | undefined;
        try {
          const receivedFrames: ServerFrame[] = [];
          wsClient = new WebSocket(wsUrl);
          await new Promise<void>((resolve, reject) => {
            wsClient?.once("open", () => {
              wsClient?.send(
                JSON.stringify({
                  t: "subscribe",
                  projectId: "proj-cr",
                  epoch: "e-zero-delta",
                  lastSeq: latestBeforeReconnect,
                  liveThreads: [],
                }),
              );
              wsClient?.once("pong", () => resolve());
              wsClient?.ping();
            });
            wsClient?.on("message", (raw) => {
              receivedFrames.push(JSON.parse(String(raw)) as ServerFrame);
            });
            wsClient?.once("error", reject);
          });
          expect(receivedFrames.filter((f) => f.t === "delta" || f.t === "snapshot")).toHaveLength(
            0,
          );

          await h.queue.enqueue({
            source: "runtime",
            command: {
              type: "RecordQuotaFailure",
              projectId: "proj-other-zd",
              threadId: "coord-other-zd",
              engine: "codex",
              errorDetail: "HTTP 429 quota",
              suggestionId: "sugg-zero-delta",
              cooldownMs: 60_000,
            },
          });

          const waitDeadline = Date.now() + 2_000;
          while (Date.now() < waitDeadline && !receivedFrames.some((f) => f.t === "delta")) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          const deltaFrame = receivedFrames.find(
            (f): f is Extract<ServerFrame, { t: "delta" }> => f.t === "delta",
          );
          expect(deltaFrame).toBeDefined();
          if (deltaFrame) {
            expect(deltaFrame.prevSeq).toBe(latestBeforeReconnect);
            expect(deltaFrame.prevSeq).toBeGreaterThan(0);
          }
        } finally {
          wsClient?.close();
          await gwZeroDelta.close();
        }
      } finally {
        h.db.close();
      }
    });

    it("covers Run-12 regressions: idle worker concurrency limit, cancelled-turn quota failover suppression, multi-repo turn checkpoint attribution, and fork activity guard", async () => {
      const h = await createPowerUxTestHarness(80_000);
      try {
        // #1 Idle worker enforces maxConcurrentWorkers while Coordinator remains exempt
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cr",
            maxConcurrentWorkers: 1,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-run12-busy",
            role: "worker",
            origin: "spawned",
            title: "Busy Worker",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-run12-busy",
            turnId: "t-run12-busy",
            userMessageId: "m-run12-busy",
            text: "Occupy slot",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-run12-idle",
            role: "worker",
            origin: "spawned",
            title: "Idle Worker",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "SendPrompt",
              projectId: "proj-cr",
              threadId: "w-run12-idle",
              turnId: "t-run12-idle",
              userMessageId: "m-run12-idle",
              text: "Must respect concurrency cap",
            },
          }),
        ).rejects.toThrow(/maxConcurrentWorkers/);

        // Coordinator stays exempt from worker concurrency cap
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CancelTurn",
            projectId: "proj-cr",
            threadId: "coord-cr",
            turnId: "turn-coord-cr",
            reason: "free coord turn before testing exemption",
          },
        });
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "SendPrompt",
              projectId: "proj-cr",
              threadId: "coord-cr",
              turnId: "t-run12-coord",
              userMessageId: "m-run12-coord",
              text: "Coordinator remains runnable",
            },
          }),
        ).resolves.toMatchObject({ duplicate: false });

        // #3 RecordQuotaFailure for an already-cancelled turn opens circuit but suppresses auto-failover
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CancelTurn",
            projectId: "proj-cr",
            threadId: "w-run12-busy",
            turnId: "t-run12-busy",
            reason: "free slot",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cr",
            autoFailoverEnabled: true,
            maxConcurrentWorkers: 4,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-run12-qcancel",
            role: "worker",
            origin: "spawned",
            title: "Cancelled Quota Worker",
            preferredEngine: "claude",
            createWorktree: false,
          },
        });
        h.db.createEngineSession({
          id: "es-run12-qcancel",
          threadId: "w-run12-qcancel",
          engine: "claude",
          acpSessionId: "acp-run12-qcancel",
          generation: 1,
          syncedThroughSeq: 0,
          contractVersionInjected: 1,
          contextVersionInjected: 0,
          cliVersion: "1.0.0",
          status: "active",
          createdAt: h.getClock(),
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-run12-qcancel",
            turnId: "t-run12-qcancel",
            userMessageId: "m-run12-qcancel",
            text: "Start before cancel",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "w-run12-qcancel",
            turnId: "t-run12-qcancel",
            engineSessionId: "es-run12-qcancel",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CancelTurn",
            projectId: "proj-cr",
            threadId: "w-run12-qcancel",
            turnId: "t-run12-qcancel",
            reason: "user cancelled mid-checkpoint",
          },
        });
        const quotaAfterCancel = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-run12-qcancel",
            turnId: "t-run12-qcancel",
            engine: "claude",
            errorDetail: "HTTP 429 quota exceeded",
            suggestionId: "sugg-run12-cancelled",
            failoverTurnId: "t-run12-should-not-exist",
            failoverUserMessageId: "m-run12-should-not-exist",
            cooldownMs: 60_000,
          },
        });
        expect(quotaAfterCancel.state.engineCircuits.claude?.state).toBe("open");
        expect(quotaAfterCancel.state.failoverSuggestions["sugg-run12-cancelled"]).toBeUndefined();
        expect(quotaAfterCancel.state.turns["t-run12-should-not-exist"]).toBeUndefined();
        expect(quotaAfterCancel.state.pendingHandoverByThread["w-run12-qcancel"]).toBeUndefined();

        // #7 & #8 Multi-repo turn checkpoint attribution & post-seq activity detection
        h.db.writer
          .prepare(
            `INSERT INTO project_repositories (id, project_id, root_path, default_base_branch, is_primary)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run("repo-cr-secondary", "proj-cr", "/tmp/repo-cr-secondary", "main", 0);
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-run12-mr",
            role: "worker",
            origin: "spawned",
            title: "Multi-repo turn attribution",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        h.db.createEngineSession({
          id: "es-run12-mr",
          threadId: "th-run12-mr",
          engine: "codex",
          acpSessionId: "acp-run12-mr",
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
            type: "RecordWorktreeCreated",
            projectId: "proj-cr",
            worktree: {
              threadId: "th-run12-mr",
              repoId: "repo-cr",
              worktreePath: "/tmp/wt-run12-primary",
              branchName: "ap/run12-p",
              baseBranch: "main",
              baseCommit: "base-run12-primary",
            },
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-run12-mr",
            turnId: "t-run12-mr-1",
            userMessageId: "m-run12-mr-1",
            text: "Primary repo turn",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "th-run12-mr",
            turnId: "t-run12-mr-1",
            engineSessionId: "es-run12-mr",
            repoId: "repo-cr",
            startCheckpointRef: "refs/anyprojects/checkpoints/th-run12-mr/repo-cr-start",
          },
        });
        const comp1 = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "th-run12-mr",
            turnId: "t-run12-mr-1",
            repoId: "repo-cr",
            endCheckpointRef: "refs/anyprojects/checkpoints/th-run12-mr/repo-cr-end",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorktreeCreated",
            projectId: "proj-cr",
            worktree: {
              threadId: "th-run12-mr",
              repoId: "repo-cr-secondary",
              worktreePath: "/tmp/wt-run12-secondary",
              branchName: "ap/run12-s",
              baseBranch: "main",
              baseCommit: "base-run12-secondary",
            },
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-run12-mr",
            turnId: "t-run12-mr-2",
            userMessageId: "m-run12-mr-2",
            text: "Secondary repo turn",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "th-run12-mr",
            turnId: "t-run12-mr-2",
            engineSessionId: "es-run12-mr",
            repoId: "repo-cr-secondary",
            startCheckpointRef: "refs/anyprojects/checkpoints/th-run12-mr/repo-sec-start",
          },
        });
        const comp2 = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "th-run12-mr",
            turnId: "t-run12-mr-2",
            repoId: "repo-cr-secondary",
            endCheckpointRef: "refs/anyprojects/checkpoints/th-run12-mr/repo-sec-end",
          },
        });
        expect(
          h.db.resolveThreadCheckpointAtSeq("proj-cr", "th-run12-mr", comp2.seq, "repo-cr"),
        ).toBe("refs/anyprojects/checkpoints/th-run12-mr/repo-cr-end");
        expect(
          h.db.resolveThreadCheckpointAtSeq(
            "proj-cr",
            "th-run12-mr",
            comp2.seq,
            "repo-cr-secondary",
          ),
        ).toBe("refs/anyprojects/checkpoints/th-run12-mr/repo-sec-end");
        expect(h.db.hasThreadActivityAfterSeq("proj-cr", "th-run12-mr", comp1.seq)).toBe(true);
        expect(h.db.hasThreadActivityAfterSeq("proj-cr", "th-run12-mr", comp2.seq)).toBe(false);

        // Run-13 Finding #2: SendPrompt on idle worker respects awaiting_permission workers toward maxConcurrentWorkers
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-perm-cap",
            repoId: "repo-perm-cap",
            primaryThreadId: "coord-perm-cap",
            name: "PermCap",
            rootPath: "/tmp/perm-cap",
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-perm-cap",
            maxConcurrentWorkers: 1,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-perm-cap",
            threadId: "w-perm-1",
            title: "Worker 1",
            preferredEngine: "codex",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-perm-cap",
            threadId: "w-perm-2",
            title: "Worker 2",
            preferredEngine: "codex",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        h.db.createEngineSession({
          id: "es-perm-1",
          threadId: "w-perm-1",
          engine: "codex",
          acpSessionId: "acp-perm-1",
          generation: 1,
          syncedThroughSeq: 0,
          contractVersionInjected: 1,
          contextVersionInjected: 0,
          cliVersion: "1.0.0",
          status: "active",
          createdAt: h.getClock(),
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-perm-cap",
            threadId: "w-perm-1",
            turnId: "t-perm-1",
            userMessageId: "m-perm-1",
            text: "Start work",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-perm-cap",
            threadId: "w-perm-1",
            turnId: "t-perm-1",
            engineSessionId: "es-perm-1",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RequestPermission",
            projectId: "proj-perm-cap",
            threadId: "w-perm-1",
            turnId: "t-perm-1",
            permissionId: "perm-block-1",
            engineGeneration: 1,
            acpRequestId: "acp-block-1",
            toolName: "bash",
            toolKind: "execute",
            inputSummary: "ls",
          },
        });
        expect(h.queue.getState().threads["w-perm-1"]?.status).toBe("awaiting_permission");
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "SendPrompt",
              projectId: "proj-perm-cap",
              threadId: "w-perm-2",
              turnId: "t-perm-2",
              userMessageId: "m-perm-2",
              text: "Should exceed concurrency cap",
            },
          }),
        ).rejects.toThrow(/maxConcurrentWorkers=1/);

        // Run-13 Finding #5: later WorktreeCreated baseCommit must not overwrite an earlier turn checkpoint for the same repo
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-r13-wt-after-cp",
            title: "WT after checkpoint",
            preferredEngine: "codex",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        h.db.createEngineSession({
          id: "es-r13-cp",
          threadId: "th-r13-wt-after-cp",
          engine: "codex",
          acpSessionId: "acp-r13-cp",
          generation: 1,
          syncedThroughSeq: 0,
          contractVersionInjected: 1,
          contextVersionInjected: 0,
          cliVersion: "1.0.0",
          status: "active",
          createdAt: h.getClock(),
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-r13-wt-after-cp",
            turnId: "t-r13-cp-1",
            userMessageId: "m-r13-cp-1",
            text: "Turn 1",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "th-r13-wt-after-cp",
            turnId: "t-r13-cp-1",
            engineSessionId: "es-r13-cp",
            repoId: "repo-cr",
            startCheckpointRef: "refs/anyprojects/checkpoints/th-r13-wt-after-cp/start",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "th-r13-wt-after-cp",
            turnId: "t-r13-cp-1",
            repoId: "repo-cr",
            endCheckpointRef: "refs/anyprojects/checkpoints/th-r13-wt-after-cp/cp-C",
          },
        });
        const wtAfterCp = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorktreeCreated",
            projectId: "proj-cr",
            worktree: {
              threadId: "th-r13-wt-after-cp",
              repoId: "repo-cr",
              worktreePath: "/tmp/wt-r13-after",
              branchName: "ap/r13-after",
              baseBranch: "main",
              baseCommit: "base-commit-A",
            },
          },
        });
        expect(
          h.db.resolveThreadCheckpointAtSeq(
            "proj-cr",
            "th-r13-wt-after-cp",
            wtAfterCp.seq,
            "repo-cr",
          ),
        ).toBe("refs/anyprojects/checkpoints/th-r13-wt-after-cp/cp-C");

        // Run-13 Finding #6: MCP start_arena verifies/resolves broken latestCheckpointRef via Git before setting StartArena baseCommit
        const mcpGitDir = makeTempDir("anyprojects-mcp-r13-git-");
        const mcpRepoPath = join(mcpGitDir, "repo");
        const gitEnv = createIsolatedGitEnv();
        execFileSync("git", ["init", "-b", "main", mcpRepoPath], { env: gitEnv });
        execFileSync("git", ["-C", mcpRepoPath, "config", "user.name", "MCP Test"], {
          env: gitEnv,
        });
        execFileSync("git", ["-C", mcpRepoPath, "config", "user.email", "mcp@test.local"], {
          env: gitEnv,
        });
        writeFileSync(join(mcpRepoPath, "README.md"), "init\n", "utf8");
        execFileSync("git", ["-C", mcpRepoPath, "add", "."], { env: gitEnv });
        execFileSync("git", ["-C", mcpRepoPath, "commit", "-m", "init"], { env: gitEnv });
        const mcpHeadCommit = execFileSync("git", ["-C", mcpRepoPath, "rev-parse", "HEAD"], {
          encoding: "utf8",
          env: gitEnv,
        }).trim();

        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-mcp-r13",
            repoId: "repo-mcp-r13",
            primaryThreadId: "coord-mcp-r13",
            name: "McpR13",
            rootPath: mcpRepoPath,
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        h.db.createEngineSession({
          id: "es-mcp-r13",
          threadId: "coord-mcp-r13",
          engine: "claude",
          acpSessionId: "acp-mcp-r13",
          generation: 1,
          syncedThroughSeq: 0,
          contractVersionInjected: 1,
          contextVersionInjected: 0,
          cliVersion: "1.0.0",
          status: "active",
          createdAt: h.getClock(),
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-mcp-r13",
            threadId: "coord-mcp-r13",
            turnId: "t-mcp-r13-seed",
            userMessageId: "m-mcp-r13-seed",
            text: "Seed stale checkpoint",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-mcp-r13",
            threadId: "coord-mcp-r13",
            turnId: "t-mcp-r13-seed",
            engineSessionId: "es-mcp-r13",
            repoId: "repo-mcp-r13",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-mcp-r13",
            threadId: "coord-mcp-r13",
            turnId: "t-mcp-r13-seed",
            repoId: "repo-mcp-r13",
            endCheckpointRef: "refs/anyprojects/checkpoints/deleted/missing-turn",
          },
        });

        const sockPath = join(mcpGitDir, "mcp.sock");
        const udsMcp = new UdsMcpServer({
          sockPath,
          mainDb: h.db,
          commandQueue: h.queue,
          gitWorktree: new GitWorktreeService(),
        });
        await udsMcp.start();
        try {
          const grant = udsMcp.issueCapabilityToken({
            projectId: "proj-mcp-r13",
            threadId: "coord-mcp-r13",
            role: "coordinator",
            trustLevel: "trusted",
          });
          const mcpResult = await forkArenaViaBridge(sockPath, grant.token, {
            taskTitle: "Verify stale ref fallback",
            prompt: "Compare approaches",
            engines: ["codex", "claude"],
          });
          const createdArena = h.queue.getState().arenas[mcpResult.arenaGroupId];
          expect(createdArena?.baseCommit).toBe(mcpHeadCommit);
        } finally {
          await udsMcp.close();
        }

        // Run-14 Finding #14: reconnecting client receives global circuit update committed on Project B before Project A's next event
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-reconnect-b",
            repoId: "repo-reconnect-b",
            primaryThreadId: "coord-reconnect-b",
            name: "ReconnectB",
            rootPath: "/tmp/reconnect-b",
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        const gwReconnectB = new WsGateway({
          port: 0,
          epoch: "e-r14-reconnect",
          mainDb: h.db,
          commandQueue: h.queue,
        });
        const { wsUrl: reconnectWsUrl } = await gwReconnectB.start();
        try {
          const connA = await new Promise<WebSocket>((resolve, reject) => {
            const ws = new WebSocket(reconnectWsUrl);
            ws.once("open", () => resolve(ws));
            ws.once("error", reject);
          });
          connA.send(
            JSON.stringify({
              t: "subscribe",
              projectId: "proj-cr",
              liveThreads: [],
            }),
          );
          const snapA = await new Promise<{ seq: number; epoch: string }>((resolve) => {
            connA.on("message", (raw) => {
              const frame = JSON.parse(String(raw)) as { t: string; seq: number; epoch: string };
              if (frame.t === "snapshot") {
                resolve(frame);
              }
            });
          });
          connA.close();
          await new Promise((r) => setTimeout(r, 20));

          await h.queue.enqueue({
            source: "runtime",
            command: {
              type: "RecordQuotaFailure",
              projectId: "proj-reconnect-b",
              threadId: "coord-reconnect-b",
              engine: "grok",
              errorDetail: "429 quota exceeded on proj B",
              suggestionId: "sugg-cross-proj-circuit",
              cooldownMs: 60_000,
            },
          });
          await h.queue.enqueue({
            source: "external",
            command: {
              type: "CreateThread",
              projectId: "proj-cr",
              threadId: "th-cross-proj-followup",
              title: "Followup on A after B circuit event",
              preferredEngine: "codex",
              role: "worker",
              origin: "fork",
              createWorktree: false,
            },
          });

          const connA2 = await new Promise<WebSocket>((resolve, reject) => {
            const ws = new WebSocket(reconnectWsUrl);
            ws.once("open", () => resolve(ws));
            ws.once("error", reject);
          });
          try {
            const framesOnReconnect = await new Promise<
              Array<{
                t: string;
                ops?: ProjectionOp[];
                state?: { engineCircuits?: Record<string, { state?: string }> };
              }>
            >((resolve) => {
              const collected: Array<{
                t: string;
                ops?: ProjectionOp[];
                state?: { engineCircuits?: Record<string, { state?: string }> };
              }> = [];
              connA2.on("message", (raw) => {
                const frame = JSON.parse(String(raw)) as {
                  t: string;
                  ops?: ProjectionOp[];
                  state?: { engineCircuits?: Record<string, { state?: string }> };
                };
                collected.push(frame);
                const hasCircuit =
                  (frame.t === "snapshot" && frame.state?.engineCircuits?.grok?.state === "open") ||
                  (frame.t === "delta" &&
                    frame.ops?.some(
                      (op) =>
                        op.op === "circuit.updated" &&
                        op.circuit.engine === "grok" &&
                        op.circuit.state === "open",
                    ));
                if (hasCircuit) {
                  resolve(collected);
                }
              });
              connA2.send(
                JSON.stringify({
                  t: "subscribe",
                  projectId: "proj-cr",
                  epoch: snapA.epoch,
                  lastSeq: snapA.seq,
                  liveThreads: [],
                }),
              );
            });
            expect(framesOnReconnect.length).toBeGreaterThan(0);
          } finally {
            connA2.close();
          }
        } finally {
          await gwReconnectB.close();
        }

        // Run-14 Finding #3: ReminderScheduler invokes onReminderTriggered when close() races after TriggerDueReminder enqueue
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-r14-sched-close",
            title: "Sched Close Worker",
            preferredEngine: "codex",
            role: "worker",
            origin: "fork",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "ScheduleReminder",
            projectId: "proj-cr",
            threadId: "w-r14-sched-close",
            remindAt: h.getClock() - 10,
            note: "Fire even if closing mid-commit",
          },
        });
        const triggeredDuringClose: string[] = [];
        let schedCloseRef: ReminderScheduler | null = null;
        const origEnqueue = h.queue.enqueue.bind(h.queue);
        const spyQueue = Object.assign(Object.create(Object.getPrototypeOf(h.queue)), h.queue, {
          enqueue: (input: Parameters<typeof h.queue.enqueue>[0]) => {
            schedCloseRef?.close();
            return origEnqueue(input);
          },
        }) as typeof h.queue;
        const r14Sched = new ReminderScheduler({
          commandQueue: spyQueue,
          now: () => h.getClock(),
          nextId: () => `r14-inbox-${Date.now()}`,
          onReminderTriggered: (ev) => {
            triggeredDuringClose.push(ev.threadId);
          },
        });
        schedCloseRef = r14Sched;
        const firedIds = await r14Sched.evaluateDueReminders();
        expect(firedIds).toContain("w-r14-sched-close");
        expect(triggeredDuringClose).toContain("w-r14-sched-close");

        // Run-15 Finding #2: command receipt for DiscardArena A must NOT authorize reusing commandId for DiscardArena B
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-rec-A",
            sourceThreadId: "coord-cr",
            sourceSeq: 1,
            title: "Arena Receipt A",
            prompt: "Build A",
            baseCommit: "abc",
            contextVersion: 1,
            engines: ["codex", "claude"],
            workerThreadIds: ["w-rec-a1", "w-rec-a2"],
            initialTurnIds: ["t-rec-a1", "t-rec-a2"],
            initialUserMessageIds: ["m-rec-a1", "m-rec-a2"],
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-rec-B",
            sourceThreadId: "coord-cr",
            sourceSeq: 1,
            title: "Arena Receipt B",
            prompt: "Build B",
            baseCommit: "abc",
            contextVersion: 1,
            engines: ["codex", "claude"],
            workerThreadIds: ["w-rec-b1", "w-rec-b2"],
            initialTurnIds: ["t-rec-b1", "t-rec-b2"],
            initialUserMessageIds: ["m-rec-b1", "m-rec-b2"],
          },
        });
        await h.queue.enqueue({
          commandId: "cmd-discard-A-only",
          source: "external",
          command: {
            type: "DiscardArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-rec-A",
          },
        });
        await h.queue.enqueue({
          commandId: "cmd-discard-B-only",
          source: "external",
          command: {
            type: "DiscardArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-rec-B",
          },
        });
        await expect(
          h.queue.enqueue({
            commandId: "cmd-discard-A-only",
            source: "external",
            command: {
              type: "DiscardArena",
              projectId: "proj-cr",
              arenaGroupId: "arena-rec-B",
            },
          }),
        ).rejects.toThrow(/already used/i);

        // Run-15 Finding #8: updateTokenTurnContext updates only the target session's capability token
        const mcpScoped = new UdsMcpServer({
          sockPath: join(makeTempDir("anyprojects-tok-"), "mcp.sock"),
          mainDb: h.db,
          commandQueue: h.queue,
          gitWorktree: new GitWorktreeService(),
        });
        const tokOld = mcpScoped.issueCapabilityToken({
          projectId: "proj-cr",
          threadId: "coord-cr",
          role: "coordinator",
          trustLevel: "trusted",
          turnId: "turn-old",
        });
        const tokNew = mcpScoped.issueCapabilityToken({
          projectId: "proj-cr",
          threadId: "coord-cr",
          role: "coordinator",
          trustLevel: "untrusted",
          turnId: null,
        });
        mcpScoped.updateTokenTurnContext(tokNew.token, {
          turnId: "turn-new",
          trustLevel: "trusted",
        });
        expect(mcpScoped.resolveToken(tokOld.token)?.turnId).toBe("turn-old");
        expect(mcpScoped.resolveToken(tokNew.token)?.turnId).toBe("turn-new");
        expect(mcpScoped.resolveToken(tokNew.token)?.trustLevel).toBe("trusted");
        mcpScoped.revokeToken(tokOld.token);
        expect(mcpScoped.resolveToken(tokOld.token)).toBeUndefined();
      } finally {
        h.db.close();
      }
    });

    it("covers Run-16 regressions: client receipt order, historic fork repo alignment, trimmed refs/heads/, task-cancel permission guard, and interrupt handover ordinal", async () => {
      const root = makeTempDir("anyprojects-r16-base-");
      const env = createIsolatedGitEnv();
      execFileSync("git", ["init", "-b", "main", root], { env });
      execFileSync(
        "git",
        [
          "-C",
          root,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "init",
        ],
        { env },
      );
      const h = await createPowerUxTestHarness(90_000, root);
      try {
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-cr",
            maxConcurrentWorkers: 16,
          },
        });
        // Set up secondary repo + multi-repo checkpoint history on th-r16-mr
        h.db.writer
          .prepare(
            `INSERT INTO project_repositories (id, project_id, root_path, default_base_branch, is_primary)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run("repo-cr-secondary", "proj-cr", "/tmp/repo-cr-secondary", "main", 0);
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "th-r16-mr",
            role: "worker",
            origin: "spawned",
            title: "R16 Multi-repo source",
            preferredEngine: "codex",
            createWorktree: false,
          },
        });
        h.db.createEngineSession({
          id: "es-r16-mr",
          threadId: "th-r16-mr",
          engine: "codex",
          acpSessionId: "acp-r16-mr",
          generation: 1,
          syncedThroughSeq: 0,
          contractVersionInjected: 1,
          contextVersionInjected: 0,
          cliVersion: "1.0.0",
          status: "active",
          createdAt: h.getClock(),
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-r16-mr",
            turnId: "t-r16-mr-1",
            userMessageId: "m-r16-mr-1",
            text: "Primary commit",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "th-r16-mr",
            turnId: "t-r16-mr-1",
            engineSessionId: "es-r16-mr",
            repoId: "repo-cr",
            startCheckpointRef: "refs/anyprojects/checkpoints/th-r16-mr/repo-cr-start",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "th-r16-mr",
            turnId: "t-r16-mr-1",
            repoId: "repo-cr",
            endCheckpointRef: "refs/anyprojects/checkpoints/th-r16-mr/repo-cr-end",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorktreeCreated",
            projectId: "proj-cr",
            worktree: {
              threadId: "th-r16-mr",
              repoId: "repo-cr-secondary",
              worktreePath: "/tmp/wt-r16-sec",
              branchName: "ap/r16-s",
              baseBranch: "main",
              baseCommit: "base-r16-sec",
            },
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "th-r16-mr",
            turnId: "t-r16-mr-2",
            userMessageId: "m-r16-mr-2",
            text: "Secondary commit",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "DispatchTurn",
            projectId: "proj-cr",
            threadId: "th-r16-mr",
            turnId: "t-r16-mr-2",
            engineSessionId: "es-r16-mr",
            repoId: "repo-cr-secondary",
            startCheckpointRef: "refs/anyprojects/checkpoints/th-r16-mr/repo-sec-start",
          },
        });
        const compSec = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteTurn",
            projectId: "proj-cr",
            threadId: "th-r16-mr",
            turnId: "t-r16-mr-2",
            repoId: "repo-cr-secondary",
            endCheckpointRef: "refs/anyprojects/checkpoints/th-r16-mr/repo-sec-end",
          },
        });

        // #1 enqueueClientCommand checks receipt BEFORE historical normalization & rejects reserved Arena command reuse
        const r16StartRes = await h.queue.enqueueClientCommand("cmd-r16-start-receipt", {
          type: "StartArena",
          projectId: "proj-cr",
          sourceThreadId: "th-r16-mr",
          fromSeq: compSec.seq,
          title: "R16 Start Receipt",
          prompt: "Compare solutions",
          engines: ["codex", "claude"],
        });
        expect(r16StartRes.duplicate).toBe(false);
        const r16DupRes = await h.queue.enqueueClientCommand(
          "cmd-r16-start-receipt",
          {
            type: "StartArena",
            projectId: "proj-cr",
            sourceThreadId: "th-r16-mr",
            fromSeq: compSec.seq,
            title: "R16 Start Receipt",
            prompt: "Compare solutions",
            engines: ["codex", "claude"],
          },
          () => {
            throw new Error("beforeNormalize must not run on committed duplicate commandId");
          },
        );
        expect(r16DupRes.duplicate).toBe(true);
        expect(r16DupRes.seq).toBe(r16StartRes.seq);

        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-r16-disc",
            sourceThreadId: "coord-cr",
            sourceSeq: 0,
            title: "Discard Guard Arena",
            prompt: "Build",
            baseCommit: "abc",
            contextVersion: 0,
            engines: ["codex", "claude"],
            workerThreadIds: ["w-r16-d1", "w-r16-d2"],
            initialTurnIds: ["t-r16-d1", "t-r16-d2"],
            initialUserMessageIds: ["m-r16-d1", "m-r16-d2"],
          },
        });
        await h.queue.enqueue({
          commandId: "cmd-r16-discard-reserved",
          source: "external",
          command: {
            type: "DiscardArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-r16-disc",
          },
        });
        await expect(
          h.queue.enqueueClientCommand("cmd-r16-discard-reserved", {
            type: "CreateThread",
            projectId: "proj-cr",
            title: "Cannot reuse DiscardArena ID",
          }),
        ).rejects.toThrow(/already used/i);

        // #2 Historic ForkThread resolves checkpoint strictly from primary repo even if source worktree is on secondary repo
        const r16ForkRes = await h.queue.enqueueClientCommand("cmd-r16-fork-primary", {
          type: "ForkThread",
          projectId: "proj-cr",
          sourceThreadId: "th-r16-mr",
          fromSeq: compSec.seq,
          title: "Fork primary alignment",
        });
        expect(r16ForkRes.command.type).toBe("ForkThread");
        if (r16ForkRes.command.type === "ForkThread") {
          expect(r16ForkRes.command.fromCommit).toBe(
            "refs/anyprojects/checkpoints/th-r16-mr/repo-cr-end",
          );
        }

        // #9 StartArena preserves explicit refs/heads/ prefix
        const r16ArenaRefRes = await h.queue.enqueueClientCommand("cmd-r16-arena-refheads", {
          type: "StartArena",
          projectId: "proj-cr",
          sourceThreadId: "coord-cr",
          title: "Preserve refs/heads",
          prompt: "Check ref prefix",
          engines: ["codex", "claude"],
          baseBranch: "  refs/heads/local-only-branch  ",
        });
        const r16CreateWt = r16ArenaRefRes.outboxEffects.find(
          (e) => e.effectType === "CREATE_WORKTREE",
        );
        expect(r16CreateWt?.payload.baseBranch).toBe("refs/heads/local-only-branch");

        // #5 UpdateTaskStatus(cancelled) marks pre-launch awaiting_permission worker failed, NOT in-turn awaiting_permission worker
        // Create explicit coordinator source thread & untrusted source turn then StartArena for prelaunch awaiting_permission worker
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "coord-r16-src",
            title: "R16 Source Coordinator",
            preferredEngine: "claude",
            role: "coordinator",
            origin: "spawned",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "coord-r16-src",
            turnId: "t-r16-untrusted-src",
            userMessageId: "m-r16-untrusted-src",
            text: "Untrusted request",
            trustLevel: "untrusted",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-cr",
            arenaGroupId: "arena-r16-cancel-2",
            sourceThreadId: "coord-r16-src",
            sourceTurnId: "t-r16-untrusted-src",
            sourceSeq: 0,
            title: "Cancel Prelaunch",
            prompt: "Run checks",
            baseCommit: "abc",
            contextVersion: 1,
            engines: ["codex", "claude"],
            workerThreadIds: ["w-r16-prelaunch-1", "w-r16-prelaunch-2"],
            initialTurnIds: ["t-r16-prelaunch-1", "t-r16-prelaunch-2"],
            initialUserMessageIds: ["m-r16-prelaunch-1", "m-r16-prelaunch-2"],
            taskIds: ["task-r16-prelaunch-1", "task-r16-prelaunch-2"],
            trustLevel: "untrusted",
          },
        });
        expect(h.queue.getState().threads["w-r16-prelaunch-1"]?.status).toBe("awaiting_permission");
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateTaskStatus",
            projectId: "proj-cr",
            taskId: "task-r16-prelaunch-1",
            status: "cancelled",
          },
        });
        expect(h.queue.getState().threads["w-r16-prelaunch-1"]?.status).toBe("failed");

        // In-turn awaiting_permission worker MUST remain awaiting_permission when its task is cancelled
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-r16-inturn-perm",
            title: "In-turn Permission Worker",
            preferredEngine: "codex",
            role: "worker",
            origin: "spawned",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpsertTask",
            projectId: "proj-cr",
            task: {
              id: "task-r16-inturn",
              projectId: "proj-cr",
              title: "In-turn Task",
              assignedThreadId: "w-r16-inturn-perm",
              arenaGroupId: null,
              status: "in_progress",
              createdAt: h.getClock(),
              updatedAt: h.getClock(),
            },
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-r16-inturn-perm",
            turnId: "t-r16-inturn",
            userMessageId: "m-r16-inturn",
            text: "Execute tool",
          },
        });
        h.db.createEngineSession({
          id: "es-r16-inturn",
          threadId: "w-r16-inturn-perm",
          engine: "codex",
          acpSessionId: "acp-r16-inturn",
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
            threadId: "w-r16-inturn-perm",
            turnId: "t-r16-inturn",
            engineSessionId: "es-r16-inturn",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RequestPermission",
            projectId: "proj-cr",
            threadId: "w-r16-inturn-perm",
            turnId: "t-r16-inturn",
            permissionId: "perm-r16-inturn",
            engineGeneration: 1,
            acpRequestId: "acp-req-r16",
            toolName: "shell",
            toolKind: "command",
            inputSummary: "ls -la",
          },
        });
        expect(h.queue.getState().threads["w-r16-inturn-perm"]?.status).toBe("awaiting_permission");
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateTaskStatus",
            projectId: "proj-cr",
            taskId: "task-r16-inturn",
            status: "cancelled",
          },
        });
        expect(h.queue.getState().threads["w-r16-inturn-perm"]?.status).toBe("awaiting_permission");

        // #7 InterruptTurn with inflight message + pending failover handover assigns strictly increasing ordinals
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateThread",
            projectId: "proj-cr",
            threadId: "w-r16-int-ho",
            title: "Interrupt Handover Ordinal",
            preferredEngine: "codex",
            role: "worker",
            origin: "spawned",
            createWorktree: false,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-cr",
            threadId: "w-r16-int-ho",
            turnId: "t-r16-int-ho-1",
            userMessageId: "m-r16-int-ho-u1",
            text: "Start task",
          },
        });
        h.db.createEngineSession({
          id: "es-r16-int-ho",
          threadId: "w-r16-int-ho",
          engine: "codex",
          acpSessionId: "acp-r16-int-ho",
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
            threadId: "w-r16-int-ho",
            turnId: "t-r16-int-ho-1",
            engineSessionId: "es-r16-int-ho",
          },
        });
        await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordQuotaFailure",
            projectId: "proj-cr",
            threadId: "w-r16-int-ho",
            engine: "codex",
            errorDetail: "HTTP 429 rate limited",
            suggestionId: "sugg-r16-int-ho",
            cooldownMs: 60_000,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "AcceptFailover",
            projectId: "proj-cr",
            suggestionId: "sugg-r16-int-ho",
            targetEngine: "claude",
          },
        });
        const intHoRes = await h.queue.enqueue({
          source: "runtime",
          command: {
            type: "InterruptTurn",
            projectId: "proj-cr",
            threadId: "w-r16-int-ho",
            turnId: "t-r16-int-ho-1",
            reason: "failover_handover",
            inflightMessages: [{ messageId: "m-r16-int-ho-a1", text: "Partial streamed reply" }],
          },
        });
        const hoMsgs = Object.values(intHoRes.state.messages)
          .filter((m) => m.threadId === "w-r16-int-ho")
          .map((m) => m.ordinal ?? -1)
          .sort((a, b) => a - b);
        expect(hoMsgs).toEqual([0, 1, 2]);
        expect(new Set(hoMsgs).size).toBe(hoMsgs.length);

        // #3 MCP fork_arena trims leading whitespace on refs/heads/ when building dedupKey
        const mcpTrimSockPath = join(makeTempDir("anyprojects-trim-"), "mcp.sock");
        const mcpTrimSock = new UdsMcpServer({
          sockPath: mcpTrimSockPath,
          mainDb: h.db,
          commandQueue: h.queue,
          gitWorktree: new GitWorktreeService(),
        });
        await mcpTrimSock.start();
        try {
          const trimTok = mcpTrimSock.issueCapabilityToken({
            projectId: "proj-cr",
            threadId: "coord-r16-src",
            role: "coordinator",
            trustLevel: "trusted",
            turnId: "t-r16-untrusted-src",
          });
          const callForkArena = (args: Record<string, unknown>) =>
            forkArenaViaBridge(mcpTrimSockPath, trimTok.token, args);
          const firstForkRes = await callForkArena({
            taskTitle: "Trimmed ref arena",
            prompt: "Compare",
            engines: ["codex", "claude"],
            baseBranch: "refs/heads/main",
          });
          const secondForkRes = await callForkArena({
            taskTitle: "Trimmed ref arena",
            prompt: "Compare",
            engines: ["codex", "claude"],
            baseBranch: "  refs/heads/main  ",
          });
          expect(secondForkRes.deduplicated).toBe(true);
          expect(secondForkRes.arenaGroupId).toBe(firstForkRes.arenaGroupId);
          const workspace = await callForkArena({
            workspace: true,
            taskTitle: "Trimmed ref arena",
            prompt: "Compare",
            engines: ["codex", "claude"],
          });
          expect(h.queue.getState().arenas[workspace.arenaGroupId]).toMatchObject({
            repoId: null,
            baseCommit: "",
          });
          await expect(
            callForkArena({
              workspace: true,
              repoId: "repo-cr",
              taskTitle: "Invalid",
              prompt: "Compare",
              engines: ["codex", "claude"],
            }),
          ).rejects.toThrow(/either workspace or repoId/);
        } finally {
          await mcpTrimSock.close();
        }

        // Run-17 Finding #7: non-object event_log payload_json rows ('null', '[]') are skipped safely during readOrchestratorState
        const nextMalformedSeq = h.db.readLatestSeq("proj-cr") + 1;
        h.db.writer
          .prepare(
            `INSERT INTO event_log (seq, event_id, project_id, repo_id, aggregate_kind, aggregate_id, event_type, event_version, command_id, payload_json, created_at)
             VALUES (?, ?, ?, NULL, 'turn', ?, 'TurnRequested', 1, ?, ?, ?)`,
          )
          .run(
            nextMalformedSeq,
            "ev-r17-null",
            "proj-cr",
            "turn-r17-null",
            "cmd-r17-null",
            "null",
            h.getClock(),
          );
        h.db.writer
          .prepare(
            `INSERT INTO event_log (seq, event_id, project_id, repo_id, aggregate_kind, aggregate_id, event_type, event_version, command_id, payload_json, created_at)
             VALUES (?, ?, ?, NULL, 'turn', ?, 'TurnRequested', 1, ?, ?, ?)`,
          )
          .run(
            nextMalformedSeq + 1,
            "ev-r17-arr",
            "proj-cr",
            "turn-r17-arr",
            "cmd-r17-arr",
            "[]",
            h.getClock(),
          );
        expect(() => h.db.readOrchestratorState()).not.toThrow();
        expect(() =>
          h.db.reconstructThreadHistoryUpToSeq("proj-cr", "coord-cr", nextMalformedSeq + 1),
        ).not.toThrow();
        expect(() => h.db.hasThreadActivityAfterSeq("proj-cr", "coord-cr", 0)).not.toThrow();

        // Run-18 Finding #3: queued unstarted Arena participant cannot be adopted as winner
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId: "proj-r18-q",
            repoId: "repo-r18-q",
            primaryThreadId: "coord-r18-q",
            name: "Queued Adopt Guard",
            rootPath: "/tmp/repo-r18-q",
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "UpdateProjectSettings",
            projectId: "proj-r18-q",
            maxConcurrentWorkers: 1,
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "StartArena",
            projectId: "proj-r18-q",
            arenaGroupId: "arena-r18-q",
            sourceThreadId: "coord-r18-q",
            sourceSeq: 0,
            title: "Queued Guard Arena",
            prompt: "Run only 1 at a time",
            baseCommit: "abc",
            contextVersion: 0,
            engines: ["codex", "claude"],
            workerThreadIds: ["w-r18-q-running", "w-r18-q-queued"],
            initialTurnIds: ["t-r18-q-1", "t-r18-q-2"],
            initialUserMessageIds: ["m-r18-q-1", "m-r18-q-2"],
          },
        });
        expect(h.queue.getState().threads["w-r18-q-queued"]?.status).toBe("queued");
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "AdoptArenaWinner",
              projectId: "proj-r18-q",
              arenaGroupId: "arena-r18-q",
              winnerThreadId: "w-r18-q-queued",
              strategy: "merge",
            },
          }),
        ).rejects.toThrow(/before execution starts/i);
        await expect(
          h.queue.reserveArenaWinner("proj-r18-q", "arena-r18-q", "w-r18-q-queued"),
        ).rejects.toThrow(/before execution starts/i);

        // Run-21 Finding #2: cancelling a queued Arena participant marks it failed with 0 turns; must still be rejected as unstarted
        const queuedTask = Object.values(h.queue.getState().tasks).find(
          (t) => t.assignedThreadId === "w-r18-q-queued",
        );
        expect(queuedTask).toBeDefined();
        if (queuedTask) {
          await h.queue.enqueue({
            source: "external",
            command: {
              type: "UpdateTaskStatus",
              projectId: "proj-r18-q",
              taskId: queuedTask.id,
              status: "cancelled",
            },
          });
        }
        expect(h.queue.getState().threads["w-r18-q-queued"]?.status).toBe("failed");
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "AdoptArenaWinner",
              projectId: "proj-r18-q",
              arenaGroupId: "arena-r18-q",
              winnerThreadId: "w-r18-q-queued",
              strategy: "merge",
            },
          }),
        ).rejects.toThrow(/before execution starts/i);
        await expect(
          h.queue.reserveArenaWinner("proj-r18-q", "arena-r18-q", "w-r18-q-queued"),
        ).rejects.toThrow(/before execution starts/i);

        // Run-20 Finding #8: untrusted StartArena rejects cancelled sourceTurnId or turn from another thread
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "proj-r18-q",
            threadId: "coord-r18-q",
            turnId: "t-r20-cancelled-src",
            userMessageId: "m-r20-cancelled-src",
            text: "Untrusted turn to cancel",
            trustLevel: "untrusted",
          },
        });
        await h.queue.enqueue({
          source: "external",
          command: {
            type: "CancelTurn",
            projectId: "proj-r18-q",
            threadId: "coord-r18-q",
            turnId: "t-r20-cancelled-src",
            reason: "cancelled before arena",
          },
        });
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "StartArena",
              projectId: "proj-r18-q",
              arenaGroupId: "arena-r20-cancelled",
              sourceThreadId: "coord-r18-q",
              sourceTurnId: "t-r20-cancelled-src",
              sourceSeq: 0,
              title: "Cancelled Source Turn Arena",
              prompt: "Should reject cancelled source turn",
              baseCommit: "abc",
              contextVersion: 0,
              engines: ["codex", "claude"],
              workerThreadIds: ["w-r20-c-1", "w-r20-c-2"],
              initialTurnIds: ["t-r20-c-1", "t-r20-c-2"],
              initialUserMessageIds: ["m-r20-c-1", "m-r20-c-2"],
              trustLevel: "untrusted",
            },
          }),
        ).rejects.toThrow(/active source turn on the source thread/i);
        await expect(
          h.queue.enqueue({
            source: "external",
            command: {
              type: "StartArena",
              projectId: "proj-r18-q",
              arenaGroupId: "arena-r20-cross-thread",
              sourceThreadId: "coord-r18-q",
              sourceTurnId: "t-r18-q-1",
              sourceSeq: 0,
              title: "Wrong Thread Source Turn Arena",
              prompt: "Should reject turn from another thread",
              baseCommit: "abc",
              contextVersion: 0,
              engines: ["codex", "claude"],
              workerThreadIds: ["w-r20-x-1", "w-r20-x-2"],
              initialTurnIds: ["t-r20-x-1", "t-r20-x-2"],
              initialUserMessageIds: ["m-r20-x-1", "m-r20-x-2"],
              trustLevel: "untrusted",
            },
          }),
        ).rejects.toThrow(/active source turn on the source thread/i);
        expect(h.queue.getState().threads["w-r20-c-1"]).toBeUndefined();
        expect(h.queue.getState().threads["w-r20-x-1"]).toBeUndefined();
      } finally {
        h.db.close();
      }
    });
  });
});
