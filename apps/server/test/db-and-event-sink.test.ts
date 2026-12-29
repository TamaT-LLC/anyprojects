import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink, EventUpcasterRegistry, MainDb } from "../src/db/index.js";
import { createEmptyOrchestratorState, decide } from "../src/orchestrator/index.js";

const tempDirs: string[] = [];

function createTempDbPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "anyprojects-db-test-"));
  tempDirs.push(dir);
  return join(dir, name);
}

function makeSeqIds(prefix = "id"): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("MainDb & EventSink", () => {
  it("initializes full DDL in WAL mode with separated Writer and Read-Only connections", () => {
    const dbPath = createTempDbPath("main.db");
    const db = new MainDb(dbPath);
    try {
      expect(db.getJournalMode().toLowerCase()).toBe("wal");
      expect(db.hasDedicatedReader).toBe(true);

      const tables = db.reader
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
        )
        .all() as Array<{ name: string }>;
      const names = tables.map((t) => t.name);

      expect(names).toEqual(
        expect.arrayContaining([
          "blobs",
          "command_receipts",
          "coordinator_inbox",
          "engine_sessions",
          "event_log",
          "messages",
          "outbox",
          "permissions",
          "processes",
          "project_repositories",
          "projects",
          "shared_context_docs",
          "shared_context_entries",
          "shared_context_proposals",
          "subscriptions",
          "task_prs",
          "tasks",
          "thread_worktrees",
          "threads",
          "tool_calls",
          "turns",
        ]),
      );

      // Verify Read-Only connection rejects writes
      expect(() =>
        db.reader
          .prepare(
            `INSERT INTO blobs (sha256, byte_length, mime_type, content, created_at) VALUES ('a', 1, 'text/plain', X'00', 1)`,
          )
          .run(),
      ).toThrow(/readonly/i);
    } finally {
      db.close();
    }
  });

  it("atomically commits event_log + projections + outbox + command_receipts and rolls back on failure", () => {
    const db = new MainDb(createTempDbPath("atomic.db"));
    const sink = new EventSink(db);
    const nextId = makeSeqIds("ev");
    try {
      const state0 = createEmptyOrchestratorState();
      const createProj = decide(
        state0,
        {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "th-1",
          name: "AnyProjects",
          rootPath: "/tmp/repo",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        { now: 1000, commandId: "cmd-1", nextId },
      );

      // Inject a mid-transaction failure: everything must roll back
      expect(() =>
        sink.commit({
          commandId: "cmd-1",
          commandType: "CreateProject",
          projectId: "proj-1",
          events: createProj.events,
          outboxEffects: createProj.outboxEffects,
          now: 1000,
          beforeCommitHook: () => {
            throw new Error("simulated crash before commit");
          },
        }),
      ).toThrow("simulated crash before commit");

      expect(db.readLatestSeq()).toBe(0);
      expect(Object.keys(db.readOrchestratorState().projects)).toHaveLength(0);

      // Commit cleanly now
      const res1 = sink.commit({
        commandId: "cmd-1",
        commandType: "CreateProject",
        projectId: "proj-1",
        events: createProj.events,
        outboxEffects: createProj.outboxEffects,
        now: 1000,
      });
      expect(res1.duplicate).toBe(false);
      expect(res1.prevSeq).toBe(0);
      expect(res1.seq).toBe(1);
      expect(res1.ops.map((o) => o.op)).toEqual(["project.upserted", "thread.upserted"]);

      // Idempotent duplicate command returns duplicate=true without inserting extra rows
      const dup = sink.commit({
        commandId: "cmd-1",
        commandType: "CreateProject",
        projectId: "proj-1",
        events: createProj.events,
        outboxEffects: createProj.outboxEffects,
        now: 1001,
      });
      expect(dup.duplicate).toBe(true);
      expect(dup.seq).toBe(1);
      expect(db.readEventsSince("proj-1", 0)).toHaveLength(1);

      // SendPrompt commits turn + user message + thread status + at-most-once outbox atomically
      const sendPrompt = decide(
        createProj.nextState,
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "th-1",
          turnId: "turn-1",
          userMessageId: "msg-user-1",
          text: "Build Phase 1",
        },
        { now: 2000, commandId: "cmd-2", nextId },
      );

      const res2 = sink.commit({
        commandId: "cmd-2",
        commandType: "SendPrompt",
        projectId: "proj-1",
        events: sendPrompt.events,
        outboxEffects: sendPrompt.outboxEffects,
        now: 2000,
      });
      expect(res2.prevSeq).toBe(1);
      expect(res2.seq).toBe(5);
      expect(db.readOrchestratorState().promptIntakes["msg-user-1"]?.status).toBe("unrouted");

      const outboxRows = db.listAllOutbox();
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]?.effectType).toBe("START_TURN");
      expect(outboxRows[0]?.idempotencyClass).toBe("at-most-once");

      // Snapshot merges live inflight text synchronously without mutating completed messages
      const dispatch = decide(
        sendPrompt.nextState,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "th-1",
          turnId: "turn-1",
          engineSessionId: null,
        },
        { now: 2100, commandId: "cmd-3", nextId },
      );
      sink.commit({
        commandId: "cmd-3",
        commandType: "DispatchTurn",
        projectId: "proj-1",
        events: dispatch.events,
        outboxEffects: [],
        now: 2100,
      });

      const startMsg = decide(
        dispatch.nextState,
        {
          type: "StartMessage",
          projectId: "proj-1",
          threadId: "th-1",
          turnId: "turn-1",
          messageId: "msg-asst-1",
          role: "assistant",
        },
        { now: 2200, commandId: "cmd-4", nextId },
      );
      sink.commit({
        commandId: "cmd-4",
        commandType: "StartMessage",
        projectId: "proj-1",
        events: startMsg.events,
        outboxEffects: [],
        now: 2200,
      });

      const snapshot = db.readWorkspaceSnapshot(
        "proj-1",
        new Map([
          ["msg-asst-1", "Streaming partial text..."],
          ["msg-user-1", "SHOULD_NOT_OVERRIDE_COMPLETED"],
        ]),
      );
      expect(snapshot.seq).toBe(8);
      const asstItem = snapshot.state.items["msg-asst-1"];
      const userItem = snapshot.state.items["msg-user-1"];
      expect(asstItem?.kind === "message" && asstItem.text).toBe("Streaming partial text...");
      expect(userItem?.kind === "message" && userItem.text).toBe("Build Phase 1");
      expect(snapshot.state.timeline["th-1"]).toEqual(["msg-user-1", "msg-asst-1"]);
    } finally {
      db.close();
    }
  });

  it("tracks per-project prevSeq across interleaved projects and supports event upcaster chaining", () => {
    const db = new MainDb(createTempDbPath("upcast.db"));
    const upcasters = new EventUpcasterRegistry()
      .register<{ name: string }, { name: string; schemaStep: number }>({
        eventType: "ProjectCreated",
        fromVersion: 1,
        toVersion: 2,
        upcast: (p) => ({ ...p, schemaStep: 2 }),
      })
      .register<
        { name: string; schemaStep: number },
        { name: string; schemaStep: number; upgraded: boolean }
      >({
        eventType: "ProjectCreated",
        fromVersion: 2,
        toVersion: 3,
        upcast: (p) => ({ ...p, schemaStep: 3, upgraded: true }),
      });

    const sink = new EventSink(db, upcasters);
    const nextId = makeSeqIds("id");
    try {
      const s0 = createEmptyOrchestratorState();
      const p1 = decide(
        s0,
        {
          type: "CreateProject",
          projectId: "p1",
          repoId: "r1",
          primaryThreadId: "t1",
          name: "One",
          rootPath: "/tmp/one",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        { now: 100, commandId: "c1", nextId },
      );
      const r1 = sink.commit({
        commandId: "c1",
        commandType: "CreateProject",
        projectId: "p1",
        events: p1.events,
        outboxEffects: [],
        now: 100,
      });

      const p2 = decide(
        p1.nextState,
        {
          type: "CreateProject",
          projectId: "p2",
          repoId: "r2",
          primaryThreadId: "t2",
          name: "Two",
          rootPath: "/tmp/two",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "codex",
          defaultWorkerEngine: "claude",
        },
        { now: 200, commandId: "c2", nextId },
      );
      const r2 = sink.commit({
        commandId: "c2",
        commandType: "CreateProject",
        projectId: "p2",
        events: p2.events,
        outboxEffects: [],
        now: 200,
      });

      const sw1 = decide(
        p2.nextState,
        {
          type: "SwitchEngine",
          projectId: "p1",
          threadId: "t1",
          engine: "codex",
        },
        { now: 300, commandId: "c3", nextId },
      );
      const r3 = sink.commit({
        commandId: "c3",
        commandType: "SwitchEngine",
        projectId: "p1",
        events: sw1.events,
        outboxEffects: [],
        now: 300,
      });

      expect(r1.prevSeq).toBe(0);
      expect(r1.seq).toBe(1);
      expect(r2.prevSeq).toBe(0);
      expect(r2.seq).toBe(2);
      // Project p1's previous seq is 1 even though global seq reached 2 via p2!
      expect(r3.prevSeq).toBe(1);
      expect(r3.seq).toBe(3);

      const upcasted = sink.readUpcastedEvents("p1", 0);
      expect(upcasted[0]?.eventVersion).toBe(3);
      expect((upcasted[0]?.payload as { upgraded: boolean } | undefined)?.upgraded).toBe(true);

      // Blob deduplication check
      const b1 = db.putBlob("large tool output", "text/plain", 500);
      const b2 = db.putBlob("large tool output", "text/plain", 600);
      expect(b1.sha256).toBe(b2.sha256);
      const loaded = db.getBlob(b1.sha256);
      expect(loaded?.content.toString("utf8")).toBe("large tool output");
    } finally {
      db.close();
    }
  });
});
