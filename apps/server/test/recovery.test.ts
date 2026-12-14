import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventSink, JournalDb, MainDb } from "../src/db/index.js";
import {
  CrashLoopDetector,
  createEmptyOrchestratorState,
  decide,
  FileCrashHistoryStore,
  runStartupRecovery,
} from "../src/orchestrator/index.js";
import { CommandQueue } from "../src/runtime/command-queue.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepoWithManagedWorktree(): {
  repoPath: string;
  worktreePath: string;
  mainLockPath: string;
  worktreeLockPath: string;
  baseCommit: string;
} {
  const baseDir = makeTempDir("anyprojects-rec-git-");
  const repoPath = join(baseDir, "repo");
  const worktreePath = join(baseDir, "wt-worker-1");

  execFileSync("git", ["init", "-b", "main", repoPath]);
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@example.com"]);
  writeFileSync(join(repoPath, "README.md"), "hello\n");
  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "initial"]);

  const baseCommit = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  execFileSync("git", [
    "-C",
    repoPath,
    "worktree",
    "add",
    "-b",
    "ap/worker-1",
    worktreePath,
    "main",
  ]);

  const wtGitDir = execFileSync("git", ["-C", worktreePath, "rev-parse", "--git-dir"], {
    encoding: "utf8",
  }).trim();
  const mainLockPath = join(repoPath, ".git", "index.lock");
  const worktreeLockPath = join(wtGitDir, "index.lock");

  writeFileSync(mainLockPath, "unmanaged main lock");
  writeFileSync(worktreeLockPath, "stale managed worktree lock");

  return { repoPath, worktreePath, mainLockPath, worktreeLockPath, baseCommit };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("7-Step Startup Recovery & Crash-Loop Safe Mode", () => {
  it("Step 1: immediately aborts if server.lock cannot be acquired", async () => {
    const dir = makeTempDir("anyprojects-rec-lock-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const journalDb = new JournalDb(join(dir, "journal.db"));
    const eventSink = new EventSink(mainDb);
    const reaperSpy = vi.fn();
    const listenSpy = vi.fn();

    try {
      const report = await runStartupRecovery({
        mainDb,
        journalDb,
        eventSink,
        acquireServerLock: () => ({ acquired: false }),
        reapOrphanProcesses: reaperSpy,
        startListeners: listenSpy,
      });

      expect(report.abortedAlreadyRunning).toBe(true);
      expect(report.stepsExecuted).toEqual(["1_acquire_lock"]);
      expect(reaperSpy).not.toHaveBeenCalled();
      expect(listenSpy).not.toHaveBeenCalled();
    } finally {
      journalDb.close();
      mainDb.close();
    }
  });

  it("非表示のプロジェクトでは起動時の Git 清掃を行わず、復元後の起動で再開する", async () => {
    const dir = makeTempDir("anyprojects-rec-hidden-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const journalDb = new JournalDb(join(dir, "journal.db"));
    const eventSink = new EventSink(mainDb);
    const queue = new CommandQueue({ mainDb, eventSink });
    const git = initTempGitRepoWithManagedWorktree();
    const recover = () =>
      runStartupRecovery({
        mainDb,
        journalDb,
        eventSink,
        acquireServerLock: () => ({ acquired: true }),
      });
    try {
      await queue.enqueueClientCommand("create", {
        type: "CreateProject",
        projectId: "p",
        primaryThreadId: "main",
        name: "検証",
        rootPath: git.repoPath,
        repoId: "repo",
      });
      mainDb.upsertThreadWorktree({
        threadId: "main",
        repoId: "repo",
        worktreePath: git.worktreePath,
        branchName: "ap/worker-1",
        baseBranch: "main",
        baseCommit: git.baseCommit,
      });
      const actions = [
        { kind: "archive" },
        { kind: "trash", chats: "keep" },
        { kind: "restore" },
      ] as const;
      for (const [expectedVersion, action] of actions.entries()) {
        await queue.enqueueClientCommand(action.kind, {
          type: "ManageLibraryItem",
          projectId: "p",
          target: { kind: "project" },
          action,
          expectedVersion,
        });
        const report = await recover();
        const restored = action.kind === "restore";
        expect(report.prunedRepoIds).toEqual(restored ? ["repo"] : []);
        expect(existsSync(git.worktreeLockPath)).toBe(!restored);
        expect(existsSync(git.mainLockPath)).toBe(true);
        expect(existsSync(join(git.worktreePath, "README.md"))).toBe(true);
        expect(mainDb.listRepositories("p")).toHaveLength(1);
      }
    } finally {
      journalDb.close();
      mainDb.close();
    }
  });

  it("executes all 7 steps cleanly: reaps orphans, cleans managed worktree locks only, interrupts turns + promotes journal, expires permissions, resumes idempotent-only outbox", async () => {
    const dir = makeTempDir("anyprojects-rec-full-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const journalDb = new JournalDb(join(dir, "journal.db"));
    const eventSink = new EventSink(mainDb);
    const gitFixture = initTempGitRepoWithManagedWorktree();

    let idSeq = 0;
    const nextId = () => `id-${++idSeq}`;

    try {
      // Seed state before simulated daemon crash
      let state = createEmptyOrchestratorState();
      const createProj = decide(
        state,
        {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "th-1",
          name: "RecoveryProject",
          rootPath: gitFixture.repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        { now: 1000, commandId: "cmd-1", nextId },
      );
      eventSink.commit({
        commandId: "cmd-1",
        commandType: "CreateProject",
        projectId: "proj-1",
        events: createProj.events,
        outboxEffects: [],
        now: 1000,
      });
      state = createProj.nextState;

      // Register managed worktree + orphan process
      mainDb.upsertThreadWorktree({
        threadId: "th-1",
        repoId: "repo-1",
        worktreePath: gitFixture.worktreePath,
        branchName: "ap/worker-1",
        baseBranch: "main",
        baseCommit: gitFixture.baseCommit,
      });
      mainDb.recordProcess({
        pid: 99991,
        pgid: 99991,
        startTime: "Sat Dec 12 10:00:00 2026",
        threadId: "th-1",
        engine: "claude",
        recordedAt: 1100,
      });

      // Start turn (creates at-most-once START_TURN outbox) -> Dispatch -> StartMessage -> RequestPermission
      const sendPrompt = decide(
        state,
        {
          type: "SendPrompt",
          projectId: "proj-1",
          threadId: "th-1",
          turnId: "turn-1",
          userMessageId: "msg-u1",
          text: "Do work",
        },
        { now: 1200, commandId: "cmd-2", nextId },
      );
      eventSink.commit({
        commandId: "cmd-2",
        commandType: "SendPrompt",
        projectId: "proj-1",
        events: sendPrompt.events,
        outboxEffects: [
          ...sendPrompt.outboxEffects,
          {
            id: "outbox-idem-1",
            projectId: "proj-1",
            effectType: "CREATE_WORKTREE",
            idempotencyClass: "idempotent",
            payload: { threadId: "th-1", repoId: "repo-1", baseBranch: "main" },
          },
        ],
        now: 1200,
      });
      state = sendPrompt.nextState;

      const dispatch = decide(
        state,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "th-1",
          turnId: "turn-1",
          engineSessionId: null,
        },
        { now: 1300, commandId: "cmd-3", nextId },
      );
      eventSink.commit({
        commandId: "cmd-3",
        commandType: "DispatchTurn",
        projectId: "proj-1",
        events: dispatch.events,
        outboxEffects: [],
        now: 1300,
      });
      state = dispatch.nextState;

      const startMsg = decide(
        state,
        {
          type: "StartMessage",
          projectId: "proj-1",
          threadId: "th-1",
          turnId: "turn-1",
          messageId: "msg-a1",
          role: "assistant",
        },
        { now: 1400, commandId: "cmd-4", nextId },
      );
      eventSink.commit({
        commandId: "cmd-4",
        commandType: "StartMessage",
        projectId: "proj-1",
        events: startMsg.events,
        outboxEffects: [],
        now: 1400,
      });
      state = startMsg.nextState;

      // Persist partial streaming text in journal.db right before crash
      journalDb.upsertNow({
        messageId: "msg-a1",
        threadId: "th-1",
        turnId: "turn-1",
        text: "Half-streamed answer before SIGKILL",
      });

      const reqPerm = decide(
        state,
        {
          type: "RequestPermission",
          projectId: "proj-1",
          threadId: "th-1",
          turnId: "turn-1",
          permissionId: "perm-1",
          engineGeneration: 1,
          acpRequestId: "acp-req-1",
          toolName: "bash",
          toolKind: "exec",
          inputSummary: "git push",
        },
        { now: 1500, commandId: "cmd-5", nextId },
      );
      eventSink.commit({
        commandId: "cmd-5",
        commandType: "RequestPermission",
        projectId: "proj-1",
        events: reqPerm.events,
        outboxEffects: [],
        now: 1500,
      });

      const listenerPayload: Array<{ safeMode: boolean; outboxIds: string[] }> = [];
      const crashStore = new FileCrashHistoryStore(join(dir, "crash-history.json"));
      const crashDetector = new CrashLoopDetector(crashStore);

      const report = await runStartupRecovery({
        mainDb,
        journalDb,
        eventSink,
        crashLoopDetector: crashDetector,
        previousRunCrashed: true,
        now: () => 5000,
        nextId,
        acquireServerLock: () => ({ acquired: true }),
        reapOrphanProcesses: (procs) => ({
          reapedPids: procs.map((p) => p.pid),
        }),
        startListeners: ({ safeMode, resumableOutbox }) => {
          listenerPayload.push({
            safeMode: safeMode.active,
            outboxIds: resumableOutbox.map((o) => o.id),
          });
        },
      });

      expect(report.abortedAlreadyRunning).toBe(false);
      expect(report.stepsExecuted).toEqual([
        "1_acquire_lock",
        "2_reap_orphans",
        "3_cleanup_git_locks",
        "4_interrupt_inflight_turns",
        "5_expire_pending_permissions",
        "6_evaluate_safe_mode_and_outbox",
        "7_start_listeners",
      ]);

      // Step 2: Reaper ran & processes table cleared
      expect(report.reapedPids).toEqual([99991]);
      expect(mainDb.listProcesses()).toHaveLength(0);

      // Step 3: Managed worktree stale index.lock removed; unmanaged main .git/index.lock preserved
      expect(report.prunedRepoIds).toEqual(["repo-1"]);
      expect(existsSync(gitFixture.worktreeLockPath)).toBe(false);
      expect(existsSync(gitFixture.mainLockPath)).toBe(true);

      // Step 4: Turn interrupted (not re-sent), journal promoted to MessageInterrupted, journal cleared
      expect(report.interruptedTurnIds).toEqual(["turn-1"]);
      expect(report.promotedMessageIds).toEqual(["msg-a1"]);
      expect(report.abandonedAtMostOnceOutboxCount).toBe(1);
      expect(journalDb.listAll()).toHaveLength(0);

      const recoveredState = mainDb.readOrchestratorState();
      expect(recoveredState.turns["turn-1"]?.status).toBe("interrupted");
      expect(recoveredState.messages["msg-a1"]?.status).toBe("interrupted");
      expect(recoveredState.messages["msg-a1"]?.text).toBe("Half-streamed answer before SIGKILL");

      // Step 5: Pending permission expired
      expect(report.expiredPermissionIds).toEqual(["perm-1"]);
      expect(recoveredState.permissions["perm-1"]?.status).toBe("expired");
      expect(recoveredState.threads["th-1"]?.status).toBe("idle");

      // Step 6: Only 1 crash so far -> normal mode; ONLY idempotent outbox resumed (NEVER START_TURN)
      expect(report.safeMode.active).toBe(false);
      expect(report.recentCrashCount).toBe(1);
      expect(report.resumableOutbox.map((o) => o.id)).toEqual(["outbox-idem-1"]);

      // Step 7: Listeners started
      expect(report.listenersStarted).toBe(true);
      expect(listenerPayload).toEqual([{ safeMode: false, outboxIds: ["outbox-idem-1"] }]);
    } finally {
      journalDb.close();
      mainDb.close();
    }
  });

  it("Step 6: activates Safe Mode after 3 abnormal exits within 5 minutes and pauses all Outbox workers", async () => {
    const dir = makeTempDir("anyprojects-rec-safemode-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const journalDb = new JournalDb(join(dir, "journal.db"));
    const eventSink = new EventSink(mainDb);
    const crashStore = new FileCrashHistoryStore(join(dir, "crashes.json"));
    const detector = new CrashLoopDetector(crashStore);

    try {
      // Insert a pending idempotent outbox row
      mainDb.writer
        .prepare(
          `INSERT INTO outbox (id, project_id, effect_type, idempotency_class, payload_json, status, attempts, last_error, created_seq, updated_at)
           VALUES ('idem-1', 'proj-1', 'CREATE_WORKTREE', 'idempotent', '{}', 'pending', 0, NULL, 1, 1000)`,
        )
        .run();

      const t0 = 1_000_000;
      await detector.recordAbnormalExit(t0);
      await detector.recordAbnormalExit(t0 + 60_000);

      // 3rd crash within 5 minutes triggers Safe Mode
      const reportSafe = await runStartupRecovery({
        mainDb,
        journalDb,
        eventSink,
        crashLoopDetector: detector,
        previousRunCrashed: true,
        now: () => t0 + 120_000,
        acquireServerLock: () => ({ acquired: true }),
      });
      expect(reportSafe.safeMode.active).toBe(true);
      expect(reportSafe.safeMode.reason).toContain("3 abnormal exits");
      expect(reportSafe.resumableOutbox).toEqual([]);

      // After > 5 minutes pass without new crashes, Safe Mode clears and idempotent outbox resumes
      const reportNormal = await runStartupRecovery({
        mainDb,
        journalDb,
        eventSink,
        crashLoopDetector: detector,
        previousRunCrashed: false,
        now: () => t0 + 120_000 + 5 * 60_000 + 1,
        acquireServerLock: () => ({ acquired: true }),
      });
      expect(reportNormal.safeMode.active).toBe(false);
      expect(reportNormal.resumableOutbox.map((o) => o.id)).toEqual(["idem-1"]);
    } finally {
      journalDb.close();
      mainDb.close();
    }
  });

  it("Step 4: interrupts requested turns with pending at-most-once START_TURN outbox so threads are never bricked after crash before DispatchTurn", async () => {
    const dir = makeTempDir("anyprojects-rec-requested-");
    const repoPath = join(dir, "repo");
    execFileSync("git", ["init", "-b", "main", repoPath]);
    const mainDb = new MainDb(join(dir, "main.db"));
    const journalDb = new JournalDb(join(dir, "journal.db"));
    const eventSink = new EventSink(mainDb);

    let idSeq = 0;
    const nextId = () => `req-id-${++idSeq}`;

    try {
      const createProj = decide(
        createEmptyOrchestratorState(),
        {
          type: "CreateProject",
          projectId: "proj-req",
          repoId: "repo-req",
          primaryThreadId: "th-req",
          name: "RequestedCrashTest",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        { now: 1000, commandId: "cmd-p1", nextId },
      );
      eventSink.commit({
        commandId: "cmd-p1",
        commandType: "CreateProject",
        projectId: "proj-req",
        events: createProj.events,
        outboxEffects: [],
        now: 1000,
      });

      // Crash right after SendPrompt commits, before DispatchTurn ever runs
      const send1 = decide(
        createProj.nextState,
        {
          type: "SendPrompt",
          projectId: "proj-req",
          threadId: "th-req",
          turnId: "turn-req-1",
          userMessageId: "msg-req-u1",
          text: "First prompt before crash",
        },
        { now: 1100, commandId: "cmd-p2", nextId },
      );
      eventSink.commit({
        commandId: "cmd-p2",
        commandType: "SendPrompt",
        projectId: "proj-req",
        events: send1.events,
        outboxEffects: send1.outboxEffects,
        now: 1100,
      });

      const report = await runStartupRecovery({
        mainDb,
        journalDb,
        eventSink,
        now: () => 2000,
        nextId,
        acquireServerLock: () => ({ acquired: true }),
      });

      expect(report.interruptedTurnIds).toEqual(["turn-req-1"]);
      expect(report.abandonedAtMostOnceOutboxCount).toBe(1);
      expect(report.resumableOutbox).toEqual([]);

      const recovered = mainDb.readOrchestratorState();
      expect(recovered.turns["turn-req-1"]?.status).toBe("interrupted");
      expect(recovered.threads["th-req"]?.status).toBe("idle");

      // Subsequent SendPrompt on the same thread MUST succeed (not throw THREAD_BUSY)
      const send2 = decide(
        recovered,
        {
          type: "SendPrompt",
          projectId: "proj-req",
          threadId: "th-req",
          turnId: "turn-req-2",
          userMessageId: "msg-req-u2",
          text: "Second prompt after recovery",
        },
        { now: 3000, commandId: "cmd-p3", nextId },
      );
      const commit2 = eventSink.commit({
        commandId: "cmd-p3",
        commandType: "SendPrompt",
        projectId: "proj-req",
        events: send2.events,
        outboxEffects: send2.outboxEffects,
        now: 3000,
      });
      expect(commit2.duplicate).toBe(false);
      expect(send2.nextState.turns["turn-req-2"]?.status).toBe("requested");
      expect(send2.nextState.threads["th-req"]?.status).toBe("running");
    } finally {
      journalDb.close();
      mainDb.close();
    }
  });
});
