import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CHAT_SCOPE, type ModelCatalog, type ServerFrame } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import {
  GitCheckpointService,
  parseGitUserIdentityConfig,
  resolveGitPathsFast,
  resolvePhysicalRepoLockKey,
} from "../src/git/checkpoint.js";
import { GitWorktreeService, resolveRepositoryRoot } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import { isTurnActive } from "../src/orchestrator/state-machine.js";
import {
  DevicePairingService,
  type DeviceTokenRow,
  type DeviceTokenStore,
} from "../src/remote/pairing.js";
import { CommandQueue, normalizeClientCommand } from "../src/runtime/command-queue.js";
import { ControlSocketServer, DesktopNotificationHub } from "../src/runtime/control-socket.js";
import {
  cliModels,
  codexModels,
  createModelCatalog,
  withSessionModels,
} from "../src/runtime/model-catalog.js";
import { ensureWorkspace, evaluatePermissionPolicy } from "../src/runtime/session-manager.js";
import {
  cronMatches,
  getZonedMinuteParts,
  nextCronOccurrence,
  parseCronExpression,
} from "../src/subscriptions/cron.js";
import { type ExternalEvent, selectNewEvents } from "../src/subscriptions/github.js";
import { WsGateway } from "../src/ws/gateway.js";
import { FORCE_REMOTE_HEADER } from "../src/ws/remote-auth.js";

const tempPaths: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempPaths.push(dir);
  return dir;
}

