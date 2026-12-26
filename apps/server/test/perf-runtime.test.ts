import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type FileHandle, open as openFileHandle } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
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
  runWithConcurrency,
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
import {
  ControlSocketServer,
  type ControlSocketTransport,
  DesktopNotificationHub,
} from "../src/runtime/control-socket.js";
import {
  cliModels,
  codexModels,
  createModelCatalog,
  withSessionModels,
} from "../src/runtime/model-catalog.js";
import { ensureWorkspace, evaluatePermissionPolicy } from "../src/runtime/session-manager.js";
import { createCachedInstalledEnginesDetector } from "../src/server.js";
import {
  cronMatches,
  getZonedMinuteParts,
  nextCronOccurrence,
  parseCronExpression,
} from "../src/subscriptions/cron.js";
import {
  type ExternalEvent,
  fetchGithubPrStreams,
  selectNewEvents,
} from "../src/subscriptions/github.js";
import { ArenaPreviewSession } from "../src/ws/arena-preview.js";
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
      // each remote frame re-validates authorization live via isDeviceActive (no commit-scoped auth reuse).
      expect(snapshotSpy).toHaveBeenCalledTimes(1);
      expect(sidebarSpy).toHaveBeenCalledTimes(1);
      // snapshot、横断カタログ、別 Project のサイドバーをそれぞれ再認可する。
      expect(isDeviceActive).toHaveBeenCalledTimes(3);
      expect(
        remoteP1.frames.some(
          (f) => f.t === "threadSummaries" && f.repositorySummaries !== undefined,
        ),
      ).toBe(true);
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
        sock.setEncoding("utf8");
        await new Promise<void>((res, rej) => {
          sock.once("connect", res);
          sock.once("error", rej);
        });
        const lines: unknown[] = [];
        let rem = "";
        sock.on("data", (d: string) => {
          rem += d;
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
      const utf8Id = "購読-日本語-1";
      const utf8SubReqBuf = Buffer.from(
        `${JSON.stringify({ kind: "request", id: utf8Id, method: "notifications.subscribe" })}\n`,
        "utf8",
      );
      expect(Buffer.byteLength(utf8Id, "utf8")).toBeGreaterThan(utf8Id.length);
      // Split raw UTF-8 bytes in 2-byte Buffer slices so 3-byte Japanese characters split mid-character.
      for (let i = 0; i < utf8SubReqBuf.length; i += 2) {
        s1.sock.write(utf8SubReqBuf.subarray(i, i + 2));
        await new Promise((r) => setImmediate(r));
      }
      const asciiSubReq = `${JSON.stringify({ kind: "request", id: "sub-1", method: "notifications.subscribe" })}\n`;
      s2.sock.write(asciiSubReq);
      await new Promise((r) => setTimeout(r, 40));

      expect(
        s1.lines.some(
          (m) =>
            (m as { kind?: string; id?: string; ok?: boolean }).kind === "response" &&
            (m as { id?: string }).id === utf8Id &&
            (m as { ok?: boolean }).ok === true,
        ),
      ).toBe(true);
      expect(
        s2.lines.some(
          (m) =>
            (m as { kind?: string; id?: string; ok?: boolean }).kind === "response" &&
            (m as { id?: string }).id === "sub-1" &&
            (m as { ok?: boolean }).ok === true,
        ),
      ).toBe(true);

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
        trustLevel: "trusted",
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
        trustLevel: "trusted",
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
      grok: { models: [{ id: "ok-model", label: "OK" }], routingAuthoritative: true },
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

    // Rev-expression metacharacters must not bypass --verify validation on root commits
    await expect(resolveRepositoryRoot(repoDir, "main^!")).rejects.toThrow("has no commit here");
  });
});

