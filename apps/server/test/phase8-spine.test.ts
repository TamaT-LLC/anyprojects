import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntegrationTrain, WorkspaceVerificationRun } from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { JournalDb } from "../src/db/journal-db.js";
import { MainDb } from "../src/db/main-db.js";
import { runStartupRecovery } from "../src/orchestrator/recovery.js";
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

describe("Phase 8 SQLite spine, EventSink projections, and recovery", () => {
  it("persists slotProfileOverrides, IntegrationTrain, WorkspaceVerificationRun, enforces at-most-once, and interrupts inflight trains/workspace runs on recovery", async () => {
    const dir = makeTempDir("p8-spine-");
    const db = new MainDb(join(dir, "main.db"));
    const journalDb = new JournalDb(join(dir, "journal.db"));
    const sink = new EventSink(db);

    try {
      let idSeq = 0;
      const nextId = () => `id-${++idSeq}`;
      let state = createEmptyOrchestratorState();

      const createProject = decide(
        state,
        {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "Phase 8 Spine",
          rootPath: dir,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        { now: 1_000, commandId: "cmd-create", nextId },
      );
      sink.commit({
        commandId: "cmd-create",
        commandType: "CreateProject",
        projectId: "proj-1",
        events: createProject.events,
        outboxEffects: createProject.outboxEffects,
        now: 1_000,
      });
      state = createProject.nextState;

      const updateSettings = decide(
        state,
        {
          type: "UpdateProjectSettings",
          projectId: "proj-1",
          slotProfileOverrides: { implement: "impl-claude-max" },
        },
        { now: 1_100, commandId: "cmd-settings", nextId },
      );
      sink.commit({
        commandId: "cmd-settings",
        commandType: "UpdateProjectSettings",
        projectId: "proj-1",
        events: updateSettings.events,
        outboxEffects: updateSettings.outboxEffects,
        now: 1_100,
      });
      state = updateSettings.nextState;

      const createWorker = decide(
        state,
        {
          type: "CreateThread",
          projectId: "proj-1",
          threadId: "w-nongit",
          repoId: null,
          role: "worker",
          origin: "spawned",
          title: "Non-git worker",
          preferredEngine: "codex",
        },
        { now: 1_200, commandId: "cmd-worker", nextId },
      );
      sink.commit({
        commandId: "cmd-worker",
        commandType: "CreateThread",
        projectId: "proj-1",
        events: createWorker.events,
        outboxEffects: createWorker.outboxEffects,
        now: 1_200,
      });
      state = createWorker.nextState;

      const inflightTrain: IntegrationTrain = {
        id: "train-1",
        projectId: "proj-1",
        repoId: "repo-1",
        planId: null,
        targetNodeId: null,
        members: [{ threadId: "w-nongit", checkpointRef: "refs/anyprojects/checkpoints/w1/t1" }],
        baseRef: "refs/heads/main",
        baseSha: "a".repeat(40),
        combinedTreeHash: null,
        verifiedCommitSha: null,
        verificationRunId: null,
        specHash: "b".repeat(64),
        adoptable: false,
        conflictingThreadId: null,
        conflictingFiles: [],
        prUrl: null,
        adoptedCommit: null,
        status: "running",
        createdAt: 1_300,
        updatedAt: 1_300,
      };
      const recordTrain = decide(
        state,
        { type: "RecordIntegrationTrain", projectId: "proj-1", train: inflightTrain },
        { now: 1_300, commandId: "cmd-train", nextId },
      );
      const trainCommit = sink.commit({
        commandId: "cmd-train",
        commandType: "RecordIntegrationTrain",
        projectId: "proj-1",
        events: recordTrain.events,
        outboxEffects: [
          {
            id: "ob-train-1",
            projectId: "proj-1",
            effectType: "RUN_INTEGRATION_TRAIN",
            idempotencyClass: "at-most-once",
            payload: { trainId: "train-1", repoId: "repo-1", threadIds: ["w-nongit"] },
          },
        ],
        now: 1_300,
      });
      expect(trainCommit.ops).toEqual([{ op: "integrationTrain.upserted", train: inflightTrain }]);
      state = recordTrain.nextState;

      const inflightWsRun: WorkspaceVerificationRun = {
        id: "ws-run-1",
        projectId: "proj-1",
        threadId: "w-nongit",
        turnId: null,
        manifestSha256: "c".repeat(64),
        fileCount: 2,
        totalBytes: 512,
        commands: [{ id: "test", label: "pytest", executable: "pytest", args: [] }],
        executedCommandIds: [],
        status: "running",
        exitCode: null,
        failedCommandId: null,
        logBlobSha256: null,
        logDigest: null,
        sandboxMode: "os_sandbox",
        startedAt: 1_400,
        endedAt: null,
      };
      const recordWsRun = decide(
        state,
        { type: "RecordWorkspaceVerificationResult", projectId: "proj-1", run: inflightWsRun },
        { now: 1_400, commandId: "cmd-ws-run", nextId },
      );
      const wsCommit = sink.commit({
        commandId: "cmd-ws-run",
        commandType: "RecordWorkspaceVerificationResult",
        projectId: "proj-1",
        events: recordWsRun.events,
        outboxEffects: [
          {
            id: "ob-ws-1",
            projectId: "proj-1",
            effectType: "RUN_WORKSPACE_VERIFICATION",
            idempotencyClass: "at-most-once",
            payload: {
              runId: "ws-run-1",
              threadId: "w-nongit",
              turnId: null,
              commands: inflightWsRun.commands,
            },
          },
        ],
        now: 1_400,
      });
      expect(wsCommit.ops).toEqual([
        { op: "workspaceVerificationRun.upserted", run: inflightWsRun },
      ]);

      // Enforce at-most-once on RUN_INTEGRATION_TRAIN & RUN_WORKSPACE_VERIFICATION
      expect(() =>
        sink.commit({
          commandId: "cmd-bad-outbox",
          commandType: "RecordIntegrationTrain",
          projectId: "proj-1",
          events: [],
          outboxEffects: [
            {
              id: "ob-bad",
              projectId: "p1",
              effectType: "RUN_INTEGRATION_TRAIN",
              idempotencyClass: "idempotent" as unknown as "at-most-once",
              payload: { trainId: "t", repoId: "r", threadIds: [] },
            },
          ],
          now: 1_450,
        }),
      ).toThrow(/at-most-once/);

      const hydratedBefore = db.readOrchestratorState();
      expect(hydratedBefore.projects["proj-1"]?.slotProfileOverrides).toEqual({
        implement: "impl-claude-max",
      });
      expect(hydratedBefore.integrationTrains["train-1"]?.status).toBe("running");
      expect(hydratedBefore.workspaceVerificationRuns["ws-run-1"]?.status).toBe("running");

      const snapBefore = db.readWorkspaceSnapshot("proj-1");
      expect(snapBefore.state.integrationTrains?.["train-1"]?.id).toBe("train-1");
      expect(snapBefore.state.workspaceVerificationRuns?.["ws-run-1"]?.id).toBe("ws-run-1");

      // Startup recovery marks inflight train & workspace run interrupted and abandons their outbox rows
      const report = await runStartupRecovery({
        mainDb: db,
        journalDb,
        eventSink: sink,
        acquireServerLock: () => ({ acquired: true }),
        now: () => 2_000,
        nextId,
      });

      expect(report.interruptedIntegrationTrainIds).toEqual(["train-1"]);
      expect(report.interruptedWorkspaceVerificationRunIds).toEqual(["ws-run-1"]);
      expect(report.abandonedAtMostOnceOutboxCount).toBe(2);
      expect(db.listResumableIdempotentOutbox()).toHaveLength(0);
      expect(db.getIntegrationTrain("train-1")?.status).toBe("interrupted");
      expect(db.getWorkspaceVerificationRun("ws-run-1")?.status).toBe("interrupted");
    } finally {
      journalDb.close();
      db.close();
    }
  });
});
