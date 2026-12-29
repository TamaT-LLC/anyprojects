import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_SCOPE, type DomainEvent } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { JournalDb } from "../src/db/journal-db.js";
import { MainDb } from "../src/db/main-db.js";
import { GitCheckpointService } from "../src/git/checkpoint.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import {
  applyEventToState,
  buildSpawnDedupKey,
  createEmptyOrchestratorState,
  decide,
  MAX_SPAWN_DEDUP_KEYS,
  type OrchestratorState,
} from "../src/orchestrator/state-machine.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { SessionManager } from "../src/runtime/session-manager.js";
import type { WsGateway } from "../src/ws/gateway.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Server memory bounds, SQLite hygiene, and SessionManager cleanup", () => {
  it("prunes CommandQueue.deliveredInboxByTurn on TurnCompleted, TurnFailed, and TurnInterrupted and on DB reload", async () => {
    const dir = makeTempDir("ap-mem-cq-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const queue = new CommandQueue({ mainDb, eventSink });
    try {
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "p1",
          primaryThreadId: "coord-1",
          name: "MemProj",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });

      const outcomes = ["complete", "fail", "interrupt"] as const;
      for (let i = 0; i < outcomes.length; i += 1) {
        const turnId = `t-${i}`;
        const itemId = `ib-${i}`;
        await queue.enqueue({
          source: "runtime",
          command: {
            type: "EnqueueInboxItem",
            projectId: "p1",
            itemId,
            threadId: "coord-1",
            kind: "worker_finished",
            refId: `w-${i}`,
            refRev: 1,
            wakes: true,
            trustLevel: "trusted",
            summary: `done ${i}`,
          },
        });
        await queue.enqueue({
          source: "external",
          command: {
            type: "SendPrompt",
            projectId: "p1",
            threadId: "coord-1",
            turnId,
            userMessageId: `um-${i}`,
            text: `turn ${i}`,
          },
        });
        await queue.enqueue({
          source: "runtime",
          command: {
            type: "DeliverInboxBatch",
            projectId: "p1",
            threadId: "coord-1",
            turnId,
            itemIds: [itemId],
            triggerKind: "inbox",
          },
        });
        expect(queue.getDeliveredInboxItemsForTurn("coord-1", turnId).map((x) => x.id)).toEqual([
          itemId,
        ]);

        const outcome = outcomes[i];
        if (outcome === "complete") {
          await queue.enqueue({
            source: "runtime",
            command: {
              type: "DispatchTurn",
              projectId: "p1",
              threadId: "coord-1",
              turnId,
              engineSessionId: null,
              startCheckpointRef: null,
              preambleBlobSha256: null,
            },
          });
          await queue.enqueue({
            source: "runtime",
            command: {
              type: "CompleteTurn",
              projectId: "p1",
              threadId: "coord-1",
              turnId,
              endCheckpointRef: null,
            },
          });
        } else if (outcome === "fail") {
          await queue.enqueue({
            source: "runtime",
            command: {
              type: "FailTurn",
              projectId: "p1",
              threadId: "coord-1",
              turnId,
              errorKind: "process_exit",
              errorDetail: "failed",
            },
          });
        } else {
          await queue.enqueue({
            source: "runtime",
            command: {
              type: "InterruptTurn",
              projectId: "p1",
              threadId: "coord-1",
              turnId,
              reason: "cancelled",
              inflightMessages: [],
            },
          });
        }
        expect(queue.getDeliveredInboxItemsForTurn("coord-1", turnId)).toEqual([]);
      }

      // Reloading from SQLite must NOT repopulate deliveredInboxByTurn for closed turns
      queue.reloadStateFromDb();
      for (let i = 0; i < outcomes.length; i += 1) {
        expect(queue.getDeliveredInboxItemsForTurn("coord-1", `t-${i}`)).toEqual([]);
      }
      const internalMap = (queue as unknown as { deliveredInboxByTurn: Map<string, unknown> })
        .deliveredInboxByTurn;
      expect(internalMap.size).toBe(0);
    } finally {
      mainDb.close();
    }
  });

  it("prunes spawnDedupKeys on turn end, worker archive, project hide, and enforces MAX_SPAWN_DEDUP_KEYS cap", () => {
    let seq = 0;
    const makeCtx = () => {
      seq += 1;
      return {
        now: 1_000 + seq,
        commandId: `cmd-${seq}`,
        nextId: () => `ev-${seq}-${Math.random()}`,
      };
    };

    let state: OrchestratorState = createEmptyOrchestratorState();
    state = decide(
      state,
      {
        type: "CreateProject",
        projectId: "p1",
        primaryThreadId: "coord-1",
        name: "DedupProj",
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
      makeCtx(),
    ).nextState;

    // Active coordinator turn 1 -> spawns worker w-1
    state = decide(
      state,
      {
        type: "SendPrompt",
        projectId: "p1",
        threadId: "coord-1",
        turnId: "ct-1",
        userMessageId: "um-ct-1",
        text: "Spawn worker",
      },
      makeCtx(),
    ).nextState;
    state = decide(
      state,
      {
        type: "DispatchTurn",
        projectId: "p1",
        threadId: "coord-1",
        turnId: "ct-1",
        engineSessionId: null,
        startCheckpointRef: null,
        preambleBlobSha256: null,
      },
      makeCtx(),
    ).nextState;
    state = decide(
      state,
      {
        type: "SpawnWorkerFromMcp",
        projectId: "p1",
        coordinatorThreadId: "coord-1",
        coordinatorTurnId: "ct-1",
        callerRole: "coordinator",
        trustLevel: "trusted",
        workerThreadId: "w-1",
        taskId: "task-1",
        initialTurnId: "wt-1",
        initialUserMessageId: "wm-1",
        taskTitle: "Task 1",
        prompt: "Do 1",
        promptHash: "hash-1",
      },
      makeCtx(),
    ).nextState;
    const key1 = buildSpawnDedupKey("p1", "ct-1", "Task 1", "hash-1");
    expect(state.spawnDedupKeys[key1]?.workerThreadId).toBe("w-1");

    // Completing coordinator turn prunes its spawnDedupKeys entries
    state = decide(
      state,
      {
        type: "CompleteTurn",
        projectId: "p1",
        threadId: "coord-1",
        turnId: "ct-1",
        endCheckpointRef: null,
      },
      makeCtx(),
    ).nextState;
    expect(state.spawnDedupKeys[key1]).toBeUndefined();
    expect(Object.keys(state.spawnDedupKeys)).toHaveLength(0);

    // Archiving a spawned worker also prunes its dedup entry even before coordinator turn finishes
    state = decide(
      state,
      {
        type: "SendPrompt",
        projectId: "p1",
        threadId: "coord-1",
        turnId: "ct-2",
        targetWorkRequestId: state.promptIntakes["um-ct-1"]?.workRequestId ?? null,
        userMessageId: "um-ct-2",
        text: "Spawn worker 2",
      },
      makeCtx(),
    ).nextState;
    state = decide(
      state,
      {
        type: "SpawnWorkerFromMcp",
        projectId: "p1",
        coordinatorThreadId: "coord-1",
        coordinatorTurnId: "ct-2",
        callerRole: "coordinator",
        trustLevel: "trusted",
        workerThreadId: "w-2",
        taskId: "task-2",
        initialTurnId: "wt-2",
        initialUserMessageId: "wm-2",
        taskTitle: "Task 2",
        prompt: "Do 2",
        promptHash: "hash-2",
      },
      makeCtx(),
    ).nextState;
    const key2 = buildSpawnDedupKey("p1", "ct-2", "Task 2", "hash-2");
    expect(state.spawnDedupKeys[key2]?.workerThreadId).toBe("w-2");
    state = decide(
      state,
      {
        type: "FailTurn",
        projectId: "p1",
        threadId: "w-2",
        turnId: "wt-2",
        errorKind: "process_exit",
        errorDetail: "done",
      },
      makeCtx(),
    ).nextState;
    state = decide(
      state,
      { type: "ArchiveWorkers", projectId: "p1", threadIds: ["w-2"] },
      makeCtx(),
    ).nextState;
    expect(state.spawnDedupKeys[key2]).toBeUndefined();

    // Exceeding MAX_SPAWN_DEDUP_KEYS within one active turn stays strictly bounded
    const totalSpawns = MAX_SPAWN_DEDUP_KEYS + 20;
    for (let i = 0; i < totalSpawns; i += 1) {
      state = decide(
        state,
        {
          type: "SpawnWorkerFromMcp",
          projectId: "p1",
          coordinatorThreadId: "coord-1",
          coordinatorTurnId: "ct-2",
          callerRole: "coordinator",
          trustLevel: "trusted",
          workerThreadId: `w-bulk-${i}`,
          taskId: `task-bulk-${i}`,
          initialTurnId: `wt-bulk-${i}`,
          initialUserMessageId: `wm-bulk-${i}`,
          taskTitle: `Bulk ${i}`,
          prompt: `Prompt ${i}`,
          promptHash: `hash-bulk-${i}`,
        },
        makeCtx(),
      ).nextState;
    }
    expect(Object.keys(state.spawnDedupKeys).length).toBeLessThanOrEqual(MAX_SPAWN_DEDUP_KEYS);
    const newestKey = buildSpawnDedupKey(
      "p1",
      "ct-2",
      `Bulk ${totalSpawns - 1}`,
      `hash-bulk-${totalSpawns - 1}`,
    );
    const oldestKey = buildSpawnDedupKey("p1", "ct-2", "Bulk 0", "hash-bulk-0");
    expect(state.spawnDedupKeys[newestKey]).toBeDefined();
    expect(state.spawnDedupKeys[oldestKey]).toBeUndefined();
  });

  it("omits archived/trashed messages & toolCalls from OrchestratorState RAM while keeping SQLite history, ordinals, and recovery intact", async () => {
    const dir = makeTempDir("ap-mem-prune-");
    const dbPath = join(dir, "main.db");
    const mainDb = new MainDb(dbPath);
    const eventSink = new EventSink(mainDb);
    const queue = new CommandQueue({ mainDb, eventSink });
    try {
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "p1",
          primaryThreadId: "coord-1",
          name: "HistoryProj",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "p1",
          threadId: "w-arch",
          role: "worker",
          origin: "spawned",
          title: "Archivable Worker",
          preferredEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: "p1",
          threadId: "w-arch",
          turnId: "t-w1",
          userMessageId: "m-w1-u",
          text: "Heavy user prompt ".repeat(200),
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: "p1",
          threadId: "w-arch",
          turnId: "t-w1",
          engineSessionId: null,
          startCheckpointRef: null,
          preambleBlobSha256: null,
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordToolCallStarted",
          projectId: "p1",
          threadId: "w-arch",
          turnId: "t-w1",
          toolCallId: "tc-w1",
          acpToolCallId: "acp-1",
          toolName: "read_file",
          toolKind: "read",
          inputSummary: "large input summary",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordToolCallCompleted",
          projectId: "p1",
          threadId: "w-arch",
          turnId: "t-w1",
          toolCallId: "tc-w1",
          status: "completed",
          outputSummary: "large output summary",
          outputBlobSha256: null,
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "StartMessage",
          projectId: "p1",
          threadId: "w-arch",
          turnId: "t-w1",
          messageId: "m-w1-a",
          role: "assistant",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteMessage",
          projectId: "p1",
          threadId: "w-arch",
          turnId: "t-w1",
          messageId: "m-w1-a",
          text: "Heavy assistant response ".repeat(200),
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteTurn",
          projectId: "p1",
          threadId: "w-arch",
          turnId: "t-w1",
          endCheckpointRef: null,
        },
      });

      // Also create a standalone chat that will be archived & restored
      await queue.enqueue({
        source: "external",
        command: {
          type: "StartChat",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          turnId: "t-c1",
          userMessageId: "m-c1-u",
          engine: "claude",
          text: "Chat prompt text",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          turnId: "t-c1",
          engineSessionId: null,
          startCheckpointRef: null,
          preambleBlobSha256: null,
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteTurn",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          turnId: "t-c1",
          endCheckpointRef: null,
        },
      });

      // Active threads retain messages and toolCalls in RAM
      expect(queue.getState().messages["m-w1-u"]).toBeDefined();
      expect(queue.getState().messages["m-w1-a"]).toBeDefined();
      expect(queue.getState().toolCalls["tc-w1"]).toBeDefined();
      expect(queue.getState().messages["m-c1-u"]).toBeDefined();
      const workerOrdBefore = queue.getState().nextOrdinalByThread["w-arch"];
      const chatOrdBefore = queue.getState().nextOrdinalByThread["chat-1"];

      // Archive the worker -> pruned from RAM, preserved in SQLite & nextOrdinalByThread
      await queue.enqueue({
        source: "external",
        command: { type: "ArchiveWorkers", projectId: "p1", threadIds: ["w-arch"] },
      });
      expect(queue.getState().messages["m-w1-u"]).toBeUndefined();
      expect(queue.getState().messages["m-w1-a"]).toBeUndefined();
      expect(queue.getState().toolCalls["tc-w1"]).toBeUndefined();
      expect(queue.getState().nextOrdinalByThread["w-arch"]).toBe(workerOrdBefore);
      expect(mainDb.readMessageThreadId("m-w1-a")).toBe("w-arch");
      expect(mainDb.readMessageBody("m-w1-a")).toContain("Heavy assistant response");
      expect(mainDb.readThreadHistory("w-arch")?.timeline).toEqual(["m-w1-u", "tc-w1", "m-w1-a"]);
      expect(mainDb.readWorkspaceSnapshot("p1").state.items["m-w1-a"]).toBeDefined();

      // Archive the chat -> pruned from RAM, preserved in SQLite & nextOrdinalByThread
      await queue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: CHAT_SCOPE,
          target: { kind: "chat", threadId: "chat-1" },
          action: { kind: "archive" },
          expectedVersion: 0,
        },
      });
      expect(queue.getState().messages["m-c1-u"]).toBeUndefined();
      expect(queue.getState().nextOrdinalByThread["chat-1"]).toBe(chatOrdBefore);
      expect(mainDb.readMessageThreadId("m-c1-u")).toBe("chat-1");

      // Fresh readOrchestratorState from SQLite also omits archived/hidden durable history
      // and matches event-log replay identically!
      const freshState = mainDb.readOrchestratorState();
      expect(freshState.messages["m-w1-u"]).toBeUndefined();
      expect(freshState.messages["m-w1-a"]).toBeUndefined();
      expect(freshState.toolCalls["tc-w1"]).toBeUndefined();
      expect(freshState.messages["m-c1-u"]).toBeUndefined();
      expect(freshState.nextOrdinalByThread["w-arch"]).toBe(workerOrdBefore);
      expect(freshState.nextOrdinalByThread["chat-1"]).toBe(chatOrdBefore);

      const replayed = eventSink
        .readUpcastedEvents(null)
        .reduce(
          (acc, ev) => applyEventToState(acc, ev as DomainEvent),
          createEmptyOrchestratorState(),
        );
      expect(Object.keys(replayed.messages)).toEqual(Object.keys(freshState.messages));
      expect(Object.keys(replayed.toolCalls)).toEqual(Object.keys(freshState.toolCalls));
      expect(replayed.nextOrdinalByThread).toEqual(freshState.nextOrdinalByThread);

      // Restoring the chat and sending a follow-up message uses the exact next ordinal
      await queue.enqueue({
        source: "external",
        command: {
          type: "ManageLibraryItem",
          projectId: CHAT_SCOPE,
          target: { kind: "chat", threadId: "chat-1" },
          action: { kind: "restore" },
          expectedVersion: 1,
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: CHAT_SCOPE,
          threadId: "chat-1",
          turnId: "t-c2",
          userMessageId: "m-c2-u",
          text: "Restored follow-up",
        },
      });
      expect(queue.getState().messages["m-c2-u"]?.ordinal).toBe(chatOrdBefore);
      expect(mainDb.listMessagesForThread("chat-1").map((m) => [m.id, m.ordinal])).toEqual([
        ["m-c1-u", 0],
        ["m-c2-u", 1],
      ]);

      // Crash-recovery invariant: a running toolCall or streaming message on an archived thread
      // MUST still be loaded by readOrchestratorState() so startup recovery can close it.
      mainDb.writer
        .prepare(
          `INSERT INTO tool_calls
             (id, thread_id, turn_id, acp_tool_call_id, tool_name, tool_kind, status, input_summary, output_summary, output_blob_sha256, ordinal, created_at)
           VALUES ('tc-stale-running', 'w-arch', 't-w1', 'acp-stale', 'bash', 'execute', 'running', 'ls', NULL, NULL, 99, 1000)`,
        )
        .run();
      mainDb.writer
        .prepare(
          `INSERT INTO messages
             (id, thread_id, turn_id, role, status, text, ordinal, created_at)
           VALUES ('m-stale-streaming', 'w-arch', 't-w1', 'assistant', 'streaming', 'partial', 100, 1000)`,
        )
        .run();
      const recoveryState = mainDb.readOrchestratorState();
      expect(recoveryState.toolCalls["tc-stale-running"]?.status).toBe("running");
      expect(recoveryState.messages["m-stale-streaming"]?.status).toBe("streaming");
    } finally {
      mainDb.close();
    }
  });

  it("applies tighter SQLite pragmas, non-blocking WAL truncate, safe blob/receipt/outbox pruning, and cached device token checks", () => {
    const dir = makeTempDir("ap-mem-db-");
    const mainDbPath = join(dir, "main.db");
    const journalDbPath = join(dir, "journal.db");
    const mainDb = new MainDb(mainDbPath);
    const journalDb = new JournalDb(journalDbPath);
    const eventSink = new EventSink(mainDb);
    try {
      // 1. Verify tightened SQLite memory pragmas
      expect(mainDb.writer.pragma("cache_size", { simple: true })).toBe(-8000);
      expect(mainDb.writer.pragma("mmap_size", { simple: true })).toBe(33554432);
      expect(mainDb.writer.pragma("journal_size_limit", { simple: true })).toBe(33554432);
      expect(mainDb.reader.pragma("cache_size", { simple: true })).toBe(-4000);
      expect(mainDb.reader.pragma("mmap_size", { simple: true })).toBe(33554432);

      // 2. Seed referenced blobs across all 5 referencing tables + 1 old orphan + 1 fresh orphan
      const now = 100_000_000;
      const oldTs = now - 48 * 60 * 60_000;
      const freshTs = now - 5 * 60_000;

      const preambleBlob = mainDb.putBlob("preamble-content", "text/plain", oldTs);
      const toolBlob = mainDb.putBlob("tool-output-content", "text/plain", oldTs);
      const verifBlob = mainDb.putBlob("verif-log-content", "text/plain", oldTs);
      const wsVerifBlob = mainDb.putBlob("ws-verif-log-content", "text/plain", oldTs);
      const arenaBlob = mainDb.putBlob("arena-context-snapshot", "text/markdown", oldTs);
      const oldOrphanBlob = mainDb.putBlob("old-orphan-blob", "text/plain", oldTs);
      const freshOrphanBlob = mainDb.putBlob("fresh-orphan-blob", "text/plain", freshTs);

      // Create minimal FK-valid rows referencing each of the 5 live blobs
      let state = createEmptyOrchestratorState();
      const createRes = decide(
        state,
        {
          type: "CreateProject",
          projectId: "p1",
          repoId: "r1",
          rootPath: dir,
          primaryThreadId: "coord-1",
          name: "PruneProj",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        { now: oldTs, commandId: "cmd-old-1", nextId: () => `ev-1-${Math.random()}` },
      );
      eventSink.commit({
        commandId: "cmd-old-1",
        commandType: "CreateProject",
        projectId: "p1",
        events: createRes.events,
        outboxEffects: createRes.outboxEffects,
        now: oldTs,
      });
      state = createRes.nextState;

      const promptRes = decide(
        state,
        {
          type: "SendPrompt",
          projectId: "p1",
          threadId: "coord-1",
          turnId: "t-1",
          userMessageId: "um-1",
          text: "hello",
        },
        { now: oldTs + 1, commandId: "cmd-old-2", nextId: () => `ev-2-${Math.random()}` },
      );
      eventSink.commit({
        commandId: "cmd-old-2",
        commandType: "SendPrompt",
        projectId: "p1",
        events: promptRes.events,
        outboxEffects: promptRes.outboxEffects,
        now: oldTs + 1,
      });
      state = promptRes.nextState;

      const dispatchRes = decide(
        state,
        {
          type: "DispatchTurn",
          projectId: "p1",
          threadId: "coord-1",
          turnId: "t-1",
          engineSessionId: null,
          startCheckpointRef: null,
          preambleBlobSha256: preambleBlob.sha256,
        },
        { now: oldTs + 2, commandId: "cmd-old-3", nextId: () => `ev-3-${Math.random()}` },
      );
      eventSink.commit({
        commandId: "cmd-old-3",
        commandType: "DispatchTurn",
        projectId: "p1",
        events: dispatchRes.events,
        outboxEffects: dispatchRes.outboxEffects,
        now: oldTs + 2,
      });

      mainDb.writer
        .prepare(
          `INSERT INTO tool_calls
             (id, thread_id, turn_id, acp_tool_call_id, tool_name, tool_kind, status, input_summary, output_summary, output_blob_sha256, ordinal, created_at)
           VALUES ('tc-1', 'coord-1', 't-1', 'acp-1', 'bash', 'execute', 'completed', 'in', 'out', ?, 1, ?)`,
        )
        .run(toolBlob.sha256, oldTs);
      mainDb.writer
        .prepare(
          `INSERT INTO verification_runs
             (id, project_id, repo_id, thread_id, turn_id, checkpoint_ref, spec_hash, requested_scope, adoptable, status, log_blob_sha256, started_at)
           VALUES ('vr-1', 'p1', 'r1', 'coord-1', 't-1', 'ref/1', 'spec1', 'full_adoptable', 0, 'queued', ?, ?)`,
        )
        .run(verifBlob.sha256, oldTs);
      mainDb.writer
        .prepare(
          `INSERT INTO workspace_verification_runs
             (id, project_id, thread_id, turn_id, manifest_sha256, file_count, total_bytes, status, log_blob_sha256, started_at)
           VALUES ('wvr-1', 'p1', 'coord-1', 't-1', 'man1', 1, 10, 'queued', ?, ?)`,
        )
        .run(wsVerifBlob.sha256, oldTs);
      mainDb.writer
        .prepare(
          `INSERT INTO arenas
             (id, project_id, repo_id, title, prompt, base_commit, context_version, context_snapshot_sha256, source_thread_id, source_seq, engines_json, worker_thread_ids_json, status, created_at, updated_at)
           VALUES ('ar-1', 'p1', 'r1', 'Arena', 'prompt', 'abc', 1, ?, 'coord-1', 1, '["codex"]', '[]', 'ready', ?, ?)`,
        )
        .run(arenaBlob.sha256, oldTs, oldTs);

      // Seed aged terminal outbox + active pending outbox + recent terminal outbox
      const outboxBefore = mainDb.listAllOutbox();
      const firstOutbox = outboxBefore[0];
      expect(firstOutbox).toBeDefined();
      if (!firstOutbox) throw new Error("missing outbox row");
      // Mark the existing START_TURN outbox as done with an old timestamp
      mainDb.updateOutboxStatus(firstOutbox.id, "done", null, now - 10 * 24 * 60 * 60_000);
      mainDb.writer
        .prepare(
          `INSERT INTO outbox (id, project_id, effect_type, idempotency_class, payload_json, status, attempts, created_seq, updated_at)
           VALUES ('ob-pending-old', 'p1', 'CREATE_WORKTREE', 'idempotent', '{}', 'pending', 0, 1, ?),
                  ('ob-done-recent', 'p1', 'START_TURN', 'at-most-once', '{}', 'done', 1, 2, ?)`,
        )
        .run(now - 20 * 24 * 60 * 60_000, now - 1000);

      // Run maintenance with keepRecent=1 and short receipt retention so cmd-old-1 & cmd-old-2 prune while cmd-old-3 stays
      const maintenance = mainDb.runPeriodicMaintenance({
        now,
        blobMaxAgeMs: 24 * 60 * 60_000,
        receiptMaxAgeMs: 24 * 60 * 60_000,
        receiptKeepRecent: 1,
        outboxMaxAgeMs: 7 * 24 * 60 * 60_000,
      });

      expect(maintenance.prunedBlobs).toBe(1);
      expect(mainDb.getBlob(oldOrphanBlob.sha256)).toBeNull();
      expect(mainDb.getBlob(freshOrphanBlob.sha256)).not.toBeNull();
      expect(mainDb.getBlob(preambleBlob.sha256)).not.toBeNull();
      expect(mainDb.getBlob(toolBlob.sha256)).not.toBeNull();
      expect(mainDb.getBlob(verifBlob.sha256)).not.toBeNull();
      expect(mainDb.getBlob(wsVerifBlob.sha256)).not.toBeNull();
      expect(mainDb.getBlob(arenaBlob.sha256)).not.toBeNull();

      expect(maintenance.prunedReceipts).toBe(2);
      expect(mainDb.getCommandReceipt("cmd-old-1")).toBeNull();
      expect(mainDb.getCommandReceipt("cmd-old-2")).toBeNull();
      expect(mainDb.getCommandReceipt("cmd-old-3")).not.toBeNull();

      expect(maintenance.prunedOutbox).toBe(1);
      const remainingOutboxIds = mainDb.listAllOutbox().map((r) => r.id);
      expect(remainingOutboxIds).toEqual(["ob-pending-old", "ob-done-recent"]);

      expect(maintenance.walCheckpoint).not.toBeNull();
      expect(maintenance.walCheckpoint?.busy).toBe(0);
      if (existsSync(`${mainDbPath}-wal`)) {
        expect(statSync(`${mainDbPath}-wal`).size).toBe(0);
      }

      // 3. JournalDb WAL truncate checkpoint when idle
      journalDb.upsertNow({
        messageId: "jm-1",
        threadId: "coord-1",
        turnId: "t-1",
        text: "streamed ".repeat(500),
      });
      expect(journalDb.isIdle()).toBe(false);
      journalDb.deleteByTurn("t-1");
      expect(journalDb.isIdle()).toBe(true);
      const jWal = journalDb.checkpointWal("TRUNCATE");
      expect(jWal).not.toBeNull();
      expect(jWal?.busy).toBe(0);
      if (existsSync(`${journalDbPath}-wal`)) {
        expect(statSync(`${journalDbPath}-wal`).size).toBe(0);
      }

      // 4. MainDb.isDeviceTokenActive TTL cache + immediate revocation/expiry precision
      mainDb.insertDeviceToken({
        id: "dev-cache-1",
        deviceName: "Phone",
        scope: "full",
        tokenHash: "hash-dev-cache-1",
        tokenPrefix: "ap_c1",
        createdAt: 100,
        expiresAt: 5_000,
        lastUsedAt: null,
        revokedAt: null,
      });
      const prepareSpy = vi.spyOn(
        mainDb as unknown as { prepareRead: (sql: string) => unknown },
        "prepareRead",
      );
      expect(mainDb.isDeviceTokenActive("dev-cache-1", 1_000)).toBe(true);
      const hitsAfterFirst = prepareSpy.mock.calls.length;
      // Second call within 5s TTL hits in-memory cache with zero SQLite queries
      expect(mainDb.isDeviceTokenActive("dev-cache-1", 2_000)).toBe(true);
      expect(prepareSpy.mock.calls.length).toBe(hitsAfterFirst);
      // Advancing custom nowMs past expiresAt immediately returns false without waiting for TTL
      expect(mainDb.isDeviceTokenActive("dev-cache-1", 5_000)).toBe(false);
      expect(prepareSpy.mock.calls.length).toBe(hitsAfterFirst);
      // Revoking immediately invalidates the cache
      mainDb.revokeDeviceToken("dev-cache-1", 2_500);
      expect(mainDb.isDeviceTokenActive("dev-cache-1", 2_600)).toBe(false);
      expect(prepareSpy.mock.calls.length).toBeGreaterThan(hitsAfterFirst);
      prepareSpy.mockRestore();

      // :memory: DB checkpointWal safely returns null
      const memMain = new MainDb(":memory:");
      const memJournal = new JournalDb(":memory:");
      expect(memMain.checkpointWal("TRUNCATE")).toBeNull();
      expect(memJournal.checkpointWal("TRUNCATE")).toBeNull();
      memMain.close();
      memJournal.close();
    } finally {
      journalDb.close();
      mainDb.close();
    }
  });

  it("cleans up SessionManager conflictDetectionGen, liveManifestSha256ByThread, btwLaunchMetaByThread, and workerFinishCalledThreads", async () => {
    const dir = makeTempDir("ap-mem-sm-");
    const mainDb = new MainDb(join(dir, "main.db"));
    const journalDb = new JournalDb(join(dir, "journal.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    const broadcastSystemEvent = vi.fn();
    const wsGateway = {
      broadcastSystemEvent,
      broadcastDelta: vi.fn(),
      broadcastStreamChunk: vi.fn(),
      finalizeLiveMessage: vi.fn(),
    } as unknown as WsGateway;
    const gitCheckpoint = new GitCheckpointService();
    const gitWorktree = new GitWorktreeService({ semaphores: gitCheckpoint.semaphores });

    const maintenanceSpy = vi.spyOn(mainDb, "runPeriodicMaintenance");
    const sm = new SessionManager({
      mainDb,
      journalDb,
      commandQueue,
      wsGateway,
      gitCheckpoint,
      gitWorktree,
      dataDir: dir,
      dbMaintenanceIntervalMs: 30,
    });

    try {
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "p1",
          repoId: "r1",
          rootPath: dir,
          primaryThreadId: "coord-1",
          name: "SMLeakProj",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await commandQueue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "p1",
          threadId: "w-1",
          role: "worker",
          origin: "spawned",
          title: "Worker 1",
          preferredEngine: "codex",
        },
      });

      const internals = sm as unknown as {
        conflictDetectionGen: Map<string, number>;
        inFlightConflictDetections: Set<string>;
        liveManifestSha256ByThread: Map<string, string>;
        btwLaunchMetaByThread: Map<string, unknown>;
        workerFinishCalledThreads: Set<string>;
        detectAndPublishConflicts: (
          projectId: string,
          repo: {
            id: string;
            projectId: string;
            rootPath: string;
            defaultBaseBranch: string;
            isPrimary: boolean;
          },
        ) => Promise<void>;
        updateLiveManifestSha256: (threadId: string, hash: string) => void;
      };

      // 1. conflictDetectionGen returns to 0 after detection finishes (no stale key retention)
      const repo = commandQueue.getPrimaryRepositoryForProject("p1");
      if (!repo) throw new Error("missing repo");
      await internals.detectAndPublishConflicts("p1", repo);
      expect(internals.conflictDetectionGen.size).toBe(0);
      expect(internals.inFlightConflictDetections.size).toBe(0);

      // 2. btwLaunchMetaByThread & workerFinishCalledThreads clean up on worker completion/failure/archive
      internals.btwLaunchMetaByThread.set("w-1", {
        coordinatorThreadId: "coord-1",
        mentions: [],
        selectedWorkerThreadId: null,
        fromThreadId: null,
        readOnly: false,
        requiresStackedWorktree: false,
      });
      sm.markWorkerFinishCalled("w-1", "t-fake");
      internals.updateLiveManifestSha256("w-1", "sha256-live-1");
      expect(internals.btwLaunchMetaByThread.has("w-1")).toBe(true);
      expect(internals.workerFinishCalledThreads.has("w-1")).toBe(true);
      expect(sm.getLiveManifestSha256ByThread()["w-1"]).toBe("sha256-live-1");

      // RecordWorkerFinished -> ThreadStatusChanged(completed) cleans btwLaunchMetaByThread & workerFinishCalledThreads
      // while preserving liveManifestSha256ByThread until archived
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordWorkerFinished",
          projectId: "p1",
          workerThreadId: "w-1",
          turnId: null,
          status: "done",
          summary: "all done",
          nextSteps: null,
        },
      });
      expect(internals.btwLaunchMetaByThread.has("w-1")).toBe(false);
      expect(internals.workerFinishCalledThreads.has("w-1")).toBe(false);
      expect(sm.getLiveManifestSha256ByThread()["w-1"]).toBe("sha256-live-1");

      // ArchiveWorkers -> cleans liveManifestSha256ByThread too, and refuses re-insertion for archived threads
      await commandQueue.enqueue({
        source: "external",
        command: { type: "ArchiveWorkers", projectId: "p1", threadIds: ["w-1"] },
      });
      expect(sm.getLiveManifestSha256ByThread()["w-1"]).toBeUndefined();
      internals.updateLiveManifestSha256("w-1", "sha256-late");
      expect(sm.getLiveManifestSha256ByThread()["w-1"]).toBeUndefined();

      // 3. Periodic idle maintenance timer fires when idle
      await vi.waitFor(() => {
        expect(maintenanceSpy).toHaveBeenCalled();
      });
    } finally {
      await sm.gracefulShutdown();
      journalDb.close();
      mainDb.close();
    }
  });
});