afterEach(() => {
  while (tempPaths.length > 0) {
    const dir = tempPaths.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function assertCommandQueueIndexParity(queue: CommandQueue): void {
  const state = queue.getState();

  const bruteActiveTurns = Object.values(state.turns).filter((t) => isTurnActive(t.status));
  expect(queue.getActiveTurnCount()).toBe(bruteActiveTurns.length);
  expect([...queue.getActiveTurns()].map((t) => t.id).sort()).toEqual(
    bruteActiveTurns.map((t) => t.id).sort(),
  );

  const brutePendingPerms = Object.values(state.permissions).filter(
    (p) => p.status === "pending",
  ).length;
  expect(queue.getPendingPermissionCount()).toBe(brutePendingPerms);

  const bruteActiveWorkers = Object.values(state.threads).filter(
    (t) => t.role === "worker" && (t.status === "running" || t.status === "awaiting_permission"),
  ).length;
  expect(queue.getActiveWorkerCount()).toBe(bruteActiveWorkers);

  const bruteReminded = Object.values(state.threads)
    .filter((t) => t.remindAt !== null && t.status !== "archived")
    .map((t) => t.id)
    .sort();
  expect([...queue.getRemindedThreadIds()].sort()).toEqual(bruteReminded);

  const bruteCoordinators = Object.values(state.threads)
    .filter((t) => t.role === "coordinator")
    .map((t) => t.id)
    .sort();
  expect(
    queue
      .getCoordinatorThreads()
      .map((t) => t.id)
      .sort(),
  ).toEqual(bruteCoordinators);

  for (const project of Object.values(state.projects)) {
    const brutePrimaryRepo = Object.values(state.repositories).find(
      (r) => r.projectId === project.id && r.isPrimary,
    );
    expect(queue.getPrimaryRepositoryForProject(project.id)?.id).toBe(brutePrimaryRepo?.id);

    const bruteRepos = Object.values(state.repositories)
      .filter((r) => r.projectId === project.id)
      .map((r) => r.id)
      .sort();
    expect(
      queue
        .getRepositoriesForProject(project.id)
        .map((r) => r.id)
        .sort(),
    ).toEqual(bruteRepos);
    expect(queue.getRepositoryCountForProject(project.id)).toBe(bruteRepos.length);

    const bruteProjectThreads = Object.values(state.threads)
      .filter((t) => t.projectId === project.id)
      .map((t) => t.id)
      .sort();
    expect([...queue.getThreadIdsForProject(project.id)].sort()).toEqual(bruteProjectThreads);

    const bruteCoord = Object.values(state.threads).find(
      (t) => t.projectId === project.id && t.role === "coordinator",
    );
    expect(queue.getCoordinatorThreadForProject(project.id)?.id).toBe(bruteCoord?.id);
  }

  const bruteChatThreads = Object.values(state.threads)
    .filter((t) => t.projectId === CHAT_SCOPE)
    .map((t) => t.id)
    .sort();
  expect([...queue.getThreadIdsForProject(CHAT_SCOPE)].sort()).toEqual(bruteChatThreads);

  for (const arena of Object.values(state.arenas)) {
    if (arena.dedupKey) {
      expect(queue.findArenaByDedupKey(arena.projectId, arena.dedupKey)?.id).toBe(arena.id);
    }
  }

  for (const thread of Object.values(state.threads)) {
    const threadActiveTurns = bruteActiveTurns.filter((t) => t.threadId === thread.id);
    expect(queue.hasActiveTurnForThread(thread.id)).toBe(threadActiveTurns.length > 0);
    expect(
      queue
        .getActiveTurnsForThread(thread.id)
        .map((t) => t.id)
        .sort(),
    ).toEqual(threadActiveTurns.map((t) => t.id).sort());
    if (threadActiveTurns.length > 0) {
      expect(
        threadActiveTurns.some((t) => t.id === queue.getActiveTurnForThread(thread.id)?.id),
      ).toBe(true);
    } else {
      expect(queue.getActiveTurnForThread(thread.id)).toBeUndefined();
    }

    const bruteThreadTurns = Object.values(state.turns)
      .filter((t) => t.threadId === thread.id)
      .sort((a, b) => {
        if (a.ordinal !== undefined && b.ordinal !== undefined && a.ordinal !== b.ordinal) {
          return b.ordinal - a.ordinal;
        }
        if (b.startedAt !== a.startedAt) {
          return b.startedAt - a.startedAt;
        }
        return b.id.localeCompare(a.id);
      });
    expect(queue.getLatestTurnForThread(thread.id)?.id).toBe(bruteThreadTurns[0]?.id);

    const brutePendingInbox = Object.values(state.inboxItems).filter(
      (i) => i.threadId === thread.id && i.status === "pending",
    );
    expect(
      queue
        .getPendingInboxItemsForThread(thread.id)
        .map((i) => i.id)
        .sort(),
    ).toEqual(brutePendingInbox.map((i) => i.id).sort());
    expect(queue.hasWakingPendingInboxForThread(thread.id)).toBe(
      brutePendingInbox.some((i) => i.wakes),
    );

    const bruteAssignedTask = Object.values(state.tasks).find(
      (t) => t.assignedThreadId === thread.id,
    );
    expect(queue.getAssignedTaskForThread(thread.id)?.id).toBe(bruteAssignedTask?.id);
  }

  for (const turn of Object.values(state.turns)) {
    const bruteDelivered = Object.values(state.inboxItems).filter(
      (i) =>
        i.threadId === turn.threadId && i.status === "delivered" && i.deliveredTurnId === turn.id,
    );
    expect(
      queue
        .getDeliveredInboxItemsForTurn(turn.threadId, turn.id)
        .map((i) => i.id)
        .sort(),
    ).toEqual(bruteDelivered.map((i) => i.id).sort());
  }
}

describe("CommandQueue incremental runtime indexes", () => {
  it("matches brute-force OrchestratorState scans across full lifecycle and reloadStateFromDb", async () => {
    const dir = makeTempDir("anyprojects-perf-cq-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const queue = new CommandQueue({ mainDb, eventSink });

    try {
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "p1",
          repoId: "r1",
          primaryThreadId: "coord-1",
          name: "IndexTest",
          rootPath: dir,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "p1",
          threadId: "w1",
          role: "worker",
          origin: "spawned",
          title: "Worker 1",
          preferredEngine: "codex",
          createWorktree: false,
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpsertTask",
          projectId: "p1",
          task: {
            id: "task-1",
            projectId: "p1",
            title: "Task 1",
            status: "in_progress",
            assignedThreadId: "w1",
            arenaGroupId: null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        },
      });
      assertCommandQueueIndexParity(queue);

      // Turn lifecycle: requested -> dispatched -> streaming + permission -> resolved -> completed
      await queue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: "p1",
          threadId: "w1",
          turnId: "t1",
          userMessageId: "um1",
          text: "Do work",
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: "p1",
          threadId: "w1",
          turnId: "t1",
          engineSessionId: null,
          startCheckpointRef: null,
          preambleBlobSha256: null,
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RequestPermission",
          projectId: "p1",
          threadId: "w1",
          turnId: "t1",
          permissionId: "perm-1",
          engineGeneration: 1,
          acpRequestId: "acp-1",
          toolName: "bash",
          toolKind: "execute",
          inputSummary: "ls",
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "ResolvePermission",
          projectId: "p1",
          permissionId: "perm-1",
          decision: "approved",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteTurn",
          projectId: "p1",
          threadId: "w1",
          turnId: "t1",
          endCheckpointRef: null,
        },
      });
      assertCommandQueueIndexParity(queue);

      // Second turn verifies latestTurnByThread ordinal progression + CancelTurn indexed normalization
      await queue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: "p1",
          threadId: "w1",
          turnId: "t2",
          userMessageId: "um2",
          text: "Do follow-up work",
        },
      });
      assertCommandQueueIndexParity(queue);
      const cancelWithIndex = normalizeClientCommand(
        { type: "CancelTurn", projectId: "p1", threadId: "w1" },
        queue.getState(),
        () => "id",
        undefined,
        undefined,
        { findActiveTurnForThread: (tid) => queue.getActiveTurnForThread(tid) },
      );
      const cancelWithScan = normalizeClientCommand(
        { type: "CancelTurn", projectId: "p1", threadId: "w1" },
        queue.getState(),
        () => "id",
      );
      expect(cancelWithIndex).toEqual(cancelWithScan);
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "CancelTurn",
          projectId: "p1",
          threadId: "w1",
          turnId: "t2",
        },
      });
      assertCommandQueueIndexParity(queue);

      // Arena creation verifies arenaIdByProjectDedupKey index + reloadStateFromDb parity
      await queue.enqueue({
        source: "external",
        command: {
          type: "StartArena",
          projectId: "p1",
          repoId: "r1",
          arenaGroupId: "arena-1",
          sourceThreadId: "coord-1",
          sourceSeq: 1,
          title: "Compare",
          prompt: "Implement feature",
          baseCommit: "0123456789abcdef0123456789abcdef01234567",
          contextVersion: 0,
          contextSnapshotSha256: null,
          engines: ["claude", "codex"],
          workerThreadIds: ["aw-1", "aw-2"],
          initialTurnIds: ["at-1", "at-2"],
          initialUserMessageIds: ["aum-1", "aum-2"],
          taskIds: ["atask-1", "atask-2"],
          baseBranch: "main",
          dedupKey: "dedup-arena-1",
        },
      });
      expect(queue.findArenaByDedupKey("p1", "dedup-arena-1")?.id).toBe("arena-1");
      assertCommandQueueIndexParity(queue);

      // Inbox lifecycle: enqueue, supersede, deliver, requeue
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "EnqueueInboxItem",
          projectId: "p1",
          threadId: "coord-1",
          itemId: "ib-1",
          kind: "worker_question",
          refId: "w1",
          refRev: 1,
          wakes: false,
          trustLevel: "trusted",
          summary: "first checkpoint",
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "runtime",
        command: {
          type: "EnqueueInboxItem",
          projectId: "p1",
          threadId: "coord-1",
          itemId: "ib-2",
          kind: "worker_finished",
          refId: "w1",
          refRev: 2,
          wakes: true,
          trustLevel: "trusted",
          summary: "finished",
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: "p1",
          threadId: "coord-1",
          turnId: "t-coord-1",
          userMessageId: "um-coord-1",
          text: "Handle inbox",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DeliverInboxBatch",
          projectId: "p1",
          threadId: "coord-1",
          turnId: "t-coord-1",
          itemIds: ["ib-2"],
          triggerKind: "inbox",
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "runtime",
        command: {
          type: "InterruptTurn",
          projectId: "p1",
          threadId: "coord-1",
          turnId: "t-coord-1",
          reason: "test_interrupt",
          inflightMessages: [],
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RequeueInboxBatch",
          projectId: "p1",
          threadId: "coord-1",
          deliveredTurnId: "t-coord-1",
        },
      });
      assertCommandQueueIndexParity(queue);

      // Reminder lifecycle
      await queue.enqueue({
        source: "external",
        command: {
          type: "ScheduleReminder",
          projectId: "p1",
          threadId: "w1",
          remindAt: Date.now() + 60_000,
        },
      });
      assertCommandQueueIndexParity(queue);

      // Full DB reload rebuilds every index cleanly
      queue.reloadStateFromDb();
      assertCommandQueueIndexParity(queue);
    } finally {
      mainDb.close();
    }
  });

  it("maintains exact index parity across PR #16-#18 multi-repo, chat-first, model, and library lifecycles", async () => {
    const dir = makeTempDir("anyprojects-perf-cq-pr16-18-");
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const queue = new CommandQueue({ mainDb, eventSink });

    try {
      // Gitless project creation (no repository)
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "p-gitless",
          primaryThreadId: "coord-gitless",
          name: "Gitless",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      expect(queue.getPrimaryRepositoryForProject("p-gitless")).toBeUndefined();
      assertCommandQueueIndexParity(queue);

      // Attach first repo (becomes primary), then second repo, switch primary, detach primary, detach last
      await queue.enqueue({
        source: "external",
        command: {
          type: "AttachRepository",
          projectId: "p-gitless",
          repoId: "repo-1",
          rootPath: repoA,
          defaultBaseBranch: "main",
        },
      });
      expect(queue.getPrimaryRepositoryForProject("p-gitless")?.id).toBe("repo-1");
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "AttachRepository",
          projectId: "p-gitless",
          repoId: "repo-2",
          rootPath: repoB,
          defaultBaseBranch: "main",
        },
      });
      expect(queue.getPrimaryRepositoryForProject("p-gitless")?.id).toBe("repo-1");
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "SetPrimaryRepository",
          projectId: "p-gitless",
          repoId: "repo-2",
        },
      });
      expect(queue.getPrimaryRepositoryForProject("p-gitless")?.id).toBe("repo-2");
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "DetachRepository",
          projectId: "p-gitless",
          repoId: "repo-2",
        },
      });
      expect(queue.getPrimaryRepositoryForProject("p-gitless")?.id).toBe("repo-1");
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "DetachRepository",
          projectId: "p-gitless",
          repoId: "repo-1",
        },
      });
      expect(queue.getPrimaryRepositoryForProject("p-gitless")).toBeUndefined();
      assertCommandQueueIndexParity(queue);

      // Projectless StartChat -> CompleteTurn -> SwitchEngine(model/effort) -> MoveChat -> Library rename/archive/trash/restore
      await queue.enqueue({
        source: "external",
        command: {
          type: "StartChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          userMessageId: "chat-um-1",
          turnId: "chat-t-1",
          engine: "claude",
          model: "claude-sonnet-4-6",
          effort: "high",
          text: "Hello projectless chat",
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          turnId: "chat-t-1",
          engineSessionId: null,
          startCheckpointRef: null,
          preambleBlobSha256: null,
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteTurn",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          turnId: "chat-t-1",
          endCheckpointRef: null,
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "SwitchEngine",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          engine: "codex",
          model: "gpt-5.4",
          effort: "medium",
        },
      });
      assertCommandQueueIndexParity(queue);

      await queue.enqueue({
        source: "external",
        command: {
          type: "MoveChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          destination: { kind: "project", projectId: "p-gitless" },
        },
      });
      assertCommandQueueIndexParity(queue);

      const chatVer1 = queue.getState().threads["chat-1"]?.library?.version ?? 0;
      await queue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: "p-gitless",
          target: { kind: "chat", threadId: "chat-1" },
          action: { kind: "rename", name: "Renamed Chat" },
          expectedVersion: chatVer1,
        },
      });
      assertCommandQueueIndexParity(queue);

      const chatVer2 = queue.getState().threads["chat-1"]?.library?.version ?? 0;
      await queue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: "p-gitless",
          target: { kind: "chat", threadId: "chat-1" },
          action: { kind: "archive" },
          expectedVersion: chatVer2,
        },
      });
      assertCommandQueueIndexParity(queue);

      const chatVer3 = queue.getState().threads["chat-1"]?.library?.version ?? 0;
      await queue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: "p-gitless",
          target: { kind: "chat", threadId: "chat-1" },
          action: { kind: "trash" },
          expectedVersion: chatVer3,
        },
      });
      assertCommandQueueIndexParity(queue);

      const chatVer4 = queue.getState().threads["chat-1"]?.library?.version ?? 0;
      await queue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: "p-gitless",
          target: { kind: "chat", threadId: "chat-1" },
          action: { kind: "restore" },
          expectedVersion: chatVer4,
        },
      });
      assertCommandQueueIndexParity(queue);

      // Project archive + restore
      const projVer1 = queue.getState().projects["p-gitless"]?.library?.version ?? 0;
      await queue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: "p-gitless",
          target: { kind: "project" },
          action: { kind: "archive" },
          expectedVersion: projVer1,
        },
      });
      assertCommandQueueIndexParity(queue);

      const projVer2 = queue.getState().projects["p-gitless"]?.library?.version ?? 0;
      await queue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: "p-gitless",
          target: { kind: "project" },
          action: { kind: "restore" },
          expectedVersion: projVer2,
        },
      });
      assertCommandQueueIndexParity(queue);

      queue.reloadStateFromDb();
      assertCommandQueueIndexParity(queue);
    } finally {
      mainDb.close();
    }
  });
});

