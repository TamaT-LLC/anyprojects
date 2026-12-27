import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveEngineCaps } from "@anyprojects/acp-adapters";
import {
  CHAT_SCOPE,
  computeVerificationSpecHash,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  EMPTY_TEST_DELTA_SUMMARY,
} from "@anyprojects/contracts";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink, JournalDb, MainDb, migratePhase7Schema } from "../src/db/index.js";
import {
  buildRepairExhaustedDecision,
  effectiveMaxRepairAttempts,
  evaluateRepairHaltReason,
  hasInflightVerificationForThread,
  resolveThreadTrustLevel,
} from "../src/orchestrator/evidence.js";
import {
  createEmptyOrchestratorState,
  decide,
  OrchestratorError,
  type OrchestratorState,
  runStartupRecovery,
} from "../src/orchestrator/index.js";
import {
  composeDecisionResolutionPreamble,
  composeTurnPrompt,
  composeVerificationRepairPreamble,
} from "../src/prompt/composer.js";
import { isSupersededNotification } from "../src/runtime/daemon-lifecycle.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSeqIds(prefix = "p7"): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

function makeCtx(commandId: string, now: number, nextId = makeSeqIds(commandId)) {
  return { now, commandId, nextId };
}

function commitDecide(
  _db: MainDb,
  sink: EventSink,
  state: OrchestratorState,
  command: Parameters<typeof decide>[1],
  commandId: string,
  now: number,
  nextId: () => string,
) {
  const res = decide(state, command, { now, commandId, nextId });
  sink.commit({
    commandId,
    commandType: command.type,
    projectId:
      "projectId" in command && typeof command.projectId === "string"
        ? command.projectId
        : CHAT_SCOPE,
    events: res.events,
    outboxEffects: res.outboxEffects,
    now,
  });
  return res;
}

