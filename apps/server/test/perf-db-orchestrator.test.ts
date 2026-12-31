import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveEngineCaps } from "@anyprojects/acp-adapters";
import {
  CHAT_SCOPE,
  type Command,
  type DomainEvent,
  newConversation,
} from "@anyprojects/contracts";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrateChatThreads } from "../src/db/chat-migration.js";
import { EventSink } from "../src/db/event-sink.js";
import { JournalDb } from "../src/db/journal-db.js";
import { MainDb } from "../src/db/main-db.js";
import { THREAD_COLUMNS_SQL } from "../src/db/schema.js";
import type { GitCheckpointService } from "../src/git/checkpoint.js";
import { runStartupRecovery } from "../src/orchestrator/recovery.js";
import {
  applyEventToState,
  countRunningWorkers,
  createEmptyOrchestratorState,
  decide,
  findTurnSubscriptionId,
  hasThreadStartedExecution,
  type OrchestratorState,
  selectRepository,
} from "../src/orchestrator/state-machine.js";
import {
  type BriefCoordinatorMessageEntry,
  composeBriefPacket,
  composeRehydrationPacket,
  composeTurnPrompt,
  type RehydrationMessageEntry,
  type RehydrationToolCallEntry,
} from "../src/prompt/composer.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "anyprojects-perf-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createSequencedHarness() {
  let idSeq = 0;
  let now = 1_700_000_000_000;
  const nextId = () => `id-${++idSeq}`;
  const nextCtx = () => {
    now += 10;
    return { now, commandId: `cmd-${++idSeq}`, nextId };
  };
  return { nextId, nextCtx, getNow: () => now };
}