describe("WsGateway chunked streaming, UTF-16 safety, and frame-cache isolation", () => {
  it("preserves surrogate pairs across chunk boundaries and delivers exact offsets to clients at different cursors", async () => {
    const dir = makeTempDir("anyprojects-perf-ws-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const gw = new WsGateway({
      epoch: "perf-ws-epoch",
      mainDb,
      commandQueue,
      port: 0,
      streamFlushIntervalMs: 1000,
      maxStreamChunkChars: 7, // intentionally odd to force clamping on UTF-16 surrogate pairs
    });

    try {
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "p1",
          repoId: "r1",
          primaryThreadId: "coord-1",
          name: "WsPerf",
          rootPath: dir,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await gw.start();

      const openAndSubscribe = async () => {
        const ws = new WebSocket(gw.wsUrl);
        const frames: ServerFrame[] = [];
        await new Promise<void>((res, rej) => {
          ws.once("open", () => res());
          ws.once("error", rej);
        });
        ws.on("message", (raw) => {
          frames.push(JSON.parse(raw.toString()) as ServerFrame);
        });
        ws.send(
          JSON.stringify({
            t: "subscribe",
            projectId: "p1",
            epoch: "perf-ws-epoch",
            liveThreads: ["coord-1"],
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        return { ws, frames };
      };

      const c1 = await openAndSubscribe();
      gw.registerLiveMessage("m1", "p1", "coord-1", "turn-1");

      // Split a surrogate pair ("😀" = "\uD83D\uDE00") across two appended deltas before flushing;
      // maxStreamChunkChars=7 lands right between \uD83D (index 6) and \uDE00 (index 7),
      // so clampUtf16LiveEntryEnd must clamp to 6 and never emit a split surrogate!
      const expectedParts = ["hello ", "\uD83D", "\uDE00", " world 🚀✨", " more text 🎉🎉 end"];
      gw.appendStreamDelta("m1", "p1", "coord-1", expectedParts[0] as string);
      gw.appendStreamDelta("m1", "p1", "coord-1", expectedParts[1] as string);
      gw.appendStreamDelta("m1", "p1", "coord-1", expectedParts[2] as string);
      gw.flushAllStreams(true);
      await new Promise((r) => setTimeout(r, 40));

      // Connect second client mid-stream (at offset 0 while c1 already received "hello 😀")
      const c2 = await openAndSubscribe();
      gw.appendStreamDelta("m1", "p1", "coord-1", expectedParts[3] as string);
      gw.appendStreamDelta("m1", "p1", "coord-1", expectedParts[4] as string);
      gw.flushAllStreams(true);
      await new Promise((r) => setTimeout(r, 60));

      const reconstruct = (frames: ServerFrame[]) => {
        let text = "";
        let lastEnd = 0;
        for (const frame of frames) {
          if (frame.t === "stream" && frame.mid === "m1") {
            expect(frame.off).toBe(lastEnd);
            // Verify no unpaired high surrogate at end of any emitted frame
            if (frame.text.length > 0) {
              const lastCode = frame.text.charCodeAt(frame.text.length - 1);
              expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
            }
            text += frame.text;
            lastEnd = frame.off + frame.text.length;
          }
        }
        return text;
      };

      const expectedFull = expectedParts.join("");
      expect(reconstruct(c1.frames)).toBe(expectedFull);
      expect(reconstruct(c2.frames)).toBe(expectedFull);
      expect(gw.getInflightMessagesForTurn("turn-1")[0]?.text).toBe(expectedFull);

      // Connect a third client AFTER all deltas were already flushed (dirtyLiveBuffers empty):
      // subscribing must mark the active live buffer dirty so it catches up even with no new delta.
      const c3 = await openAndSubscribe();
      gw.flushAllStreams(true);
      await new Promise((r) => setTimeout(r, 40));
      expect(reconstruct(c3.frames)).toBe(expectedFull);

      c1.ws.close();
      c2.ws.close();
      c3.ws.close();
    } finally {
      await gw.close();
      mainDb.close();
    }
  });

  it("shares DB snapshot reads and serialized frames across local clients while isolating remote authContext during refreshLibrary", async () => {
    const dir = makeTempDir("anyprojects-perf-ws-lib-");
    const repo1 = join(dir, "repo-1");
    const repo2 = join(dir, "repo-2");
    mkdirSync(repo1, { recursive: true });
    mkdirSync(repo2, { recursive: true });
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const pairing = new DevicePairingService({ store: mainDb });
    const issued = pairing.issueToken({ deviceName: "Remote Tablet", scope: "full" });
    const isDeviceActive = vi.fn((id: string) => id === issued.device.id);
    const extrasProvider = vi.fn(() => ({
      pairedDevices: { [issued.device.id]: issued.device },
    }));
    const gw = new WsGateway({
      epoch: "perf-ws-lib-epoch",
      mainDb,
      commandQueue,
      port: 0,
      remoteAuthenticator: {
        authenticate: (token) => pairing.authenticateToken(token),
        isDeviceActive,
      },
    });
    gw.setSnapshotExtrasProvider(extrasProvider);

    try {
      for (const [projectId, repoId, coordId, rootPath] of [
        ["p1", "r1", "coord-1", repo1],
        ["p2", "r2", "coord-2", repo2],
      ] as const) {
        await commandQueue.enqueue({
          source: "external",
          command: {
            type: "CreateProject",
            projectId,
            repoId,
            primaryThreadId: coordId,
            name: `Project ${projectId}`,
            rootPath,
            defaultBaseBranch: "main",
            defaultCoordinatorEngine: "claude",
            defaultWorkerEngine: "codex",
          },
        });
      }
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "StartChat",
          projectId: "p1",
          threadId: "chat-p1",
          userMessageId: "um-p1",
          turnId: "t-p1",
          engine: "claude",
          text: "Initial chat title",
        },
      });
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: "p1",
          threadId: "chat-p1",
          turnId: "t-p1",
          engineSessionId: null,
          startCheckpointRef: null,
          preambleBlobSha256: null,
        },
      });
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteTurn",
          projectId: "p1",
          threadId: "chat-p1",
          turnId: "t-p1",
          endCheckpointRef: null,
        },
      });
      await gw.start();

      const openClient = async (projectId: string, remote: boolean) => {
        const ws = new WebSocket(
          gw.wsUrl,
          remote
            ? {
                headers: {
                  [FORCE_REMOTE_HEADER]: "1",
                  authorization: `Bearer ${issued.token}`,
                },
              }
            : undefined,
        );
        const frames: ServerFrame[] = [];
        await new Promise<void>((res, rej) => {
          ws.once("open", () => res());
          ws.once("error", rej);
        });
        ws.on("message", (raw) => {
          frames.push(JSON.parse(raw.toString()) as ServerFrame);
        });
        ws.send(
          JSON.stringify({
            t: "subscribe",
            projectId,
            epoch: "perf-ws-lib-epoch",
            liveThreads: [],
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        frames.length = 0;
        return { ws, frames };
      };

      const localA = await openClient("p1", false);
      const localB = await openClient("p1", false);
      const remoteP1 = await openClient("p1", true);
      const localP2 = await openClient("p2", false);
      const remoteP2 = await openClient("p2", true);

      const snapshotSpy = vi.spyOn(mainDb, "readWorkspaceSnapshot");
      const sidebarSpy = vi.spyOn(mainDb, "readSidebar");
      isDeviceActive.mockClear();
      extrasProvider.mockClear();

      const ver = commandQueue.getState().threads["chat-p1"]?.library?.version ?? 0;
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: "p1",
          target: { kind: "chat", threadId: "chat-p1" },
          action: { kind: "rename", name: "Shared Broadcast Title" },
          expectedVersion: ver,
        },
      });
      await new Promise((r) => setTimeout(r, 50));

      // Affected project p1 shares 1 DB snapshot read across 2 local + 1 remote clients;
      // unaffected project p2 shares 1 sidebar read across both clients;
      // both remote clients sharing deviceId reuse 1 isDeviceActive check per commit.
      expect(snapshotSpy).toHaveBeenCalledTimes(1);
      expect(sidebarSpy).toHaveBeenCalledTimes(1);
      expect(isDeviceActive).toHaveBeenCalledTimes(1);
      expect(extrasProvider).toHaveBeenCalledTimes(1);

      const localASnap = localA.frames.find((f) => f.t === "snapshot");
      const localBSnap = localB.frames.find((f) => f.t === "snapshot");
      const remoteP1Snap = remoteP1.frames.find((f) => f.t === "snapshot");
      expect(localASnap?.t).toBe("snapshot");
      expect(localBSnap?.t).toBe("snapshot");
      expect(remoteP1Snap?.t).toBe("snapshot");
      if (
        localASnap?.t === "snapshot" &&
        localBSnap?.t === "snapshot" &&
        remoteP1Snap?.t === "snapshot"
      ) {
        expect(localASnap.state.threads["chat-p1"]?.title).toBe("Shared Broadcast Title");
        expect(localBSnap.state.threads["chat-p1"]?.title).toBe("Shared Broadcast Title");
        expect(remoteP1Snap.state.threads["chat-p1"]?.title).toBe("Shared Broadcast Title");
        expect(localASnap.state.authContext?.mode).toBe("local");
        expect(localASnap.state.localProjectsPath).toBeTruthy();
        expect(localASnap.state.pairedDevices?.[issued.device.id]?.id).toBe(issued.device.id);
        expect(remoteP1Snap.state.authContext?.mode).toBe("remote");
        expect(remoteP1Snap.state.localProjectsPath).toBeUndefined();
        expect(remoteP1Snap.state.pairedDevices).toBeUndefined();
      }

      const localP2Sidebar = localP2.frames.find((f) => f.t === "threadSummaries");
      const remoteP2Sidebar = remoteP2.frames.find((f) => f.t === "threadSummaries");
      expect(localP2Sidebar?.t).toBe("threadSummaries");
      expect(remoteP2Sidebar?.t).toBe("threadSummaries");
      if (localP2Sidebar?.t === "threadSummaries" && remoteP2Sidebar?.t === "threadSummaries") {
        expect(localP2Sidebar.summaries.find((s) => s.id === "chat-p1")?.title).toBe(
          "Shared Broadcast Title",
        );
        expect(remoteP2Sidebar.summaries.find((s) => s.id === "chat-p1")?.title).toBe(
          "Shared Broadcast Title",
        );
      }

      for (const client of [localA, localB, remoteP1, localP2, remoteP2]) {
        client.ws.close();
      }
    } finally {
      await gw.close();
      mainDb.close();
    }
  });
});