function seedProjectWithWorker(options: {
  db: MainDb;
  sink: EventSink;
  nextId: () => string;
  withVerificationSpec?: boolean;
  autoRepairEnabled?: boolean;
  maxRepairAttempts?: 1 | 2 | 3;
  nonGitWorker?: boolean;
  engine?: "claude" | "codex" | "antigravity" | "grok";
}) {
  const { db, sink, nextId } = options;
  let state = createEmptyOrchestratorState();
  state = commitDecide(
    db,
    sink,
    state,
    {
      type: "CreateProject",
      projectId: "proj-1",
      repoId: "repo-1",
      primaryThreadId: "coord-1",
      name: "Phase7Project",
      rootPath: "/tmp/p7-repo",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    },
    "cmd-create-proj",
    1_000,
    nextId,
  ).nextState;

  if (options.autoRepairEnabled !== undefined || options.maxRepairAttempts !== undefined) {
    state = commitDecide(
      db,
      sink,
      state,
      {
        type: "UpdateProjectSettings",
        projectId: "proj-1",
        ...(options.autoRepairEnabled !== undefined
          ? { autoRepairEnabled: options.autoRepairEnabled }
          : {}),
        ...(options.maxRepairAttempts !== undefined
          ? { maxRepairAttempts: options.maxRepairAttempts }
          : {}),
      },
      "cmd-settings",
      1_050,
      nextId,
    ).nextState;
  }

  if (options.withVerificationSpec !== false) {
    state = commitDecide(
      db,
      sink,
      state,
      {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-1",
        repoId: "repo-1",
        commands: [
          {
            id: "test",
            label: "pnpm test",
            executable: "pnpm",
            args: ["test"],
            networkMode: "loopback",
          },
        ],
      },
      "cmd-spec",
      1_100,
      nextId,
    ).nextState;
  }

  state = commitDecide(
    db,
    sink,
    state,
    {
      type: "CreateThread",
      projectId: "proj-1",
      threadId: "w-1",
      repoId: options.nonGitWorker ? null : "repo-1",
      role: "worker",
      origin: "spawned",
      title: "Worker 1",
      preferredEngine: options.engine ?? "codex",
    },
    "cmd-create-w1",
    1_200,
    nextId,
  ).nextState;

  return state;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 7 DB Migration, Pure Orchestrator, Recovery & Prompt Composer", () => {
  it("AC-705: migrates a Phase 6 database by rebuilding turns under foreign_keys=OFF with 0 FK violations", () => {
    const dir = makeTempDir("p7-mig-");
    const dbPath = join(dir, "legacy-phase6.db");

    // Seed a genuine Phase 6 schema with legacy turns.trigger_kind CHECK (no verification_repair/coordinator_steer)
    const raw = new Database(dbPath);
    try {
      raw.pragma("foreign_keys = ON");
      raw.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          default_coordinator_engine TEXT NOT NULL,
          default_worker_engine TEXT NOT NULL,
          auto_failover_enabled INTEGER NOT NULL DEFAULT 0,
          max_concurrent_workers INTEGER NOT NULL DEFAULT 4,
          max_autonomous_turns INTEGER NOT NULL DEFAULT 6,
          worktree_setup_script TEXT,
          routing_preset TEXT NOT NULL DEFAULT 'balanced',
          require_independent_review INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          library_status TEXT NOT NULL DEFAULT 'active',
          library_changed_at INTEGER NOT NULL DEFAULT 0,
          library_version INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE project_repositories (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id),
          root_path TEXT NOT NULL,
          checkout_identity TEXT,
          default_base_branch TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 1,
          attached INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          project_id TEXT REFERENCES projects(id),
          chat_context_start INTEGER NOT NULL DEFAULT 0,
          repo_id TEXT REFERENCES project_repositories(id),
          role TEXT NOT NULL,
          origin TEXT NOT NULL,
          arena_group_id TEXT,
          parent_thread_id TEXT,
          fork_from_seq INTEGER,
          title TEXT NOT NULL,
          preferred_engine TEXT NOT NULL,
          preferred_model TEXT,
          preferred_effort TEXT,
          status TEXT NOT NULL,
          read_only INTEGER NOT NULL DEFAULT 0,
          requires_worktree INTEGER NOT NULL DEFAULT 0,
          requires_detached_worktree INTEGER NOT NULL DEFAULT 0,
          routing_json TEXT,
          used_families_json TEXT,
          remind_at INTEGER,
          remind_note TEXT,
          finish_summary TEXT,
          finish_next_steps TEXT,
          latest_checkpoint_summary TEXT,
          latest_checkpoint_ref TEXT,
          conflict_thread_ids_json TEXT NOT NULL DEFAULT '[]',
          revision INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          library_status TEXT NOT NULL DEFAULT 'active',
          library_changed_at INTEGER NOT NULL DEFAULT 0,
          library_version INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE engine_sessions (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          engine TEXT NOT NULL,
          model TEXT,
          acp_session_id TEXT,
          generation INTEGER NOT NULL,
          synced_through_seq INTEGER NOT NULL DEFAULT 0,
          contract_version_injected INTEGER,
          context_version_injected INTEGER,
          cli_version TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE blobs (
          sha256 TEXT PRIMARY KEY,
          byte_length INTEGER NOT NULL,
          mime_type TEXT NOT NULL,
          content BLOB NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE turns (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          engine_session_id TEXT REFERENCES engine_sessions(id),
          trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('user', 'inbox', 'handover', 'subscription', 'finish_nudge')),
          trust_level TEXT NOT NULL CHECK (trust_level IN ('trusted', 'untrusted')),
          status TEXT NOT NULL CHECK (status IN ('requested', 'dispatched', 'streaming', 'completed', 'failed', 'interrupted')),
          ordinal INTEGER,
          preamble_blob_sha256 TEXT REFERENCES blobs(sha256),
          start_checkpoint_ref TEXT,
          end_checkpoint_ref TEXT,
          error_kind TEXT,
          error_detail TEXT,
          started_at INTEGER NOT NULL,
          ended_at INTEGER
        );
        CREATE INDEX idx_turns_thread_started ON turns(thread_id, started_at);
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          turn_id TEXT NOT NULL REFERENCES turns(id),
          role TEXT NOT NULL,
          status TEXT NOT NULL,
          text TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE tool_calls (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          turn_id TEXT NOT NULL REFERENCES turns(id),
          acp_tool_call_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          tool_kind TEXT NOT NULL,
          status TEXT NOT NULL,
          input_summary TEXT NOT NULL,
          output_blob_sha256 TEXT REFERENCES blobs(sha256),
          ordinal INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE permissions (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          turn_id TEXT NOT NULL REFERENCES turns(id),
          engine_generation INTEGER NOT NULL,
          acp_request_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          tool_kind TEXT NOT NULL,
          input_summary TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          resolved_at INTEGER
        );
        CREATE TABLE coordinator_inbox (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          kind TEXT NOT NULL,
          ref_id TEXT NOT NULL,
          ref_rev INTEGER NOT NULL DEFAULT 0,
          wakes INTEGER NOT NULL DEFAULT 1,
          trust_level TEXT NOT NULL DEFAULT 'trusted',
          status TEXT NOT NULL,
          delivered_turn_id TEXT REFERENCES turns(id),
          created_seq INTEGER NOT NULL,
          summary TEXT
        );

        INSERT INTO projects (id, name, default_coordinator_engine, default_worker_engine, created_at, updated_at)
        VALUES ('p-old', 'Old', 'claude', 'codex', 100, 100);
        INSERT INTO project_repositories (id, project_id, root_path, default_base_branch)
        VALUES ('r-old', 'p-old', '/tmp/old', 'main');
        INSERT INTO threads (id, project_id, repo_id, role, origin, title, preferred_engine, status, created_at, updated_at)
        VALUES ('th-old', 'p-old', 'r-old', 'worker', 'spawned', 'OldWorker', 'codex', 'completed', 100, 100);
        INSERT INTO turns (id, thread_id, trigger_kind, trust_level, status, ordinal, started_at, ended_at)
        VALUES ('turn-old', 'th-old', 'user', 'trusted', 'completed', 0, 100, 200);
        INSERT INTO messages (id, thread_id, turn_id, role, status, text, ordinal, created_at)
        VALUES ('msg-old', 'th-old', 'turn-old', 'user', 'complete', 'hi', 0, 100);
      `);

      // Legacy CHECK rejects 'verification_repair' before migration
      expect(() =>
        raw
          .prepare(
            `INSERT INTO turns (id, thread_id, trigger_kind, trust_level, status, started_at)
             VALUES ('t-bad', 'th-old', 'verification_repair', 'trusted', 'requested', 300)`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);

      migratePhase7Schema(raw);
      // Idempotent re-run succeeds
      migratePhase7Schema(raw);

      expect(raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(Number(raw.pragma("foreign_keys", { simple: true }))).toBe(1);

      // Legacy data & indexes preserved
      const oldTurn = raw.prepare("SELECT * FROM turns WHERE id = 'turn-old'").get() as {
        trigger_kind: string;
      };
      expect(oldTurn.trigger_kind).toBe("user");
      const idxRow = raw
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'idx_turns_thread_started'",
        )
        .get();
      expect(idxRow).toBeDefined();

      // New trigger_kinds now succeed
      raw
        .prepare(
          `INSERT INTO turns (id, thread_id, trigger_kind, trust_level, status, started_at)
           VALUES ('t-repair', 'th-old', 'verification_repair', 'trusted', 'requested', 300),
                  ('t-steer', 'th-old', 'coordinator_steer', 'trusted', 'requested', 301)`,
        )
        .run();

      // Decisions @chats CHECK allows NULL project_id ONLY for kind='permission' & non-null thread_id
      raw
        .prepare(
          `INSERT INTO decisions (id, project_id, thread_id, kind, status, trust_level, source_ref_id, question, options_json, blocking_scope_json, created_at)
           VALUES ('d-chat', NULL, 'th-old', 'permission', 'pending', 'trusted', 'perm-1', 'Allow?', '[]', '{}', 400)`,
        )
        .run();
      expect(() =>
        raw
          .prepare(
            `INSERT INTO decisions (id, project_id, thread_id, kind, status, trust_level, source_ref_id, question, options_json, blocking_scope_json, created_at)
             VALUES ('d-bad', NULL, 'th-old', 'adopt', 'pending', 'trusted', 'run-1', 'Adopt?', '[]', '{}', 400)`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);

      // All 7 §6.1 tables exist
      const tables = (
        raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          "repository_verification_specs",
          "verification_runs",
          "review_verdicts",
          "decisions",
          "execution_plans",
          "execution_plan_nodes",
          "routing_outcomes",
        ]),
      );
    } finally {
      raw.close();
    }

    // Re-opening migrated DB through MainDb also succeeds seamlessly
    const db = new MainDb(dbPath);
    try {
      const hydrated = db.readOrchestratorState();
      expect(hydrated.projects["p-old"]?.autoRepairEnabled).toBe(false);
      expect(hydrated.projects["p-old"]?.maxRepairAttempts).toBe(2);
      expect(hydrated.threads["th-old"]?.repairAttemptsSinceUser).toBe(0);
      expect(hydrated.turns["t-repair"]?.triggerKind).toBe("verification_repair");
      expect(hydrated.turns["t-steer"]?.triggerKind).toBe("coordinator_steer");
    } finally {
      db.close();
    }
  });

  it("AC-701: defers verification on RecordWorkerFinished(done) until CompleteTurn, handles missing endCheckpointRef, and keeps non-Git unverifiable", () => {
    const dir = makeTempDir("p7-ac701-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const nextId = makeSeqIds("ev");
    try {
      let state = seedProjectWithWorker({ db, sink, nextId, withVerificationSpec: true });

      // Create a non-Git worker and verify RecordWorkerFinished does not fabricate verification
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "CreateThread",
          projectId: "proj-1",
          threadId: "w-nongit",
          repoId: null,
          role: "worker",
          origin: "spawned",
          title: "Workspace Worker",
          preferredEngine: "codex",
        },
        "cmd-nongit",
        1_250,
        nextId,
      ).nextState;

      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "w-nongit",
          turnId: "t-ng-1",
          userMessageId: "m-ng-1",
          text: "Write notes",
        },
        "cmd-ng-prompt",
        1_260,
        nextId,
      ).nextState;
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-nongit",
          turnId: "t-ng-1",
          engineSessionId: null,
        },
        "cmd-ng-disp",
        1_270,
        nextId,
      ).nextState;
      const ngFin = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-nongit",
          status: "done",
          summary: "Done notes",
        },
        "cmd-ng-fin",
        1_280,
        nextId,
      );
      state = ngFin.nextState;
      expect(state.threads["w-nongit"]?.pendingVerificationTurnId).toBeNull();
      expect(
        ngFin.events.some(
          (e) =>
            e.eventType === "InboxItemEnqueued" && e.payload.item.summary?.includes("unverifiable"),
        ),
      ).toBe(true);
      const ngCmp = commitDecide(
        db,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-nongit",
          turnId: "t-ng-1",
          endCheckpointRef: null,
        },
        "cmd-ng-cmp",
        1_290,
        nextId,
      );
      state = ngCmp.nextState;
      expect(ngCmp.outboxEffects).toEqual([]);
      expect(db.listVerificationRuns({ threadId: "w-nongit" })).toHaveLength(0);

      // Git worker with VerificationSpec: SendPrompt -> Dispatch -> RecordWorkerFinished(done)
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "turn-1",
          userMessageId: "msg-1",
          text: "Implement feature",
        },
        "cmd-w1-p1",
        1_300,
        nextId,
      ).nextState;
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "turn-1",
          engineSessionId: null,
        },
        "cmd-w1-d1",
        1_310,
        nextId,
      ).nextState;
      const finRes = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-1",
          status: "done",
          summary: "Implemented feature",
        },
        "cmd-w1-fin",
        1_320,
        nextId,
      );
      state = finRes.nextState;
      expect(finRes.outboxEffects).toEqual([]);
      expect(state.threads["w-1"]?.pendingVerificationTurnId).toBe("turn-1");
      expect(db.readOrchestratorState().threads["w-1"]?.pendingVerificationTurnId).toBe("turn-1");
      expect(Object.values(state.decisions).filter((d) => d.kind === "adopt")).toHaveLength(0);

      // CompleteTurn WITHOUT endCheckpointRef -> checkpoint_unavailable halt, NO RUN_VERIFICATION
      const cmpMissingCp = commitDecide(
        db,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "turn-1",
          endCheckpointRef: null,
        },
        "cmd-w1-cmp-null",
        1_330,
        nextId,
      );
      state = cmpMissingCp.nextState;
      expect(state.threads["w-1"]?.pendingVerificationTurnId).toBeNull();
      expect(cmpMissingCp.outboxEffects).toEqual([]);
      expect(
        cmpMissingCp.events.some(
          (e) =>
            e.eventType === "RepairLoopHalted" && e.payload.reason === "checkpoint_unavailable",
        ),
      ).toBe(true);
      const haltDec = Object.values(state.decisions).find(
        (d) => d.kind === "repair_exhausted" && d.reason === "checkpoint_unavailable",
      );
      expect(haltDec?.status).toBe("pending");

      // Next turn WITH endCheckpointRef -> clears pendingVerificationTurnId & queues RUN_VERIFICATION (at-most-once)
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "turn-2",
          userMessageId: "msg-2",
          text: "Retry with checkpoint",
        },
        "cmd-w1-p2",
        1_400,
        nextId,
      ).nextState;
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "turn-2",
          engineSessionId: null,
        },
        "cmd-w1-d2",
        1_410,
        nextId,
      ).nextState;
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-1",
          status: "done",
          summary: "Ready",
        },
        "cmd-w1-fin2",
        1_420,
        nextId,
      ).nextState;
      const cmpOk = commitDecide(
        db,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "turn-2",
          endCheckpointRef: "refs/anyprojects/checkpoints/w-1/turn-2",
        },
        "cmd-w1-cmp2",
        1_430,
        nextId,
      );
      state = cmpOk.nextState;
      expect(state.threads["w-1"]?.pendingVerificationTurnId).toBeNull();
      expect(cmpOk.outboxEffects).toHaveLength(1);
      expect(cmpOk.outboxEffects[0]?.effectType).toBe("RUN_VERIFICATION");
      expect(cmpOk.outboxEffects[0]?.idempotencyClass).toBe("at-most-once");

      const runs = db.listVerificationRuns({ threadId: "w-1" });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.requestedScope).toBe("full_adoptable");
      expect(runs[0]?.status).toBe("queued");

      const spec = db.getRepositoryVerificationSpec("repo-1");
      expect(spec?.specHash).toBe(
        computeVerificationSpecHash({
          commands: spec?.commands ?? [],
          surfaceGlobs: [...DEFAULT_VERIFICATION_SURFACE_GLOBS],
          testGlobs: [...DEFAULT_TEST_FILE_GLOBS],
        }),
      );
    } finally {
      db.close();
    }
  });

  it.each([false, true])("AC-703: 自動修復の停止条件と上限 (goal %s)", (implicit) => {
    const dir = makeTempDir("p7-repair-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const nextId = makeSeqIds("rp");
    try {
      let state = seedProjectWithWorker({
        db,
        sink,
        nextId,
        withVerificationSpec: true,
        autoRepairEnabled: !implicit,
        maxRepairAttempts: 2,
      });
      if (implicit)
        state = commitDecide(
          db,
          sink,
          state,
          {
            type: "UpdateGoalDocument",
            projectId: "proj-1",
            sections: [{ sectionId: "s", heading: "Goal", body: "Ship" }],
          },
          "goal",
          1900,
          nextId,
        ).nextState;

      if (implicit) {
        const project = state.projects["proj-1"],
          thread = state.threads["w-1"];
        if (!project || !thread) throw Error();
        expect(effectiveMaxRepairAttempts({}, project, thread)).toBe(0);
        expect(effectiveMaxRepairAttempts(state, project, thread)).toBe(1);
        const plan = {
          id: "plan",
          projectId: project.id,
          coordinatorThreadId: "coord",
          title: "Plan",
          goal: "Ship",
          template: "custom" as const,
          permissionEnvelope: {
            allowedRepoIds: [],
            allowWorktreeMutations: false,
            allowedVerificationSpecHashes: {},
            extraAllowedCommands: [],
          },
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        };
        for (const status of ["running", "completed", "blocked"] as const)
          expect(
            effectiveMaxRepairAttempts({ executionPlans: { plan: { ...plan, status } } }, project, {
              ...thread,
              planId: "plan",
            }),
          ).toBe(status === "running" ? 1 : 0);
      }
      const runTurnAndComplete = (turnId: string, msgId: string, cpRef: string, now: number) => {
        state = commitDecide(
          db,
          sink,
          state,
          {
            type: "SendPrompt",
            projectId: "proj-1",
            threadId: "w-1",
            turnId,
            userMessageId: msgId,
            text: `work ${turnId}`,
          },
          `cmd-p-${turnId}`,
          now,
          nextId,
        ).nextState;
        state = commitDecide(
          db,
          sink,
          state,
          {
            type: "DispatchTurn",
            projectId: "proj-1",
            threadId: "w-1",
            turnId,
            engineSessionId: null,
          },
          `cmd-d-${turnId}`,
          now + 10,
          nextId,
        ).nextState;
        state = commitDecide(
          db,
          sink,
          state,
          {
            type: "RecordWorkerFinished",
            projectId: "proj-1",
            workerThreadId: "w-1",
            status: "done",
            summary: "done",
          },
          `cmd-f-${turnId}`,
          now + 20,
          nextId,
        ).nextState;
        const cmp = commitDecide(
          db,
          sink,
          state,
          {
            type: "CompleteTurn",
            projectId: "proj-1",
            threadId: "w-1",
            turnId,
            endCheckpointRef: cpRef,
          },
          `cmd-c-${turnId}`,
          now + 30,
          nextId,
        );
        state = cmp.nextState;
        const qEv = cmp.events.find((e) => e.eventType === "VerificationQueued");
        if (qEv?.eventType !== "VerificationQueued") {
          throw new Error("Expected VerificationQueued");
        }
        return qEv.payload.run.id;
      };

      const run1 = runTurnAndComplete("t-1", "m-1", "refs/anyprojects/checkpoints/w-1/t-1", 2_000);
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationStarted",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: run1,
          threadId: "w-1",
          baseRef: "refs/heads/main",
          baseSha: "base-aaa",
          headTreeHash: "tree-111",
          startedAt: 2_040,
        },
        "cmd-s-1",
        2_040,
        nextId,
      ).nextState;

      // Failure #1 (attempt 1/2): triggers verification_repair WITHOUT waking coordinator_inbox
      const inboxCountBefore = Object.keys(state.inboxItems).length;
      const fail1 = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: run1,
          threadId: "w-1",
          status: "failed",
          failureKind: "command_exit",
          exitCode: 1,
          failedCommandId: "test",
          logDigest: "digest-A",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-fail-1",
        2_050,
        nextId,
      );
      if (implicit) {
        const project = state.projects["proj-1"],
          thread = state.threads["w-1"],
          run = fail1.nextState.verificationRuns[run1];
        if (!project || !thread || !run) throw Error();
        const base = {
          state,
          project,
          thread,
          run,
          engineCanDispatch: true,
          hasAvailabilityError: false,
          trustLevel: "trusted" as const,
        };
        expect(evaluateRepairHaltReason({ ...base, trustLevel: "untrusted" })).toBe(
          "untrusted_thread",
        );
        expect(
          evaluateRepairHaltReason({
            ...base,
            run: { ...run, testDelta: { ...run.testDelta, verificationSurfaceTouched: true } },
          }),
        ).toBe("verification_surface_touched");
        expect(
          evaluateRepairHaltReason({ ...base, state: { ...state, sharedContextByProject: {} } }),
        ).toBe("auto_repair_disabled");
      }
      state = fail1.nextState;
      expect(Object.keys(state.inboxItems)).toHaveLength(inboxCountBefore);
      expect(state.threads["w-1"]?.repairAttemptsSinceUser).toBe(1);
      const repairTurnEv = fail1.events.find((e) => e.eventType === "TurnRequested");
      expect(repairTurnEv?.eventType).toBe("TurnRequested");
      if (repairTurnEv?.eventType !== "TurnRequested") throw new Error("missing repair turn");
      expect(repairTurnEv.payload.turn.triggerKind).toBe("verification_repair");
      const repairTurnId = repairTurnEv.payload.turn.id;

      // Complete repair turn -> queues run2
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: repairTurnId,
          engineSessionId: null,
        },
        "cmd-d-rep1",
        2_100,
        nextId,
      ).nextState;
      const cmpRep1 = commitDecide(
        db,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: repairTurnId,
          endCheckpointRef: "refs/anyprojects/checkpoints/w-1/rep-1",
        },
        "cmd-c-rep1",
        2_110,
        nextId,
      );
      state = cmpRep1.nextState;
      const run2 = cmpRep1.events.find((e) => e.eventType === "VerificationQueued");
      if (run2?.eventType !== "VerificationQueued") throw new Error("missing run2");

      // Guard 3: identical logDigest ("digest-A") halts immediately!
      const failRepeat = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: run2.payload.run.id,
          threadId: "w-1",
          status: "failed",
          baseSha: "base-aaa",
          headTreeHash: "tree-222",
          failureKind: "command_exit",
          exitCode: 1,
          failedCommandId: "test",
          logDigest: "digest-A",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-fail-repeat",
        2_120,
        nextId,
      );
      state = failRepeat.nextState;
      if (implicit) {
        expect(
          Object.values(state.decisions).some(
            (d) => d.kind === "repair_exhausted" && d.reason === "max_repair_attempts_reached",
          ),
        ).toBe(true);
        expect(failRepeat.events.some((e) => e.eventType === "RepairTurnScheduled")).toBe(false);
        return;
      }
      expect(
        failRepeat.events.some(
          (e) => e.eventType === "RepairLoopHalted" && e.payload.reason === "repeated_log_digest",
        ),
      ).toBe(true);

      // SteerWorker MUST throw FORBIDDEN while pending repair_exhausted Decision exists!
      expect(() =>
        decide(
          state,
          {
            type: "SteerWorker",
            projectId: "proj-1",
            workerThreadId: "w-1",
            turnId: "t-steer-blocked",
            userMessageId: "m-steer-blocked",
            feedbackPrompt: "bypass limit",
          },
          makeCtx("cmd-steer-blocked", 2_130),
        ),
      ).toThrow(OrchestratorError);

      // Human SendPrompt resets repairAttemptsSinceUser -> 0 & supersedes repair_exhausted Decision
      const humanPrompt = commitDecide(
        db,
        sink,
        state,
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-human-reset",
          userMessageId: "m-human-reset",
          text: "Try a different approach",
        },
        "cmd-human-reset",
        2_200,
        nextId,
      );
      state = humanPrompt.nextState;
      expect(state.threads["w-1"]?.repairAttemptsSinceUser).toBe(0);
      expect(db.readOrchestratorState().threads["w-1"]?.repairAttemptsSinceUser).toBe(0);
      expect(
        Object.values(state.decisions).every(
          (d) => d.kind !== "repair_exhausted" || d.status === "superseded",
        ),
      ).toBe(true);

      // Complete human turn -> run3 -> fail with distinct digest -> increments attempts to 1
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-human-reset",
          engineSessionId: null,
        },
        "cmd-d-hr",
        2_210,
        nextId,
      ).nextState;
      const cmpHr = commitDecide(
        db,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-human-reset",
          endCheckpointRef: "refs/anyprojects/checkpoints/w-1/hr",
        },
        "cmd-c-hr",
        2_220,
        nextId,
      );
      state = cmpHr.nextState;
      const run3Ev = cmpHr.events.find((e) => e.eventType === "VerificationQueued");
      if (run3Ev?.eventType !== "VerificationQueued") throw new Error("missing run3");
      const fail3 = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: run3Ev.payload.run.id,
          threadId: "w-1",
          status: "failed",
          baseSha: "base-aaa",
          headTreeHash: "tree-333",
          failureKind: "command_exit",
          exitCode: 1,
          failedCommandId: "test",
          logDigest: "digest-B",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-fail-3",
        2_230,
        nextId,
      );
      state = fail3.nextState;
      expect(state.threads["w-1"]?.repairAttemptsSinceUser).toBe(1);
      const repTurn2 = fail3.events.find((e) => e.eventType === "TurnRequested");
      if (repTurn2?.eventType !== "TurnRequested") throw new Error("missing repTurn2");

      // Cancel repair turn -> now SteerWorker (no pending repair_exhausted!) does NOT reset repairAttemptsSinceUser
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "CancelTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: repTurn2.payload.turn.id,
          reason: "cancelled_by_user",
        },
        "cmd-cancel-rep2",
        2_240,
        nextId,
      ).nextState;

      const steerRes = commitDecide(
        db,
        sink,
        state,
        {
          type: "SteerWorker",
          projectId: "proj-1",
          workerThreadId: "w-1",
          turnId: "t-steer-1",
          userMessageId: "m-steer-1",
          feedbackPrompt: "Check edge case",
        },
        "cmd-steer-1",
        2_250,
        nextId,
      );
      state = steerRes.nextState;
      expect(state.turns["t-steer-1"]?.triggerKind).toBe("coordinator_steer");
      expect(state.threads["w-1"]?.repairAttemptsSinceUser).toBe(1);

      // Guard 1 (max attempts), Guard 2 (surface/locked/untrusted), Guard 4 (TurnInterrupted), Guard 5 (circuit open), Guard 6 (base_advanced_failure), and Superseded race:
      // Test Superseded race: queue run4 on cp-old, then capture newer manual checkpoint cp-new -> result for run4 records history only!
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-steer-1",
          engineSessionId: null,
        },
        "cmd-d-st1",
        2_260,
        nextId,
      ).nextState;
      const cmpSt1 = commitDecide(
        db,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-steer-1",
          endCheckpointRef: "refs/anyprojects/checkpoints/w-1/cp-old",
        },
        "cmd-c-st1",
        2_270,
        nextId,
      );
      state = cmpSt1.nextState;
      const run4Ev = cmpSt1.events.find((e) => e.eventType === "VerificationQueued");
      if (run4Ev?.eventType !== "VerificationQueued") throw new Error("missing run4");

      // Queue a newer manual run5 -> run4 is now superseded!
      const manRun5 = commitDecide(
        db,
        sink,
        state,
        {
          type: "RunVerification",
          projectId: "proj-1",
          threadId: "w-1",
          runId: "run-5-newer",
        },
        "cmd-run5",
        2_280,
        nextId,
      );
      state = manRun5.nextState;

      const staleResult = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: run4Ev.payload.run.id,
          threadId: "w-1",
          status: "failed",
          baseSha: "base-aaa",
          headTreeHash: "tree-old",
          failureKind: "command_exit",
          exitCode: 1,
          failedCommandId: "test",
          logDigest: "digest-stale",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-stale-res",
        2_290,
        nextId,
      );
      state = staleResult.nextState;
      expect(staleResult.events.map((e) => e.eventType)).toEqual(["VerificationRecorded"]);
      expect(staleResult.outboxEffects).toEqual([]);

      // Guard 2: surfaceTouched -> halts without repair
      const surfaceHalt = decide(
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: "run-5-newer",
          threadId: "w-1",
          status: "failed",
          baseSha: "base-aaa",
          headTreeHash: "tree-5",
          failureKind: "command_exit",
          exitCode: 1,
          failedCommandId: "test",
          logDigest: "digest-surf",
          testDelta: {
            ...EMPTY_TEST_DELTA_SUMMARY,
            verificationSurfaceTouched: true,
            touchedSurfacePaths: ["package.json"],
          },
          sandboxMode: "os_sandbox",
        },
        makeCtx("cmd-surf-halt", 2_300),
      );
      expect(
        surfaceHalt.events.some(
          (e) =>
            e.eventType === "RepairLoopHalted" &&
            e.payload.reason === "verification_surface_touched",
        ),
      ).toBe(true);
      expect(surfaceHalt.outboxEffects).toEqual([]);

      // Guard 6: base_advanced_failure when same headTreeHash previously passed on older baseSha
      const passedBase1 = decide(
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: "run-5-newer",
          threadId: "w-1",
          status: "passed",
          baseSha: "base-aaa",
          headTreeHash: "tree-pass-same",
          mergedTreeHash: "merged-1",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        makeCtx("cmd-pass-base1", 2_310),
      ).nextState;
      const reverify = decide(
        passedBase1,
        {
          type: "ObserveRepositoryBase",
          projectId: "proj-1",
          repoId: "repo-1",
          baseBranch: "main",
          baseRef: "refs/heads/main",
          currentBaseSha: "base-bbb",
        },
        makeCtx("cmd-obs-base", 2_320),
      );
      const run6Ev = reverify.events.find((e) => e.eventType === "VerificationQueued");
      if (run6Ev?.eventType !== "VerificationQueued") throw new Error("missing run6");
      const baseAdvFail = decide(
        reverify.nextState,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: run6Ev.payload.run.id,
          threadId: "w-1",
          status: "failed",
          baseSha: "base-bbb",
          headTreeHash: "tree-pass-same",
          failureKind: "command_exit",
          exitCode: 1,
          failedCommandId: "test",
          logDigest: "digest-base-adv",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        makeCtx("cmd-base-adv-fail", 2_330),
      );
      expect(
        baseAdvFail.events.some(
          (e) => e.eventType === "RepairLoopHalted" && e.payload.reason === "base_advanced_failure",
        ),
      ).toBe(true);
      expect(baseAdvFail.outboxEffects).toEqual([]);

      // Guard 4 (previous_turn_interrupted) & Guard 5 (engine_unavailable)
      const interruptedState = decide(
        decide(
          state,
          {
            type: "SendPrompt",
            projectId: "proj-1",
            threadId: "w-1",
            turnId: "t-int",
            userMessageId: "m-int",
            text: "interrupted turn",
          },
          makeCtx("cmd-p-int", 2_400),
        ).nextState,
        {
          type: "InterruptTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-int",
          reason: "daemon_restarted",
        },
        makeCtx("cmd-int", 2_410),
      ).nextState;
      const haltInt = decide(
        interruptedState,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: "run-5-newer",
          threadId: "w-1",
          status: "failed",
          baseSha: "base-aaa",
          headTreeHash: "tree-5",
          failureKind: "command_exit",
          exitCode: 1,
          failedCommandId: "test",
          logDigest: "digest-int",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        makeCtx("cmd-halt-int", 2_420),
      );
      expect(
        haltInt.events.some(
          (e) =>
            e.eventType === "RepairLoopHalted" && e.payload.reason === "previous_turn_interrupted",
        ),
      ).toBe(true);

      const circuitOpenState = decide(
        state,
        {
          type: "RecordQuotaFailure",
          projectId: "proj-1",
          threadId: "w-1",
          engine: "codex",
          errorDetail: "429 quota",
          suggestionId: "sug-1",
        },
        makeCtx("cmd-quota", 2_500),
      ).nextState;
      const haltCircuit = decide(
        circuitOpenState,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: "run-5-newer",
          threadId: "w-1",
          status: "failed",
          baseSha: "base-aaa",
          headTreeHash: "tree-5",
          failureKind: "command_exit",
          exitCode: 1,
          failedCommandId: "test",
          logDigest: "digest-circ",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        makeCtx("cmd-halt-circ", 2_510),
      );
      expect(
        haltCircuit.events.some(
          (e) => e.eventType === "RepairLoopHalted" && e.payload.reason === "engine_unavailable",
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("AC-704: handles @chats Decisions (project_id IS NULL) & expires inflight runs, RUN_VERIFICATION outbox, and permission Decisions atomically on Step 3/4/5 recovery", async () => {
    const dir = makeTempDir("p7-rec-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const journalDb = new JournalDb(join(dir, "journal.db"));
    const sink = new EventSink(mainDb);
    const nextId = makeSeqIds("rec");

    try {
      let state = seedProjectWithWorker({ db: mainDb, sink, nextId, withVerificationSpec: true });

      // 1. Create an unfiled @chats thread + pending permission (project_id IS NULL in decisions!)
      state = commitDecide(
        mainDb,
        sink,
        state,
        {
          type: "StartChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          turnId: "chat-turn-1",
          userMessageId: "chat-msg-1",
          text: "Hello chat",
          engine: "claude",
        },
        "cmd-chat-start",
        3_000,
        nextId,
      ).nextState;
      state = commitDecide(
        mainDb,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          turnId: "chat-turn-1",
          engineSessionId: null,
        },
        "cmd-chat-disp",
        3_010,
        nextId,
      ).nextState;
      state = commitDecide(
        mainDb,
        sink,
        state,
        {
          type: "RequestPermission",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          turnId: "chat-turn-1",
          permissionId: "chat-perm-1",
          engineGeneration: 1,
          acpRequestId: "acp-chat-1",
          toolName: "bash",
          toolKind: "exec",
          inputSummary: "ls",
        },
        "cmd-chat-perm",
        3_020,
        nextId,
      ).nextState;

      // Verify @chats snapshot & orchestrator hydration include the project_id=NULL decision
      const chatSnap = mainDb.readWorkspaceSnapshot(CHAT_SCOPE);
      expect(Object.values(chatSnap.state.decisions ?? {})).toHaveLength(1);
      const chatDec = Object.values(chatSnap.state.decisions ?? {})[0];
      expect(chatDec?.projectId).toBeNull();
      expect(chatDec?.kind).toBe("permission");
      expect(mainDb.readOrchestratorState().decisions[chatDec?.id ?? ""]?.projectId).toBeNull();

      // 2. Queue & request unsandboxed verification approval on proj-1 w-1
      state = commitDecide(
        mainDb,
        sink,
        state,
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "w-turn-1",
          userMessageId: "w-msg-1",
          text: "Build",
        },
        "cmd-w-p1",
        3_100,
        nextId,
      ).nextState;
      state = commitDecide(
        mainDb,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "w-turn-1",
          engineSessionId: null,
        },
        "cmd-w-d1",
        3_110,
        nextId,
      ).nextState;
      const cmp = commitDecide(
        mainDb,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "w-turn-1",
          endCheckpointRef: "refs/anyprojects/checkpoints/w-1/w-turn-1",
        },
        "cmd-w-c1",
        3_120,
        nextId,
      );
      state = cmp.nextState;
      const qEv = cmp.events.find((e) => e.eventType === "VerificationQueued");
      if (qEv?.eventType !== "VerificationQueued") throw new Error("missing queued run");
      const runId = qEv.payload.run.id;

      state = commitDecide(
        mainDb,
        sink,
        state,
        {
          type: "RequestVerificationApproval",
          projectId: "proj-1",
          repoId: "repo-1",
          runId,
          threadId: "w-1",
          baseRef: "refs/heads/main",
          baseSha: "base-111",
          headTreeHash: "head-111",
          mergedTreeHash: "merged-111",
          verifiedCommitSha: "commit-111",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "human_approved_unsandboxed",
          reason: "os_sandbox_unavailable",
          decisionId: "dec-verify-unsandboxed",
        },
        "cmd-req-ver-appr",
        3_130,
        nextId,
      ).nextState;
      expect(state.decisions["dec-verify-unsandboxed"]?.recommendedOptionId).toBeNull();
      expect(state.decisions["dec-verify-unsandboxed"]?.riskLevel).toBe("critical");

      // Simulate daemon crash & restart recovery (Steps 1-7)
      const cleanedSandboxes: string[] = [];
      const report = await runStartupRecovery({
        mainDb,
        journalDb,
        eventSink: sink,
        acquireServerLock: () => ({ acquired: true }),
        cleanupVerificationSandboxes: () => {
          cleanedSandboxes.push("/tmp/verify-root/sandbox-1");
          return ["/tmp/verify-root/sandbox-1"];
        },
        now: () => 4_000,
        nextId,
      });

      expect(report.abortedAlreadyRunning).toBe(false);
      expect(report.removedVerificationSandboxPaths).toEqual(["/tmp/verify-root/sandbox-1"]);
      expect(report.interruptedTurnIds).toEqual(["chat-turn-1"]);
      expect(report.interruptedVerificationRunIds).toEqual([runId]);
      expect(report.abandonedAtMostOnceOutboxCount).toBe(3); // 2x START_TURN + RUN_VERIFICATION
      expect(report.expiredPermissionIds).toEqual(["chat-perm-1"]);
      expect(report.expiredDecisionIds).toEqual(
        expect.arrayContaining(["decision:perm:chat-perm-1", "dec-verify-unsandboxed"]),
      );

      // Zero pending permission decisions or inflight verification runs remain
      expect(mainDb.listInflightVerificationRuns()).toHaveLength(0);
      expect(mainDb.listPendingPermissionDecisions()).toHaveLength(0);
      expect(mainDb.listResumableIdempotentOutbox()).toHaveLength(0);
      expect(mainDb.getDecision("decision:perm:chat-perm-1")?.status).toBe("expired");
      expect(mainDb.getDecision("dec-verify-unsandboxed")?.status).toBe("expired");
    } finally {
      journalDb.close();
      mainDb.close();
    }
  });

  it("handles ObserveRepositoryBase deduplicated re-verification, RecordReviewVerdict independence, and Prompt Composer preambles", () => {
    const dir = makeTempDir("p7-base-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const nextId = makeSeqIds("bs");
    try {
      let state = seedProjectWithWorker({
        db,
        sink,
        nextId,
        withVerificationSpec: true,
        engine: "codex",
      });

      // Add a second worker that is untrusted
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "CreateThread",
          projectId: "proj-1",
          threadId: "w-untrusted",
          repoId: "repo-1",
          role: "worker",
          origin: "spawned",
          title: "Untrusted Worker",
          preferredEngine: "codex",
        },
        "cmd-w2",
        1_210,
        nextId,
      ).nextState;

      // Complete both workers with passed os_sandbox runs on base-1
      for (const [tid, turnId, trust] of [
        ["w-1", "t-w1", "trusted"],
        ["w-untrusted", "t-w2", "untrusted"],
      ] as const) {
        state = commitDecide(
          db,
          sink,
          state,
          {
            type: "SendPrompt",
            projectId: "proj-1",
            threadId: tid,
            turnId,
            userMessageId: `m-${tid}`,
            text: "go",
            trustLevel: trust,
          },
          `cmd-p-${tid}`,
          1_300,
          nextId,
        ).nextState;
        state = commitDecide(
          db,
          sink,
          state,
          {
            type: "DispatchTurn",
            projectId: "proj-1",
            threadId: tid,
            turnId,
            engineSessionId: null,
          },
          `cmd-d-${tid}`,
          1_310,
          nextId,
        ).nextState;
        const cmp = commitDecide(
          db,
          sink,
          state,
          {
            type: "CompleteTurn",
            projectId: "proj-1",
            threadId: tid,
            turnId,
            endCheckpointRef: `refs/anyprojects/checkpoints/${tid}/${turnId}`,
          },
          `cmd-c-${tid}`,
          1_320,
          nextId,
        );
        state = cmp.nextState;
        const qEv = cmp.events.find((e) => e.eventType === "VerificationQueued");
        if (qEv?.eventType !== "VerificationQueued") throw new Error("missing run");
        state = commitDecide(
          db,
          sink,
          state,
          {
            type: "RecordVerificationResult",
            projectId: "proj-1",
            repoId: "repo-1",
            runId: qEv.payload.run.id,
            threadId: tid,
            status: "passed",
            baseRef: "refs/heads/main",
            baseSha: "base-1",
            headTreeHash: `head-${tid}`,
            mergedTreeHash: `merged-${tid}`,
            testDelta: EMPTY_TEST_DELTA_SUMMARY,
            sandboxMode: "os_sandbox",
          },
          `cmd-pass-${tid}`,
          1_330,
          nextId,
        ).nextState;
      }

      // ObserveRepositoryBase -> queues RUN_VERIFICATION ONLY for trusted w-1 (not w-untrusted!)
      const obs = commitDecide(
        db,
        sink,
        state,
        {
          type: "ObserveRepositoryBase",
          projectId: "proj-1",
          repoId: "repo-1",
          baseBranch: "main",
          baseRef: "refs/heads/main",
          currentBaseSha: "base-2",
        },
        "cmd-obs-2",
        1_400,
        nextId,
      );
      state = obs.nextState;
      expect(obs.outboxEffects).toHaveLength(1);
      expect(obs.outboxEffects[0]?.effectType).toBe("RUN_VERIFICATION");
      if (obs.outboxEffects[0]?.effectType === "RUN_VERIFICATION") {
        expect(obs.outboxEffects[0].payload.threadId).toBe("w-1");
      }

      // Calling ObserveRepositoryBase again while w-1 already has an inflight run is deduplicated
      const obsDup = commitDecide(
        db,
        sink,
        state,
        {
          type: "ObserveRepositoryBase",
          projectId: "proj-1",
          repoId: "repo-1",
          baseBranch: "main",
          baseRef: "refs/heads/main",
          currentBaseSha: "base-3",
        },
        "cmd-obs-3",
        1_410,
        nextId,
      );
      expect(obsDup.outboxEffects).toHaveLength(0);

      // RecordReviewVerdict computes independence from target thread's usedFamilies
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "CreateThread",
          projectId: "proj-1",
          threadId: "reviewer-1",
          repoId: "repo-1",
          role: "worker",
          origin: "spawned",
          title: "Reviewer",
          preferredEngine: "claude",
          readOnly: true,
        } as unknown as Parameters<typeof decide>[1],
        "cmd-rev-thread",
        1_420,
        nextId,
      ).nextState;

      const independentVerdict = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordReviewVerdict",
          projectId: "proj-1",
          verdictId: "v-ind",
          reviewerThreadId: "reviewer-1",
          targetThreadId: "w-1",
          targetTreeHash: "merged-w-1",
          verdict: "approve",
          independence: "independent",
          reviewerFamily: "anthropic",
          summary: "Clean implementation",
          findings: [],
        },
        "cmd-verdict-ind",
        1_430,
        nextId,
      );
      state = independentVerdict.nextState;
      expect(state.reviewVerdicts["v-ind"]?.independence).toBe("independent");

      const degradedVerdict = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordReviewVerdict",
          projectId: "proj-1",
          verdictId: "v-deg",
          reviewerThreadId: "reviewer-1",
          targetThreadId: "w-1",
          targetTreeHash: "merged-w-1",
          verdict: "request_changes",
          independence: "independent", // claimed independent, but openai is w-1's family -> degraded!
          reviewerFamily: "openai",
          summary: "Same family",
          findings: [],
        },
        "cmd-verdict-deg",
        1_440,
        nextId,
      );
      expect(degradedVerdict.nextState.reviewVerdicts["v-deg"]?.independence).toBe("degraded");

      // Verification approval request -> ResolveDecision(deny) -> VerificationRecorded(rejected) + repair_exhausted
      const runForApproval = decide(
        state,
        {
          type: "RunVerification",
          projectId: "proj-1",
          threadId: "w-1",
          runId: "run-approval-test",
        },
        makeCtx("cmd-run-appr", 1_500),
      ).nextState;
      const reqAppr = decide(
        runForApproval,
        {
          type: "RequestVerificationApproval",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: "run-approval-test",
          threadId: "w-1",
          baseRef: "refs/heads/main",
          baseSha: "base-3",
          headTreeHash: "head-w-1",
          mergedTreeHash: "merged-w-1-b",
          verifiedCommitSha: "commit-w-1-b",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
          reason: "network_mode_full",
          decisionId: "dec-net-full",
        },
        makeCtx("cmd-req-appr", 1_510),
      ).nextState;
      const denied = decide(
        reqAppr,
        {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: "dec-net-full",
          optionId: "deny",
        },
        makeCtx("cmd-deny-appr", 1_520),
      );
      expect(denied.nextState.verificationRuns["run-approval-test"]?.status).toBe("rejected");
      expect(
        Object.values(denied.nextState.decisions).some(
          (d) => d.kind === "repair_exhausted" && d.reason === "verification_rejected",
        ),
      ).toBe(true);

      // Prompt Composer pure preambles for verification_repair & Decision resolution
      const repairPreamble = composeVerificationRepairPreamble({
        verificationRunId: "run-1",
        attempt: 1,
        maxAttempts: 2,
        failedCommandId: "test",
        exitCode: 1,
        logExcerpt: "FAIL src/foo.test.ts",
        lockedTestPaths: ["src/contract.test.ts"],
      });
      expect(repairPreamble).toContain("Attempt 1/2");
      expect(repairPreamble).toContain("src/contract.test.ts");
      expect(repairPreamble).toContain("FAIL src/foo.test.ts");

      const decisionPreamble = composeDecisionResolutionPreamble({
        decision: {
          id: "dec-1",
          kind: "repair_exhausted",
          question: "Merge conflict detected",
          reason: "merge_conflict",
          options: [
            {
              id: "sync_and_repair",
              label: "Sync base & instruct worker",
              riskLevel: "medium",
              action: "sync_and_repair",
            },
          ],
        },
        chosenOptionId: "sync_and_repair",
        responseNote: "Keep new API signature",
        conflictingFiles: ["src/api.ts"],
        targetBaseSha: "base-3",
      });
      expect(decisionPreamble).toContain("src/api.ts");
      expect(decisionPreamble).toContain("Keep new API signature");

      const composed = composeTurnPrompt({
        role: "worker",
        caps: deriveEngineCaps("codex", { protocolVersion: 1 }),
        contractVersion: 1,
        contextVersion: 0,
        injected: { contract: 1, context: 0 },
        contextSnapshotText: null,
        inboxSummaryLines: [],
        userText: "Proceed.",
        verificationRepairPreamble: repairPreamble,
        decisionResolutionPreamble: decisionPreamble,
      });
      expect(composed.preamble).toContain("Attempt 1/2");
      expect(composed.preamble).toContain("Keep new API signature");
    } finally {
      db.close();
    }
  });

  it("cross-review regressions: untrusted non-elevation, specHash change mid-run, checkpointRef sync, repair_exhausted supersede, readOnly finish, and gitActionCompleted gate", () => {
    const dir = makeTempDir("p7-cr-orch-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db);
    const nextId = makeSeqIds("cro");
    try {
      let state = seedProjectWithWorker({
        db,
        sink,
        nextId,
        withVerificationSpec: true,
        autoRepairEnabled: true,
        maxRepairAttempts: 2,
      });

      // 1. Untrusted turn keeps resolveThreadTrustLevel permanently "untrusted" even after subsequent trusted turns
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-untr-1",
          userMessageId: "m-untr-1",
          text: "external webhook",
          trustLevel: "untrusted",
        },
        "cmd-untr-1",
        2_000,
        nextId,
      ).nextState;
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-untr-1",
          engineSessionId: null,
        },
        "cmd-untr-1d",
        2_010,
        nextId,
      ).nextState;
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-untr-1",
          endCheckpointRef: "refs/anyprojects/checkpoints/w-1/t-untr-1",
        },
        "cmd-untr-1c",
        2_020,
        nextId,
      ).nextState;
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "SteerWorker",
          projectId: "proj-1",
          workerThreadId: "w-1",
          turnId: "t-steer-2",
          userMessageId: "m-steer-2",
          feedbackPrompt: "please clean up",
        },
        "cmd-steer-2",
        2_030,
        nextId,
      ).nextState;
      expect(resolveThreadTrustLevel(state, "w-1", "t-steer-2")).toBe("untrusted");
      expect(state.turns["t-steer-2"]?.trustLevel).toBe("untrusted");

      // Complete steer turn -> queues run with old specHash
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-steer-2",
          engineSessionId: null,
        },
        "cmd-steer-2d",
        2_040,
        nextId,
      ).nextState;
      const cmpSteer = commitDecide(
        db,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-steer-2",
          endCheckpointRef: "refs/anyprojects/checkpoints/w-1/t-steer-2",
        },
        "cmd-steer-2c",
        2_050,
        nextId,
      );
      state = cmpSteer.nextState;
      const runOldEv = cmpSteer.events.find((e) => e.eventType === "VerificationQueued");
      expect(runOldEv?.eventType).toBe("VerificationQueued");
      if (runOldEv?.eventType !== "VerificationQueued") throw new Error("missing runOld");

      // 2. RecordVerificationStarted updates checkpointRef in state & SQLite
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationStarted",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runOldEv.payload.run.id,
          threadId: "w-1",
          checkpointRef: "refs/anyprojects/checkpoints/w-1/manual-sync",
          baseRef: "refs/heads/main",
          baseSha: "base-1",
          headTreeHash: "head-1",
          startedAt: 2_060,
        },
        "cmd-start-old",
        2_060,
        nextId,
      ).nextState;
      expect(state.verificationRuns[runOldEv.payload.run.id]?.checkpointRef).toBe(
        "refs/anyprojects/checkpoints/w-1/manual-sync",
      );
      expect(db.getVerificationRun(runOldEv.payload.run.id)?.checkpointRef).toBe(
        "refs/anyprojects/checkpoints/w-1/manual-sync",
      );

      // 3. Updating verification spec mid-run causes old-spec result to be superseded (no adopt decision, no repair)
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-1",
          repoId: "repo-1",
          commands: [
            {
              id: "test-v2",
              label: "test v2",
              executable: "pnpm",
              args: ["test", "--run"],
              networkMode: "none",
              stages: ["implement"],
              timeoutMs: 60_000,
            },
          ],
          surfaceGlobs: [...DEFAULT_VERIFICATION_SURFACE_GLOBS],
          testGlobs: [...DEFAULT_TEST_FILE_GLOBS],
        },
        "cmd-spec-v2",
        2_070,
        nextId,
      ).nextState;
      const oldRes = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runOldEv.payload.run.id,
          threadId: "w-1",
          status: "passed",
          baseSha: "base-1",
          headTreeHash: "head-1",
          mergedTreeHash: "merged-1",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-res-old",
        2_080,
        nextId,
      );
      state = oldRes.nextState;
      expect(
        Object.values(state.decisions).some((d) => d.kind === "adopt" && d.status === "pending"),
      ).toBe(false);

      // 4. Passing result on current spec supersedes pending repair_exhausted and creates adopt decision,
      //    and ResolveDecision(merge) without gitActionCompleted is rejected.
      const runManual1 = commitDecide(
        db,
        sink,
        state,
        {
          type: "RunVerification",
          projectId: "proj-1",
          repoId: "repo-1",
          threadId: "w-1",
        },
        "cmd-run-m1",
        2_090,
        nextId,
      );
      state = runManual1.nextState;
      const runM1Ev = runManual1.events.find((e) => e.eventType === "VerificationQueued");
      if (runM1Ev?.eventType !== "VerificationQueued") throw new Error("missing runM1");
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runM1Ev.payload.run.id,
          threadId: "w-1",
          status: "failed",
          baseSha: "base-1",
          headTreeHash: "head-1",
          failureKind: "command_exit",
          exitCode: 1,
          failedCommandId: "test-v2",
          logDigest: "dig-u",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-res-m1-fail",
        2_100,
        nextId,
      ).nextState;
      expect(
        Object.values(state.decisions).some(
          (d) => d.kind === "repair_exhausted" && d.status === "pending",
        ),
      ).toBe(true);

      const runManual2 = commitDecide(
        db,
        sink,
        state,
        {
          type: "RunVerification",
          projectId: "proj-1",
          repoId: "repo-1",
          threadId: "w-1",
        },
        "cmd-run-m2",
        2_110,
        nextId,
      );
      state = runManual2.nextState;
      const runM2Ev = runManual2.events.find((e) => e.eventType === "VerificationQueued");
      if (runM2Ev?.eventType !== "VerificationQueued") throw new Error("missing runM2");
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runM2Ev.payload.run.id,
          threadId: "w-1",
          status: "passed",
          baseSha: "base-1",
          headTreeHash: "head-1",
          mergedTreeHash: "merged-2",
          executedCommandIds: ["test-v2"],
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-res-m2-pass",
        2_120,
        nextId,
      ).nextState;
      expect(
        Object.values(state.decisions).every(
          (d) => d.kind !== "repair_exhausted" || d.status === "superseded",
        ),
      ).toBe(true);
      const adoptDec = Object.values(state.decisions).find(
        (d) => d.kind === "adopt" && d.status === "pending",
      );
      expect(adoptDec).toBeTruthy();
      if (!adoptDec) throw new Error("missing adoptDec");
      const mergeOpt = adoptDec.options.find(
        (o) => (o.action ?? o.id) === "merge" || (o.action ?? o.id) === "merge_local",
      );
      if (!mergeOpt) throw new Error("missing mergeOpt");
      expect(() =>
        decide(
          state,
          {
            type: "ResolveDecision",
            projectId: "proj-1",
            decisionId: adoptDec.id,
            optionId: mergeOpt.id,
          },
          makeCtx("cmd-resolve-nogit", 2_130),
        ),
      ).toThrow(OrchestratorError);

      // 5. readOnly review worker calling RecordWorkerFinished is NOT deferred for verification
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "SpawnWorkerFromMcp",
          projectId: "proj-1",
          repoId: "repo-1",
          coordinatorThreadId: "coord-1",
          coordinatorTurnId: "t-coord-0",
          callerRole: "coordinator",
          trustLevel: "trusted",
          workerThreadId: "w-rev",
          taskId: "task-rev",
          initialTurnId: "t-rev-1",
          initialUserMessageId: "m-rev-1",
          taskTitle: "Reviewer",
          prompt: "Review diff",
          promptHash: "hash-rev-1",
          engine: "claude",
          readOnly: true,
        },
        "cmd-rev-create",
        2_140,
        nextId,
      ).nextState;
      expect(state.threads["w-rev"]?.readOnly).toBe(true);
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-rev",
          turnId: "t-rev-1",
          engineSessionId: null,
        },
        "cmd-rev-d",
        2_160,
        nextId,
      ).nextState;
      const inboxBeforeRev = Object.keys(state.inboxItems).length;
      const revFin = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-rev",
          status: "done",
          summary: "LGTM",
        },
        "cmd-rev-fin",
        2_170,
        nextId,
      );
      expect(Object.keys(revFin.nextState.inboxItems).length).toBeGreaterThan(inboxBeforeRev);

      // 6. Invalidating a pending verification approval also interrupts its awaiting_approval run
      const leftoverInflight = Object.values(state.verificationRuns)
        .filter(
          (r) =>
            r.threadId === "w-1" &&
            (r.status === "queued" || r.status === "running" || r.status === "awaiting_approval"),
        )
        .map((r) => r.id);
      if (leftoverInflight.length > 0) {
        state = commitDecide(
          db,
          sink,
          state,
          {
            type: "InterruptInflightVerifications",
            projectId: "proj-1",
            runIds: leftoverInflight,
            reason: "test_cleanup",
          },
          "cmd-cleanup-inflight",
          2_175,
          nextId,
        ).nextState;
      }
      expect(hasInflightVerificationForThread(state, "w-1")).toBe(false);
      const runAppr = commitDecide(
        db,
        sink,
        state,
        {
          type: "RunVerification",
          projectId: "proj-1",
          repoId: "repo-1",
          threadId: "w-1",
        },
        "cmd-run-appr",
        2_180,
        nextId,
      );
      state = runAppr.nextState;
      const runApprEv = runAppr.events.find((e) => e.eventType === "VerificationQueued");
      if (runApprEv?.eventType !== "VerificationQueued") throw new Error("missing runAppr");
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RequestVerificationApproval",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runApprEv.payload.run.id,
          threadId: "w-1",
          baseRef: "refs/heads/main",
          baseSha: "base-1",
          headTreeHash: "head-1",
          mergedTreeHash: "merged-appr",
          verifiedCommitSha: "commit-appr",
          reason: "full_network_requested",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-req-appr2",
        2_190,
        nextId,
      ).nextState;
      expect(hasInflightVerificationForThread(state, "w-1")).toBe(true);
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-after-appr",
          userMessageId: "m-after-appr",
          text: "Supersede awaiting_approval",
        },
        "cmd-prompt-supersede",
        2_200,
        nextId,
      ).nextState;
      expect(state.verificationRuns[runApprEv.payload.run.id]?.status).toBe("interrupted");
      expect(hasInflightVerificationForThread(state, "w-1")).toBe(false);

      // 7. specChangedDuringRun on matching latestCheckpointRef auto-requeues under new specHash
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-after-appr",
          engineSessionId: null,
        },
        "cmd-after-appr-d",
        2_210,
        nextId,
      ).nextState;
      const cmpAfterAppr = commitDecide(
        db,
        sink,
        state,
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "w-1",
          turnId: "t-after-appr",
          endCheckpointRef: "refs/anyprojects/checkpoints/w-1/t-after-appr",
        },
        "cmd-after-appr-c",
        2_220,
        nextId,
      );
      state = cmpAfterAppr.nextState;
      let runPreId = (() => {
        const ev = cmpAfterAppr.events.find((e) => e.eventType === "VerificationQueued");
        return ev?.eventType === "VerificationQueued" ? ev.payload.run.id : null;
      })();
      if (!runPreId) {
        const runBeforeSpec = commitDecide(
          db,
          sink,
          state,
          {
            type: "RunVerification",
            projectId: "proj-1",
            repoId: "repo-1",
            threadId: "w-1",
          },
          "cmd-run-prespec",
          2_230,
          nextId,
        );
        state = runBeforeSpec.nextState;
        const runPreEv = runBeforeSpec.events.find((e) => e.eventType === "VerificationQueued");
        if (runPreEv?.eventType !== "VerificationQueued") throw new Error("missing runPre");
        runPreId = runPreEv.payload.run.id;
      }
      const specV3 = commitDecide(
        db,
        sink,
        state,
        {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-1",
          repoId: "repo-1",
          commands: [
            {
              id: "test-v3",
              label: "test v3",
              executable: "pnpm",
              args: ["test"],
              networkMode: "none",
              stages: ["implement"],
              timeoutMs: 60_000,
            },
          ],
          surfaceGlobs: [...DEFAULT_VERIFICATION_SURFACE_GLOBS],
          testGlobs: [...DEFAULT_TEST_FILE_GLOBS],
        },
        "cmd-spec-v3",
        2_240,
        nextId,
      );
      state = specV3.nextState;
      const newSpecHash = state.verificationSpecs["repo-1"]?.specHash;
      const specMismatchRes = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runPreId,
          threadId: "w-1",
          status: "error",
          errorKind: "spec_hash_mismatch",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-res-prespec",
        2_250,
        nextId,
      );
      state = specMismatchRes.nextState;
      const requeuedEv = specMismatchRes.events.find((e) => e.eventType === "VerificationQueued");
      expect(requeuedEv?.eventType).toBe("VerificationQueued");
      if (requeuedEv?.eventType !== "VerificationQueued") throw new Error("expected auto-requeue");
      expect(requeuedEv.payload.run.specHash).toBe(newSpecHash);

      // 8. Passing auto-reverify on the same checkpointRef does NOT duplicate worker_finished inbox items,
      //    and RecordPullRequestCreated with decisionResolution resolves the adopt decision atomically.
      const verified = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: requeuedEv.payload.run.id,
          threadId: "w-1",
          status: "passed",
          baseSha: "base-1",
          headTreeHash: "head-3",
          mergedTreeHash: "merged-3",
          executedCommandIds: ["test-v3"],
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-res-v3-pass1",
        2_260,
        nextId,
      );
      state = verified.nextState;
      const recorded = verified.events.find((event) => event.eventType === "VerificationRecorded");
      if (!recorded) throw new Error("missing verification");
      expect(isSupersededNotification(recorded, verified.events, state)).toBe(true);
      expect(isSupersededNotification(recorded, [recorded], state)).toBe(false);
      const workerFinishedAfter1 = Object.values(state.inboxItems).filter(
        (i) => i.refId === "w-1" && i.kind === "worker_finished",
      ).length;
      const runDup = commitDecide(
        db,
        sink,
        state,
        {
          type: "RunVerification",
          projectId: "proj-1",
          repoId: "repo-1",
          threadId: "w-1",
        },
        "cmd-run-dup",
        2_270,
        nextId,
      );
      state = runDup.nextState;
      const runDupEv = runDup.events.find((e) => e.eventType === "VerificationQueued");
      if (runDupEv?.eventType !== "VerificationQueued") throw new Error("missing runDup");
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runDupEv.payload.run.id,
          threadId: "w-1",
          status: "passed",
          baseSha: "base-2",
          headTreeHash: "head-3",
          mergedTreeHash: "merged-3b",
          executedCommandIds: ["test-v3"],
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-res-v3-pass2",
        2_280,
        nextId,
      ).nextState;
      const workerFinishedAfter2 = Object.values(state.inboxItems).filter(
        (i) => i.refId === "w-1" && i.kind === "worker_finished",
      ).length;
      expect(workerFinishedAfter2).toBe(workerFinishedAfter1);

      const pendingAdoptV3 = Object.values(state.decisions).find(
        (d) => d.kind === "adopt" && d.status === "pending" && d.threadId === "w-1",
      );
      if (!pendingAdoptV3) throw new Error("missing pendingAdoptV3");
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordPullRequestCreated",
          projectId: "proj-1",
          pr: {
            threadId: "w-1",
            repoId: "repo-1",
            prUrl: "https://github.com/org/repo/pull/99",
            branchName: "worker/w-1",
            title: "Ship w-1",
            createdAt: 2_290,
          },
          decisionResolution: {
            decisionId: pendingAdoptV3.id,
            optionId: "pr",
            responseNote: "Atomic PR note",
          },
        },
        "cmd-pr-atomic",
        2_290,
        nextId,
      ).nextState;
      expect(state.decisions[pendingAdoptV3.id]?.status).toBe("resolved");
      expect(state.decisions[pendingAdoptV3.id]?.responseNote).toBe("Atomic PR note");

      // 9. merge_conflict_unresolved repair_exhausted decision offers sync_and_repair
      const w1 = state.threads["w-1"];
      if (!w1) throw new Error("missing w-1");
      const mcuDec = buildRepairExhaustedDecision(
        state,
        makeCtx("cmd-mcu", 2_300, nextId),
        w1,
        null,
        "merge_conflict_unresolved",
        "trusted",
      );
      expect(mcuDec.options.some((o) => (o.action ?? o.id) === "sync_and_repair")).toBe(true);
      expect(mcuDec.options.some((o) => (o.action ?? o.id) === "rerun")).toBe(true);

      // 10. repair_exhausted steer reopens a ready Arena to running and supersedes its adopt decision
      const arenaState: OrchestratorState = {
        ...state,
        threads: {
          ...state.threads,
          "w-1": { ...w1, arenaGroupId: "arena-r2" },
        },
        arenas: {
          ...state.arenas,
          "arena-r2": {
            id: "arena-r2",
            projectId: "proj-1",
            repoId: "repo-1",
            title: "Arena R2",
            prompt: "Compare",
            baseCommit: "base-1",
            contextVersion: 1,
            sourceThreadId: "coord-1",
            sourceSeq: 1,
            engines: ["codex"],
            workerThreadIds: ["w-1"],
            status: "ready",
            winnerThreadId: null,
            createdAt: 2_300,
            updatedAt: 2_300,
          },
        },
        decisions: {
          ...state.decisions,
          [mcuDec.id]: mcuDec,
          "dec-arena-r2-adopt": {
            ...mcuDec,
            id: "dec-arena-r2-adopt",
            kind: "adopt",
            sourceRefId: "arena-r2",
            threadId: null,
            options: [{ id: "adopt:w-1", label: "Adopt w-1", riskLevel: "low", action: "adopt" }],
          },
        },
      };
      const steeredArena = decide(
        arenaState,
        {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: mcuDec.id,
          optionId: "steer",
          responseNote: "Fix edge case",
        },
        makeCtx("cmd-steer-arena-r2", 2_310, nextId),
      );
      expect(steeredArena.nextState.arenas["arena-r2"]?.status).toBe("running");
      expect(steeredArena.nextState.decisions["dec-arena-r2-adopt"]?.status).toBe("superseded");

      // 11. Pass -> Fail -> Pass on the SAME checkpointRef & specHash MUST re-notify worker_finished
      const runRecoverFail = commitDecide(
        db,
        sink,
        state,
        { type: "RunVerification", projectId: "proj-1", repoId: "repo-1", threadId: "w-1" },
        "cmd-run-rec-fail",
        2_320,
        nextId,
      );
      state = runRecoverFail.nextState;
      const runRecFailEv = runRecoverFail.events.find((e) => e.eventType === "VerificationQueued");
      if (runRecFailEv?.eventType !== "VerificationQueued") throw new Error("missing runRecFail");
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runRecFailEv.payload.run.id,
          threadId: "w-1",
          status: "error",
          errorKind: "infrastructure_error",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-res-rec-fail",
        2_330,
        nextId,
      ).nextState;
      const wfBeforeRecover = Object.values(state.inboxItems).filter(
        (i) => i.refId === "w-1" && i.kind === "worker_finished",
      ).length;
      const runRecoverPass = commitDecide(
        db,
        sink,
        state,
        { type: "RunVerification", projectId: "proj-1", repoId: "repo-1", threadId: "w-1" },
        "cmd-run-rec-pass",
        2_340,
        nextId,
      );
      state = runRecoverPass.nextState;
      const runRecPassEv = runRecoverPass.events.find((e) => e.eventType === "VerificationQueued");
      if (runRecPassEv?.eventType !== "VerificationQueued") throw new Error("missing runRecPass");
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runRecPassEv.payload.run.id,
          threadId: "w-1",
          status: "passed",
          baseSha: "base-2",
          headTreeHash: "head-3",
          mergedTreeHash: "merged-3c",
          executedCommandIds: ["test-v3"],
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-res-rec-pass",
        2_350,
        nextId,
      ).nextState;
      const wfAfterRecover = Object.values(state.inboxItems).filter(
        (i) => i.refId === "w-1" && i.kind === "worker_finished",
      ).length;
      expect(wfAfterRecover).toBe(wfBeforeRecover + 1);

      // 12. UpdateRepositoryVerificationSpec while awaiting_approval interrupts old run and auto-requeues under new specHash
      const runApprSpec = commitDecide(
        db,
        sink,
        state,
        { type: "RunVerification", projectId: "proj-1", repoId: "repo-1", threadId: "w-1" },
        "cmd-run-appr-spec",
        2_360,
        nextId,
      );
      state = runApprSpec.nextState;
      const runApprSpecEv = runApprSpec.events.find((e) => e.eventType === "VerificationQueued");
      if (runApprSpecEv?.eventType !== "VerificationQueued") throw new Error("missing runApprSpec");
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RequestVerificationApproval",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runApprSpecEv.payload.run.id,
          threadId: "w-1",
          baseRef: "refs/heads/main",
          baseSha: "base-2",
          headTreeHash: "head-3",
          mergedTreeHash: "merged-appr-spec",
          verifiedCommitSha: "commit-appr-spec",
          reason: "full_network_requested",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-req-appr-spec",
        2_370,
        nextId,
      ).nextState;
      const specV4 = commitDecide(
        db,
        sink,
        state,
        {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-1",
          repoId: "repo-1",
          commands: [
            {
              id: "test-v4",
              label: "test v4",
              executable: "pnpm",
              args: ["test"],
              networkMode: "none",
              stages: ["implement"],
              timeoutMs: 60_000,
            },
          ],
          surfaceGlobs: [...DEFAULT_VERIFICATION_SURFACE_GLOBS],
          testGlobs: [...DEFAULT_TEST_FILE_GLOBS],
        },
        "cmd-spec-v4",
        2_380,
        nextId,
      );
      state = specV4.nextState;
      expect(state.verificationRuns[runApprSpecEv.payload.run.id]?.status).toBe("interrupted");
      const requeuedV4 = specV4.events.find((e) => e.eventType === "VerificationQueued");
      expect(requeuedV4?.eventType).toBe("VerificationQueued");
      if (requeuedV4?.eventType !== "VerificationQueued") throw new Error("expected requeued v4");
      expect(requeuedV4.payload.run.specHash).toBe(state.verificationSpecs["repo-1"]?.specHash);

      // 13. Clearing verification spec (commands: []) while awaiting_approval interrupts run and emits repair_exhausted
      state = commitDecide(
        db,
        sink,
        state,
        {
          type: "RequestVerificationApproval",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: requeuedV4.payload.run.id,
          threadId: "w-1",
          baseRef: "refs/heads/main",
          baseSha: "base-2",
          headTreeHash: "head-3",
          mergedTreeHash: "merged-appr-v4",
          verifiedCommitSha: "commit-appr-v4",
          reason: "full_network_requested",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
          sandboxMode: "os_sandbox",
        },
        "cmd-req-appr-v4",
        2_390,
        nextId,
      ).nextState;
      const specCleared = commitDecide(
        db,
        sink,
        state,
        {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-1",
          repoId: "repo-1",
          commands: [],
          surfaceGlobs: [...DEFAULT_VERIFICATION_SURFACE_GLOBS],
          testGlobs: [...DEFAULT_TEST_FILE_GLOBS],
        },
        "cmd-spec-clear",
        2_400,
        nextId,
      );
      state = specCleared.nextState;
      expect(state.verificationRuns[requeuedV4.payload.run.id]?.status).toBe("interrupted");
      expect(
        specCleared.events.some(
          (e) =>
            e.eventType === "DecisionUpserted" &&
            e.payload.decision.kind === "repair_exhausted" &&
            e.payload.decision.reason === "verification_spec_removed",
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });
});
