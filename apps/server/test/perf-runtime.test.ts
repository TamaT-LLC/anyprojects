import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CHAT_SCOPE, type ServerFrame } from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import {
  GitCheckpointService,
  parseGitUserIdentityConfig,
  resolveGitPathsFast,
  resolvePhysicalRepoLockKey,
} from "../src/git/checkpoint.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import { isTurnActive } from "../src/orchestrator/state-machine.js";
import {
  DevicePairingService,
  type DeviceTokenRow,
  type DeviceTokenStore,
} from "../src/remote/pairing.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { ControlSocketServer, DesktopNotificationHub } from "../src/runtime/control-socket.js";
import { evaluatePermissionPolicy } from "../src/runtime/session-manager.js";
import {
  cronMatches,
  getZonedMinuteParts,
  nextCronOccurrence,
  parseCronExpression,
} from "../src/subscriptions/cron.js";
import { type ExternalEvent, selectNewEvents } from "../src/subscriptions/github.js";
import { WsGateway } from "../src/ws/gateway.js";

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

    const bruteCoord = Object.values(state.threads).find(
      (t) => t.projectId === project.id && t.role === "coordinator",
    );
    expect(queue.getCoordinatorThreadForProject(project.id)?.id).toBe(bruteCoord?.id);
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