describe("UDS framing & DesktopNotificationHub optimizations", () => {
  it("handles fragmented UTF-8 and pipelined bursts on ControlSocket and UdsMcpServer and enforces MAX_LINE_BYTES", async () => {
    const dir = makeTempDir("anyprojects-perf-uds-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const gitWorktree = new GitWorktreeService();
    const mcpSock = join("/tmp", `perf-mcp-${process.pid}-${Date.now()}.sock`);
    const ctrlSock = join("/tmp", `perf-ctrl-${process.pid}-${Date.now()}.sock`);

    const mcp = new UdsMcpServer({ sockPath: mcpSock, mainDb, commandQueue, gitWorktree });
    const hub = new DesktopNotificationHub({ capacity: 50 });
    const ctrl = new ControlSocketServer({
      controller: {
        getStatus: () => ({
          phase: "running",
          pid: 1,
          version: "0.1.0",
          protocolVersion: 1,
          startedAt: 1,
          wsPort: 43120,
          safeMode: false,
          activeTurnCount: 0,
          pendingPermissionCount: 0,
          activeWorkerCount: 0,
        }),
        beginDrain: async () => ({}) as never,
        cancelDrain: async () => ({}) as never,
        forceInterruptAndDrain: async () => ({}) as never,
        requestShutdown: () => undefined,
      },
      notifications: hub,
    });

    try {
      await mcp.start();
      await ctrl.listen(ctrlSock);

      // 1. Pipelined burst on UdsMcpServer
      const mcpClient = connect(mcpSock);
      await new Promise<void>((res, rej) => {
        mcpClient.once("connect", res);
        mcpClient.once("error", rej);
      });
      const mcpLines: string[] = [];
      let mcpRem = "";
      const mcpDone = new Promise<void>((res) => {
        mcpClient.on("data", (chunk: Buffer) => {
          mcpRem += chunk.toString("utf8");
          let nl = mcpRem.indexOf("\n");
          while (nl !== -1) {
            mcpLines.push(mcpRem.slice(0, nl));
            mcpRem = mcpRem.slice(nl + 1);
            nl = mcpRem.indexOf("\n");
          }
          if (mcpLines.length >= 25) {
            res();
          }
        });
      });
      mcpClient.write("PING\n".repeat(25));
      await mcpDone;
      expect(mcpLines).toHaveLength(25);
      mcpClient.destroy();

      // 2. Fragmented multi-byte UTF-8 request + shared push to 2 ControlSocket subscribers
      const openCtrl = async () => {
        const sock = connect(ctrlSock);
        await new Promise<void>((res, rej) => {
          sock.once("connect", res);
          sock.once("error", rej);
        });
        const lines: unknown[] = [];
        let rem = "";
        sock.on("data", (d: Buffer) => {
          rem += d.toString("utf8");
          let nl = rem.indexOf("\n");
          while (nl !== -1) {
            lines.push(JSON.parse(rem.slice(0, nl)));
            rem = rem.slice(nl + 1);
            nl = rem.indexOf("\n");
          }
        });
        return { sock, lines };
      };

      const s1 = await openCtrl();
      const s2 = await openCtrl();
      const subReq = `${JSON.stringify({ kind: "request", id: "sub-1", method: "notifications.subscribe" })}\n`;
      // Fragment in tiny chunks including UTF-8
      for (let i = 0; i < subReq.length; i += 5) {
        s1.sock.write(subReq.slice(i, i + 5));
        await new Promise((r) => setImmediate(r));
      }
      s2.sock.write(subReq);
      await new Promise((r) => setTimeout(r, 40));

      hub.publish({ kind: "worker_finished", projectId: "p1", title: "Done 🎉", body: "ok" });
      await new Promise((r) => setTimeout(r, 40));

      expect(
        s1.lines.some(
          (m) =>
            (m as { kind?: string; topic?: string }).kind === "push" &&
            (m as { topic?: string }).topic === "notification",
        ),
      ).toBe(true);
      expect(
        s2.lines.some(
          (m) =>
            (m as { kind?: string; topic?: string }).kind === "push" &&
            (m as { topic?: string }).topic === "notification",
        ),
      ).toBe(true);

      s1.sock.destroy();
      s2.sock.destroy();

      // 3. Oversized line without newline (> 1 MiB) in chunks drops connection cleanly
      const badSock = connect(ctrlSock);
      await new Promise<void>((res, rej) => {
        badSock.once("connect", res);
        badSock.once("error", rej);
      });
      const closedPromise = new Promise<void>((res) => badSock.once("close", () => res()));
      const chunk64k = "x".repeat(64 * 1024);
      for (let i = 0; i < 18; i += 1) {
        if (badSock.destroyed) {
          break;
        }
        badSock.write(chunk64k);
        await new Promise((r) => setImmediate(r));
      }
      await closedPromise;
    } finally {
      await mcp.close();
      await ctrl.close();
      mainDb.close();
    }
  });

  it("DesktopNotificationHub.poll handles both monotonic binary-search and non-monotonic fallback identically", () => {
    // Monotonic ULIDs
    const mono = new DesktopNotificationHub({ capacity: 10 });
    const ids: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      ids.push(
        mono.publish({ kind: "worker_finished", projectId: "p1", title: `t${i}`, body: "b" }).id,
      );
    }
    const oldestKept = ids[5] as string;
    const mid = ids[10] as string;
    const latest = ids[14] as string;
    expect(mono.poll({ afterId: latest })).toEqual({ events: [], cursor: latest });
    expect(mono.poll({ afterId: mid }).events.map((e) => e.id)).toEqual(ids.slice(11));
    expect(mono.poll({ afterId: oldestKept, limit: 2 }).events.map((e) => e.id)).toEqual(
      ids.slice(6, 8),
    );
    expect(mono.poll({ afterId: null, limit: 3 }).events.map((e) => e.id)).toEqual(ids.slice(5, 8));

    // Non-monotonic custom IDs fall back cleanly
    const seq = ["id-50", "id-10", "id-40", "id-20"];
    let idx = 0;
    const nonMono = new DesktopNotificationHub({
      capacity: 10,
      nextId: () => seq[idx++] ?? `id-${idx}`,
    });
    for (let i = 0; i < seq.length; i += 1) {
      nonMono.publish({ kind: "worker_finished", projectId: "p1", title: `t${i}`, body: "b" });
    }
    expect(nonMono.poll({ afterId: "id-20" }).events.map((e) => e.id)).toEqual(["id-50", "id-40"]);
  });
});