describe("CodeRabbit & Round 2 edge-case regressions (git, concurrency, control-socket, arena-preview, gateway, command-queue)", () => {
  it("resolveGitPathsFast resolves worktree root realpath before relative gitdir so symlinked worktrees match git rev-parse --absolute-git-dir", async () => {
    const base = makeTempDir("anyprojects-cr-symlink-wt-");
    const realRoot = join(base, "real");
    const symRoot = join(base, "sym");
    const realRepo = join(realRoot, "repo");
    const realWt = join(realRoot, "wt");
    const decoyGitDir = join(symRoot, "repo", ".git", "worktrees", "wt");
    mkdirSync(realRepo, { recursive: true });
    mkdirSync(decoyGitDir, { recursive: true });
    mkdirSync(join(decoyGitDir, "objects"), { recursive: true });
    writeFileSync(join(decoyGitDir, "HEAD"), "ref: refs/heads/decoy\n");

    execFileSync("git", ["init", "-b", "main", realRepo]);
    execFileSync("git", ["-C", realRepo, "config", "user.name", "PerfTest"]);
    execFileSync("git", ["-C", realRepo, "config", "user.email", "perf@example.com"]);
    writeFileSync(join(realRepo, "file.txt"), "hello\n");
    execFileSync("git", ["-C", realRepo, "add", "."]);
    execFileSync("git", ["-C", realRepo, "commit", "-m", "init"]);
    execFileSync("git", ["-C", realRepo, "worktree", "add", "--detach", realWt, "HEAD"]);
    // Rewrite .git file to use a relative gitdir pointing to ../repo/.git/worktrees/wt
    writeFileSync(join(realWt, ".git"), "gitdir: ../repo/.git/worktrees/wt\n");

    const symlinkWt = join(symRoot, "wt");
    symlinkSync(realWt, symlinkWt);

    const expectedSymGitDir = execFileSync(
      "git",
      ["-C", symlinkWt, "rev-parse", "--absolute-git-dir"],
      { encoding: "utf8" },
    ).trim();
    const expectedRealGitDir = execFileSync(
      "git",
      ["-C", realWt, "rev-parse", "--absolute-git-dir"],
      { encoding: "utf8" },
    ).trim();
    const expectedRepoGitDir = execFileSync(
      "git",
      ["-C", realRepo, "rev-parse", "--absolute-git-dir"],
      { encoding: "utf8" },
    ).trim();

    const fastSym = await resolveGitPathsFast(symlinkWt);
    expect(fastSym).not.toBeNull();
    expect(fastSym?.gitDir).toBe(expectedSymGitDir);
    expect(fastSym?.commonDirRealpath).toBe(realpathSync(join(realRepo, ".git")));

    // Normal non-symlinked roots still match git rev-parse --absolute-git-dir
    const fastRealWt = await resolveGitPathsFast(realWt);
    expect(fastRealWt?.gitDir).toBe(expectedRealGitDir);
    const fastRealRepo = await resolveGitPathsFast(realRepo);
    expect(fastRealRepo?.gitDir).toBe(expectedRepoGitDir);

    // Non-existent path returns null so callers fall back cleanly
    expect(await resolveGitPathsFast(join(base, "does-not-exist"))).toBeNull();

    // .git file with internal newline in gitdir must return null (falling back to git rev-parse)
    // instead of truncating to a decoy prefix repo
    const nlBase = makeTempDir("anyprojects-cr-gitdir-nl-");
    const decoyPrefixGitDir = join(nlBase, "repo");
    const realNlGitDir = join(nlBase, "repo\nbackup");
    const nlCheckout = join(nlBase, "checkout");
    mkdirSync(join(decoyPrefixGitDir, "objects"), { recursive: true });
    writeFileSync(join(decoyPrefixGitDir, "HEAD"), "ref: refs/heads/decoy\n");
    execFileSync("git", ["init", "-b", "main", `--separate-git-dir=${realNlGitDir}`, nlCheckout]);
    expect(await resolveGitPathsFast(nlCheckout)).toBeNull();
    expect(await resolvePhysicalRepoLockKey(nlCheckout, "fallback")).toBe(
      realpathSync(realNlGitDir),
    );
  });

  it("inspectAndRevertDirtyWorktree rejects detached main checkout with newline-containing separate gitdir without discarding changes", async () => {
    const base = makeTempDir("anyprojects-cr-nl-gitdir-");
    const separateGitDir = join(base, "git\ndir");
    const mainCheckout = join(base, "main-checkout");
    execFileSync("git", [
      "init",
      "-b",
      "main",
      `--separate-git-dir=${separateGitDir}`,
      mainCheckout,
    ]);
    execFileSync("git", ["-C", mainCheckout, "config", "user.name", "PerfTest"]);
    execFileSync("git", ["-C", mainCheckout, "config", "user.email", "perf@example.com"]);
    writeFileSync(join(mainCheckout, "tracked.txt"), "original\n");
    execFileSync("git", ["-C", mainCheckout, "add", "tracked.txt"]);
    execFileSync("git", ["-C", mainCheckout, "commit", "-m", "init"]);
    execFileSync("git", ["-C", mainCheckout, "checkout", "--detach", "HEAD"]);

    // Dirty both tracked and untracked files on detached main checkout
    writeFileSync(join(mainCheckout, "tracked.txt"), "unsaved edit\n");
    writeFileSync(join(mainCheckout, "untracked.txt"), "keep me\n");

    const wtService = new GitWorktreeService();
    await expect(wtService.inspectAndRevertDirtyWorktree(mainCheckout)).rejects.toThrow(
      "Refusing to revert non-detached or main-repo worktree",
    );
    expect(readFileSync(join(mainCheckout, "tracked.txt"), "utf8")).toBe("unsaved edit\n");
    expect(readFileSync(join(mainCheckout, "untracked.txt"), "utf8")).toBe("keep me\n");
  });

  it("runWithConcurrency stops scheduling new work on first failure, waits for in-flight workers to settle, and rejects with first error", async () => {
    const started: number[] = [];
    const settled: number[] = [];
    let rejected = false;
    const resolvers = new Map<number, () => void>();
    const rejecters = new Map<number, (err: Error) => void>();

    const items = Array.from({ length: 12 }, (_, i) => i);
    const runPromise = runWithConcurrency(items, 4, async (item) => {
      started.push(item);
      if (item === 0) {
        throw new Error("first-failure");
      }
      await new Promise<void>((res, rej) => {
        resolvers.set(item, res);
        rejecters.set(item, rej);
      });
      settled.push(item);
    });
    void runPromise.catch(() => {
      rejected = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    // Only the initial 4 workers started; item 0 failed immediately so no item >= 4 was scheduled
    expect(started).toEqual([0, 1, 2, 3]);
    // Must not reject before in-flight workers 1, 2, 3 settle
    expect(rejected).toBe(false);

    resolvers.get(1)?.();
    rejecters.get(2)?.(new Error("secondary-failure"));
    await new Promise((r) => setTimeout(r, 15));
    expect(rejected).toBe(false);
    expect(started).toEqual([0, 1, 2, 3]);

    resolvers.get(3)?.();
    await expect(runPromise).rejects.toThrow("first-failure");
    expect(started).toEqual([0, 1, 2, 3]);
    expect(settled.sort()).toEqual([1, 3]);

    // Normal execution processes all items with concurrency=4
    let active = 0;
    let peak = 0;
    const processed: number[] = [];
    await runWithConcurrency(items, 4, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      processed.push(item);
      active -= 1;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(processed.sort((a, b) => a - b)).toEqual(items);

    // GitHub PR streams also stop scheduling remaining PRs on first metadata failure
    const ghStarted: number[] = [];
    const ghResolvers = new Map<number, () => void>();
    const comments = Array.from({ length: 10 }, (_, idx) => ({
      id: idx + 1,
      body: `comment ${idx + 1}`,
      created_at: new Date(1_700_000_000_000 + idx * 1000).toISOString(),
      html_url: `https://github.com/acme/repo/pull/${idx + 100}#issuecomment-${idx + 1}`,
      issue_url: `https://api.github.com/repos/acme/repo/issues/${idx + 100}`,
      user: { login: "alice" },
    }));
    const fetchPromise = fetchGithubPrStreams(
      {
        cwd: process.cwd(),
        env: {},
        runner: async (_cmd, args) => {
          if (args[0] === "api") {
            return { stdout: JSON.stringify(comments), stderr: "", exitCode: 0 };
          }
          const prNum = Number(args[2]);
          ghStarted.push(prNum);
          if (prNum === 100) {
            return { stdout: "", stderr: "boom", exitCode: 1 };
          }
          await new Promise<void>((res) => ghResolvers.set(prNum, res));
          return {
            stdout: JSON.stringify({ state: "OPEN", baseRefName: "main" }),
            stderr: "",
            exitCode: 0,
          };
        },
      },
      {
        source: "github_pr",
        repo: "acme/repo",
        events: ["issue_comment"],
        baseBranch: "main",
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(ghStarted).toEqual([100, 101, 102, 103]);
    for (const prNum of [101, 102, 103]) {
      ghResolvers.get(prNum)?.();
    }
    const streamResults = await fetchPromise;
    expect(streamResults).toHaveLength(1);
    const firstStream = streamResults[0];
    expect(firstStream && "error" in firstStream ? firstStream.error : "").toContain("boom");
    expect(ghStarted).toEqual([100, 101, 102, 103]);
  });

  it("ControlSocketServer enforces per-line 1 MiB limit across multi-line chunks, preserves preceding valid lines before oversize close, and closes cleanly on send() encode error", async () => {
    const ctrlSock = join("/tmp", `perf-ctrl-cr-${process.pid}-${Date.now()}.sock`);
    const hub = new DesktopNotificationHub({ capacity: 10 });
    let returnUnserializable = false;
    const drainCalls: string[] = [];
    const ctrl = new ControlSocketServer({
      controller: {
        getStatus: () => {
          if (returnUnserializable) {
            return { bad: 1n } as never;
          }
          return {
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
          };
        },
        beginDrain: async (opts) => {
          drainCalls.push(opts.reason ?? "");
          return {
            phase: "draining",
            pid: 1,
            version: "0.1.0",
            protocolVersion: 1,
            startedAt: 1,
            wsPort: 43120,
            safeMode: false,
            activeTurnCount: 0,
            pendingPermissionCount: 0,
            activeWorkerCount: 0,
          };
        },
        cancelDrain: async () => ({}) as never,
        forceInterruptAndDrain: async () => ({}) as never,
        requestShutdown: () => undefined,
      },
      notifications: hub,
    });

    const createFakeTransport = (hooks?: { readonly onDestroySoon?: () => void }) => {
      const emitter = new EventEmitter();
      const written: string[] = [];
      let destroyed = false;
      let ending = false;
      let paused = false;
      let destroyCalls = 0;
      let destroySoonCalls = 0;
      const transport: ControlSocketTransport & {
        emitChunk(chunk: string): void;
        readonly written: string[];
        readonly isPaused: boolean;
        readonly destroyCalls: number;
        readonly destroySoonCalls: number;
      } = {
        get destroyed() {
          return destroyed;
        },
        get writable() {
          return !destroyed && !ending;
        },
        get isPaused() {
          return paused;
        },
        get destroyCalls() {
          return destroyCalls;
        },
        get destroySoonCalls() {
          return destroySoonCalls;
        },
        written,
        setEncoding() {
          return transport;
        },
        on(event: "data" | "error" | "close", listener: (chunk: string) => void) {
          emitter.on(event, listener);
          return transport;
        },
        write(chunk: string) {
          written.push(chunk);
          return true;
        },
        pause() {
          paused = true;
          return transport;
        },
        destroySoon() {
          destroySoonCalls += 1;
          hooks?.onDestroySoon?.();
          ending = true;
          if (!destroyed) {
            destroyed = true;
            emitter.emit("close");
          }
          return transport;
        },
        destroy() {
          destroyCalls += 1;
          if (!destroyed) {
            destroyed = true;
            emitter.emit("close");
          }
          return transport;
        },
        emitChunk(chunk: string) {
          emitter.emit("data", chunk);
        },
      };
      return transport;
    };

    try {
      await ctrl.listen(ctrlSock);

      // 1. Two valid ~600 KiB lines delivered in ONE guaranteed single data chunk (> 1 MiB combined) are both processed
      const pad600k = "a".repeat(600 * 1024);
      const reqA = JSON.stringify({
        kind: "request",
        id: "multi-1",
        method: "status",
        params: { pad: pad600k },
      });
      const reqB = JSON.stringify({
        kind: "request",
        id: "multi-2",
        method: "status",
        params: { pad: pad600k },
      });
      const combinedChunk = `${reqA}\n${reqB}\n`;
      expect(Buffer.byteLength(combinedChunk, "utf8")).toBeGreaterThan(1024 * 1024);
      const multiTransport = createFakeTransport();
      ctrl.attachTransport(multiTransport);
      multiTransport.emitChunk(combinedChunk);
      await new Promise((r) => setTimeout(r, 20));
      expect(multiTransport.destroyed).toBe(false);
      const multiResponses = multiTransport.written.map(
        (line) => JSON.parse(line.trim()) as { id?: string; ok?: boolean },
      );
      expect(multiResponses.map((r) => [r.id, r.ok])).toEqual([
        ["multi-1", true],
        ["multi-2", true],
      ]);
      multiTransport.destroy();

      // 2. Exact 1 MiB boundary: connection stays OPEN at exactly 1 MiB, then closes on the next 1 byte
      //    (tested deterministically for both incomplete-tail and newline-terminated oversize, plus real UDS)
      const boundaryNoNl = createFakeTransport();
      ctrl.attachTransport(boundaryNoNl);
      boundaryNoNl.emitChunk("x".repeat(1024 * 1024));
      await new Promise((r) => setTimeout(r, 10));
      expect(boundaryNoNl.destroyed).toBe(false);
      boundaryNoNl.emitChunk("y");
      await new Promise((r) => setTimeout(r, 10));
      expect(boundaryNoNl.destroyed).toBe(true);
      expect(boundaryNoNl.written).toEqual([]);

      const boundaryWithNl = createFakeTransport();
      ctrl.attachTransport(boundaryWithNl);
      boundaryWithNl.emitChunk("x".repeat(1024 * 1024));
      await new Promise((r) => setTimeout(r, 10));
      expect(boundaryWithNl.destroyed).toBe(false);
      boundaryWithNl.emitChunk("y\n");
      await new Promise((r) => setTimeout(r, 10));
      expect(boundaryWithNl.destroyed).toBe(true);
      expect(boundaryWithNl.written).toEqual([]);

      // Valid request whose UTF-8 byte length (excluding trailing \n) is EXACTLY 1 MiB succeeds and stays open
      const baseStatusReq = JSON.stringify({
        kind: "request",
        id: "exact-1mib",
        method: "status",
      });
      const exactOneMibLine = `${baseStatusReq}${" ".repeat(1024 * 1024 - Buffer.byteLength(baseStatusReq, "utf8"))}`;
      expect(Buffer.byteLength(exactOneMibLine, "utf8")).toBe(1024 * 1024);
      const exactOneMibValid = createFakeTransport();
      ctrl.attachTransport(exactOneMibValid);
      exactOneMibValid.emitChunk(`${exactOneMibLine}\n`);
      await new Promise((r) => setTimeout(r, 20));
      expect(exactOneMibValid.destroyed).toBe(false);
      expect(exactOneMibValid.destroySoonCalls).toBe(0);
      expect(exactOneMibValid.destroyCalls).toBe(0);
      expect(exactOneMibValid.written).toHaveLength(1);
      expect(JSON.parse(exactOneMibValid.written[0] ?? "{}")).toMatchObject({
        id: "exact-1mib",
        ok: true,
      });
      exactOneMibValid.destroy();

      const overSock = connect(ctrlSock);
      overSock.setEncoding("utf8");
      await new Promise<void>((res, rej) => {
        overSock.once("connect", res);
        overSock.once("error", rej);
      });
      const overReplies: string[] = [];
      let overClosedYet = false;
      overSock.on("data", (d: string) => overReplies.push(d));
      const overClosed = new Promise<void>((res) =>
        overSock.once("close", () => {
          overClosedYet = true;
          res();
        }),
      );
      overSock.write("x".repeat(1024 * 1024));
      await new Promise((r) => setTimeout(r, 30));
      expect(overClosedYet).toBe(false);
      expect(overSock.destroyed).toBe(false);
      overSock.write("y\n");
      await overClosed;
      expect(overReplies).toEqual([]);

      // 2b. Preceding valid line in the SAME chunk as a trailing oversized line (newline-terminated or incomplete)
      //     is still processed and receives its response BEFORE the session closes; later lines are ignored.
      drainCalls.length = 0;
      const drainReq1 = JSON.stringify({
        kind: "request",
        id: "drain-before-nl",
        method: "drain.begin",
        params: { reason: "before-nl" },
      });
      const ignoredAfter = JSON.stringify({
        kind: "request",
        id: "ignored-after",
        method: "drain.begin",
        params: { reason: "must-not-run" },
      });
      const oversizeAfterNl = createFakeTransport();
      ctrl.attachTransport(oversizeAfterNl);
      oversizeAfterNl.emitChunk(`${drainReq1}\n${"x".repeat(1024 * 1024 + 1)}\n${ignoredAfter}\n`);
      await new Promise((r) => setTimeout(r, 20));
      expect(drainCalls).toEqual(["before-nl"]);
      expect(oversizeAfterNl.written).toHaveLength(1);
      expect(JSON.parse(oversizeAfterNl.written[0] ?? "{}")).toMatchObject({
        id: "drain-before-nl",
        ok: true,
      });
      expect(oversizeAfterNl.destroySoonCalls).toBe(1);
      expect(oversizeAfterNl.destroyCalls).toBe(0);
      expect(oversizeAfterNl.destroyed).toBe(true);

      drainCalls.length = 0;
      const drainReq2 = JSON.stringify({
        kind: "request",
        id: "drain-before-tail",
        method: "drain.begin",
        params: { reason: "before-tail" },
      });
      const oversizeTail = createFakeTransport();
      ctrl.attachTransport(oversizeTail);
      oversizeTail.emitChunk(`${drainReq2}\n${"x".repeat(1024 * 1024 + 1)}`);
      await new Promise((r) => setTimeout(r, 20));
      expect(drainCalls).toEqual(["before-tail"]);
      expect(oversizeTail.written).toHaveLength(1);
      expect(JSON.parse(oversizeTail.written[0] ?? "{}")).toMatchObject({
        id: "drain-before-tail",
        ok: true,
      });
      expect(oversizeTail.destroySoonCalls).toBe(1);
      expect(oversizeTail.destroyCalls).toBe(0);
      expect(oversizeTail.destroyed).toBe(true);

      // Verify subscribed session is unsubscribed strictly BEFORE destroySoon so subsequent pushes never write
      const lifecycleEvents: string[] = [];
      let unsubscribeCalls = 0;
      const origSubscribe = hub.subscribe.bind(hub);
      const subscribeSpy = vi.spyOn(hub, "subscribe").mockImplementation((listener) => {
        const origUnsub = origSubscribe(listener);
        return () => {
          unsubscribeCalls += 1;
          lifecycleEvents.push("unsubscribe");
          origUnsub();
        };
      });
      try {
        const subBeforeOversize = createFakeTransport({
          onDestroySoon: () => {
            lifecycleEvents.push("destroySoon");
          },
        });
        ctrl.attachTransport(subBeforeOversize);
        const subLine = JSON.stringify({
          kind: "request",
          id: "sub-before-oversize",
          method: "notifications.subscribe",
        });
        subBeforeOversize.emitChunk(`${subLine}\n${"x".repeat(1024 * 1024 + 1)}\n`);
        await new Promise((r) => setTimeout(r, 20));
        expect(subBeforeOversize.written).toHaveLength(1);
        expect(subBeforeOversize.destroySoonCalls).toBe(1);
        expect(subBeforeOversize.destroyCalls).toBe(0);
        expect(unsubscribeCalls).toBe(1);
        expect(lifecycleEvents).toEqual(["unsubscribe", "destroySoon"]);
        hub.publish({ kind: "worker_finished", projectId: "p1", title: "After", body: "ignored" });
        expect(subBeforeOversize.written).toHaveLength(1);
      } finally {
        subscribeSpy.mockRestore();
      }

      // 3. send() catches encodeControlSocketLine failures, closes connection immediately via destroy(), and never rejects handleLine
      returnUnserializable = true;
      const encTransport = createFakeTransport();
      ctrl.attachTransport(encTransport);
      encTransport.emitChunk(
        `${JSON.stringify({ kind: "request", id: "enc-transport", method: "status" })}\n`,
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(encTransport.destroyCalls).toBe(1);
      expect(encTransport.destroySoonCalls).toBe(0);
      const directWritten: string[] = [];
      const directSession = ctrl.createSession((line) => directWritten.push(line));
      await expect(
        directSession.handleLine(
          JSON.stringify({ kind: "request", id: "enc-direct", method: "status" }),
        ),
      ).resolves.toBeUndefined();
      // Session was closed by send() error handler, so subsequent requests emit nothing
      returnUnserializable = false;
      await expect(
        directSession.handleLine(
          JSON.stringify({ kind: "request", id: "enc-after", method: "status" }),
        ),
      ).resolves.toBeUndefined();
      expect(directWritten).toEqual([]);
      returnUnserializable = true;

      const encSock = connect(ctrlSock);
      await new Promise<void>((res, rej) => {
        encSock.once("connect", res);
        encSock.once("error", rej);
      });
      const encClosed = new Promise<void>((res) => encSock.once("close", () => res()));
      encSock.write(`${JSON.stringify({ kind: "request", id: "enc-1", method: "status" })}\n`);
      await encClosed;

      // Subsequent connections remain healthy
      returnUnserializable = false;
      const okSock = connect(ctrlSock);
      okSock.setEncoding("utf8");
      await new Promise<void>((res, rej) => {
        okSock.once("connect", res);
        okSock.once("error", rej);
      });
      const okReply = new Promise<Record<string, unknown>>((res) => {
        let buf = "";
        okSock.on("data", (d: string) => {
          buf += d;
          const nl = buf.indexOf("\n");
          if (nl !== -1) res(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
        });
      });
      okSock.write(`${JSON.stringify({ kind: "request", id: "ok-after", method: "status" })}\n`);
      const parsedOk = await okReply;
      expect(parsedOk["id"]).toBe("ok-after");
      expect(parsedOk["ok"]).toBe(true);
      okSock.destroy();
    } finally {
      await ctrl.close();
    }
  });

  it("ControlSocketServer bounds destroySoon() with gracefulCloseTimeoutMs and clears the timer if close fires first", async () => {
    vi.useFakeTimers();
    const hub = new DesktopNotificationHub({ capacity: 10 });
    const ctrl = new ControlSocketServer({
      gracefulCloseTimeoutMs: 50,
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

    const createAsyncDrainingTransport = () => {
      const emitter = new EventEmitter();
      const written: string[] = [];
      let destroyed = false;
      let ending = false;
      let destroyCalls = 0;
      let destroySoonCalls = 0;
      const transport: ControlSocketTransport & {
        emitChunk(chunk: string): void;
        emitClose(): void;
        readonly written: string[];
        readonly destroyCalls: number;
        readonly destroySoonCalls: number;
      } = {
        get destroyed() {
          return destroyed;
        },
        get writable() {
          return !destroyed && !ending;
        },
        get destroyCalls() {
          return destroyCalls;
        },
        get destroySoonCalls() {
          return destroySoonCalls;
        },
        written,
        setEncoding() {
          return transport;
        },
        on(event: "data" | "error" | "close", listener: (chunk: string) => void) {
          emitter.on(event, listener);
          return transport;
        },
        write(chunk: string) {
          written.push(chunk);
          return true;
        },
        pause() {
          return transport;
        },
        destroySoon() {
          destroySoonCalls += 1;
          ending = true;
          // Simulates a peer that has not drained yet: stays open until peer drains or forced destroy
          return transport;
        },
        destroy() {
          destroyCalls += 1;
          if (!destroyed) {
            destroyed = true;
            emitter.emit("close");
          }
          return transport;
        },
        emitChunk(chunk: string) {
          emitter.emit("data", chunk);
        },
        emitClose() {
          if (!destroyed) {
            destroyed = true;
            emitter.emit("close");
          }
        },
      };
      return transport;
    };

    try {
      const statusReq = JSON.stringify({ kind: "request", id: "graceful-1", method: "status" });

      // (a) Peer stops reading and never emits "close": destroy() fires once timeout expires
      const stalled = createAsyncDrainingTransport();
      ctrl.attachTransport(stalled);
      stalled.emitChunk(`${statusReq}\n${"x".repeat(1024 * 1024 + 1)}\n`);
      await vi.advanceTimersByTimeAsync(0);
      expect(stalled.written).toHaveLength(1);
      expect(stalled.destroySoonCalls).toBe(1);
      expect(stalled.destroyCalls).toBe(0);
      expect(stalled.destroyed).toBe(false);

      await vi.advanceTimersByTimeAsync(49);
      expect(stalled.destroyCalls).toBe(0);
      expect(stalled.destroyed).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(stalled.destroyCalls).toBe(1);
      expect(stalled.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // (b) Peer drains and emits "close" before timeout: timer is cleared and destroy() is NOT called
      const draining = createAsyncDrainingTransport();
      ctrl.attachTransport(draining);
      draining.emitChunk(`${statusReq}\n${"x".repeat(1024 * 1024 + 1)}\n`);
      await vi.advanceTimersByTimeAsync(0);
      expect(draining.written).toHaveLength(1);
      expect(draining.destroySoonCalls).toBe(1);
      expect(draining.destroyCalls).toBe(0);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(20);
      draining.emitClose();
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(100);
      expect(draining.destroyCalls).toBe(0);
    } finally {
      await ctrl.close();
      vi.useRealTimers();
    }
  });

  it("ArenaPreviewSession skips empty preview.png in favor of valid preview.webp and skips file-body reads on HEAD", async () => {
    const fetchPreview = (url: string, method: "GET" | "HEAD") => {
      const { port, host } = new URL(url);
      return new Promise<{
        statusCode: number | undefined;
        contentType: string | undefined;
        body: Buffer;
      }>((res, rej) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            agent: false,
            port,
            path: "/",
            method,
            headers: { host },
          },
          (resp) => {
            const chunks: Buffer[] = [];
            resp.once("error", rej);
            resp.on("data", (chunk: Buffer) => chunks.push(chunk));
            resp.on("end", () =>
              res({
                statusCode: resp.statusCode,
                contentType: resp.headers["content-type"],
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on("error", rej);
        req.end();
      });
    };

    const temp = makeTempDir("anyprojects-cr-preview-");
    const wtDir = join(temp, "proj-1", "worker-a");
    mkdirSync(wtDir, { recursive: true });
    // Empty preview.png (0 bytes) should be skipped; valid preview.webp must be selected
    writeFileSync(join(wtDir, "preview.png"), Buffer.alloc(0));
    const webpPath = join(wtDir, "preview.webp");
    const webpBytes = Buffer.from("RIFF\x1a\x00\x00\x00WEBPVP8 valid-body");
    writeFileSync(webpPath, webpBytes);

    const sampleHandle = await openFileHandle(webpPath, "r");
    const fileHandleProto = Object.getPrototypeOf(sampleHandle) as FileHandle;
    await sampleHandle.close();
    const readSpy = vi.spyOn(fileHandleProto, "read");

    const session = new ArenaPreviewSession("req-1", "arena-1", [
      { threadId: "worker-a", worktreePath: wtDir },
    ]);
    try {
      const results = await session.start();
      expect(results).toHaveLength(1);
      // Discovery must actually read candidate image body bytes before accepting
      expect(readSpy.mock.calls.length).toBeGreaterThan(0);

      const first = results[0];
      expect(first?.kind).toBe("image");
      if (first?.kind === "image") {
        expect(first.entry).toBe("preview.webp");

        readSpy.mockClear();
        const headRes = await fetchPreview(first.url, "HEAD");
        expect(headRes.statusCode).toBe(200);
        expect(headRes.contentType).toBe("image/webp");
        expect(headRes.body.byteLength).toBe(0);
        // HEAD must not read file body bytes
        expect(readSpy).toHaveBeenCalledTimes(0);

        const getRes = await fetchPreview(first.url, "GET");
        expect(getRes.statusCode).toBe(200);
        expect(getRes.body).toEqual(webpBytes);
        // GET must read file body bytes
        expect(readSpy.mock.calls.length).toBeGreaterThan(0);
      }
    } finally {
      readSpy.mockRestore();
      session.close();
    }
  });

  it("createCachedInstalledEnginesDetector expires via both monotonic and wall clocks (handling backward clock jumps and sleep jumps) and invalidates immediately on PATH change", () => {
    const binA = makeTempDir("anyprojects-cr-engines-a-");
    const binB = makeTempDir("anyprojects-cr-engines-b-");
    const env: NodeJS.ProcessEnv = { PATH: binA };
    const detect = createCachedInstalledEnginesDetector({
      env,
      engineSpecs: {
        codex: { engine: "codex", command: "fake-codex-bin", args: [] },
      },
    });

    let wallClock = 1_700_000_000_000;
    let monoClock = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => wallClock);
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => monoClock);
    try {
      expect(detect().codex).toBe(false);

      // Install fake binary into binA while cache is still fresh
      const binPathA = join(binA, "fake-codex-bin");
      writeFileSync(binPathA, "#!/bin/sh\nexit 0\n");
      chmodSync(binPathA, 0o755);

      // Within TTL on same PATH -> still returns cached false
      wallClock += 5_000;
      monoClock += 5_000;
      expect(detect().codex).toBe(false);

      // System clock jumps backward 1 hour, while monotonic clock passes 10s TTL -> must re-detect true
      wallClock -= 3_600_000;
      monoClock += 6_000;
      expect(detect().codex).toBe(true);

      // Remove binary while fresh, then simulate Linux sleep/suspend >10s where wall clock jumps forward
      // even though monotonic performance.now() paused -> must expire immediately and re-detect false
      rmSync(binPathA);
      expect(detect().codex).toBe(true);
      wallClock += 15_000;
      expect(detect().codex).toBe(false);

      // Re-install into binB and switch PATH -> invalidates cache immediately without advancing either clock
      const binPathB = join(binB, "fake-codex-bin");
      writeFileSync(binPathB, "#!/bin/sh\nexit 0\n");
      chmodSync(binPathB, 0o755);
      env.PATH = binB;
      expect(detect().codex).toBe(true);
    } finally {
      dateSpy.mockRestore();
      perfSpy.mockRestore();
    }
  });

  it("WsGateway re-validates remote authorization right before every frame across delta, threadSummaries, refreshLibrary, and multi-chunk streams", async () => {
    const dir = makeTempDir("anyprojects-cr-ws-auth-");
    const repo1 = join(dir, "repo-1");
    const repo2 = join(dir, "repo-2");
    mkdirSync(repo1, { recursive: true });
    mkdirSync(repo2, { recursive: true });
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const pairing = new DevicePairingService({ store: mainDb });
    const issued = pairing.issueToken({ deviceName: "Expiring Phone", scope: "full" });
    let activeCallsRemaining = Number.POSITIVE_INFINITY;
    const isDeviceActive = vi.fn((id: string) => {
      if (id !== issued.device.id) return false;
      if (activeCallsRemaining <= 0) return false;
      activeCallsRemaining -= 1;
      return true;
    });

    const gw = new WsGateway({
      epoch: "cr-auth-epoch",
      mainDb,
      commandQueue,
      port: 0,
      maxStreamChunkChars: 4,
      remoteAuthenticator: {
        authenticate: (token) => pairing.authenticateToken(token),
        isDeviceActive,
      },
    });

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
      await gw.start();

      const connectRemote = async (projectId: string, liveThreads: string[] = []) => {
        const ws = new WebSocket(gw.wsUrl, {
          headers: {
            [FORCE_REMOTE_HEADER]: "1",
            authorization: `Bearer ${issued.token}`,
          },
        });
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
            epoch: "cr-auth-epoch",
            liveThreads,
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        frames.length = 0;
        return { ws, frames };
      };

      // Case 1: Device expires between delta frame and threadSummaries frame in the SAME commit
      const r1 = await connectRemote("p1");
      activeCallsRemaining = 1; // allow delta, reject subsequent threadSummaries
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "StartChat",
          projectId: "p1",
          threadId: "chat-auth-1",
          userMessageId: "um-auth-1",
          turnId: "t-auth-1",
          engine: "claude",
          text: "Trigger delta + threadSummaries",
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(r1.frames.some((f) => f.t === "delta")).toBe(true);
      expect(r1.frames.some((f) => f.t === "threadSummaries")).toBe(false);

      // Case 2: Device expires between two stream chunks in a single flushAllStreams call
      activeCallsRemaining = Number.POSITIVE_INFINITY;
      const rStream = await connectRemote("p1", ["coord-1"]);
      gw.registerLiveMessage("m-auth", "p1", "coord-1", "turn-auth");
      gw.appendStreamDelta("m-auth", "p1", "coord-1", "abcdefgh");
      activeCallsRemaining = 1; // allow first 4-char chunk, block second 4-char chunk
      gw.flushAllStreams(true);
      await new Promise((r) => setTimeout(r, 40));
      const streamFrames = rStream.frames.filter((f) => f.t === "stream");
      expect(streamFrames).toHaveLength(1);
      if (streamFrames[0]?.t === "stream") {
        expect(streamFrames[0].text).toBe("abcd");
      }

      // Case 3: Device expires mid-refreshLibrary across two remote connections sharing deviceId
      activeCallsRemaining = Number.POSITIVE_INFINITY;
      const rLib1 = await connectRemote("p1");
      const rLib2 = await connectRemote("p2");
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: "p1",
          threadId: "chat-auth-1",
          turnId: "t-auth-1",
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
          threadId: "chat-auth-1",
          turnId: "t-auth-1",
          endCheckpointRef: null,
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      rLib1.frames.length = 0;
      rLib2.frames.length = 0;

      const ver = commandQueue.getState().threads["chat-auth-1"]?.library?.version ?? 0;
      activeCallsRemaining = 1; // allow snapshot to rLib1, block sidebar to rLib2
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: "p1",
          target: { kind: "chat", threadId: "chat-auth-1" },
          action: { kind: "rename", name: "Renamed Mid Expiry" },
          expectedVersion: ver,
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(rLib1.frames.some((f) => f.t === "snapshot")).toBe(true);
      expect(rLib2.frames.some((f) => f.t === "threadSummaries")).toBe(false);

      r1.ws.close();
      rStream.ws.close();
      rLib1.ws.close();
      rLib2.ws.close();
    } finally {
      await gw.close();
      mainDb.close();
    }
  });

  it("CommandQueue arena dedup index uses nested Maps without NUL collisions and preserves task assignment order parity", async () => {
    const dir = makeTempDir("anyprojects-cr-cq-nul-");
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const queue = new CommandQueue({ mainDb, eventSink });
    try {
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "a\0b",
          repoId: "r-ab",
          primaryThreadId: "coord-ab",
          name: "Project AB",
          rootPath: repoA,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "a",
          repoId: "r-a",
          primaryThreadId: "coord-a",
          name: "Project A",
          rootPath: repoB,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });

      await queue.enqueue({
        source: "external",
        command: {
          type: "StartArena",
          projectId: "a\0b",
          repoId: "r-ab",
          arenaGroupId: "arena-ab",
          sourceThreadId: "coord-ab",
          sourceSeq: 0,
          title: "Arena AB",
          prompt: "Compare AB",
          baseCommit: "0000000000000000000000000000000000000001",
          contextVersion: 0,
          contextSnapshotSha256: null,
          engines: ["claude", "codex"],
          workerThreadIds: ["w-ab-1", "w-ab-2"],
          initialTurnIds: ["t-ab-1", "t-ab-2"],
          initialUserMessageIds: ["m-ab-1", "m-ab-2"],
          taskIds: ["task-ab-1", "task-ab-2"],
          baseBranch: "main",
          dedupKey: "c",
        },
      });

      // With NUL-delimited string keys, ("a", "b\0c") would wrongly match ("a\0b", "c")!
      expect(queue.findArenaByDedupKey("a\0b", "c")?.id).toBe("arena-ab");
      expect(queue.findArenaByDedupKey("a", "b\0c")).toBeUndefined();

      // Persist a second arena with ("a", "b\0c") so both colliding-if-NUL-joined keys coexist in DB
      const arenaCreatedAt = Date.now();
      eventSink.commit({
        commandId: "cmd-arena-a-nul",
        commandType: "StartArena",
        projectId: "a",
        events: [
          {
            eventId: "ev-arena-a-nul",
            projectId: "a",
            repoId: "r-a",
            aggregateKind: "arena",
            aggregateId: "arena-a",
            eventType: "ArenaStarted",
            eventVersion: 2,
            commandId: "cmd-arena-a-nul",
            createdAt: arenaCreatedAt,
            payload: {
              arena: {
                id: "arena-a",
                projectId: "a",
                repoId: "r-a",
                sourceThreadId: "coord-a",
                sourceSeq: 0,
                title: "Arena A",
                prompt: "Compare A",
                baseCommit: "0000000000000000000000000000000000000002",
                contextVersion: 0,
                contextSnapshotSha256: null,
                engines: ["claude", "codex"],
                workerThreadIds: ["w-a-1", "w-a-2"],
                status: "running",
                winnerThreadId: null,
                dedupKey: "b\0c",
                createdAt: arenaCreatedAt,
                updatedAt: arenaCreatedAt,
              },
            },
          },
        ],
        outboxEffects: [],
      });

      // Reload from DB and confirm full rebuild separates ("a\0b", "c") and ("a", "b\0c") cleanly
      queue.reloadStateFromDb();
      expect(queue.findArenaByDedupKey("a\0b", "c")?.id).toBe("arena-ab");
      expect(queue.findArenaByDedupKey("a", "b\0c")?.id).toBe("arena-a");

      // Multi-task assignment canonical order parity between incremental and rebuild
      const now = Date.now();
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpsertTask",
          projectId: "a",
          task: {
            id: "task-early",
            projectId: "a",
            title: "Early unassigned",
            status: "queued",
            assignedThreadId: null,
            arenaGroupId: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpsertTask",
          projectId: "a",
          task: {
            id: "task-late",
            projectId: "a",
            title: "Late assigned first",
            status: "in_progress",
            assignedThreadId: "w-ab-1",
            arenaGroupId: null,
            createdAt: now + 1,
            updatedAt: now + 1,
          },
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpsertTask",
          projectId: "a",
          task: {
            id: "task-early",
            projectId: "a",
            title: "Early assigned second",
            status: "in_progress",
            assignedThreadId: "w-ab-1",
            arenaGroupId: null,
            createdAt: now,
            updatedAt: now + 2,
          },
        },
      });
      const incrementalTaskId = queue.getAssignedTaskForThread("w-ab-1", "a")?.id;
      queue.reloadStateFromDb();
      const rebuiltTaskId = queue.getAssignedTaskForThread("w-ab-1", "a")?.id;
      expect(incrementalTaskId).toBe("task-early");
      expect(rebuiltTaskId).toBe(incrementalTaskId);
    } finally {
      mainDb.close();
    }
  });
});