describe("DB PRAGMAs, Indexes, and Query Plan Invariants", () => {
  it("configures safe durable PRAGMAs on file-backed MainDb and JournalDb and reopens cleanly", async () => {
    const dir = createTempDir();
    const mainPath = join(dir, "main.db");
    const journalPath = join(dir, "journal.db");

    const db = new MainDb(mainPath);
    try {
      expect(db.writer.pragma("journal_mode", { simple: true })).toBe("wal");
      // synchronous=1 (NORMAL) preserves crash durability in WAL mode; must never be 0 (OFF).
      expect(db.writer.pragma("synchronous", { simple: true })).toBe(1);
      expect(db.writer.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.writer.pragma("temp_store", { simple: true })).toBe(2);
      expect(db.reader.pragma("query_only", { simple: true })).toBe(1);
      expect(db.reader.pragma("temp_store", { simple: true })).toBe(2);
      expect(Number(db.writer.pragma("user_version", { simple: true }))).toBeGreaterThanOrEqual(4);
    } finally {
      db.close();
    }

    // Reopen exercises the schema user_version fast-path without losing schema integrity.
    const reopened = new MainDb(mainPath);
    try {
      expect(
        Number(reopened.writer.pragma("user_version", { simple: true })),
      ).toBeGreaterThanOrEqual(4);
      expect(reopened.readAllThreadSummaries()).toEqual({});
    } finally {
      reopened.close();
    }

    const journal = new JournalDb(journalPath);
    try {
      const rawJournalDb = (journal as unknown as { db: Database.Database }).db;
      expect(rawJournalDb.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(rawJournalDb.pragma("synchronous", { simple: true })).toBe(1);
      expect(rawJournalDb.pragma("temp_store", { simple: true })).toBe(2);

      journal.recordInflight({
        messageId: "m-1",
        threadId: "th-1",
        turnId: "turn-1",
        text: "partial stream",
      });
      expect(journal.flushNow()).toBe(1);
      // Second flush with empty buffer is a clean no-op.
      expect(journal.flushNow()).toBe(0);
      expect(journal.listAll()).toHaveLength(1);
      journal.deleteByTurn("turn-1");
      expect(journal.listAll()).toHaveLength(0);

      // Transient SQLite transaction error during periodic timer flush must NOT crash,
      // must NOT corrupt totalUpserts/persisted index, and must restore unsuperseded pending entries for retry.
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const upsertsBeforeFail = journal.totalUpserts;
        rawJournalDb.exec(`
          CREATE TRIGGER fail_msg_2 BEFORE INSERT ON inflight_messages
          WHEN NEW.message_id = 'm-fail'
          BEGIN SELECT RAISE(ABORT, 'simulated disk full'); END;
        `);
        journal.recordInflight({
          messageId: "m-ok",
          threadId: "th-1",
          turnId: "turn-retry",
          text: "first",
        });
        journal.recordInflight({
          messageId: "m-fail",
          threadId: "th-1",
          turnId: "turn-retry",
          text: "will fail",
        });
        // Direct flushNow throws, rolls back both rows, preserves pending entries, and does not inflate totalUpserts
        expect(() => journal.flushNow()).toThrow(/simulated disk full/);
        expect(journal.listAll()).toHaveLength(0);
        expect(journal.totalUpserts).toBe(upsertsBeforeFail);

        // Newer update supersedes restored entry without losing sibling pending entry
        journal.recordInflight({
          messageId: "m-ok",
          threadId: "th-1",
          turnId: "turn-retry",
          text: "updated",
        });
        rawJournalDb.exec("DROP TRIGGER fail_msg_2;");
        expect(journal.flushNow()).toBe(2);
        expect(journal.totalUpserts).toBe(upsertsBeforeFail + 2);
        const recovered = journal.listAll();
        expect(recovered.find((r) => r.messageId === "m-ok")?.text).toBe("updated");
        expect(recovered.find((r) => r.messageId === "m-fail")?.text).toBe("will fail");
        journal.deleteByTurn("turn-retry");
        expect(journal.listAll()).toHaveLength(0);

        // Timer-driven periodic flush error is caught internally and retried cleanly
        const fastJournal = new JournalDb(":memory:", { flushIntervalMs: 250 });
        try {
          const fastRaw = (fastJournal as unknown as { db: Database.Database }).db;
          fastRaw.exec(`
            CREATE TRIGGER fail_timer_once BEFORE INSERT ON inflight_messages
            BEGIN SELECT RAISE(ABORT, 'transient timer write error'); END;
          `);
          fastJournal.recordInflight({
            messageId: "m-timer",
            threadId: "th-timer",
            turnId: "turn-timer",
            text: "timer text",
          });
          await new Promise((r) => setTimeout(r, 320));
          expect(errSpy).toHaveBeenCalled();
          expect(fastJournal.listAll()).toHaveLength(0);
          fastRaw.exec("DROP TRIGGER fail_timer_once;");
          expect(fastJournal.flushNow()).toBe(1);
          expect(fastJournal.listAll().map((r) => r.text)).toEqual(["timer text"]);
        } finally {
          fastJournal.close();
        }
      } finally {
        errSpy.mockRestore();
      }
    } finally {
      journal.close();
    }
  });

  it("uses targeted indexes in EXPLAIN QUERY PLAN for hot event_log and projection queries", () => {
    const db = new MainDb(":memory:");
    try {
      const explain = (sql: string, ...params: unknown[]): string =>
        (db.reader.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(" | ");

      expect(
        explain(
          `SELECT MAX(
             COALESCE((SELECT MAX(seq) FROM event_log WHERE project_id = ?), 0),
             COALESCE((SELECT MAX(seq) FROM event_log WHERE event_type = 'EngineCircuitUpdated'), 0)
           )`,
          "proj-1",
        ),
      ).toContain("USING COVERING INDEX idx_event_log_project_seq");

      expect(
        explain(
          `SELECT payload_json FROM event_log WHERE event_type = 'ConflictsUpdated' ORDER BY seq ASC`,
        ),
      ).toContain("USING INDEX idx_event_log_type_project_seq");

      expect(
        explain(
          `SELECT payload_json FROM event_log WHERE project_id = ? AND event_type = 'ConflictsUpdated' ORDER BY seq ASC`,
          "proj-1",
        ),
      ).toContain("USING INDEX idx_event_log_type_project_seq");

      expect(
        explain(
          `SELECT payload_json FROM event_log
           WHERE seq = MAX(
             COALESCE((SELECT MAX(seq) FROM event_log WHERE event_type = 'SharedContextDocUpdated' AND project_id = ?), -1),
             COALESCE((SELECT MAX(seq) FROM event_log WHERE event_type = 'SharedContextEntryAppended' AND project_id = ?), -1)
           )`,
          "proj-1",
          "proj-1",
        ),
      ).toContain("USING COVERING INDEX idx_event_log_type_project_seq");

      expect(
        explain(
          `SELECT 1 FROM event_log WHERE event_type IN ('FailoverSuggested', 'FailoverResolved') LIMIT 1`,
        ),
      ).toContain("USING COVERING INDEX idx_event_log_type_project_seq");

      expect(
        explain(
          `SELECT turns.*, threads.project_id AS _project_id
           FROM turns INNER JOIN threads ON threads.id = turns.thread_id
           WHERE turns.status IN ('requested', 'dispatched', 'streaming')
           ORDER BY turns.started_at ASC`,
        ),
      ).toContain("USING INDEX idx_turns_inflight");

      expect(
        explain(
          `SELECT thread_id, COUNT(*) AS cnt FROM permissions WHERE status = 'pending' GROUP BY thread_id`,
        ),
      ).toContain("USING COVERING INDEX idx_permissions_pending_thread");

      expect(
        explain(`SELECT * FROM turns WHERE thread_id = ? ORDER BY started_at ASC`, "th-1"),
      ).toContain("USING INDEX idx_turns_thread_started");

      expect(
        explain(`SELECT * FROM tool_calls WHERE thread_id = ? ORDER BY ordinal ASC`, "th-1"),
      ).toContain("USING INDEX idx_tool_calls_thread_ord");

      expect(
        explain(`SELECT * FROM btw_chips WHERE worker_thread_id = ? ORDER BY ordinal ASC`, "th-1"),
      ).toContain("USING INDEX idx_btw_chips_worker_ord");

      expect(
        explain(
          `SELECT * FROM threads WHERE project_id IS ? AND library_status = 'active' ORDER BY created_at ASC`,
          "proj-1",
        ),
      ).toContain("USING INDEX idx_threads_active_project_created");

      expect(
        explain(
          `SELECT * FROM threads WHERE project_id IS ? AND library_status = 'active' ORDER BY created_at ASC`,
          null,
        ),
      ).toContain("USING INDEX idx_threads_active_project_created");

      // PR #16-#18 targeted partial & covering index invariants
      expect(
        explain(
          `SELECT id, project_id, title, library_status, library_changed_at, library_version
           FROM threads WHERE role = 'chat' AND library_status <> 'active'
           ORDER BY library_changed_at DESC`,
        ),
      ).toContain("USING INDEX idx_threads_hidden_chats");

      const allSummaryPlan = explain(
        `SELECT th.id, th.project_id
         FROM threads th
         LEFT JOIN projects p ON p.id = th.project_id AND p.library_status = 'active'
         WHERE th.library_status = 'active' AND (th.project_id IS NULL OR p.id IS NOT NULL)
         ORDER BY th.created_at ASC`,
      );
      expect(allSummaryPlan).toContain("USING INDEX idx_threads_active_created");
      expect(allSummaryPlan).not.toContain("TEMP B-TREE");

      const singleSummaryPlan = explain(
        `SELECT th.id
         FROM threads th
         LEFT JOIN projects p ON p.id = th.project_id AND p.library_status = 'active'
         WHERE th.id = ? AND th.library_status = 'active' AND (th.project_id IS NULL OR p.id IS NOT NULL)`,
        "th-1",
      );
      expect(singleSummaryPlan).toContain("sqlite_autoindex_threads_1");
      expect(singleSummaryPlan).not.toContain("SCAN projects");

      const chatMsgsSnapPlan = explain(
        `SELECT m.*
         FROM messages m
         INNER JOIN threads th ON th.id = m.thread_id
         WHERE th.project_id IS ? AND th.library_status = 'active'`,
        null,
      );
      expect(chatMsgsSnapPlan).toContain("USING COVERING INDEX idx_threads_active_project_created");
      expect(chatMsgsSnapPlan).not.toContain("TEMP B-TREE");

      const pendingProjectWorkPlan = explain(
        `SELECT 1 FROM pending_worker_launches WHERE project_id = ?
         UNION ALL
         SELECT 1 FROM outbox
         WHERE project_id = ? AND status IN ('pending','processing')
           AND effect_type IN ('CREATE_WORKTREE','REMOVE_WORKTREE','RUN_MERGE_TREE')
         LIMIT 1`,
        "proj-1",
        "proj-1",
      );
      expect(pendingProjectWorkPlan).toContain(
        "USING COVERING INDEX idx_pending_worker_launches_project",
      );
      expect(pendingProjectWorkPlan).toContain("USING INDEX idx_outbox_active_worktree_project");

      expect(
        explain(
          `SELECT 1 FROM outbox
           WHERE project_id = ?
             AND status IN ('pending', 'processing')
             AND effect_type IN ('CREATE_WORKTREE', 'REMOVE_WORKTREE', 'RUN_MERGE_TREE')
             AND effect_type <> 'RUN_MERGE_TREE'
             AND json_extract(payload_json,'$.repoId') = ?
           LIMIT 1`,
          "proj-1",
          "repo-1",
        ),
      ).toContain("USING INDEX idx_outbox_active_worktree_project");

      expect(explain(`SELECT id, project_id FROM threads WHERE role = 'coordinator'`)).toContain(
        "USING COVERING INDEX idx_threads_coordinators",
      );

      const listTurnsFromOrdPlan = explain(
        `SELECT t.*
         FROM (
           SELECT DISTINCT turn_id FROM messages WHERE thread_id = ? AND ordinal >= ?
         ) m
         INNER JOIN turns t ON t.id = m.turn_id
         WHERE t.thread_id = ?
         ORDER BY t.started_at ASC, t.rowid ASC`,
        "th-1",
        10,
        "th-1",
      );
      expect(listTurnsFromOrdPlan).toContain("USING INDEX idx_messages_thread_ord");
      expect(listTurnsFromOrdPlan).toContain("sqlite_autoindex_turns_1");
    } finally {
      db.close();
    }
  });
});

describe("DB Query Optimization Correctness & Edge Cases", () => {
  it("preserves exact readLatestSeq/readLatestSeqBefore semantics with interleaved projects and EngineCircuitUpdated", () => {
    const db = new MainDb(":memory:");
    const sink = new EventSink(db);
    const harness = createSequencedHarness();
    let state = createEmptyOrchestratorState();

    const commitCmd = (cmd: Command, projectId: string) => {
      const ctx = harness.nextCtx();
      const res = decide(state, cmd, ctx);
      const committed = sink.commit({
        commandId: ctx.commandId,
        commandType: cmd.type,
        projectId,
        events: res.events,
        outboxEffects: res.outboxEffects,
        now: ctx.now,
      });
      state = res.nextState;
      return committed;
    };

    try {
      const p1 = commitCmd(
        {
          type: "CreateProject",
          projectId: "proj-a",
          repoId: "repo-a",
          primaryThreadId: "coord-a",
          name: "Project A",
          rootPath: "/tmp/a",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        "proj-a",
      );
      const p2 = commitCmd(
        {
          type: "CreateProject",
          projectId: "proj-b",
          repoId: "repo-b",
          primaryThreadId: "coord-b",
          name: "Project B",
          rootPath: "/tmp/b",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        "proj-b",
      );

      expect(db.readLatestSeq("proj-a")).toBe(p1.seq);
      expect(db.readLatestSeq("proj-b")).toBe(p2.seq);
      expect(db.readLatestSeqBefore("proj-b", p2.seq)).toBe(0);

      // Global EngineCircuitUpdated event emitted under proj-b must advance proj-a's visible seq too.
      const circuit = commitCmd(
        {
          type: "ResetCircuitBreaker",
          projectId: "proj-b",
          engine: "codex",
          state: "open",
        },
        "proj-b",
      );
      expect(db.readLatestSeq("proj-a")).toBe(circuit.seq);
      expect(db.readLatestSeq("proj-b")).toBe(circuit.seq);
      expect(db.readLatestSeqBefore("proj-a", circuit.seq)).toBe(p1.seq);
      expect(db.readLatestSeqBefore("proj-a", circuit.seq + 1)).toBe(circuit.seq);
    } finally {
      db.close();
    }
  });

  it("handles special-character threadIds in event_log scans, summaries, shared context, and autonomous counters", () => {
    const db = new MainDb(":memory:");
    const sink = new EventSink(db);
    const harness = createSequencedHarness();
    let state = createEmptyOrchestratorState();

    const commitCmd = (cmd: Command, projectId: string) => {
      const ctx = harness.nextCtx();
      const res = decide(state, cmd, ctx);
      const committed = sink.commit({
        commandId: ctx.commandId,
        commandType: cmd.type,
        projectId,
        events: res.events,
        outboxEffects: res.outboxEffects,
        now: ctx.now,
      });
      state = res.nextState;
      return committed;
    };

    try {
      const specialCoordId = 'coord-"quoted"\\id';
      const specialWorkerId = 'worker-"quoted"\\id';
      commitCmd(
        {
          type: "CreateProject",
          projectId: "proj-sp",
          repoId: "repo-sp",
          primaryThreadId: specialCoordId,
          name: "Special",
          rootPath: "/tmp/sp",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        "proj-sp",
      );
      commitCmd(
        {
          type: "CreateThread",
          projectId: "proj-sp",
          threadId: specialWorkerId,
          title: "Special Worker",
          role: "worker",
          origin: "spawned",
          preferredEngine: "codex",
          createWorktree: false,
        },
        "proj-sp",
      );

      // Update shared context doc + entry and confirm readSharedContextState matches readSharedContext.
      commitCmd(
        {
          type: "UpdateGoalDocument",
          projectId: "proj-sp",
          sections: [{ sectionId: "g1", heading: "Objective", body: "Ship cleanly" }],
        },
        "proj-sp",
      );
      commitCmd(
        {
          type: "AppendContextEntry",
          projectId: "proj-sp",
          entryId: "entry-1",
          docName: "decisions",
          authorRole: "coordinator",
          title: "Use WAL",
          body: "NORMAL sync",
        },
        "proj-sp",
      );

      const fullCtx = db.readSharedContext("proj-sp");
      const summaryCtx = db.readSharedContextState("proj-sp");
      expect(summaryCtx.version).toBe(fullCtx.overallVersion);
      expect(summaryCtx.version).toBeGreaterThanOrEqual(2);
      expect(summaryCtx.snapshotText).toContain("Ship cleanly");
      expect(summaryCtx.snapshotText).toContain("Use WAL");

      // Execute a turn with checkpoints on the special-character worker thread.
      const s1 = commitCmd(
        {
          type: "SendPrompt",
          projectId: "proj-sp",
          threadId: specialWorkerId,
          turnId: "turn-sp-1",
          userMessageId: "umsg-sp-1",
          text: "hello special",
        },
        "proj-sp",
      );
      const s2 = commitCmd(
        {
          type: "DispatchTurn",
          projectId: "proj-sp",
          threadId: specialWorkerId,
          turnId: "turn-sp-1",
          engineSessionId: null,
          startCheckpointRef: "refs/anyprojects/checkpoints/sp/start",
        },
        "proj-sp",
      );
      commitCmd(
        {
          type: "StartMessage",
          projectId: "proj-sp",
          threadId: specialWorkerId,
          turnId: "turn-sp-1",
          messageId: "amsg-sp-1",
          role: "assistant",
        },
        "proj-sp",
      );
      commitCmd(
        {
          type: "CompleteMessage",
          projectId: "proj-sp",
          threadId: specialWorkerId,
          turnId: "turn-sp-1",
          messageId: "amsg-sp-1",
          text: "done special",
        },
        "proj-sp",
      );
      const sEnd = commitCmd(
        {
          type: "CompleteTurn",
          projectId: "proj-sp",
          threadId: specialWorkerId,
          turnId: "turn-sp-1",
          endCheckpointRef: "refs/anyprojects/checkpoints/sp/end",
        },
        "proj-sp",
      );

      expect(db.hasThreadActivityAfterSeq("proj-sp", specialWorkerId, s1.prevSeq)).toBe(true);
      expect(db.hasThreadActivityAfterSeq("proj-sp", specialWorkerId, sEnd.seq)).toBe(false);
      expect(db.resolveThreadCheckpointAtSeq("proj-sp", specialWorkerId, s2.seq)).toBe(
        "refs/anyprojects/checkpoints/sp/start",
      );
      expect(db.resolveThreadCheckpointAtSeq("proj-sp", specialWorkerId, sEnd.seq)).toBe(
        "refs/anyprojects/checkpoints/sp/end",
      );
      const history = db.reconstructThreadHistoryUpToSeq("proj-sp", specialWorkerId, sEnd.seq);
      expect(history.messages.map((m) => m.text)).toEqual(["hello special", "done special"]);

      // Thread summaries: 0, 1, and multi-id lookups must match readAllThreadSummaries.
      const allSummaries = db.readAllThreadSummaries();
      expect(db.readThreadSummariesByIds([])).toEqual([]);
      expect(db.readThreadSummariesByIds([specialWorkerId])).toEqual([
        allSummaries[specialWorkerId],
      ]);
      const multiSummaries = db.readThreadSummariesByIds([
        specialCoordId,
        specialWorkerId,
        "missing",
      ]);
      expect(multiSummaries).toHaveLength(2);
      expect(Object.fromEntries(multiSummaries.map((s) => [s.id, s]))).toEqual(allSummaries);

      // Autonomous turns counter: inbox turn on special coordinator increments, worker turn does not.
      commitCmd(
        {
          type: "SendPrompt",
          projectId: "proj-sp",
          threadId: specialCoordId,
          turnId: "turn-coord-auto",
          userMessageId: "umsg-coord-auto",
          text: "inbox wake",
          triggerKind: "inbox",
        },
        "proj-sp",
      );
      const autoProject = db.readAutonomousStateMap("proj-sp");
      const autoGlobal = db.readAutonomousStateMap();
      expect(autoProject.turnsByProject["proj-sp"]).toBe(1);
      expect(autoGlobal.turnsByProject["proj-sp"]).toBe(1);
    } finally {
      db.close();
    }
  });

  it("clears stale processes cleanly in both clean-startup fast path and dirty recovery", async () => {
    const db = new MainDb(":memory:");
    const journal = new JournalDb(":memory:");
    const sink = new EventSink(db);
    const mockGit = {
      cleanupStaleLocks: async () => ({ pruned: false, removedLockPaths: [] }),
    } as unknown as GitCheckpointService;

    try {
      // Seed stale process rows with 0 inflight turns -> hits clean-startup fast path.
      db.recordProcess({
        pid: 999991,
        pgid: 999991,
        startTime: "1000",
        threadId: "th-1",
        engine: "codex",
        recordedAt: 1000,
      });
      db.recordProcess({
        pid: 999992,
        pgid: 999992,
        startTime: "1001",
        threadId: "th-2",
        engine: "claude",
        recordedAt: 1001,
      });

      const cleanReport = await runStartupRecovery({
        mainDb: db,
        journalDb: journal,
        eventSink: sink,
        gitCheckpoint: mockGit,
        acquireServerLock: () => ({ acquired: true }),
        reapOrphanProcesses: (procs) => ({
          reapedPids: procs.map((p) => p.pid),
          skippedPids: [],
        }),
      });
      expect(cleanReport.interruptedTurnIds).toEqual([]);
      expect(cleanReport.expiredPermissionIds).toEqual([]);
      expect(db.listProcesses()).toEqual([]);
    } finally {
      journal.close();
      db.close();
    }
  });

  it("preserves PR #16-#18 chat-first, multi-repo, library visibility, and clean recovery fast-path invariants", async () => {
    const dir = createTempDir();
    const db = new MainDb(join(dir, "main.db"));
    const journal = new JournalDb(join(dir, "journal.db"));
    const sink = new EventSink(db);
    const harness = createSequencedHarness();
    let state = createEmptyOrchestratorState();

    const commitCmd = (cmd: Command, projectId: string) => {
      const ctx = harness.nextCtx();
      const res = decide(state, cmd, ctx);
      const committed = sink.commit({
        commandId: ctx.commandId,
        commandType: cmd.type,
        projectId,
        events: res.events,
        outboxEffects: res.outboxEffects,
        now: ctx.now,
      });
      state = res.nextState;
      return committed;
    };

    try {
      // 1. Git-less project -> attach two repos -> change primary -> detach first repo
      commitCmd(
        {
          type: "CreateProject",
          projectId: "proj-multi",
          primaryThreadId: "coord-multi",
          name: "Multi Repo Project",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        "proj-multi",
      );
      expect(db.listRepositories("proj-multi")).toEqual([]);

      const attached1 = commitCmd(
        {
          type: "AttachRepository",
          projectId: "proj-multi",
          repoId: "repo-1",
          rootPath: "/tmp/repo-1",
          checkoutIdentity: "id-repo-1",
          defaultBaseBranch: "main",
        },
        "proj-multi",
      );
      expect(
        attached1.ops.some(
          (op) =>
            op.op === "repositories.changed" &&
            op.repositories.length === 1 &&
            op.repositories[0]?.id === "repo-1" &&
            op.repositories[0]?.isPrimary === true,
        ),
      ).toBe(true);

      commitCmd(
        {
          type: "AttachRepository",
          projectId: "proj-multi",
          repoId: "repo-2",
          rootPath: "/tmp/repo-2",
          checkoutIdentity: "id-repo-2",
          defaultBaseBranch: "develop",
        },
        "proj-multi",
      );
      commitCmd(
        {
          type: "SetPrimaryRepository",
          projectId: "proj-multi",
          repoId: "repo-2",
        },
        "proj-multi",
      );
      commitCmd(
        {
          type: "DetachRepository",
          projectId: "proj-multi",
          repoId: "repo-1",
        },
        "proj-multi",
      );

      expect(db.listRepositories().map((r) => ({ id: r.id, isPrimary: r.isPrimary }))).toEqual([
        { id: "repo-2", isPrimary: true },
      ]);
      const loaded = db.readOrchestratorState();
      expect(Object.keys(loaded.repositories)).toEqual(["repo-2"]);
      expect(Object.keys(loaded.detachedRepositories)).toEqual(["repo-1"]);

      // 2. Projectless chat under CHAT_SCOPE + project chat + rename/archive visibility checks
      commitCmd(
        {
          type: "StartChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-unfiled",
          turnId: "turn-unfiled",
          userMessageId: "msg-unfiled",
          text: "Hello without project",
          engine: "claude",
          model: "claude-sonnet-4",
          effort: "high",
        },
        CHAT_SCOPE,
      );
      commitCmd(
        {
          type: "DispatchTurn",
          projectId: CHAT_SCOPE,
          threadId: "chat-unfiled",
          turnId: "turn-unfiled",
          engineSessionId: null,
        },
        CHAT_SCOPE,
      );
      commitCmd(
        {
          type: "CompleteTurn",
          projectId: CHAT_SCOPE,
          threadId: "chat-unfiled",
          turnId: "turn-unfiled",
        },
        CHAT_SCOPE,
      );
      commitCmd(
        {
          type: "ManageLibraryItem",
          projectId: CHAT_SCOPE,
          target: { kind: "chat", threadId: "chat-unfiled" },
          action: { kind: "rename", name: "Renamed Unfiled Chat" },
          expectedVersion: 0,
        },
        CHAT_SCOPE,
      );

      // Snapshot for CHAT_SCOPE must include turns & messages for project_id IS NULL rows.
      const chatSnap = db.readWorkspaceSnapshot(CHAT_SCOPE);
      expect(chatSnap.state.threads["chat-unfiled"]?.projectId).toBe(CHAT_SCOPE);
      expect(chatSnap.state.threads["chat-unfiled"]?.title).toBe("Renamed Unfiled Chat");
      expect(chatSnap.state.threads["chat-unfiled"]?.preferredModel).toBe("claude-sonnet-4");
      expect(chatSnap.state.threads["chat-unfiled"]?.preferredEffort).toBe("high");
      expect(chatSnap.state.turns["turn-unfiled"]?.status).toBe("completed");
      expect(chatSnap.state.items["msg-unfiled"]).toBeDefined();

      // Single-ID & multi-ID summaries must preserve CHAT_SCOPE projectId and library metadata.
      const singleSummary = db.readThreadSummariesByIds(["chat-unfiled"]);
      expect(singleSummary).toHaveLength(1);
      expect(singleSummary[0]?.projectId).toBe(CHAT_SCOPE);
      expect(singleSummary[0]?.library?.version).toBe(1);
      const multiSummaries = db.readThreadSummariesByIds(["chat-unfiled", "coord-multi"]);
      expect(multiSummaries.map((s) => s.id).sort()).toEqual(["chat-unfiled", "coord-multi"]);

      // Move chat into proj-multi, then archive proj-multi and verify hiding + recovery skip.
      commitCmd(
        {
          type: "MoveChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-unfiled",
          destination: { kind: "project", projectId: "proj-multi" },
        },
        "proj-multi",
      );
      expect(db.readWorkspaceSnapshot("proj-multi").state.threads["chat-unfiled"]).toBeDefined();

      commitCmd(
        {
          type: "ManageLibraryItem",
          projectId: "proj-multi",
          target: { kind: "project" },
          action: { kind: "archive" },
          expectedVersion: 0,
        },
        "proj-multi",
      );

      // Archived project redirects snapshot to CHAT_SCOPE and hides its threads from summaries.
      const redirectedSnap = db.readWorkspaceSnapshot("proj-multi");
      expect(redirectedSnap.state.projectId).toBe(CHAT_SCOPE);
      expect(redirectedSnap.state.threads["chat-unfiled"]).toBeUndefined();
      expect(db.readAllThreadSummaries()).toEqual({});
      expect(db.readThreadSummariesByIds(["chat-unfiled"])).toEqual([]);
      expect(db.readThreadSummariesByIds(["chat-unfiled", "coord-multi"])).toEqual([]);
      expect(db.listActiveProjectRepositories()).toEqual([]);

      // Clean startup recovery must skip hidden projects' Git repos AND avoid readOrchestratorState().
      const cleanedRepoIds: string[] = [];
      const mockGit = {
        cleanupStaleLocks: async (opts: { repoId: string }) => {
          cleanedRepoIds.push(opts.repoId);
          return { pruned: false, removedLockPaths: [] };
        },
      } as unknown as GitCheckpointService;
      const spyReadOrch = vi.spyOn(db, "readOrchestratorState");
      await runStartupRecovery({
        mainDb: db,
        journalDb: journal,
        eventSink: sink,
        gitCheckpoint: mockGit,
        acquireServerLock: () => ({ acquired: true }),
      });
      expect(cleanedRepoIds).toEqual([]);
      expect(spyReadOrch).not.toHaveBeenCalled();

      // Clean startup recovery with 0 active repos must also skip listThreadWorktrees().
      const spyListWorktrees = vi.spyOn(db, "listThreadWorktrees");
      await runStartupRecovery({
        mainDb: db,
        journalDb: journal,
        eventSink: sink,
        gitCheckpoint: mockGit,
        acquireServerLock: () => ({ acquired: true }),
      });
      expect(spyListWorktrees).not.toHaveBeenCalled();
    } finally {
      journal.close();
      db.close();
    }
  });

  it("verifies hasPendingProjectWork, hasPendingWorktreeChange, listTurnsForThread(fromOrdinal), and multi-project chat migration", () => {
    const dir = createTempDir();
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const harness = createSequencedHarness();
    let state = createEmptyOrchestratorState();

    const commitCmd = (cmd: Command, projectId: string) => {
      const ctx = harness.nextCtx();
      const res = decide(state, cmd, ctx);
      const committed = sink.commit({
        commandId: ctx.commandId,
        commandType: cmd.type,
        projectId,
        events: res.events,
        outboxEffects: res.outboxEffects,
        now: ctx.now,
      });
      state = res.nextState;
      return committed;
    };

    try {
      commitCmd(
        {
          type: "CreateProject",
          projectId: "proj-q1",
          repoId: "repo-q1",
          primaryThreadId: "coord-q1",
          name: "Q1",
          rootPath: "/tmp/q1",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        "proj-q1",
      );
      commitCmd(
        {
          type: "CreateProject",
          projectId: "proj-q2",
          repoId: "repo-q2",
          primaryThreadId: "coord-q2",
          name: "Q2",
          rootPath: "/tmp/q2",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        "proj-q2",
      );

      // START_TURN alone must NOT mark pending project worktree work
      commitCmd(
        {
          type: "SendPrompt",
          projectId: "proj-q1",
          threadId: "coord-q1",
          turnId: "turn-q1-1",
          userMessageId: "msg-q1-1",
          text: "first message",
        },
        "proj-q1",
      );
      commitCmd(
        {
          type: "DispatchTurn",
          projectId: "proj-q1",
          threadId: "coord-q1",
          turnId: "turn-q1-1",
          engineSessionId: null,
        },
        "proj-q1",
      );
      commitCmd(
        {
          type: "CompleteTurn",
          projectId: "proj-q1",
          threadId: "coord-q1",
          turnId: "turn-q1-1",
        },
        "proj-q1",
      );
      expect(db.hasPendingProjectWork("proj-q1")).toBe(false);
      expect(db.hasPendingWorktreeChange("proj-q1", "repo-q1")).toBe(false);

      // RUN_MERGE_TREE counts as pending project work, NOT pending worktree change for repo-q1
      db.writer
        .prepare(
          `INSERT INTO outbox (id, project_id, effect_type, idempotency_class, payload_json, status, created_seq, updated_at)
           VALUES ('ob-merge', 'proj-q1', 'RUN_MERGE_TREE', 'idempotent', '{"repoId":"repo-q1"}', 'pending', 1, 1)`,
        )
        .run();
      expect(db.hasPendingProjectWork("proj-q1")).toBe(true);
      expect(db.hasPendingWorktreeChange("proj-q1", "repo-q1")).toBe(false);
      db.updateOutboxStatus("ob-merge", "done");
      expect(db.hasPendingProjectWork("proj-q1")).toBe(false);

      // CREATE_WORKTREE counts for both hasPendingProjectWork and matching repoId in hasPendingWorktreeChange
      commitCmd(
        {
          type: "CreateThread",
          projectId: "proj-q1",
          threadId: "w-q1",
          title: "Worker Q1",
          role: "worker",
          origin: "spawned",
          preferredEngine: "codex",
          createWorktree: true,
        },
        "proj-q1",
      );
      expect(db.hasPendingProjectWork("proj-q1")).toBe(true);
      expect(db.hasPendingWorktreeChange("proj-q1", "repo-q1")).toBe(true);
      expect(db.hasPendingWorktreeChange("proj-q1", "other-repo")).toBe(false);
      expect(db.hasPendingProjectWork("proj-q2")).toBe(false);

      // Multi-turn listTurnsForThread(fromMessageOrdinal) returns exact sliced turns in started_at order
      commitCmd(
        {
          type: "SendPrompt",
          projectId: "proj-q1",
          threadId: "coord-q1",
          turnId: "turn-q1-2",
          userMessageId: "msg-q1-2",
          text: "second message",
        },
        "proj-q1",
      );
      commitCmd(
        {
          type: "DispatchTurn",
          projectId: "proj-q1",
          threadId: "coord-q1",
          turnId: "turn-q1-2",
          engineSessionId: null,
        },
        "proj-q1",
      );
      commitCmd(
        {
          type: "CompleteTurn",
          projectId: "proj-q1",
          threadId: "coord-q1",
          turnId: "turn-q1-2",
        },
        "proj-q1",
      );
      expect(db.listTurnsForThread("coord-q1", 0).map((t) => t.id)).toEqual([
        "turn-q1-1",
        "turn-q1-2",
      ]);
      expect(db.listTurnsForThread("coord-q1", 1).map((t) => t.id)).toEqual(["turn-q1-2"]);
      expect(db.listTurnsForThread("coord-q1", 99)).toEqual([]);

      // Seed a user message on proj-q2 too, then simulate legacy threads table without chat_context_start
      commitCmd(
        {
          type: "SendPrompt",
          projectId: "proj-q2",
          threadId: "coord-q2",
          turnId: "turn-q2-1",
          userMessageId: "msg-q2-1",
          text: "hello q2",
        },
        "proj-q2",
      );

      // Fast-path: already migrated DB is a clean no-op
      const seqBeforeNoop = db.readLatestSeq();
      migrateChatThreads(db.writer, sink);
      expect(db.readLatestSeq()).toBe(seqBeforeNoop);

      // Legacy multi-project migration exercises cached MainChatMigrated statements across 2 projects
      const legacySchema = THREAD_COLUMNS_SQL.replace(
        "project_id TEXT REFERENCES",
        "project_id TEXT NOT NULL REFERENCES",
      )
        .replace("  chat_context_start INTEGER NOT NULL DEFAULT 0,", "")
        .replace(", 'chat'", "")
        .split(",\n  CHECK (role")[0];
      db.writer.pragma("foreign_keys = OFF");
      db.writer.exec(`CREATE TABLE legacy_threads (${legacySchema})`);
      const legacyCols = (db.writer.pragma("table_info(legacy_threads)") as { name: string }[])
        .map((c) => c.name)
        .join(",");
      db.writer.exec(
        `INSERT INTO legacy_threads SELECT ${legacyCols} FROM threads; DROP TABLE threads; ALTER TABLE legacy_threads RENAME TO threads;`,
      );
      db.writer.pragma("foreign_keys = ON");

      migrateChatThreads(db.writer, sink);
      const migrated = db.readOrchestratorState();
      expect(migrated.threads["coord-q1"]?.role).toBe("chat");
      expect(migrated.threads["coord-q2"]?.role).toBe("chat");
      expect(Object.values(migrated.threads).filter((t) => t.role === "coordinator")).toHaveLength(
        2,
      );
      expect(db.writer.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("Orchestrator WeakMap StateIndex Differential & Immutability Verification", () => {
  it("matches fresh unindexed state rebuild and brute-force worker count across all command families", () => {
    const harness = createSequencedHarness();
    let state: OrchestratorState = createEmptyOrchestratorState();

    const bruteForceRunningWorkers = (s: OrchestratorState, projectId: string): number => {
      const ids = new Set<string>();
      for (const th of Object.values(s.threads)) {
        if (th.projectId === projectId && th.role === "worker" && th.status === "running") {
          ids.add(th.id);
        }
      }
      for (const turn of Object.values(s.turns)) {
        if (
          turn.status === "requested" ||
          turn.status === "dispatched" ||
          turn.status === "streaming"
        ) {
          const th = s.threads[turn.threadId];
          if (th && th.projectId === projectId && th.role === "worker") {
            ids.add(th.id);
          }
        }
      }
      return ids.size;
    };

    const step = (cmd: Command) => {
      // Deep-clone inputs before the first decide() so nested Turn/Thread objects are independent
      // and unindexed is NOT present in stateIndexCache (forcing a full StateIndex rebuild).
      const prevStateSnapshot: OrchestratorState = structuredClone(state);
      const unindexed: OrchestratorState = structuredClone(state);
      const prevTurnsSnapshot = structuredClone(state.turns);
      const prevThreadsSnapshot = structuredClone(state.threads);
      const ctx = harness.nextCtx();

      // Use deterministic cloned ID generator so both executions see identical IDs & timestamps.
      let seqA = 0;
      let seqB = 0;
      const resIndexed = decide(state, cmd, {
        now: ctx.now,
        commandId: ctx.commandId,
        nextId: () => `${ctx.commandId}-ev-${++seqA}`,
      });
      // Verify immutability immediately after indexed execution (detects nested in-place mutation).
      expect(state).toEqual(prevStateSnapshot);
      expect(state.turns).toEqual(prevTurnsSnapshot);
      expect(state.threads).toEqual(prevThreadsSnapshot);

      const resFresh = decide(unindexed, cmd, {
        now: ctx.now,
        commandId: ctx.commandId,
        nextId: () => `${ctx.commandId}-ev-${++seqB}`,
      });
      // Verify immutability immediately after unindexed execution as well.
      expect(unindexed).toEqual(prevStateSnapshot);
      expect(unindexed.turns).toEqual(prevTurnsSnapshot);
      expect(unindexed.threads).toEqual(prevThreadsSnapshot);

      expect(resIndexed.events).toEqual(resFresh.events);
      expect(resIndexed.outboxEffects).toEqual(resFresh.outboxEffects);
      expect(resIndexed.nextState).toEqual(resFresh.nextState);

      state = resIndexed.nextState;

      // Cross-check indexed read helpers against unindexed clone & brute-force scan.
      const freshNext: OrchestratorState = structuredClone(state);
      for (const pid of Object.keys(state.projects)) {
        const expectedRunning = bruteForceRunningWorkers(state, pid);
        expect(countRunningWorkers(state, pid)).toBe(expectedRunning);
        expect(countRunningWorkers(freshNext, pid)).toBe(expectedRunning);
        const expectedPrimaryRepo = Object.values(state.repositories).find(
          (r) => r.projectId === pid && r.isPrimary,
        );
        expect(selectRepository(state, pid)).toEqual(expectedPrimaryRepo);
        expect(selectRepository(freshNext, pid)).toEqual(expectedPrimaryRepo);
      }
      for (const tid of Object.keys(state.threads)) {
        const expectedStarted = hasThreadStartedExecution(
          { threads: state.threads, turns: state.turns },
          tid,
        );
        expect(hasThreadStartedExecution(state, tid)).toBe(expectedStarted);
        expect(hasThreadStartedExecution(freshNext, tid)).toBe(expectedStarted);
      }
    };

    const commands: Command[] = [
      {
        type: "CreateProject",
        projectId: "p1",
        repoId: "r1",
        primaryThreadId: "coord-1",
        name: "P1",
        rootPath: "/tmp/p1",
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
      {
        type: "CreateThread",
        projectId: "p1",
        threadId: "w1",
        title: "Worker 1",
        role: "worker",
        origin: "spawned",
        preferredEngine: "codex",
        createWorktree: false,
      },
      {
        type: "SwitchEngine",
        projectId: "p1",
        threadId: "w1",
        engine: "claude",
        model: "claude-sonnet-4",
        effort: "medium",
      },
      {
        type: "SendPrompt",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
        userMessageId: "um1",
        text: "implement feature",
      },
      {
        type: "DispatchTurn",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
        engineSessionId: "sess-1",
      },
      {
        type: "StartMessage",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
        messageId: "am1",
        role: "assistant",
      },
      {
        type: "RecordToolCallStarted",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
        toolCallId: "tc1",
        acpToolCallId: "acp-tc1",
        toolName: "edit_file",
        toolKind: "edit",
        inputSummary: "src/app.ts",
      },
      {
        type: "RecordToolCallCompleted",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
        toolCallId: "tc1",
        status: "completed",
      },
      {
        type: "RequestPermission",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
        permissionId: "perm-1",
        engineGeneration: 1,
        acpRequestId: "acp-req-1",
        toolName: "bash",
        toolKind: "exec",
        inputSummary: "pnpm test",
      },
      {
        type: "RequestPermission",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
        permissionId: "perm-2",
        engineGeneration: 1,
        acpRequestId: "acp-req-2",
        toolName: "bash",
        toolKind: "exec",
        inputSummary: "pnpm lint",
      },
      {
        type: "BatchResolvePermissions",
        projectId: "p1",
        permissionIds: ["perm-1", "perm-2"],
        decision: "approved",
      },
      {
        type: "CompleteMessage",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
        messageId: "am1",
        text: "implemented",
      },
      {
        type: "CompleteTurn",
        projectId: "p1",
        threadId: "w1",
        turnId: "t1",
      },
      // CancelTurn with active streaming message & pending permission
      {
        type: "SendPrompt",
        projectId: "p1",
        threadId: "w1",
        turnId: "t2",
        userMessageId: "um2",
        text: "second turn",
      },
      {
        type: "DispatchTurn",
        projectId: "p1",
        threadId: "w1",
        turnId: "t2",
        engineSessionId: "sess-1",
      },
      {
        type: "StartMessage",
        projectId: "p1",
        threadId: "w1",
        turnId: "t2",
        messageId: "am2",
        role: "assistant",
      },
      {
        type: "RequestPermission",
        projectId: "p1",
        threadId: "w1",
        turnId: "t2",
        permissionId: "perm-3",
        engineGeneration: 1,
        acpRequestId: "acp-req-3",
        toolName: "bash",
        toolKind: "exec",
        inputSummary: "rm -rf dist",
      },
      {
        type: "CancelTurn",
        projectId: "p1",
        threadId: "w1",
        turnId: "t2",
        reason: "cancelled_by_user",
      },
      // Inbox enqueue -> deliver -> requeue -> deliver
      {
        type: "EnqueueInboxItem",
        projectId: "p1",
        threadId: "coord-1",
        itemId: "ib-1",
        kind: "worker_finished",
        refId: "w1",
        refRev: 1,
        wakes: true,
        summary: "w1 done",
      },
      {
        type: "DeliverInboxBatch",
        projectId: "p1",
        threadId: "coord-1",
        turnId: "t-coord-1",
        itemIds: ["ib-1"],
      },
      {
        type: "RequeueInboxBatch",
        projectId: "p1",
        threadId: "coord-1",
        deliveredTurnId: "t-coord-1",
      },
      // SpawnWorkerFromMcp (exercises spawnDedupKeys wrapper preserving StateIndex)
      {
        type: "SpawnWorkerFromMcp",
        projectId: "p1",
        coordinatorThreadId: "coord-1",
        coordinatorTurnId: "t-coord-1",
        callerRole: "coordinator",
        trustLevel: "trusted",
        workerThreadId: "w-mcp-1",
        taskId: "task-mcp-1",
        taskTitle: "MCP task",
        prompt: "run mcp task",
        promptHash: "hash-1",
        engine: "codex",
        initialTurnId: "t-mcp-1",
        initialUserMessageId: "um-mcp-1",
      },
      {
        type: "FailTurn",
        projectId: "p1",
        threadId: "w-mcp-1",
        turnId: "t-mcp-1",
        errorKind: "process_exit",
        errorDetail: "boom",
      },
      // Failover + circuit breaker
      {
        type: "RecordQuotaFailure",
        projectId: "p1",
        threadId: "w1",
        engine: "claude",
        suggestionId: "sug-1",
        errorDetail: "429 rate limit",
      },
      {
        type: "AcceptFailover",
        projectId: "p1",
        suggestionId: "sug-1",
        targetEngine: "codex",
      },
      {
        type: "ResetCircuitBreaker",
        projectId: "p1",
        engine: "claude",
        state: "closed",
      },
      // Arena start + discard
      {
        type: "StartArena",
        projectId: "p1",
        arenaGroupId: "arena-1",
        sourceThreadId: "coord-1",
        sourceSeq: 5,
        title: "Arena Test",
        prompt: "solve",
        baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        contextVersion: 0,
        dedupKey: "dedup-arena-1",
        engines: ["codex", "grok"],
        workerThreadIds: ["aw-1", "aw-2"],
        initialTurnIds: ["at-1", "at-2"],
        initialUserMessageIds: ["am-1", "am-2"],
      },
      {
        type: "DiscardArena",
        projectId: "p1",
        arenaGroupId: "arena-1",
      },
      // Subscriptions lifecycle
      {
        type: "CreateSubscription",
        projectId: "p1",
        subscriptionId: "sub-1",
        name: "Nightly Cron",
        enabled: true,
        config: {
          source: "cron",
          schedule: "0 9 * * *",
          prompt: "Check status",
        },
      },
      {
        type: "RecordSubscriptionTrigger",
        projectId: "p1",
        coordinatorThreadId: "coord-1",
        inboxItemId: "ib-sub-1",
        cursorStateJson: '{"lastRun":1}',
        trigger: {
          subscriptionId: "sub-1",
          source: "cron",
          dedupeKey: "run-1",
          trustLevel: "trusted",
          summary: "Cron fired",
          body: "Daily check",
        },
      },
      {
        type: "DeleteSubscription",
        projectId: "p1",
        subscriptionId: "sub-1",
      },
      // PR #16-#18: Git-less project, multi-repo attach/primary/detach, chat-first & library ops
      {
        type: "CreateProject",
        projectId: "p-gitless",
        primaryThreadId: "coord-gitless",
        name: "Gitless Project",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
      {
        type: "AttachRepository",
        projectId: "p-gitless",
        repoId: "gr-1",
        rootPath: "/tmp/gr-1",
        checkoutIdentity: "cid-1",
        defaultBaseBranch: "main",
      },
      {
        type: "AttachRepository",
        projectId: "p-gitless",
        repoId: "gr-2",
        rootPath: "/tmp/gr-2",
        checkoutIdentity: "cid-2",
        defaultBaseBranch: "main",
      },
      {
        type: "SetPrimaryRepository",
        projectId: "p-gitless",
        repoId: "gr-2",
      },
      {
        type: "DetachRepository",
        projectId: "p-gitless",
        repoId: "gr-2",
      },
      {
        type: "DetachRepository",
        projectId: "p-gitless",
        repoId: "gr-1",
      },
      {
        type: "StartChat",
        projectId: CHAT_SCOPE,
        threadId: "chat-diff-1",
        turnId: "chat-turn-1",
        userMessageId: "chat-msg-1",
        text: "Chat while running must not count as worker",
        engine: "claude",
        model: "claude-sonnet-4",
        effort: "medium",
      },
      {
        type: "DispatchTurn",
        projectId: CHAT_SCOPE,
        threadId: "chat-diff-1",
        turnId: "chat-turn-1",
        engineSessionId: "sess-chat-1",
      },
      {
        type: "CompleteTurn",
        projectId: CHAT_SCOPE,
        threadId: "chat-diff-1",
        turnId: "chat-turn-1",
      },
      {
        type: "MoveChat",
        projectId: CHAT_SCOPE,
        threadId: "chat-diff-1",
        destination: { kind: "project", projectId: "p-gitless" },
      },
      {
        type: "SendPrompt",
        projectId: "p-gitless",
        threadId: "chat-diff-1",
        turnId: "chat-turn-2",
        userMessageId: "chat-msg-2",
        text: "Running chat inside project must not count as running worker",
      },
      {
        type: "DispatchTurn",
        projectId: "p-gitless",
        threadId: "chat-diff-1",
        turnId: "chat-turn-2",
        engineSessionId: "sess-chat-2",
      },
      {
        type: "CompleteTurn",
        projectId: "p-gitless",
        threadId: "chat-diff-1",
        turnId: "chat-turn-2",
      },
      {
        type: "ManageLibraryItem",
        projectId: "p-gitless",
        target: { kind: "chat", threadId: "chat-diff-1" },
        action: { kind: "rename", name: "Polished Chat" },
        expectedVersion: 0,
      },
      {
        type: "ManageLibraryItem",
        projectId: "p-gitless",
        target: { kind: "chat", threadId: "chat-diff-1" },
        action: { kind: "archive" },
        expectedVersion: 1,
      },
      {
        type: "ManageLibraryItem",
        projectId: "p-gitless",
        target: { kind: "chat", threadId: "chat-diff-1" },
        action: { kind: "restore" },
        expectedVersion: 2,
      },
      // Re-attach detached repo matching checkoutIdentity (exercises detachedRepoIdsByProject)
      {
        type: "AttachRepository",
        projectId: "p-gitless",
        repoId: "gr-reattach-unused-id",
        rootPath: "/tmp/gr-1",
        checkoutIdentity: "cid-1",
        defaultBaseBranch: "main",
      },
      // Add a second chat, move first chat out & back in, then trash project with chats: "keep"
      // to prove StateIndex threadIdsByProject order parity after ChatMoved round-trip.
      {
        type: "StartChat",
        projectId: "p-gitless",
        threadId: "chat-diff-2",
        turnId: "chat-turn-3",
        userMessageId: "chat-msg-3",
        text: "Second project chat",
        engine: "codex",
      },
      {
        type: "DispatchTurn",
        projectId: "p-gitless",
        threadId: "chat-diff-2",
        turnId: "chat-turn-3",
        engineSessionId: "sess-chat-3",
      },
      {
        type: "CompleteTurn",
        projectId: "p-gitless",
        threadId: "chat-diff-2",
        turnId: "chat-turn-3",
      },
      {
        type: "MoveChat",
        projectId: "p-gitless",
        threadId: "chat-diff-1",
        destination: { kind: "unfiled" },
      },
      {
        type: "MoveChat",
        projectId: CHAT_SCOPE,
        threadId: "chat-diff-1",
        destination: { kind: "project", projectId: "p-gitless" },
      },
      {
        type: "ManageLibraryItem",
        projectId: "p-gitless",
        target: { kind: "project" },
        action: { kind: "trash", chats: "keep" },
        expectedVersion: 0,
      },
      // Promote unfiled chat into a brand-new project (exercises MoveChat destination.kind === "new")
      {
        type: "MoveChat",
        projectId: CHAT_SCOPE,
        threadId: "chat-diff-1",
        destination: {
          kind: "new",
          projectId: "p-promoted",
          primaryThreadId: "coord-promoted",
          name: "Promoted Project",
        },
      },
    ];

    for (const cmd of commands) {
      step(cmd);
    }

    // Also verify MainChatMigrated maintains StateIndex (coordinatorThreadIdByProject & pendingInboxByThread)
    const migratedCoordinator = newConversation(
      {
        id: "coord-1-migrated",
        projectId: "p1",
        role: "coordinator",
        preferredEngine: "claude",
        title: "Coordinator",
      },
      harness.getNow() + 100,
    );
    const migrateEvent = {
      eventId: "ev-migrate-main",
      projectId: "p1",
      repoId: null,
      aggregateKind: "thread" as const,
      aggregateId: "coord-1",
      eventType: "MainChatMigrated" as const,
      eventVersion: 1,
      commandId: "cmd-migrate-main",
      createdAt: harness.getNow() + 100,
      payload: {
        threadId: "coord-1",
        title: "Old Main Chat",
        coordinator: migratedCoordinator,
        nextChipOrdinal: 3,
        historyThroughSeq: 99,
      },
    };
    const migratedIndexed = applyEventToState(state, migrateEvent);
    const migratedFresh = applyEventToState(structuredClone(state), migrateEvent);
    expect(migratedIndexed).toEqual(migratedFresh);
    // Subsequent EnqueueInboxItem on the migrated coordinator must match unindexed StateIndex identically.
    const postMigrateCmd: Command = {
      type: "EnqueueInboxItem",
      projectId: "p1",
      threadId: "coord-1-migrated",
      itemId: "ib-post-migrate",
      kind: "worker_finished",
      refId: "w1",
      refRev: 2,
      wakes: true,
      summary: "after migration",
    };
    const postCtx = harness.nextCtx();
    let seqA = 0;
    let seqB = 0;
    const postIndexed = decide(migratedIndexed, postMigrateCmd, {
      ...postCtx,
      nextId: () => `pm-${++seqA}`,
    });
    const postFresh = decide(structuredClone(migratedIndexed), postMigrateCmd, {
      ...postCtx,
      nextId: () => `pm-${++seqB}`,
    });
    expect(postIndexed.events).toEqual(postFresh.events);
    expect(postIndexed.nextState).toEqual(postFresh.nextState);
  });

  it("matches canonical state.tasks order for multi-task workers in RecordWorkerFinished and Arena transitions", () => {
    const harness = createSequencedHarness();
    const runDecide = (s: OrchestratorState, cmd: Command): OrchestratorState =>
      decide(s, cmd, harness.nextCtx()).nextState;

    const assertDecideParity = (s: OrchestratorState, cmd: Command) => {
      const ctx = harness.nextCtx();
      let seqA = 0;
      let seqB = 0;
      const indexed = decide(s, cmd, {
        now: ctx.now,
        commandId: ctx.commandId,
        nextId: () => `${ctx.commandId}-a-${++seqA}`,
      });
      const fresh = decide(structuredClone(s), cmd, {
        now: ctx.now,
        commandId: ctx.commandId,
        nextId: () => `${ctx.commandId}-a-${++seqB}`,
      });
      expect(indexed.events).toEqual(fresh.events);
      expect(indexed.outboxEffects).toEqual(fresh.outboxEffects);
      expect(indexed.nextState).toEqual(fresh.nextState);
      return indexed;
    };

    let state = createEmptyOrchestratorState();
    state = runDecide(state, {
      type: "CreateProject",
      projectId: "p1",
      repoId: "r1",
      primaryThreadId: "coord-1",
      name: "P1",
      rootPath: "/tmp/p1-tasks",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    });
    state = runDecide(state, {
      type: "CreateThread",
      projectId: "p1",
      threadId: "w1",
      title: "Worker 1",
      role: "worker",
      origin: "spawned",
      preferredEngine: "codex",
      createWorktree: false,
    });

    // Insert task-A unassigned first, task-B assigned to w1 second, then assign task-A to w1.
    // Canonical state.tasks order is [task-A, task-B], while incremental insertion order is [task-B, task-A].
    const upsertTaskEvent = (
      id: string,
      assignedThreadId: string | null,
      status: "in_progress" | "cancelled",
    ): DomainEvent => {
      const ctx = harness.nextCtx();
      return {
        eventId: ctx.nextId(),
        projectId: "p1",
        repoId: null,
        aggregateKind: "task",
        aggregateId: id,
        eventType: "TaskUpserted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          task: {
            id,
            projectId: "p1",
            title: id,
            assignedThreadId,
            arenaGroupId: null,
            status,
            createdAt: ctx.now,
            updatedAt: ctx.now,
          },
        },
      };
    };

    state = applyEventToState(state, upsertTaskEvent("task-A", null, "in_progress"));
    state = applyEventToState(state, upsertTaskEvent("task-B", "w1", "cancelled"));
    state = applyEventToState(state, upsertTaskEvent("task-A", "w1", "in_progress"));

    const finished = assertDecideParity(state, {
      type: "RecordWorkerFinished",
      projectId: "p1",
      workerThreadId: "w1",
      status: "done",
      summary: "completed work",
    });
    // Must pick canonical task-A (in_progress -> review), NOT task-B (cancelled).
    expect(finished.nextState.tasks["task-A"]?.status).toBe("review");
    expect(finished.nextState.tasks["task-B"]?.status).toBe("cancelled");

    // Arena winner, loser, and discard transitions must also follow canonical state.tasks order.
    state = applyEventToState(state, upsertTaskEvent("task-early-aw1", null, "in_progress"));
    state = applyEventToState(state, upsertTaskEvent("task-early-aw2", null, "in_progress"));
    state = runDecide(state, {
      type: "StartArena",
      projectId: "p1",
      arenaGroupId: "arena-order",
      sourceThreadId: "coord-1",
      sourceSeq: 1,
      title: "Arena Order",
      prompt: "compare",
      baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      contextVersion: 0,
      engines: ["codex", "grok"],
      workerThreadIds: ["aw-1", "aw-2"],
      initialTurnIds: ["at-1", "at-2"],
      initialUserMessageIds: ["am-1", "am-2"],
      taskIds: ["task-arena-aw1", "task-arena-aw2"],
    });
    state = runDecide(state, {
      type: "DispatchTurn",
      projectId: "p1",
      threadId: "aw-1",
      turnId: "at-1",
      engineSessionId: "sess-aw-1",
    });
    state = runDecide(state, {
      type: "CompleteTurn",
      projectId: "p1",
      threadId: "aw-1",
      turnId: "at-1",
    });
    // Now assign the earlier tasks to aw-1 and aw-2 so incremental index has arena tasks before early tasks.
    state = applyEventToState(state, upsertTaskEvent("task-early-aw1", "aw-1", "in_progress"));
    state = applyEventToState(state, upsertTaskEvent("task-early-aw2", "aw-2", "in_progress"));

    const adopted = assertDecideParity(state, {
      type: "AdoptArenaWinner",
      projectId: "p1",
      arenaGroupId: "arena-order",
      winnerThreadId: "aw-1",
      strategy: "merge",
    });
    expect(adopted.nextState.tasks["task-early-aw1"]?.status).toBe("merged");
    expect(adopted.nextState.tasks["task-early-aw2"]?.status).toBe("cancelled");
    expect(adopted.nextState.tasks["task-arena-aw1"]?.status).toBe("in_progress");

    const discarded = assertDecideParity(state, {
      type: "DiscardArena",
      projectId: "p1",
      arenaGroupId: "arena-order",
    });
    expect(discarded.nextState.tasks["task-early-aw1"]?.status).toBe("cancelled");
    expect(discarded.nextState.tasks["task-early-aw2"]?.status).toBe("cancelled");
    expect(discarded.nextState.tasks["task-arena-aw1"]?.status).toBe("in_progress");
  });

  it("avoids NUL-delimited Arena dedup key collisions across projectId and dedupKey", () => {
    const harness = createSequencedHarness();
    let state = createEmptyOrchestratorState();
    const runDecide = (s: OrchestratorState, cmd: Command) => decide(s, cmd, harness.nextCtx());

    state = runDecide(state, {
      type: "CreateProject",
      projectId: "p",
      repoId: "r-a",
      primaryThreadId: "coord-a",
      name: "Project A",
      rootPath: "/tmp/p-nul-a",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    }).nextState;
    state = runDecide(state, {
      type: "CreateProject",
      projectId: "p\0q",
      repoId: "r-b",
      primaryThreadId: "coord-b",
      name: "Project B",
      rootPath: "/tmp/p-nul-b",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    }).nextState;

    const startA: Command = {
      type: "StartArena",
      projectId: "p",
      arenaGroupId: "arena-a",
      sourceThreadId: "coord-a",
      sourceSeq: 1,
      title: "Arena A",
      prompt: "solve A",
      baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      contextVersion: 0,
      dedupKey: "q\0r",
      engines: ["codex"],
      workerThreadIds: ["aw-a1"],
      initialTurnIds: ["at-a1"],
      initialUserMessageIds: ["am-a1"],
    };
    const resA = runDecide(state, startA);
    expect(resA.events.length).toBeGreaterThan(0);
    state = resA.nextState;

    // Different (projectId, dedupKey) pair whose NUL-joined string would previously collide: "p\0q\0r".
    const startB: Command = {
      type: "StartArena",
      projectId: "p\0q",
      arenaGroupId: "arena-b",
      sourceThreadId: "coord-b",
      sourceSeq: 1,
      title: "Arena B",
      prompt: "solve B",
      baseCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      contextVersion: 0,
      dedupKey: "r",
      engines: ["codex"],
      workerThreadIds: ["aw-b1"],
      initialTurnIds: ["at-b1"],
      initialUserMessageIds: ["am-b1"],
    };
    const ctxB = harness.nextCtx();
    let seqA = 0;
    let seqB = 0;
    const resBIndexed = decide(state, startB, {
      now: ctxB.now,
      commandId: ctxB.commandId,
      nextId: () => `nul-${++seqA}`,
    });
    const resBFresh = decide(structuredClone(state), startB, {
      now: ctxB.now,
      commandId: ctxB.commandId,
      nextId: () => `nul-${++seqB}`,
    });
    expect(resBIndexed.events.length).toBeGreaterThan(0);
    expect(resBIndexed.events).toEqual(resBFresh.events);
    expect(resBIndexed.nextState).toEqual(resBFresh.nextState);
    state = resBIndexed.nextState;

    // True duplicates for both pairs must still deduplicate on cached and rebuilt indexes.
    const dupAIndexed = decide(
      state,
      { ...startA, arenaGroupId: "arena-a-dup" },
      harness.nextCtx(),
    );
    const dupAFresh = decide(
      structuredClone(state),
      { ...startA, arenaGroupId: "arena-a-dup" },
      harness.nextCtx(),
    );
    expect(dupAIndexed.events).toEqual([]);
    expect(dupAFresh.events).toEqual([]);

    const dupBIndexed = decide(
      state,
      { ...startB, arenaGroupId: "arena-b-dup" },
      harness.nextCtx(),
    );
    const dupBFresh = decide(
      structuredClone(state),
      { ...startB, arenaGroupId: "arena-b-dup" },
      harness.nextCtx(),
    );
    expect(dupBIndexed.events).toEqual([]);
    expect(dupBFresh.events).toEqual([]);

    // Updating arena-a's dedupKey must delete only ("p", "q\0r") and keep ("p\0q", "r") intact.
    const arenaA = state.arenas["arena-a"];
    expect(arenaA).toBeDefined();
    if (arenaA) {
      const updateCtx = harness.nextCtx();
      const updatedState = applyEventToState(state, {
        eventId: updateCtx.nextId(),
        projectId: "p",
        repoId: "r-a",
        aggregateKind: "arena",
        aggregateId: arenaA.id,
        eventType: "ArenaUpdated",
        eventVersion: 1,
        commandId: updateCtx.commandId,
        createdAt: updateCtx.now,
        payload: { arena: { ...arenaA, dedupKey: "new-key" } },
      });
      // Old ("p", "q\0r") is now free, while ("p\0q", "r") is still deduplicated.
      const reuseA = decide(
        updatedState,
        {
          ...startA,
          arenaGroupId: "arena-a-reused",
          workerThreadIds: ["aw-a2"],
          initialTurnIds: ["at-a2"],
          initialUserMessageIds: ["am-a2"],
        },
        harness.nextCtx(),
      );
      expect(reuseA.events.length).toBeGreaterThan(0);
      const stillDupB = decide(
        updatedState,
        { ...startB, arenaGroupId: "arena-b-still-dup" },
        harness.nextCtx(),
      );
      expect(stillDupB.events).toEqual([]);
    }
  });

  it("maintains canonical inbox order across DeliverInboxBatch, RequestPermission, RequeueInboxBatch, and coalescing", () => {
    const harness = createSequencedHarness();
    const runDecide = (s: OrchestratorState, cmd: Command): OrchestratorState =>
      decide(s, cmd, harness.nextCtx()).nextState;

    let state = createEmptyOrchestratorState();
    state = runDecide(state, {
      type: "CreateProject",
      projectId: "p1",
      repoId: "r1",
      primaryThreadId: "coord-1",
      name: "P1",
      rootPath: "/tmp/p1-inbox-order",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    });
    state = runDecide(state, {
      type: "CreateSubscription",
      projectId: "p1",
      subscriptionId: "sub-a",
      name: "Sub A",
      enabled: true,
      config: { source: "cron", schedule: "0 9 * * *", prompt: "A" },
    });
    state = runDecide(state, {
      type: "CreateSubscription",
      projectId: "p1",
      subscriptionId: "sub-b",
      name: "Sub B",
      enabled: true,
      config: { source: "cron", schedule: "0 10 * * *", prompt: "B" },
    });
    // Register subscription inbox items in order [ib-a, ib-b].
    state = runDecide(state, {
      type: "RecordSubscriptionTrigger",
      projectId: "p1",
      coordinatorThreadId: "coord-1",
      inboxItemId: "ib-a",
      cursorStateJson: null,
      trigger: {
        subscriptionId: "sub-a",
        source: "cron",
        dedupeKey: "k-a",
        trustLevel: "untrusted",
        summary: "A fired",
        body: "body A",
      },
    });
    state = runDecide(state, {
      type: "RecordSubscriptionTrigger",
      projectId: "p1",
      coordinatorThreadId: "coord-1",
      inboxItemId: "ib-b",
      cursorStateJson: null,
      trigger: {
        subscriptionId: "sub-b",
        source: "cron",
        dedupeKey: "k-b",
        trustLevel: "untrusted",
        summary: "B fired",
        body: "body B",
      },
    });
    state = runDecide(state, {
      type: "SendPrompt",
      projectId: "p1",
      threadId: "coord-1",
      turnId: "t-untrusted",
      userMessageId: "um-u",
      text: "handle triggers",
      triggerKind: "subscription",
      trustLevel: "untrusted",
    });
    state = runDecide(state, {
      type: "DispatchTurn",
      projectId: "p1",
      threadId: "coord-1",
      turnId: "t-untrusted",
      engineSessionId: "sess-u",
    });

    // Deliver in reversed order [ib-b, ib-a].
    state = runDecide(state, {
      type: "DeliverInboxBatch",
      projectId: "p1",
      threadId: "coord-1",
      turnId: "t-untrusted",
      itemIds: ["ib-b", "ib-a"],
    });

    expect(findTurnSubscriptionId(state, "t-untrusted")).toBe("sub-a");
    expect(findTurnSubscriptionId(structuredClone(state), "t-untrusted")).toBe("sub-a");

    const reqPermCmd: Command = {
      type: "RequestPermission",
      projectId: "p1",
      threadId: "coord-1",
      turnId: "t-untrusted",
      permissionId: "perm-u1",
      engineGeneration: 1,
      acpRequestId: "acp-u1",
      toolName: "bash",
      toolKind: "exec",
      inputSummary: "echo hi",
    };
    const permCtx = harness.nextCtx();
    let pSeqA = 0;
    let pSeqB = 0;
    const permIndexed = decide(state, reqPermCmd, {
      now: permCtx.now,
      commandId: permCtx.commandId,
      nextId: () => `perm-${++pSeqA}`,
    });
    const permFresh = decide(structuredClone(state), reqPermCmd, {
      now: permCtx.now,
      commandId: permCtx.commandId,
      nextId: () => `perm-${++pSeqB}`,
    });
    expect(permIndexed.events).toEqual(permFresh.events);
    expect(permIndexed.nextState.permissions["perm-u1"]?.subscriptionId).toBe("sub-a");

    // RequeueInboxBatch must also preserve canonical [ib-a, ib-b] order across cached and fresh.
    const requeueCmd: Command = {
      type: "RequeueInboxBatch",
      projectId: "p1",
      threadId: "coord-1",
      deliveredTurnId: "t-untrusted",
    };
    const reqCtx = harness.nextCtx();
    let rSeqA = 0;
    let rSeqB = 0;
    const reqIndexed = decide(state, requeueCmd, {
      now: reqCtx.now,
      commandId: reqCtx.commandId,
      nextId: () => `req-${++rSeqA}`,
    });
    const reqFresh = decide(structuredClone(state), requeueCmd, {
      now: reqCtx.now,
      commandId: reqCtx.commandId,
      nextId: () => `req-${++rSeqB}`,
    });
    expect(reqIndexed.events).toEqual(reqFresh.events);
    const reqEv = reqIndexed.events[0];
    expect(reqEv?.eventType).toBe("InboxBatchRequeued");
    if (reqEv?.eventType === "InboxBatchRequeued") {
      expect(reqEv.payload.itemIds).toEqual(["ib-a", "ib-b"]);
    }

    // Out-of-order pending requeue must also keep pendingInboxByThread coalescing order canonical.
    let cState = runDecide(state, {
      type: "EnqueueInboxItem",
      projectId: "p1",
      threadId: "coord-1",
      itemId: "wib-1",
      kind: "worker_finished",
      refId: "w1",
      refRev: 1,
      wakes: true,
    });
    cState = runDecide(cState, {
      type: "DeliverInboxBatch",
      projectId: "p1",
      threadId: "coord-1",
      turnId: "t-deliver-wib1",
      itemIds: ["wib-1"],
    });
    cState = runDecide(cState, {
      type: "EnqueueInboxItem",
      projectId: "p1",
      threadId: "coord-1",
      itemId: "wib-2",
      kind: "worker_finished",
      refId: "w1",
      refRev: 2,
      wakes: true,
    });
    cState = runDecide(cState, {
      type: "RequeueInboxBatch",
      projectId: "p1",
      threadId: "coord-1",
      deliveredTurnId: "t-deliver-wib1",
    });
    const coalesceCmd: Command = {
      type: "EnqueueInboxItem",
      projectId: "p1",
      threadId: "coord-1",
      itemId: "wib-3",
      kind: "worker_finished",
      refId: "w1",
      refRev: 3,
      wakes: true,
    };
    const cCtx = harness.nextCtx();
    let cSeqA = 0;
    let cSeqB = 0;
    const coalIndexed = decide(cState, coalesceCmd, {
      now: cCtx.now,
      commandId: cCtx.commandId,
      nextId: () => `coal-${++cSeqA}`,
    });
    const coalFresh = decide(structuredClone(cState), coalesceCmd, {
      now: cCtx.now,
      commandId: cCtx.commandId,
      nextId: () => `coal-${++cSeqB}`,
    });
    expect(coalIndexed.events).toEqual(coalFresh.events);
    const coalEv = coalIndexed.events[0];
    expect(coalEv?.eventType).toBe("InboxItemEnqueued");
    if (coalEv?.eventType === "InboxItemEnqueued") {
      expect(coalEv.payload.supersededItemIds).toEqual(["wib-1", "wib-2"]);
    }
  });

  it("matches primary coordinator, resetCoordinatorIds, and reviewThreadsByTarget across incremental and rebuilt indexes", () => {
    const harness = createSequencedHarness();
    const runDecide = (s: OrchestratorState, cmd: Command): OrchestratorState =>
      decide(s, cmd, harness.nextCtx()).nextState;

    const assertDecideParity = (s: OrchestratorState, cmd: Command) => {
      const ctx = harness.nextCtx();
      let seqA = 0;
      let seqB = 0;
      const indexed = decide(s, cmd, {
        now: ctx.now,
        commandId: ctx.commandId,
        nextId: () => `${ctx.commandId}-p-${++seqA}`,
      });
      const fresh = decide(structuredClone(s), cmd, {
        now: ctx.now,
        commandId: ctx.commandId,
        nextId: () => `${ctx.commandId}-p-${++seqB}`,
      });
      expect(indexed.events).toEqual(fresh.events);
      expect(indexed.outboxEffects).toEqual(fresh.outboxEffects);
      expect(indexed.nextState).toEqual(fresh.nextState);
      return indexed;
    };

    let state = createEmptyOrchestratorState();
    state = runDecide(state, {
      type: "CreateProject",
      projectId: "p1",
      repoId: "r1",
      primaryThreadId: "coord-1",
      name: "P1",
      rootPath: "/tmp/p1-coord-parity",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    });
    // Add a second coordinator to the same project before MainChatMigrated.
    state = runDecide(state, {
      type: "CreateThread",
      projectId: "p1",
      threadId: "coord-2",
      title: "Secondary Coordinator",
      role: "coordinator",
      origin: "spawned",
      preferredEngine: "claude",
      createWorktree: false,
    });
    state = runDecide(state, {
      type: "CreateThread",
      projectId: "p1",
      threadId: "w1",
      title: "Worker 1",
      role: "worker",
      origin: "spawned",
      preferredEngine: "codex",
      createWorktree: false,
    });

    const migratedCoord = newConversation(
      {
        id: "coord-new",
        projectId: "p1",
        role: "coordinator",
        preferredEngine: "claude",
        title: "Coordinator",
      },
      harness.getNow() + 100,
    );
    const migrateEv: DomainEvent = {
      eventId: "ev-mig-multi",
      projectId: "p1",
      repoId: null,
      aggregateKind: "thread",
      aggregateId: "coord-1",
      eventType: "MainChatMigrated",
      eventVersion: 1,
      commandId: "cmd-mig-multi",
      createdAt: harness.getNow() + 100,
      payload: {
        threadId: "coord-1",
        title: "Old Main Chat",
        coordinator: migratedCoord,
        nextChipOrdinal: 0,
        historyThroughSeq: 10,
      },
    };
    const migratedIndexed = applyEventToState(state, migrateEv);
    const migratedFresh = applyEventToState(structuredClone(state), migrateEv);
    expect(migratedIndexed).toEqual(migratedFresh);

    // RecordWorkerFinished must route its coordinator inbox item to the exact same primary coordinator
    // immediately after MainChatMigrated (incremental) and after full StateIndex rebuild.
    const finished = assertDecideParity(migratedIndexed, {
      type: "RecordWorkerFinished",
      projectId: "p1",
      workerThreadId: "w1",
      status: "done",
      summary: "done after multi-coord migration",
    });
    const inboxEv = finished.events.find((e) => e.eventType === "InboxItemEnqueued");
    expect(inboxEv?.eventType).toBe("InboxItemEnqueued");
    if (inboxEv?.eventType === "InboxItemEnqueued") {
      expect(inboxEv.payload.item.threadId).toBe("coord-2");
    }

    // Repository primary change must emit resetCoordinatorIds in identical canonical order.
    let repoState = runDecide(migratedIndexed, {
      type: "AttachRepository",
      projectId: "p1",
      repoId: "r2",
      rootPath: "/tmp/p1-coord-parity-r2",
      checkoutIdentity: "cid-r2",
      defaultBaseBranch: "main",
    });
    const primaryChanged = assertDecideParity(repoState, {
      type: "SetPrimaryRepository",
      projectId: "p1",
      repoId: "r2",
    });
    const repoEv = primaryChanged.events[0];
    expect(repoEv?.eventType).toBe("PrimaryRepositoryChanged");
    if (repoEv?.eventType === "PrimaryRepositoryChanged") {
      expect(repoEv.payload.resetCoordinatorIds).toEqual(["coord-2", "coord-new"]);
    }

    // reviewThreadsByTarget: re-routing an earlier worker as reviewer must match canonical state.threads order.
    repoState = runDecide(repoState, {
      type: "CreateThread",
      projectId: "p1",
      threadId: "w-rev-a",
      title: "Reviewer A",
      role: "worker",
      origin: "spawned",
      preferredEngine: "codex",
      createWorktree: false,
    });
    repoState = runDecide(repoState, {
      type: "CreateThread",
      projectId: "p1",
      threadId: "w-rev-b",
      title: "Reviewer B",
      role: "worker",
      origin: "spawned",
      preferredEngine: "grok",
      createWorktree: false,
    });
    const routeEvent = (threadId: string, engine: "codex" | "grok"): DomainEvent => {
      const ctx = harness.nextCtx();
      return {
        eventId: ctx.nextId(),
        projectId: "p1",
        repoId: null,
        aggregateKind: "thread",
        aggregateId: threadId,
        eventType: "WorkerRouted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId,
          routing: {
            profileId: `${engine}-review`,
            slot: "review",
            slotReason: "explicit review slot",
            workClass: "standard",
            preset: "balanced",
            policyHash: "policy-hash-test",
            engine,
            model: null,
            effort: null,
            family: engine === "codex" ? "openai" : "xai",
            skipped: [],
            reviewOfThreadId: "w1",
            reviewAuthorFamilies: ["openai"],
            independence: engine === "codex" ? "degraded" : "independent",
          },
        },
      };
    };
    // Route w-rev-b first, then earlier thread w-rev-a so incremental Set order is [w-rev-b, w-rev-a].
    repoState = applyEventToState(repoState, routeEvent("w-rev-b", "grok"));
    repoState = applyEventToState(repoState, routeEvent("w-rev-a", "codex"));
    const switched = assertDecideParity(repoState, {
      type: "SwitchEngine",
      projectId: "p1",
      threadId: "w1",
      engine: "claude",
    });
    const routedIds = switched.events
      .filter((e) => e.eventType === "WorkerRouted")
      .map((e) => e.payload.threadId);
    expect(routedIds).toEqual(["w-rev-a", "w-rev-b"]);
  });

  it("falls back to JSON parsing for unpaired surrogate IDs in MainDb while keeping normal IDs on fast path", () => {
    const dir = createTempDir();
    const db = new MainDb(join(dir, "surrogate.db"));
    const sink = new EventSink(db);
    const harness = createSequencedHarness();
    let state = createEmptyOrchestratorState();

    const commitCmd = (cmd: Command) => {
      const ctx = harness.nextCtx();
      const res = decide(state, cmd, ctx);
      const committed = sink.commit({
        commandId: ctx.commandId,
        commandType: cmd.type,
        projectId: "p-sur",
        events: res.events,
        outboxEffects: res.outboxEffects,
        now: ctx.now,
      });
      state = res.nextState;
      return committed;
    };

    try {
      commitCmd({
        type: "CreateProject",
        projectId: "p-sur",
        repoId: "r-sur",
        primaryThreadId: "coord-sur",
        name: "Surrogate Test",
        rootPath: "/tmp/p-sur",
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      commitCmd({
        type: "CreateThread",
        projectId: "p-sur",
        threadId: "th-1",
        title: "Normal Worker",
        role: "worker",
        origin: "spawned",
        preferredEngine: "codex",
        createWorktree: false,
      });

      // Add unrelated events for other workers to verify fast substring filtering skips them for "th-1".
      for (let i = 0; i < 3; i += 1) {
        const wid = `th-other-${i}`;
        commitCmd({
          type: "CreateThread",
          projectId: "p-sur",
          threadId: wid,
          title: `Other ${i}`,
          role: "worker",
          origin: "spawned",
          preferredEngine: "codex",
          createWorktree: false,
        });
        commitCmd({
          type: "SendPrompt",
          projectId: "p-sur",
          threadId: wid,
          turnId: `turn-other-${i}`,
          userMessageId: `msg-other-${i}`,
          text: `unrelated ${i}`,
        });
      }

      // Commit events for unpaired high & low surrogate thread IDs (JSON.stringify escapes lone surrogates).
      for (const [label, loneId] of [
        ["high", "th-hi-\ud800"],
        ["low", "th-lo-\udc00"],
      ] as const) {
        const baseSeq = db.readLatestSeq("p-sur");
        const createdCtx = harness.nextCtx();
        sink.commit({
          commandId: createdCtx.commandId,
          commandType: "CreateThread",
          projectId: "p-sur",
          now: createdCtx.now,
          outboxEffects: [],
          events: [
            {
              eventId: createdCtx.nextId(),
              projectId: "p-sur",
              repoId: "r-sur",
              aggregateKind: "thread",
              aggregateId: loneId,
              eventType: "ThreadCreated",
              eventVersion: 2,
              commandId: createdCtx.commandId,
              createdAt: createdCtx.now,
              payload: {
                thread: {
                  id: loneId,
                  projectId: "p-sur",
                  repoId: "r-sur",
                  role: "worker",
                  origin: "spawned",
                  arenaGroupId: null,
                  parentThreadId: null,
                  forkFromSeq: null,
                  title: `Lone ${label}`,
                  preferredEngine: "codex",
                  preferredModel: null,
                  preferredEffort: null,
                  status: "idle",
                  remindAt: null,
                  remindNote: null,
                  finishSummary: null,
                  finishNextSteps: null,
                  latestCheckpointSummary: null,
                  latestCheckpointRef: `refs/anyprojects/checkpoints/${label}/cp-1`,
                  conflictThreadIds: [],
                  revision: 0,
                  createdAt: createdCtx.now,
                  updatedAt: createdCtx.now,
                },
              },
            },
          ],
        });

        const turnId = `turn-lone-${label}`;
        const msgId = `msg-lone-${label}`;
        const turnCtx = harness.nextCtx();
        sink.commit({
          commandId: turnCtx.commandId,
          commandType: "SendPrompt",
          projectId: "p-sur",
          now: turnCtx.now,
          outboxEffects: [],
          events: [
            {
              eventId: turnCtx.nextId(),
              projectId: "p-sur",
              repoId: null,
              aggregateKind: "turn",
              aggregateId: turnId,
              eventType: "TurnRequested",
              eventVersion: 1,
              commandId: turnCtx.commandId,
              createdAt: turnCtx.now,
              payload: {
                turn: {
                  id: turnId,
                  threadId: loneId,
                  engineSessionId: null,
                  triggerKind: "user",
                  trustLevel: "trusted",
                  status: "requested",
                  ordinal: 1,
                  preambleBlobSha256: null,
                  startCheckpointRef: null,
                  endCheckpointRef: null,
                  errorKind: null,
                  errorDetail: null,
                  startedAt: turnCtx.now,
                  endedAt: null,
                },
              },
            },
            {
              eventId: turnCtx.nextId(),
              projectId: "p-sur",
              repoId: null,
              aggregateKind: "turn",
              aggregateId: turnId,
              eventType: "MessageStarted",
              eventVersion: 1,
              commandId: turnCtx.commandId,
              createdAt: turnCtx.now,
              payload: {
                ordinal: 0,
                item: {
                  kind: "message",
                  id: msgId,
                  threadId: loneId,
                  turnId,
                  role: "user",
                  status: "complete",
                  text: `hello lone ${label}`,
                  ordinal: 0,
                  createdAt: turnCtx.now,
                },
              },
            },
          ],
        });

        const maxSeq = db.readLatestSeq("p-sur");
        expect(db.resolveThreadCheckpointAtSeq("p-sur", loneId, maxSeq)).toBe(
          `refs/anyprojects/checkpoints/${label}/cp-1`,
        );
        expect(db.hasThreadActivityAfterSeq("p-sur", loneId, baseSeq)).toBe(true);
        const timeline = db.reconstructThreadHistoryUpToSeq("p-sur", loneId, maxSeq);
        expect(timeline.messages).toHaveLength(1);
        expect(timeline.messages[0]?.text).toBe(`hello lone ${label}`);
      }

      // Normal ID ("th-1") must remain on the fast substring path (0 JSON.parse calls for unrelated rows).
      const latestSeq = db.readLatestSeq("p-sur");
      const parseSpy = vi.spyOn(JSON, "parse");
      try {
        expect(db.hasThreadActivityAfterSeq("p-sur", "th-1", 0)).toBe(false);
        expect(db.reconstructThreadHistoryUpToSeq("p-sur", "th-1", latestSeq).messages).toEqual([]);
        expect(parseSpy).not.toHaveBeenCalled();
      } finally {
        parseSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it("uses unified SQLite BINARY worktree tie-breaking and primary precedence across state, summaries, and workspace snapshots", () => {
    const dir = createTempDir();
    const db = new MainDb(join(dir, "worktree-order.db"));
    const sink = new EventSink(db);
    const harness = createSequencedHarness();
    let state = createEmptyOrchestratorState();

    const commitCmd = (cmd: Command) => {
      const ctx = harness.nextCtx();
      const res = decide(state, cmd, ctx);
      sink.commit({
        commandId: ctx.commandId,
        commandType: cmd.type,
        projectId: "p-wt",
        events: res.events,
        outboxEffects: res.outboxEffects,
        now: ctx.now,
      });
      state = res.nextState;
    };

    try {
      const primaryRepoId = "~repo-primary";
      const unicodeE000RepoId = "repo-\uE000";
      const unicode10000RepoId = "repo-\u{10000}";
      const mixedUpperRepoId = "repo-B";
      const mixedLowerRepoId = "repo-a";

      // Confirm JS UTF-16 `<` genuinely disagrees with SQLite BINARY for U+E000 vs U+10000,
      // and primaryRepoId sorts strictly after both in SQLite BINARY (UTF-8) and UTF-16 order.
      expect(unicode10000RepoId < unicodeE000RepoId).toBe(true);
      expect(
        Buffer.compare(Buffer.from(unicodeE000RepoId, "utf8"), Buffer.from(primaryRepoId, "utf8")),
      ).toBeLessThan(0);
      expect(
        Buffer.compare(Buffer.from(unicode10000RepoId, "utf8"), Buffer.from(primaryRepoId, "utf8")),
      ).toBeLessThan(0);
      expect(unicodeE000RepoId < primaryRepoId).toBe(true);
      expect(unicode10000RepoId < primaryRepoId).toBe(true);

      commitCmd({
        type: "CreateProject",
        projectId: "p-wt",
        repoId: primaryRepoId,
        primaryThreadId: "coord-wt",
        name: "Worktree Tie-Break",
        rootPath: "/tmp/p-wt-primary",
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      for (const [repoId, rootPath] of [
        [unicode10000RepoId, "/tmp/p-wt-10000"],
        [unicodeE000RepoId, "/tmp/p-wt-e000"],
        [mixedLowerRepoId, "/tmp/p-wt-a"],
        [mixedUpperRepoId, "/tmp/p-wt-B"],
      ] as const) {
        commitCmd({
          type: "AttachRepository",
          projectId: "p-wt",
          repoId,
          rootPath,
          checkoutIdentity: `cid-${repoId}`,
          defaultBaseBranch: "main",
        });
      }
      commitCmd({
        type: "CreateThread",
        projectId: "p-wt",
        threadId: "w-unicode",
        title: "Unicode Worktree Worker",
        role: "worker",
        origin: "spawned",
        preferredEngine: "codex",
        createWorktree: false,
      });
      commitCmd({
        type: "CreateThread",
        projectId: "p-wt",
        threadId: "w-ascii",
        title: "Mixed-Case ASCII Worktree Worker",
        role: "worker",
        origin: "spawned",
        preferredEngine: "codex",
        createWorktree: false,
      });

      // Insert non-primary worktrees with U+10000 before U+E000, and lowercase before uppercase.
      db.upsertThreadWorktree({
        threadId: "w-unicode",
        repoId: unicode10000RepoId,
        worktreePath: "/tmp/wt-10000",
        branchName: "branch-10000",
        baseBranch: "main",
        baseCommit: "1111111111111111111111111111111111111111",
      });
      db.upsertThreadWorktree({
        threadId: "w-unicode",
        repoId: unicodeE000RepoId,
        worktreePath: "/tmp/wt-e000",
        branchName: "branch-e000",
        baseBranch: "main",
        baseCommit: "2222222222222222222222222222222222222222",
      });
      db.upsertThreadWorktree({
        threadId: "w-ascii",
        repoId: mixedLowerRepoId,
        worktreePath: "/tmp/wt-a",
        branchName: "branch-a",
        baseBranch: "main",
        baseCommit: "3333333333333333333333333333333333333333",
      });
      db.upsertThreadWorktree({
        threadId: "w-ascii",
        repoId: mixedUpperRepoId,
        worktreePath: "/tmp/wt-B",
        branchName: "branch-B",
        baseBranch: "main",
        baseCommit: "4444444444444444444444444444444444444444",
      });

      const assertSelectedWorktree = (
        threadId: string,
        expectedRepoId: string,
        expectedBranch: string,
      ) => {
        const recovered = db.readOrchestratorState();
        const scopedSnap = db.readWorkspaceSnapshot("p-wt").state;
        const globalSnap = db.readWorkspaceSnapshot("").state;
        const allSummaries = db.readAllThreadSummaries();
        const singleSummaries = db.readThreadSummariesByIds([threadId]);
        const multiSummaries = db.readThreadSummariesByIds([threadId, "coord-wt"]);

        expect(recovered.worktrees[threadId]?.repoId).toBe(expectedRepoId);
        expect(recovered.worktrees[threadId]?.branchName).toBe(expectedBranch);
        expect(scopedSnap.worktrees?.[threadId]?.repoId).toBe(expectedRepoId);
        expect(scopedSnap.worktrees?.[threadId]?.branchName).toBe(expectedBranch);
        expect(globalSnap.worktrees?.[threadId]?.repoId).toBe(expectedRepoId);
        expect(globalSnap.worktrees?.[threadId]?.branchName).toBe(expectedBranch);
        expect(scopedSnap.threadSummaries?.[threadId]?.worktreeBranch).toBe(expectedBranch);
        expect(globalSnap.threadSummaries?.[threadId]?.worktreeBranch).toBe(expectedBranch);
        expect(allSummaries[threadId]?.worktreeBranch).toBe(expectedBranch);
        expect(singleSummaries[0]?.worktreeBranch).toBe(expectedBranch);
        expect(multiSummaries.find((s) => s.id === threadId)?.worktreeBranch).toBe(expectedBranch);
      };

      // SQLite BINARY (UTF-8) orders U+E000 < U+10000 and 'B' (0x42) < 'a' (0x61).
      assertSelectedWorktree("w-unicode", unicodeE000RepoId, "branch-e000");
      assertSelectedWorktree("w-ascii", mixedUpperRepoId, "branch-B");

      // Primary repository must still override lower-ordered non-primary repository IDs everywhere.
      db.upsertThreadWorktree({
        threadId: "w-unicode",
        repoId: primaryRepoId,
        worktreePath: "/tmp/wt-primary",
        branchName: "branch-primary",
        baseBranch: "main",
        baseCommit: "5555555555555555555555555555555555555555",
      });
      assertSelectedWorktree("w-unicode", primaryRepoId, "branch-primary");
    } finally {
      db.close();
    }
  });
});

describe("Prompt Composer Edge Cases & Unsorted Input Determinism", () => {
  it("produces identical composeRehydrationPacket output for sorted vs reversed/shuffled inputs (inline and spill)", () => {
    const messages: RehydrationMessageEntry[] = [];
    const toolCalls: RehydrationToolCallEntry[] = [];
    let ord = 0;
    for (let t = 0; t < 60; t += 1) {
      const turnId = `turn-${t}`;
      messages.push({
        id: `u-${t}`,
        turnId,
        role: "user",
        status: "complete",
        text: `User prompt ${t}: inspect   whitespace\n\nlines`,
        ordinal: ord++,
      });
      messages.push({
        id: `a-${t}-1`,
        turnId,
        role: "assistant",
        status: "complete",
        text: `Assistant part 1 for turn ${t}.`,
        ordinal: ord++,
      });
      messages.push({
        id: `a-${t}-2`,
        turnId,
        role: "assistant",
        status: "complete",
        text: `Assistant part 2 for turn ${t} with summary details.`,
        ordinal: ord++,
      });
      toolCalls.push({
        turnId,
        toolName: "edit_file",
        toolKind: "edit",
        status: "completed",
        inputSummary: `src/file-${t}.ts`,
        ordinal: ord++,
      });
    }

    const unsortedMessages = [...messages].reverse();
    const unsortedTools = [...toolCalls].reverse();

    const baseInput = {
      threadId: "th-det",
      threadTitle: "Determinism Test",
      role: "worker" as const,
      generation: 3,
      targetEngine: "codex" as const,
      previousEngine: "claude" as const,
      reason: "engine_switch" as const,
      contractVersion: 1,
      contextVersion: 4,
      contextSnapshotText: "Shared context",
      taskDefinition: "Refactor cleanly",
    };

    const sortedSpill = composeRehydrationPacket({
      ...baseInput,
      messages,
      toolCalls,
      maxDigestChars: 2_500,
      spillFilePath: "/tmp/spill-det.txt",
    });
    const unsortedSpill = composeRehydrationPacket({
      ...baseInput,
      messages: unsortedMessages,
      toolCalls: unsortedTools,
      maxDigestChars: 2_500,
      spillFilePath: "/tmp/spill-det.txt",
    });
    expect(sortedSpill.spilled).toBe(true);
    expect(unsortedSpill).toEqual(sortedSpill);

    const sortedInline = composeRehydrationPacket({
      ...baseInput,
      messages,
      toolCalls,
      maxDigestChars: 200_000,
    });
    const unsortedInline = composeRehydrationPacket({
      ...baseInput,
      messages: unsortedMessages,
      toolCalls: unsortedTools,
      maxDigestChars: 200_000,
    });
    expect(sortedInline.spilled).toBe(false);
    expect(unsortedInline).toEqual(sortedInline);
  });

  it("produces identical composeBriefPacket output for sorted vs unsorted coordinator messages with truncation", () => {
    const coordinatorMessages: BriefCoordinatorMessageEntry[] = [];
    for (let t = 0; t < 40; t += 1) {
      coordinatorMessages.push(
        {
          id: `cu-${t}`,
          turnId: `ct-${t}`,
          role: "user",
          text: `Question ${t} `.repeat(10),
          ordinal: t * 2,
          seq: t * 2 + 1,
        },
        {
          id: `ca-${t}`,
          turnId: `ct-${t}`,
          role: "assistant",
          text: `Answer ${t} `.repeat(10),
          ordinal: t * 2 + 1,
          seq: t * 2 + 2,
        },
      );
    }
    const unsorted = [...coordinatorMessages].reverse();

    const a = composeBriefPacket({
      workerThreadId: "w-brief",
      workerTitle: "Side Task",
      contractVersion: 1,
      contextVersion: 2,
      contextSnapshotText: "Context",
      btwPrompt: "Check edge cases",
      coordinatorMessages,
      maxCoordinatorContextChars: 1200,
      baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    const b = composeBriefPacket({
      workerThreadId: "w-brief",
      workerTitle: "Side Task",
      contractVersion: 1,
      contextVersion: 2,
      contextSnapshotText: "Context",
      btwPrompt: "Check edge cases",
      coordinatorMessages: unsorted,
      maxCoordinatorContextChars: 1200,
      baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

    expect(a.packet).toBe(b.packet);
    expect(a.includedCoordinatorMessages).toBe(b.includedCoordinatorMessages);
    expect(a.includedCoordinatorMessages).toBeGreaterThan(0);
    expect(a.includedCoordinatorMessages).toBeLessThan(coordinatorMessages.length);
    expect(a.truncatedCoordinatorContext).toBe(true);
    expect(b.truncatedCoordinatorContext).toBe(true);
  });

  it("composes chat role, repositoryContext, and workspace rehydration/brief prompts deterministically", () => {
    const turnPrompt = composeTurnPrompt({
      role: "chat",
      caps: { ...deriveEngineCaps("antigravity", { protocolVersion: 1 }), systemPrompt: "append" },
      contractVersion: 1,
      contextVersion: 2,
      injected: null,
      contextSnapshotText: "  Shared project goal  ",
      inboxSummaryLines: [],
      previousTurnInterrupted: true,
      previousInterruptReason: "  daemon_restarted  ",
      workspace: true,
      repositoryContext: '[Project resources] [{"repoId":"r1"}]',
      userText: "Summarize repo status",
    });
    expect(turnPrompt.preamble).toContain("private workspace");
    expect(turnPrompt.preamble).toContain("check workspace files before continuing.");
    expect(turnPrompt.preamble).toContain("(reason: daemon_restarted)");
    expect(turnPrompt.preamble).toContain('[Project resources] [{"repoId":"r1"}]');
    expect(turnPrompt.systemPromptAppend).toContain("Do not call finish or checkpoint.");

    const wsRehydration = composeRehydrationPacket({
      threadId: "chat-ws",
      threadTitle: "Workspace Chat",
      role: "chat",
      generation: 2,
      targetEngine: "claude",
      reason: "engine_switch",
      contractVersion: 1,
      contextVersion: 0,
      contextSnapshotText: null,
      taskDefinition: "  Draft plan  ",
      messages: [],
      gitDiffStat: "should be ignored in workspace mode",
      gitStatusShort: "M ignored.ts",
      workspace: true,
      previousTurnInterrupted: true,
      previousInterruptReason: "  crash  ",
    });
    expect(wsRehydration.packet).toContain(
      "## 4. Filesystem State\nPrivate workspace. No Git history or checkpoints.",
    );
    expect(wsRehydration.packet).not.toContain("should be ignored in workspace mode");
    expect(wsRehydration.packet).toContain(
      "check workspace files before continuing. (reason: crash)",
    );
  });

  it("supports narrow point queries, push indexes, and lazy JournalDb flush/delete skipping", () => {
    const db = new MainDb(":memory:");
    const journal = new JournalDb(":memory:");
    try {
      // Phase 5/6 narrow device & push point lookups
      db.insertDeviceToken({
        id: "dev-active",
        deviceName: "Active Phone",
        scope: "full",
        tokenHash: "hash-active",
        tokenPrefix: "ap_act",
        authMethod: "e2ee_key",
        publicKeySpki: "pub-active",
        routeHintKeyHex: "00".repeat(32),
        createdAt: 100,
        expiresAt: 10_000,
        lastUsedAt: null,
        revokedAt: null,
      });
      db.insertDeviceToken({
        id: "dev-expired",
        deviceName: "Expired Phone",
        scope: "supervisor",
        tokenHash: "hash-expired",
        tokenPrefix: "ap_exp",
        createdAt: 100,
        expiresAt: 500,
        lastUsedAt: null,
        revokedAt: null,
      });
      expect(db.isDeviceTokenActive("dev-active", 1000)).toBe(true);
      expect(db.isDeviceTokenActive("dev-expired", 1000)).toBe(false);
      expect(db.isDeviceTokenActive("missing", 1000)).toBe(false);
      const records = db.listPairedDeviceRecords();
      expect(records.map((r) => r.id)).toContain("dev-active");
      expect("tokenHash" in (records[0] ?? {})).toBe(false);

      db.upsertPushSubscription({
        deviceId: "dev-active",
        platform: "ios",
        pushToken: "tok-1",
        privacyMode: "summary",
        filter: {
          untrustedApproval: true,
          permissionRequested: true,
          workerFinished: true,
          workerFailed: true,
          quotaFailover: true,
          reminderTriggered: true,
          conflictDetected: true,
        },
        relayUrl: "https://relay.example.com",
        updatedAt: 200,
      });
      const sub = db.getActivePushSubscription("dev-active", "tok-1", 1000);
      expect(sub?.deviceId).toBe("dev-active");
      expect(sub?.pushToken).toBe("tok-1");
      expect(db.getActivePushSubscription("dev-active", "tok-missing", 1000)).toBeNull();

      // Verify device_push_subscriptions index query plans
      const planRows = db.reader
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM device_push_subscriptions WHERE device_id = ? ORDER BY updated_at DESC",
        )
        .all("dev-active") as { readonly detail: string }[];
      expect(planRows.map((r) => r.detail).join(" ")).toContain("idx_push_subs_device_updated");
      const tokenPlanRows = db.reader
        .prepare("EXPLAIN QUERY PLAN SELECT * FROM device_push_subscriptions WHERE push_token = ?")
        .all("tok-1") as { readonly detail: string }[];
      expect(tokenPlanRows.map((r) => r.detail).join(" ")).toContain("idx_push_subs_token");

      // Thread point queries: hasMultipleMessagesForThread, listRecentMessageExcerptsForThread, getLatestEndCheckpointRefForThread
      const sink = new EventSink(db);
      const harness = createSequencedHarness();
      let state = createEmptyOrchestratorState();
      const runCmd = (cmd: Command, projectId: string) => {
        const ctx = harness.nextCtx();
        const res = decide(state, cmd, ctx);
        sink.commit({
          commandId: ctx.commandId,
          commandType: cmd.type,
          projectId,
          events: res.events,
          outboxEffects: res.outboxEffects,
          now: ctx.now,
        });
        state = res.nextState;
      };
      runCmd(
        {
          type: "CreateProject",
          projectId: "proj-pt",
          repoId: "repo-pt",
          primaryThreadId: "coord-pt",
          name: "Point",
          rootPath: "/tmp/point",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "codex",
          defaultWorkerEngine: "claude",
        },
        "proj-pt",
      );
      expect(db.hasMultipleMessagesForThread("coord-pt")).toBe(false);
      expect(db.getLatestEndCheckpointRefForThread("coord-pt")).toBeNull();
      runCmd(
        {
          type: "SendPrompt",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          userMessageId: "m1",
          text: "first ".repeat(100),
        },
        "proj-pt",
      );
      expect(db.hasMultipleMessagesForThread("coord-pt")).toBe(false);
      runCmd(
        {
          type: "DispatchTurn",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          engineSessionId: null,
          startCheckpointRef: "refs/anyprojects/checkpoints/coord-pt/start",
        },
        "proj-pt",
      );
      runCmd(
        {
          type: "StartMessage",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          messageId: "m2",
          role: "assistant",
        },
        "proj-pt",
      );
      runCmd(
        {
          type: "CompleteMessage",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          messageId: "m2",
          text: "reply-two",
        },
        "proj-pt",
      );
      const emojiText = "🚀".repeat(400);
      runCmd(
        {
          type: "StartMessage",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          messageId: "m-emoji",
          role: "assistant",
        },
        "proj-pt",
      );
      runCmd(
        {
          type: "CompleteMessage",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          messageId: "m-emoji",
          text: emojiText,
        },
        "proj-pt",
      );
      const nulShortText = "abc\u0000def";
      const nulLongText = `${"x".repeat(12)}\u0000${"y".repeat(20)}`;
      runCmd(
        {
          type: "StartMessage",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          messageId: "m-nul-short",
          role: "assistant",
        },
        "proj-pt",
      );
      runCmd(
        {
          type: "CompleteMessage",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          messageId: "m-nul-short",
          text: nulShortText,
        },
        "proj-pt",
      );
      runCmd(
        {
          type: "StartMessage",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          messageId: "m-nul-long",
          role: "assistant",
        },
        "proj-pt",
      );
      runCmd(
        {
          type: "CompleteMessage",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          messageId: "m-nul-long",
          text: nulLongText,
        },
        "proj-pt",
      );
      runCmd(
        {
          type: "CompleteTurn",
          projectId: "proj-pt",
          threadId: "coord-pt",
          turnId: "t1",
          endCheckpointRef: "refs/anyprojects/checkpoints/coord-pt/end",
        },
        "proj-pt",
      );
      expect(db.hasMultipleMessagesForThread("coord-pt")).toBe(true);
      expect(db.getLatestEndCheckpointRefForThread("coord-pt")).toBe(
        "refs/anyprojects/checkpoints/coord-pt/end",
      );
      const excerpts = db.listRecentMessageExcerptsForThread("coord-pt", 5, 20);
      expect(excerpts).toHaveLength(5);
      expect(excerpts[0]?.id).toBe("m1");
      expect(excerpts[0]?.excerpt).toBe(`${"first ".repeat(100).slice(0, 20)}…`);
      expect(excerpts[1]?.excerpt).toBe("reply-two");
      // Emoji / surrogate-pair excerpt matches JS UTF-16 length semantics
      const emojiExcerpts = db.listRecentMessageExcerptsForThread("coord-pt", 3, 400);
      expect(emojiExcerpts[0]?.excerpt).toBe(`${emojiText.slice(0, 400)}…`);
      // Embedded NUL characters are preserved verbatim (SQLite substr() stops at NUL without fallback)
      expect(emojiExcerpts[1]?.excerpt).toBe(nulShortText);
      expect(excerpts[3]?.excerpt).toBe(nulShortText);
      expect(excerpts[4]?.excerpt).toBe(`${nulLongText.slice(0, 20)}…`);

      // JournalDb lazy getText & unpersisted delete skip
      let getTextCalls = 0;
      journal.recordInflight({
        messageId: "j-short",
        threadId: "coord-pt",
        turnId: "t1",
        text: "",
        getText: () => {
          getTextCalls += 1;
          return "never-flushed";
        },
      });
      // Deleting before flush skips getText and SQLite DELETE
      journal.deleteMessage("j-short");
      expect(getTextCalls).toBe(0);
      expect(journal.listAll()).toHaveLength(0);

      journal.recordInflight({
        messageId: "j-flushed",
        threadId: "coord-pt",
        turnId: "t1",
        text: "",
        getText: () => {
          getTextCalls += 1;
          return "persisted-lazy-text";
        },
      });
      journal.flushNow();
      expect(getTextCalls).toBe(1);
      expect(journal.listAll()[0]?.text).toBe("persisted-lazy-text");
      journal.deleteByTurn("t1");
      expect(journal.listAll()).toHaveLength(0);
    } finally {
      journal.close();
      db.close();
    }
  });

  it("uses covering indexes for blob/receipt maintenance and avoids full-table scans on startup state recovery", () => {
    const db = new MainDb(":memory:");
    try {
      const explain = (sql: string, ...params: unknown[]): string =>
        (db.reader.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(" | ");

      const pruneBlobsPlan = explain(
        `SELECT b.rowid
         FROM blobs b
         WHERE b.created_at < ?
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.preamble_blob_sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.output_blob_sha256 = b.sha256)
         ORDER BY b.created_at ASC
         LIMIT ?`,
        1_000_000,
        128,
      );
      expect(pruneBlobsPlan).toContain("USING COVERING INDEX idx_blobs_created_sha");
      expect(pruneBlobsPlan).not.toContain("TEMP B-TREE");

      const pruneReceiptsPlan = explain(
        `SELECT rowid
         FROM command_receipts
         WHERE created_at < ?
           AND rowid NOT IN (
             SELECT rowid FROM command_receipts ORDER BY created_at DESC, rowid DESC LIMIT ?
           )
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
        1_000_000,
        1000,
        1000,
      );
      expect(pruneReceiptsPlan).toContain("USING COVERING INDEX idx_command_receipts_created");
      expect(pruneReceiptsPlan).not.toContain("TEMP B-TREE");

      const reverseTurnPlan = explain(
        `SELECT seq, payload_json FROM event_log
         WHERE event_type = 'TurnRequested' AND project_id = ?
         ORDER BY seq DESC`,
        "proj-1",
      );
      expect(reverseTurnPlan).toContain("USING INDEX idx_event_log_type_project_seq");
      expect(reverseTurnPlan).not.toContain("TEMP B-TREE");

      const splitMessagesPlan = explain(
        `SELECT * FROM messages WHERE thread_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(["th-1", "th-2"]),
      );
      expect(splitMessagesPlan).toContain("USING INDEX idx_messages_thread_ord");
      expect(splitMessagesPlan).not.toContain("SCAN messages");

      const splitToolCallsPlan = explain(
        `SELECT * FROM tool_calls WHERE thread_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(["th-1", "th-2"]),
      );
      expect(splitToolCallsPlan).toContain("USING INDEX idx_tool_calls_thread_ord");
      expect(splitToolCallsPlan).not.toContain("SCAN tool_calls");
    } finally {
      db.close();
    }
  });

  it("preserves exact autonomous counters and pending failovers under reverse early-exit and candidate-scoped recovery", () => {
    const db = new MainDb(":memory:");
    const sink = new EventSink(db);
    try {
      let state = createEmptyOrchestratorState();
      let seqCounter = 0;
      const now = 1_750_000_000_000;
      const commitCmd = (command: Parameters<typeof decide>[1], projectId: string) => {
        seqCounter += 1;
        const result = decide(state, command, {
          commandId: `cmd-rev-${seqCounter}`,
          now: now + seqCounter * 100,
          nextId: () => `id-rev-${seqCounter}-${Math.random().toString(36).slice(2, 8)}`,
        });
        sink.commit({
          commandId: `cmd-rev-${seqCounter}`,
          commandType: command.type,
          projectId,
          now: now + seqCounter * 100,
          events: result.events,
          outboxEffects: result.outboxEffects,
        });
        state = result.nextState;
      };

      // Create two projects with maxAutonomousTurns = 5
      for (const idx of [1, 2]) {
        commitCmd(
          {
            type: "CreateProject",
            projectId: `p-rev-${idx}`,
            name: `Proj ${idx}`,
            rootPath: `/tmp/rev-${idx}`,
            repoId: `r-rev-${idx}`,
            defaultBaseBranch: "main",
            primaryThreadId: `coord-rev-${idx}`,
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
          `p-rev-${idx}`,
        );
        commitCmd(
          {
            type: "UpdateProjectSettings",
            projectId: `p-rev-${idx}`,
            maxAutonomousTurns: 5,
          },
          `p-rev-${idx}`,
        );
      }

      // Insert raw event_log scenarios testing MainChatMigrated, Paused/Resumed, user reset,
      // and legacy/current FailoverSuggested & FailoverResolved clearance rules.
      const insertEvent = (
        projectId: string,
        aggregateKind: string,
        aggregateId: string,
        eventType: string,
        payload: Record<string, unknown>,
      ) => {
        seqCounter += 1;
        db.writer
          .prepare(
            `INSERT INTO event_log
             (event_id, project_id, repo_id, aggregate_kind, aggregate_id, event_type, event_version, command_id, payload_json, created_at)
             VALUES (?, ?, NULL, ?, ?, ?, 1, ?, ?, ?)`,
          )
          .run(
            `ev-raw-${seqCounter}`,
            projectId,
            aggregateKind,
            aggregateId,
            eventType,
            `cmd-raw-${seqCounter}`,
            JSON.stringify(payload),
            now + seqCounter * 10,
          );
      };

      // Project 1: oldCoord user -> oldCoord inbox -> MainChatMigrated(oldCoord) -> oldCoord user (ignored!) -> coord-rev-1 inbox
      insertEvent("p-rev-1", "turn", "t-old-u", "TurnRequested", {
        turn: {
          id: "t-old-u",
          threadId: "old-coord-1",
          triggerKind: "user",
          trustLevel: "trusted",
        },
      });
      insertEvent("p-rev-1", "turn", "t-old-i1", "TurnRequested", {
        turn: {
          id: "t-old-i1",
          threadId: "old-coord-1",
          triggerKind: "inbox",
          trustLevel: "trusted",
        },
      });
      insertEvent("p-rev-1", "thread", "old-coord-1", "MainChatMigrated", {
        threadId: "old-coord-1",
      });
      // Post-migration user turn on old-coord-1 must NOT reset p-rev-1 autonomous turns
      insertEvent("p-rev-1", "turn", "t-old-u2", "TurnRequested", {
        turn: {
          id: "t-old-u2",
          threadId: "old-coord-1",
          triggerKind: "user",
          trustLevel: "trusted",
        },
      });
      insertEvent("p-rev-1", "turn", "t-new-i2", "TurnRequested", {
        turn: {
          id: "t-new-i2",
          threadId: "coord-rev-1",
          triggerKind: "inbox",
          trustLevel: "trusted",
        },
      });

      // Project 2: inbox -> AutonomousLoopPaused(consecutiveTurns: 5) -> remains paused
      insertEvent("p-rev-2", "turn", "t2-i1", "TurnRequested", {
        turn: {
          id: "t2-i1",
          threadId: "coord-rev-2",
          triggerKind: "inbox",
          trustLevel: "trusted",
        },
      });
      insertEvent("p-rev-2", "project", "p-rev-2", "AutonomousLoopPaused", {
        consecutiveTurns: 5,
      });

      // Failover scenarios:
      // 1) coord-rev-1: accepted with legacy missing trustLevel during active untrusted turn -> survives!
      insertEvent("p-rev-1", "turn", "t-untrust-active", "TurnRequested", {
        turn: {
          id: "t-untrust-active",
          threadId: "coord-rev-1",
          triggerKind: "handover",
          trustLevel: "untrusted",
        },
      });
      insertEvent("p-rev-1", "failover", "fs-1", "FailoverSuggested", {
        suggestion: {
          id: "fs-1",
          projectId: "p-rev-1",
          threadId: "coord-rev-1",
          failedEngine: "claude",
          suggestedEngine: "codex",
          reason: "quota",
          status: "accepted",
          createdAt: now,
          resolvedAt: now,
        },
      });
      // 2) coord-rev-2: accepted then cleared by ThreadEngineSwitched to a different engine
      insertEvent("p-rev-2", "failover", "fs-2", "FailoverResolved", {
        suggestion: {
          id: "fs-2",
          projectId: "p-rev-2",
          threadId: "coord-rev-2",
          failedEngine: "claude",
          suggestedEngine: "codex",
          reason: "quota",
          status: "accepted",
          trustLevel: "trusted",
          createdAt: now,
          resolvedAt: now,
        },
      });
      insertEvent("p-rev-2", "thread", "coord-rev-2", "ThreadEngineSwitched", {
        threadId: "coord-rev-2",
        engine: "antigravity",
      });

      const restored = db.readOrchestratorState();
      expect(restored.autonomousTurnsSinceUserByProject["p-rev-1"]).toBe(2);
      expect(restored.autonomousPausedByProject["p-rev-1"]).toBe(false);
      expect(restored.autonomousTurnsSinceUserByProject["p-rev-2"]).toBe(5);
      expect(restored.autonomousPausedByProject["p-rev-2"]).toBe(true);

      // Single-project snapshot must match global orchestrator state
      const snap1 = db.readWorkspaceSnapshot("p-rev-1");
      expect(snap1.state.autonomousTurnsSinceUser).toBe(2);
      expect(snap1.state.autonomousPaused).toBe(false);
      const snap2 = db.readWorkspaceSnapshot("p-rev-2");
      expect(snap2.state.autonomousTurnsSinceUser).toBe(5);
      expect(snap2.state.autonomousPaused).toBe(true);

      // Pending handover recovery checks
      expect(restored.pendingHandoverByThread["coord-rev-1"]).toEqual({
        suggestionId: "fs-1",
        failedEngine: "claude",
        targetEngine: "codex",
        reason: "quota",
        isAuto: true,
        trustLevel: "untrusted",
      });
      expect(restored.pendingHandoverByThread["coord-rev-2"]).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