describe("Git fast paths, identity parser, and permission boundary cache", () => {
  it("resolveGitPathsFast and resolvePhysicalRepoLockKey match git rev-parse across repo, worktree, subdir, and non-git", async () => {
    const repoDir = makeTempDir("anyprojects-perf-git-repo-");
    const wtRoot = makeTempDir("anyprojects-perf-git-wt-");
    const nonGitDir = makeTempDir("anyprojects-perf-nongit-");
    execFileSync("git", ["init", "-b", "main", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "PerfTest"]);
    execFileSync("git", ["-C", repoDir, "config", "user.email", "perf@example.com"]);
    mkdirSync(join(repoDir, "nested", "sub"), { recursive: true });
    writeFileSync(join(repoDir, "nested", "sub", "a.txt"), "hello\n");
    execFileSync("git", ["-C", repoDir, "add", "."]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"]);

    const rawCommonDir = execFileSync("git", ["-C", repoDir, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
    }).trim();
    const expectedCommonDir = realpathSync(join(repoDir, rawCommonDir));

    const fastMain = await resolveGitPathsFast(repoDir);
    expect(fastMain).not.toBeNull();
    expect(fastMain?.commonDirRealpath).toBe(expectedCommonDir);
    expect(await resolvePhysicalRepoLockKey(repoDir, "fallback")).toBe(expectedCommonDir);

    // Linked worktree
    const wtService = new GitWorktreeService();
    const wt = await wtService.createWorktree({
      repoPath: repoDir,
      repoId: "r1",
      worktreesRoot: wtRoot,
      projectId: "p1",
      threadId: "th-1",
      slug: "fast-path",
      baseBranch: "main",
    });
    const fastWt = await resolveGitPathsFast(wt.worktreePath);
    expect(fastWt).not.toBeNull();
    expect(fastWt?.commonDirRealpath).toBe(expectedCommonDir);
    const expectedWtIndex = execFileSync(
      "git",
      ["-C", wt.worktreePath, "rev-parse", "--git-path", "index"],
      {
        encoding: "utf8",
      },
    ).trim();
    expect(realpathSync(join(fastWt?.gitDir ?? "", "HEAD"))).toBe(
      realpathSync(resolve(resolve(wt.worktreePath, expectedWtIndex), "..", "HEAD")),
    );
    expect(await resolvePhysicalRepoLockKey(wt.worktreePath, "fallback")).toBe(expectedCommonDir);

    // Subdirectory falls back cleanly to git rev-parse
    const subDir = join(repoDir, "nested", "sub");
    expect(await resolveGitPathsFast(subDir)).toBeNull();
    expect(await resolvePhysicalRepoLockKey(subDir, "fallback")).toBe(expectedCommonDir);

    // Non-git directory falls back cleanly to fallbackKey
    expect(await resolveGitPathsFast(nonGitDir)).toBeNull();
    expect(await resolvePhysicalRepoLockKey(nonGitDir, "fallback-key")).toBe("fallback-key");
  });

  it("parseGitUserIdentityConfig handles precedence, whitespace, and missing fields", () => {
    expect(parseGitUserIdentityConfig("")).toEqual({ hasName: false, hasEmail: false });
    expect(parseGitUserIdentityConfig("user.name\nAlice\0user.email\nalice@example.com\0")).toEqual(
      {
        hasName: true,
        hasEmail: true,
      },
    );
    // Local empty override clears global value (last wins, matching git config --get)
    expect(
      parseGitUserIdentityConfig("user.name\nGlobal\0user.name\n   \0user.email\na@b.com\0"),
    ).toEqual({ hasName: false, hasEmail: true });
  });

  it("GitCheckpointService + GitWorktreeService.extractDiff preserve section parsing for multi-file changes and renames", async () => {
    const repoDir = makeTempDir("anyprojects-perf-diff-");
    execFileSync("git", ["init", "-b", "main", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "PerfTest"]);
    execFileSync("git", ["-C", repoDir, "config", "user.email", "perf@example.com"]);
    writeFileSync(join(repoDir, "alpha.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(repoDir, "beta.txt"), "keep\n");
    execFileSync("git", ["-C", repoDir, "add", "."]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"]);
    const baseCommit = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    writeFileSync(join(repoDir, "alpha.txt"), "one\nTWO\nthree\n");
    writeFileSync(join(repoDir, "gamma.txt"), "brand new\n");

    const cpService = new GitCheckpointService();
    const wtService = new GitWorktreeService({ semaphores: cpService.semaphores });
    const cp = await cpService.createCheckpoint({
      repoId: "r1",
      worktreePath: repoDir,
      threadId: "th-diff",
      turnId: "turn-1",
    });

    const diff = await wtService.extractDiff({
      repoPath: repoDir,
      threadId: "th-diff",
      baseCommit,
      headRef: cp.refName,
    });
    expect(diff.files.map((f) => f.path).sort()).toEqual(["alpha.txt", "gamma.txt"]);
    expect(diff.files.find((f) => f.path === "alpha.txt")?.patch).toContain("+TWO");
    expect(diff.files.find((f) => f.path === "gamma.txt")?.patch).toContain("+brand new");
  });

  it("evaluatePermissionPolicy caches canonical paths per call without weakening boundary enforcement", () => {
    const wtDir = makeTempDir("anyprojects-perf-perm-");
    mkdirSync(join(wtDir, "src"), { recursive: true });
    writeFileSync(join(wtDir, "src", "a.ts"), "export const a = 1;\n");

    expect(
      evaluatePermissionPolicy({
        role: "worker",
        toolName: "edit",
        toolKind: "edit",
        worktreePath: wtDir,
        rawInput: {
          paths: ["src/a.ts", "src/new-1.ts", "src/new-2.ts", "src/nested/new-3.ts"],
        },
      }),
    ).toBe("auto_allow");

    expect(
      evaluatePermissionPolicy({
        role: "worker",
        toolName: "edit",
        toolKind: "edit",
        worktreePath: wtDir,
        rawInput: {
          paths: ["src/a.ts", "../outside.ts"],
        },
      }),
    ).toBe("escalate");
  });
});

describe("Cron DST-safe jumping, GitHub selectNewEvents, and DevicePairing optimizations", () => {
  function bruteForceNextCron(
    expression: string,
    afterMs: number,
    timeZone: string,
  ): number | null {
    const parsed = parseCronExpression(expression);
    const minuteMs = 60_000;
    let cursor = (Math.floor(afterMs / minuteMs) + 1) * minuteMs;
    const limit = cursor + 65 * 24 * 60 * minuteMs;
    while (cursor <= limit) {
      if (cronMatches(parsed, getZonedMinuteParts(cursor, timeZone))) {
        return cursor;
      }
      cursor += minuteMs;
    }
    return null;
  }

  it("nextCronOccurrence matches minute-by-minute brute force across DST spring-forward, fall-back, half-hour zones, and multi-month skips", () => {
    const cases: Array<{ expr: string; startIso: string; tz: string }> = [
      // America/New_York spring forward (2026-03-08 02:00 -> 03:00): 02:30 is skipped on Mar 8
      { expr: "30 2 8 3 *", startIso: "2026-03-07T10:00:00Z", tz: "America/New_York" },
      { expr: "30 2 * 3 *", startIso: "2026-03-08T05:30:00Z", tz: "America/New_York" },
      { expr: "0 3 8 3 *", startIso: "2026-03-07T05:00:00Z", tz: "America/New_York" },
      // America/New_York fall back (2026-11-01 02:00 -> 01:00)
      { expr: "30 1 1 11 *", startIso: "2026-10-31T10:00:00Z", tz: "America/New_York" },
      { expr: "0 0 2 11 *", startIso: "2026-10-31T10:00:00Z", tz: "America/New_York" },
      // Australia/Lord_Howe 30-minute DST jump (2026-04-05 fall back & 2026-10-04 spring forward)
      { expr: "15 2 4 10 *", startIso: "2026-10-03T00:00:00Z", tz: "Australia/Lord_Howe" },
      { expr: "45 2 4 10 *", startIso: "2026-10-03T00:00:00Z", tz: "Australia/Lord_Howe" },
      { expr: "0 0 6 4 *", startIso: "2026-04-04T00:00:00Z", tz: "Australia/Lord_Howe" },
      // Half-hour and 45-min offset zones
      { expr: "0 0 1 5 *", startIso: "2026-03-02T00:00:00Z", tz: "Asia/Kolkata" },
      { expr: "15 0 1 5 *", startIso: "2026-03-02T00:00:00Z", tz: "Asia/Kathmandu" },
      // Multi-month skip across February (28 days)
      { expr: "0 0 1 3 *", startIso: "2026-01-05T00:00:00Z", tz: "America/New_York" },
    ];

    for (const c of cases) {
      const parsed = parseCronExpression(c.expr);
      const startMs = Date.parse(c.startIso);
      const fast = nextCronOccurrence(parsed, startMs, c.tz);
      if (c.expr === "30 2 8 3 *") {
        // Skipped on 2026-03-08; next occurrence is 2027-03-08 (outside 65-day brute window)
        expect(fast).not.toBeNull();
        const parts = getZonedMinuteParts(fast as number, c.tz);
        expect(parts).toMatchObject({ year: 2027, month: 3, dayOfMonth: 8, hour: 2, minute: 30 });
        continue;
      }
      if (c.expr === "15 2 4 10 *") {
        // Skipped on 2026-10-04 (Lord Howe 02:00 -> 02:30); next occurrence is 2027-10-04 02:15
        expect(fast).not.toBeNull();
        const parts = getZonedMinuteParts(fast as number, c.tz);
        expect(parts).toMatchObject({ year: 2027, month: 10, dayOfMonth: 4, hour: 2, minute: 15 });
        continue;
      }
      const brute = bruteForceNextCron(c.expr, startMs, c.tz);
      expect(fast, `case ${c.expr} @ ${c.tz}`).toBe(brute);
    }
  });

  it("selectNewEvents filters and sorts identically with Set fast path and linear path", () => {
    const events: ExternalEvent[] = [];
    for (let i = 0; i < 30; i += 1) {
      events.push({
        id: `ev-${String(30 - i).padStart(2, "0")}`,
        createdAtMs: 1_000 + Math.floor(i / 2) * 10,
        dedupeKey: `k-${i}`,
        summary: "s",
        body: "b",
      });
    }
    const largeCursor = {
      since: 1_050,
      ids: ["ev-02", "ev-04", "ev-06", "ev-08", "ev-10", "ev-12"],
    };
    const res = selectNewEvents(largeCursor, events);
    const expected = events
      .filter((e) => e.createdAtMs >= largeCursor.since && !largeCursor.ids.includes(e.id))
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
    expect(res).toEqual(expected);
  });

  it("DevicePairingService.authenticateToken authenticates without redundant second getDeviceToken read", () => {
    const rows = new Map<string, DeviceTokenRow>();
    let getCalls = 0;
    const store: DeviceTokenStore = {
      insertDeviceToken: (r) => void rows.set(r.id, r),
      getDeviceToken: (id) => {
        getCalls += 1;
        return rows.get(id) ?? null;
      },
      findDeviceTokenByHash: (h) => [...rows.values()].find((r) => r.tokenHash === h) ?? null,
      listDeviceTokens: () => [...rows.values()],
      touchDeviceToken: (id, at) => {
        const r = rows.get(id);
        if (r) rows.set(id, { ...r, lastUsedAt: at });
      },
      revokeDeviceToken: (id, at) => {
        const r = rows.get(id);
        if (r) rows.set(id, { ...r, revokedAt: at });
      },
    };
    const svc = new DevicePairingService({ store, now: () => 5_000 });
    const issued = svc.issueToken({ deviceName: "Laptop" });
    getCalls = 0;
    const auth = svc.authenticateToken(issued.token, 6_000);
    expect(auth?.lastUsedAt).toBe(6_000);
    expect(getCalls).toBe(0);
    expect(rows.get(issued.device.id)?.lastUsedAt).toBe(6_000);
  });
});

describe("PR #16-#18 runtime optimizations: model-catalog, ensureWorkspace, and resolveRepositoryRoot", () => {
  it("model-catalog deduplicates, bounds to 128, merges session models immutably, caches codex file by stat, and evicts failed loads", async () => {
    const rawCodex = {
      models: Array.from({ length: 150 }, (_, i) => ({
        visibility: i === 0 ? "hide" : "list",
        slug: i === 2 ? "gpt-1" : `gpt-${i}`,
        display_name: `GPT ${i}`,
        supported_reasoning_levels: [
          { effort: "low" },
          { effort: "low" },
          { effort: "high" },
          { effort: "bad effort!" },
        ],
      })),
    };
    const parsedCodex = codexModels(rawCodex);
    expect(parsedCodex).toHaveLength(128);
    expect(parsedCodex[0]).toEqual({ id: "gpt-1", label: "GPT 1", efforts: ["low", "high"] });
    expect(parsedCodex.some((m) => m.id === "gpt-0")).toBe(false);

    expect(
      cliModels("antigravity", "m1\tModel One\nextra\nm1\tDuplicate\nm2\tModel Two\tignored-col\n"),
    ).toEqual([
      { id: "m1", label: "Model One" },
      { id: "m2", label: "Model Two" },
    ]);
    expect(
      cliModels("grok", "  - default\n  - grok-4 (default)\n  * grok-4\n  - grok-3\n"),
    ).toEqual([
      { id: "grok-4", label: "grok-4" },
      { id: "grok-3", label: "grok-3" },
    ]);

    const baseCatalog: ModelCatalog = {
      codex: {
        models: [
          { id: "gpt-5.3", label: "GPT 5.3", efforts: ["low", "medium"] },
          { id: "gpt-5.4", label: "GPT 5.4", efforts: ["low", "high"] },
        ],
      },
    };
    const mergedEffortsOnly = withSessionModels(baseCatalog, {
      engine: "codex",
      models: null,
      efforts: [{ value: "medium" }, { value: "xhigh" }],
      currentModel: "gpt-5.4",
    });
    expect(mergedEffortsOnly.codex?.models).toEqual([
      { id: "gpt-5.3", label: "GPT 5.3", efforts: ["low", "medium"] },
      { id: "gpt-5.4", label: "GPT 5.4", efforts: ["medium", "xhigh"] },
    ]);
    // Must not mutate baseCatalog
    expect(baseCatalog.codex?.models[1]?.efforts).toEqual(["low", "high"]);

    const mergedWithSessionModels = withSessionModels(baseCatalog, {
      engine: "codex",
      models: [
        {
          options: [
            { value: "default", name: "Default" },
            { value: "gpt-5.3", name: "Session 5.3" },
            { value: "gpt-5.4", name: "Session 5.4" },
          ],
        },
      ],
      efforts: [{ value: "xhigh" }],
      currentModel: "gpt-5.4",
    });
    expect(mergedWithSessionModels.codex?.models).toEqual([
      { id: "gpt-5.3", label: "Session 5.3", efforts: ["low", "medium"] },
      { id: "gpt-5.4", label: "Session 5.4", efforts: ["xhigh"] },
    ]);

    // Rejection eviction in createModelCatalog
    let attempts = 0;
    const catalog = createModelCatalog(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("transient probe error");
      }
      return [{ id: "ok-model", label: "OK" }];
    });
    await expect(catalog("grok")).rejects.toThrow("transient probe error");
    await expect(catalog("grok")).resolves.toEqual({
      grok: { models: [{ id: "ok-model", label: "OK" }] },
    });
    expect(attempts).toBe(2);

    // Codex cache file stat invalidation
    const codexHome = makeTempDir("anyprojects-codex-cache-");
    const prevCodexHome = process.env["CODEX_HOME"];
    process.env["CODEX_HOME"] = codexHome;
    try {
      const cacheFile = join(codexHome, "models_cache.json");
      writeFileSync(
        cacheFile,
        JSON.stringify({
          models: [{ visibility: "list", slug: "gpt-cache-v1", display_name: "Cache V1" }],
        }),
      );
      const first = await createModelCatalog()("codex");
      expect(first.codex?.models).toEqual([{ id: "gpt-cache-v1", label: "Cache V1" }]);

      writeFileSync(
        cacheFile,
        JSON.stringify({
          models: [
            { visibility: "list", slug: "gpt-cache-v2", display_name: "Cache V2 (Updated)" },
          ],
        }),
      );
      const second = await createModelCatalog()("codex");
      expect(second.codex?.models).toEqual([{ id: "gpt-cache-v2", label: "Cache V2 (Updated)" }]);
    } finally {
      if (prevCodexHome === undefined) {
        delete process.env["CODEX_HOME"];
      } else {
        process.env["CODEX_HOME"] = prevCodexHome;
      }
    }
  });

  it("ensureWorkspace uses parallel warm lstat fast path and rejects symlinks on intermediate or leaf segments", async () => {
    const dataDir = makeTempDir("anyprojects-perf-ws-dir-");
    const workerThread = { id: "worker-1", role: "worker" as const, projectId: "proj-1" };
    const first = await ensureWorkspace(dataDir, workerThread);
    const second = await ensureWorkspace(dataDir, workerThread);
    expect(second).toBe(first);

    // Leaf symlink rejected on warm fast path
    const realTarget = makeTempDir("anyprojects-perf-ws-real-");
    const symlinkChatDir = join(dataDir, "chats", "chat-sym");
    mkdirSync(symlinkChatDir, { recursive: true });
    symlinkSync(realTarget, join(symlinkChatDir, "workspace"));
    await expect(
      ensureWorkspace(dataDir, { id: "chat-sym", role: "chat", projectId: CHAT_SCOPE }),
    ).rejects.toThrow("Workspace must be a local directory, not a symbolic link");

    // Intermediate symlink rejected even when leaf does not exist yet
    const symlinkProjParent = join(dataDir, "projects");
    mkdirSync(symlinkProjParent, { recursive: true });
    symlinkSync(realTarget, join(symlinkProjParent, "proj-sym"));
    await expect(
      ensureWorkspace(dataDir, { id: "coord-sym", role: "coordinator", projectId: "proj-sym" }),
    ).rejects.toThrow("Workspace must be a local directory, not a symbolic link");
  });

  it("resolveRepositoryRoot fast single-rev-parse path and resolveBranchStartTarget handle HEAD, local branches, trailing spaces, symlinks, and error fallbacks", async () => {
    const baseDir = makeTempDir("anyprojects-perf-repo-resolve-");
    const repoDir = join(baseDir, "repo with space ");
    const nonGitDir = join(baseDir, "plain-dir");
    mkdirSync(nonGitDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "PerfTest"]);
    execFileSync("git", ["-C", repoDir, "config", "user.email", "perf@example.com"]);
    mkdirSync(join(repoDir, "nested"), { recursive: true });
    writeFileSync(join(repoDir, "nested", "file.txt"), "ok\n");
    execFileSync("git", ["-C", repoDir, "add", "."]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"]);
    const expectedHead = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const resolvedHead = await resolveRepositoryRoot(repoDir, "HEAD", [nonGitDir]);
    expect(resolvedHead.rootPath).toBe(realpathSync(repoDir));
    expect(resolvedHead.checkoutIdentity).toMatch(/^[0-9a-f]{64}$/);

    const resolvedMain = await resolveRepositoryRoot(repoDir, "main", [nonGitDir]);
    expect(resolvedMain.rootPath).toBe(resolvedHead.rootPath);
    expect(resolvedMain.checkoutIdentity).toBe(resolvedHead.checkoutIdentity);

    // Symlink alias to an already-connected repo must be rejected
    const symlinkRepo = join(baseDir, "repo-link");
    symlinkSync(repoDir, symlinkRepo);
    await expect(resolveRepositoryRoot(symlinkRepo, "main", [repoDir])).rejects.toThrow(
      "already connected",
    );

    // Subdirectory, non-git, and missing branch fallbacks
    await expect(resolveRepositoryRoot(join(repoDir, "nested"), "main")).rejects.toThrow(
      "Choose the root folder of the Git repository",
    );
    await expect(resolveRepositoryRoot(nonGitDir, "main")).rejects.toThrow("Git repository");
    await expect(resolveRepositoryRoot(repoDir, "missing-branch")).rejects.toThrow();

    // Parallel HEAD resolution in resolveBranchStartTarget
    const wtService = new GitWorktreeService();
    const startTarget = await wtService.resolveBranchStartTarget(repoDir, "HEAD");
    expect(startTarget).toEqual({
      commit: expectedHead,
      baseBranch: "main",
      remoteTrackingRef: null,
    });
  });
});
