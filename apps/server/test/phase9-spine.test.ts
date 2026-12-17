import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  computeVerificationSpecHash,
  MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  type MediaArtifact,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink, EventUpcasterRegistry } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { createEmptyOrchestratorState, decide } from "../src/orchestrator/state-machine.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

function makeArtifact(overrides: Partial<MediaArtifact> & { id: string }): MediaArtifact {
  return {
    projectId: "proj-1",
    repoId: "repo-1",
    threadId: "worker-1",
    source: { kind: "turn", turnId: "turn-1" },
    kind: "image",
    relativePath: `artifacts/${overrides.id}.png`,
    mimeType: "image/png",
    byteLength: 1024,
    sha256: `${overrides.id}`.padEnd(64, "0").slice(0, 64),
    width: 800,
    height: 600,
    trustLevel: "trusted",
    availability: "available",
    createdAt: 1_000,
    ...overrides,
  };
}

describe("Phase 9 Media Artifact SQLite spine, EventSink, and Pure Orchestrator", () => {
  it("migrates legacy v9 databases idempotently with media_artifacts table, indexes, and Phase 9 columns", () => {
    const dir = makeTempDir("p9-migrate-");
    const dbPath = join(dir, "main.db");

    // Seed a minimal v9 schema missing Phase 9 columns & media_artifacts table.
    const legacy = new Database(dbPath);
    legacy.exec(`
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
        slot_profile_overrides_json TEXT,
        auto_repair_enabled INTEGER NOT NULL DEFAULT 0,
        max_repair_attempts INTEGER NOT NULL DEFAULT 2,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        library_status TEXT NOT NULL DEFAULT 'active',
        library_changed_at INTEGER NOT NULL DEFAULT 0,
        library_version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE project_repositories (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        root_path TEXT NOT NULL,
        checkout_identity TEXT,
        default_base_branch TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 1,
        attached INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        chat_context_start INTEGER NOT NULL DEFAULT 0,
        repo_id TEXT,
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
        repair_attempts_since_user INTEGER NOT NULL DEFAULT 0,
        pending_verification_turn_id TEXT,
        plan_id TEXT,
        plan_node_id TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        library_status TEXT NOT NULL DEFAULT 'active',
        library_changed_at INTEGER NOT NULL DEFAULT 0,
        library_version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE turns (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        engine_session_id TEXT,
        trigger_kind TEXT NOT NULL CHECK (trigger_kind IN (
          'user', 'inbox', 'handover', 'subscription', 'finish_nudge',
          'verification_repair', 'coordinator_steer'
        )),
        trust_level TEXT NOT NULL,
        status TEXT NOT NULL,
        ordinal INTEGER,
        preamble_blob_sha256 TEXT,
        start_checkpoint_ref TEXT,
        end_checkpoint_ref TEXT,
        error_kind TEXT,
        error_detail TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE TABLE arenas (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, repo_id TEXT, created_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE device_tokens (
        id TEXT PRIMARY KEY, device_name TEXT NOT NULL, scope TEXT NOT NULL,
        token_hash TEXT NOT NULL, token_prefix TEXT NOT NULL,
        auth_method TEXT NOT NULL DEFAULT 'token',
        public_key_spki TEXT, public_key_fingerprint TEXT, route_hint_key_hex TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE repository_verification_specs (
        repo_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        commands_json TEXT NOT NULL DEFAULT '[]',
        surface_globs_json TEXT NOT NULL,
        test_globs_json TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE verification_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        turn_id TEXT,
        checkpoint_ref TEXT NOT NULL,
        base_ref TEXT,
        base_target TEXT,
        base_sha TEXT,
        head_tree_hash TEXT,
        merged_tree_hash TEXT,
        verified_commit_sha TEXT,
        spec_hash TEXT NOT NULL,
        requested_scope TEXT NOT NULL,
        adoptable INTEGER NOT NULL DEFAULT 0,
        executed_command_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        failure_kind TEXT,
        exit_code INTEGER,
        failed_command_id TEXT,
        error_kind TEXT,
        log_blob_sha256 TEXT,
        log_digest TEXT,
        surface_touched INTEGER NOT NULL DEFAULT 0,
        upstream_locked_tests_touched INTEGER NOT NULL DEFAULT 0,
        touched_surface_paths_json TEXT NOT NULL DEFAULT '[]',
        test_delta_json TEXT NOT NULL DEFAULT '{}',
        conflicting_files_json TEXT NOT NULL DEFAULT '[]',
        sandbox_mode TEXT,
        env_fingerprint TEXT,
        red_green_proof_json TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE TABLE workspace_verification_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        turn_id TEXT,
        manifest_sha256 TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        commands_json TEXT NOT NULL DEFAULT '[]',
        executed_command_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        exit_code INTEGER,
        failed_command_id TEXT,
        log_blob_sha256 TEXT,
        log_digest TEXT,
        sandbox_mode TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      PRAGMA user_version = 9;
    `);
    legacy.close();

    const db = new MainDb(dbPath);
    try {
      const mediaTable = db.reader
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'media_artifacts'`)
        .get() as { name: string } | undefined;
      expect(mediaTable?.name).toBe("media_artifacts");

      const indexes = (
        db.reader
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'media_artifacts'`,
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexes).toContain("idx_media_artifacts_thread_created");
      expect(indexes).toContain("idx_media_artifacts_source");
      expect(indexes).toContain("idx_media_artifacts_sha256_avail");

      const specCols = (
        db.reader.prepare(`PRAGMA table_info('repository_verification_specs')`).all() as Array<{
          name: string;
        }>
      ).map((col) => col.name);
      expect(specCols).toContain("artifact_globs_json");

      const verifCols = (
        db.reader.prepare(`PRAGMA table_info('verification_runs')`).all() as Array<{
          name: string;
        }>
      ).map((col) => col.name);
      expect(verifCols).toContain("harvest_warnings_json");

      const wsVerifCols = (
        db.reader.prepare(`PRAGMA table_info('workspace_verification_runs')`).all() as Array<{
          name: string;
        }>
      ).map((col) => col.name);
      expect(wsVerifCols).toContain("harvest_warnings_json");
    } finally {
      db.close();
    }

    // Opening a second time is completely idempotent
    const db2 = new MainDb(dbPath);
    db2.close();
  });

  it("handles RecordMediaArtifacts, EvictMediaArtifacts, Verification media atomic recording, @chats, pagination, snapshot bounds, and upcaster pass-through", () => {
    const dir = makeTempDir("p9-spine-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db, new EventUpcasterRegistry());

    try {
      let idSeq = 0;
      const nextId = () => `p9id-${++idSeq}`;
      let state = createEmptyOrchestratorState();

      const commitCmd = (commandId: string, command: Parameters<typeof decide>[1], now: number) => {
        const res = decide(state, command, { now, commandId, nextId });
        const commitRes = sink.commit({
          commandId,
          commandType: command.type,
          projectId: command.projectId,
          events: res.events,
          outboxEffects: res.outboxEffects,
          now,
        });
        state = res.nextState;
        return { res, commitRes };
      };

      // 1. Project + worker + unfiled @chat
      commitCmd(
        "c-proj",
        {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "Phase 9 Spine",
          rootPath: dir,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        1_000,
      );
      commitCmd(
        "c-worker",
        {
          type: "CreateThread",
          projectId: "proj-1",
          repoId: "repo-1",
          threadId: "worker-1",
          role: "worker",
          origin: "spawned",
          title: "Media worker",
          preferredEngine: "codex",
        },
        1_100,
      );
      commitCmd(
        "c-nongit",
        {
          type: "CreateThread",
          projectId: "proj-1",
          repoId: null,
          threadId: "worker-ws",
          role: "worker",
          origin: "spawned",
          title: "Workspace worker",
          preferredEngine: "claude",
        },
        1_150,
      );
      commitCmd(
        "c-chat",
        {
          type: "StartChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          userMessageId: "um-1",
          turnId: "chat-turn-1",
          text: "Render a preview image",
          engine: "claude",
        },
        1_200,
      );

      // 2. UpdateRepositoryVerificationSpec with and without artifactGlobs
      const commands = [{ id: "test", label: "pnpm test", executable: "pnpm", args: ["test"] }];
      const { res: specWithoutRes } = commitCmd(
        "c-spec-1",
        {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-1",
          repoId: "repo-1",
          commands,
        },
        1_300,
      );
      const spec1 = db.getRepositoryVerificationSpec("repo-1");
      if (!spec1) {
        throw new Error("Expected spec1 to be persisted");
      }
      expect(spec1.artifactGlobs).toBeUndefined();
      expect(spec1.specHash).toBe(
        computeVerificationSpecHash({
          commands,
          surfaceGlobs: spec1.surfaceGlobs,
          testGlobs: spec1.testGlobs,
        }),
      );
      expect(specWithoutRes.events[0]?.eventType).toBe("RepositoryVerificationSpecUpdated");

      const customArtifactGlobs = ["artifacts/**/*.png", "videos/**/*.mp4"];
      commitCmd(
        "c-spec-2",
        {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-1",
          repoId: "repo-1",
          commands,
          artifactGlobs: customArtifactGlobs,
        },
        1_400,
      );
      const spec2 = db.getRepositoryVerificationSpec("repo-1");
      expect(spec2?.artifactGlobs).toEqual(customArtifactGlobs);
      expect(spec2?.specHash).not.toBe(spec1?.specHash);

      // 3. Atomic verification + mediaArtifacts + harvestWarnings (failed/warning must not change adoptable)
      commitCmd(
        "c-complete-turn",
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "worker-1",
          turnId: "turn-w1",
          userMessageId: "um-w1",
          text: "Implement feature",
        },
        1_500,
      );
      commitCmd(
        "c-dispatch",
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "worker-1",
          turnId: "turn-w1",
          engineSessionId: null,
        },
        1_550,
      );
      commitCmd(
        "c-finish-turn",
        {
          type: "CompleteTurn",
          projectId: "proj-1",
          threadId: "worker-1",
          turnId: "turn-w1",
          repoId: "repo-1",
          endCheckpointRef: "refs/anyprojects/checkpoints/worker-1/turn-w1",
        },
        1_600,
      );
      const queuedRun = Object.values(state.verificationRuns)[0];
      if (!queuedRun) {
        throw new Error("Expected queued verification run");
      }
      const verifMedia = makeArtifact({
        id: "art-verif-1",
        threadId: "worker-1",
        source: { kind: "repository_verification", runId: queuedRun.id },
        kind: "video",
        relativePath: "test-results/trace.webm",
        mimeType: "video/webm",
        byteLength: 500_000,
        sha256: "v".repeat(64),
        durationMs: 4200,
        createdAt: 1_700,
      });
      const { res: verifRes, commitRes: verifCommit } = commitCmd(
        "c-verif-rec",
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: queuedRun.id,
          threadId: "worker-1",
          status: "passed",
          baseRef: "refs/heads/main",
          baseSha: "base-sha-1",
          headTreeHash: "head-tree-1",
          mergedTreeHash: "merged-tree-1",
          verifiedCommitSha: "verified-commit-1",
          executedCommandIds: ["test"],
          sandboxMode: "os_sandbox",
          mediaArtifacts: [verifMedia],
          harvestWarnings: ["Skipped oversize artifact big.mp4"],
          endedAt: 1_700,
        },
        1_700,
      );
      expect(verifRes.events.some((e) => e.eventType === "VerificationRecorded")).toBe(true);
      expect(verifRes.events.some((e) => e.eventType === "MediaArtifactsRecorded")).toBe(true);
      expect(verifCommit.ops).toContainEqual({
        op: "mediaArtifact.recorded",
        projectId: "proj-1",
        threadId: "worker-1",
        artifacts: [verifMedia],
      });
      const storedRun = db.getVerificationRun(queuedRun.id);
      expect(storedRun?.adoptable).toBe(true);
      expect(storedRun?.harvestWarnings).toEqual(["Skipped oversize artifact big.mp4"]);

      // 4. RecordWorkspaceVerificationResult with mediaArtifacts + harvestWarnings
      const wsRun: WorkspaceVerificationRun = {
        id: "ws-run-1",
        projectId: "proj-1",
        threadId: "worker-ws",
        turnId: null,
        manifestSha256: "m".repeat(64),
        fileCount: 3,
        totalBytes: 4096,
        commands,
        executedCommandIds: ["test"],
        status: "passed",
        exitCode: 0,
        failedCommandId: null,
        logBlobSha256: null,
        logDigest: "log-1",
        sandboxMode: "os_sandbox",
        startedAt: 1_800,
        endedAt: 1_850,
      };
      const wsMedia = makeArtifact({
        id: "art-ws-1",
        repoId: null,
        threadId: "worker-ws",
        source: { kind: "workspace_verification", runId: wsRun.id },
        kind: "image",
        relativePath: "artifacts/ws.png",
        sha256: "w".repeat(64),
        createdAt: 1_850,
      });
      const { res: wsRes } = commitCmd(
        "c-ws-rec",
        {
          type: "RecordWorkspaceVerificationResult",
          projectId: "proj-1",
          run: wsRun,
          mediaArtifacts: [wsMedia],
          harvestWarnings: ["Ignored image/svg+xml"],
        },
        1_850,
      );
      expect(wsRes.events.some((e) => e.eventType === "WorkspaceVerificationRecorded")).toBe(true);
      expect(wsRes.events.some((e) => e.eventType === "MediaArtifactsRecorded")).toBe(true);
      expect(db.getWorkspaceVerificationRun("ws-run-1")?.harvestWarnings).toEqual([
        "Ignored image/svg+xml",
      ]);

      // 5. @chats media recording + eviction
      const chatArt = makeArtifact({
        id: "art-chat-1",
        projectId: null,
        repoId: null,
        threadId: "chat-1",
        source: { kind: "turn", turnId: "chat-turn-1" },
        kind: "audio",
        mimeType: "audio/mpeg",
        relativePath: "out/clip.mp3",
        sha256: "a".repeat(64),
        trustLevel: "untrusted",
        createdAt: 1_900,
      });
      const { commitRes: chatRecCommit } = commitCmd(
        "c-chat-media",
        {
          type: "RecordMediaArtifacts",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          artifacts: [chatArt],
        },
        1_900,
      );
      expect(chatRecCommit.events[0]?.event.projectId).toBe(CHAT_SCOPE);
      expect(db.getMediaArtifactById("art-chat-1")?.projectId).toBeNull();
      expect(db.listMediaArtifactsForSnapshot(CHAT_SCOPE).map((a) => a.id)).toEqual(["art-chat-1"]);

      // 6. Snapshot bound (50 per scope) & pagination
      const batchArtifacts: MediaArtifact[] = [];
      for (let i = 0; i < 60; i += 1) {
        batchArtifacts.push(
          makeArtifact({
            id: `art-turn-${String(i).padStart(2, "0")}`,
            threadId: "worker-1",
            source: { kind: "turn", turnId: "turn-w1" },
            kind: i === 0 ? "video" : "image",
            mimeType: i === 0 ? "video/mp4" : "image/png",
            sha256: i < 2 ? "shared".padEnd(64, "f") : `sha-${i}`.padEnd(64, "0"),
            createdAt: 2_000 + i,
          }),
        );
      }
      commitCmd(
        "c-batch-media",
        {
          type: "RecordMediaArtifacts",
          projectId: "proj-1",
          threadId: "worker-1",
          artifacts: batchArtifacts,
        },
        2_100,
      );

      const snapshotArts = db.listMediaArtifactsForSnapshot("proj-1");
      const worker1TurnArts = snapshotArts.filter(
        (a) => a.threadId === "worker-1" && a.source.kind === "turn",
      );
      const worker1VerifArts = snapshotArts.filter(
        (a) => a.threadId === "worker-1" && a.source.kind === "repository_verification",
      );
      expect(worker1TurnArts).toHaveLength(MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE);
      expect(worker1VerifArts).toHaveLength(1);
      // Latest 50 (indices 10..59)
      expect(worker1TurnArts[0]?.id).toBe("art-turn-10");
      expect(worker1TurnArts[49]?.id).toBe("art-turn-59");

      // Paginate older history
      const page1 = db.listMediaArtifactsByThread("worker-1", undefined, 10);
      expect(page1).toHaveLength(10);
      expect(page1[0]?.id).toBe("art-turn-59");
      const oldestInPage1 = page1[page1.length - 1];
      if (!oldestInPage1) {
        throw new Error("Expected oldest item in page 1");
      }
      const page2 = db.listMediaArtifactsByThread("worker-1", oldestInPage1.createdAt, 10);
      expect(page2).toHaveLength(10);
      expect(page2[0]?.createdAt).toBeLessThan(oldestInPage1.createdAt);

      // Ref counts & eviction ordering (videos first, oldest first)
      const sharedSha = "shared".padEnd(64, "f");
      expect(db.countAvailableRefsBySha256(sharedSha)).toBe(2);
      const evictable = db.listEvictableMediaArtifacts();
      expect(evictable[0]?.kind).toBe("video");
      expect(evictable[0]?.id).toBe("art-verif-1");
      expect(evictable[1]?.id).toBe("art-turn-00");
      expect(db.listAllAvailableMediaSha256s()).toContain(sharedSha);

      const { commitRes: evictCommit } = commitCmd(
        "c-evict",
        {
          type: "EvictMediaArtifacts",
          projectId: "proj-1",
          artifactIds: ["art-verif-1", "art-turn-00"],
          evictedAt: 3_000,
          reason: "quota",
        },
        3_000,
      );
      expect(evictCommit.ops).toContainEqual({
        op: "mediaArtifact.evicted",
        projectId: "proj-1",
        artifactIds: ["art-verif-1", "art-turn-00"],
        evictedAt: 3_000,
        reason: "quota",
      });
      expect(db.getMediaArtifactById("art-verif-1")?.availability).toBe("evicted");
      expect(db.countAvailableRefsBySha256(sharedSha)).toBe(1);
      expect(db.listAllAvailableMediaSha256s()).not.toContain("v".repeat(64));

      // 7. Rehydration & upcaster pass-through
      const rehydrated = db.readOrchestratorState();
      expect(rehydrated.mediaArtifacts["art-verif-1"]?.availability).toBe("evicted");
      expect(rehydrated.mediaArtifacts["art-chat-1"]?.projectId).toBeNull();
      expect(rehydrated.verificationSpecs["repo-1"]?.artifactGlobs).toEqual(customArtifactGlobs);

      const upcasted = sink.readUpcastedEvents("proj-1", 0);
      const recordedEv = upcasted.find((e) => e.eventType === "MediaArtifactsRecorded");
      const evictedEv = upcasted.find((e) => e.eventType === "MediaArtifactsEvicted");
      expect(recordedEv?.eventVersion).toBe(1);
      expect(evictedEv?.eventVersion).toBe(1);

      const snap = db.readWorkspaceSnapshot("proj-1");
      expect(snap.state.mediaArtifacts?.["art-turn-59"]?.id).toBe("art-turn-59");

      // 8. RecordIntegrationTrain atomically records harvested mediaArtifacts alongside IntegrationTrainUpdated
      const trainArt = makeArtifact({
        id: "art-train-1",
        threadId: "worker-1",
        source: { kind: "repository_verification", runId: "run-train-1" },
        relativePath: "test-results/train-fail.png",
        createdAt: 4_000,
      });
      const { commitRes: trainCommit } = commitCmd(
        "c-train-media",
        {
          type: "RecordIntegrationTrain",
          projectId: "proj-1",
          train: {
            id: "train-1",
            projectId: "proj-1",
            repoId: "repo-1",
            planId: null,
            targetNodeId: null,
            members: [
              {
                threadId: "worker-1",
                checkpointRef: "refs/anyprojects/checkpoints/worker-1/turn-1",
                headTreeHash: "a".repeat(40),
                verificationRunId: "run-train-1",
                nodeId: null,
                baseSha: "b".repeat(40),
              },
            ],
            baseTarget: "local",
            baseRef: "refs/heads/main",
            baseSha: "b".repeat(40),
            combinedTreeHash: "c".repeat(40),
            verifiedCommitSha: "d".repeat(40),
            verificationRunId: "run-train-1",
            specHash: "spec-1",
            adoptable: false,
            conflictingThreadId: null,
            conflictingFiles: [],
            prUrl: null,
            adoptedCommit: null,
            status: "failed",
            createdAt: 4_000,
            updatedAt: 4_000,
          },
          mediaArtifacts: [trainArt],
        },
        4_000,
      );
      expect(trainCommit.ops).toContainEqual({
        op: "mediaArtifact.recorded",
        projectId: "proj-1",
        threadId: "worker-1",
        artifacts: [trainArt],
      });
      expect(db.getMediaArtifactById("art-train-1")?.source).toEqual({
        kind: "repository_verification",
        runId: "run-train-1",
      });
    } finally {
      db.close();
    }
  });
});
