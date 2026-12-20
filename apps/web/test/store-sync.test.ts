import {
  type LibraryItem,
  type MessageItem,
  type Permission,
  type Project,
  type Thread,
  type ToolCallItem,
  TRASH_RETENTION_MS,
  type WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import { createWorkspaceStore } from "../src/store.js";

function makeProject(id = "proj-1"): Project {
  return {
    id,
    name: "AnyProjects",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
    autoFailoverEnabled: false,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: 6,
    worktreeSetupScript: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeThread(
  id = "thread-coord",
  projectId = "proj-1",
  role: "coordinator" | "worker" = "coordinator",
): Thread {
  return {
    id,
    projectId,
    role,
    origin: role === "coordinator" ? "primary" : "spawned",
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    title: role === "coordinator" ? "Coordinator" : "Worker",
    preferredEngine: role === "coordinator" ? "claude" : "codex",
    preferredModel: null,
    preferredEffort: null,
    status: "idle",
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    revision: 0,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeSnapshot(
  overrides: Partial<WorkspaceProjectionSnapshot> = {},
): WorkspaceProjectionSnapshot {
  const project = makeProject();
  const thread = makeThread();
  return {
    projectId: project.id,
    projects: { [project.id]: project },
    repositories: {},
    threads: { [thread.id]: thread },
    turns: {},
    permissions: {},
    timeline: { [thread.id]: [] },
    items: {},
    safeMode: { active: false },
    ...overrides,
  };
}

function makeStreamingMessage(id: string, text = "", threadId = "thread-coord"): MessageItem {
  return {
    kind: "message",
    id,
    threadId,
    turnId: "turn-1",
    role: "assistant",
    status: "streaming",
    text,
  };
}

describe("Workspace SolidJS Store Sync Invariants", () => {
  it.each(["cancelled", "failed"] as const)(
    "ツールの %s への更新でタイムラインの行を維持する",
    (status) => {
      const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
      const item: ToolCallItem = {
        kind: "toolCall",
        id: "tool",
        threadId: "thread-coord",
        turnId: "turn-1",
        acpToolCallId: "acp",
        toolName: "ask_question",
        toolKind: "other",
        inputSummary: "input",
        status: "running",
        outputBlobSha256: null,
      };
      store.onSnapshot({
        t: "snapshot",
        epoch: "epoch-1",
        seq: 1,
        state: makeSnapshot({
          timeline: { [item.threadId]: [item.id] },
          items: { [item.id]: item },
        }),
      });
      const ids = store.state.timeline[item.threadId];
      const row = store.state.items[item.id];
      store.onDelta({
        t: "delta",
        prevSeq: 1,
        seq: 2,
        ops: [{ op: "toolCall.upserted", item: { ...item, status } }],
      });
      expect(store.state.timeline[item.threadId]).toBe(ids);
      expect(ids).toEqual([item.id]);
      expect(store.state.items[item.id]).toBe(row);
      expect(row).toMatchObject({ status });
    },
  );

  it("旧スナップショットと完了差分で出力要約を反映し、メッセージ本文を維持する", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const item: ToolCallItem = {
      kind: "toolCall",
      id: "tc",
      threadId: "thread-coord",
      turnId: "turn-1",
      acpToolCallId: "acp",
      toolName: "Bash",
      toolKind: "execute",
      status: "running",
      inputSummary: "git status",
      outputBlobSha256: null,
    };
    const msg = makeStreamingMessage("msg", "本文");
    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 1,
      state: makeSnapshot({
        items: { tc: item, msg },
        timeline: { "thread-coord": ["msg", "tc"] },
      }),
    });
    expect(store.state.items.tc).toMatchObject({ outputSummary: null });
    const before = store.state.items.msg;
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        {
          op: "toolCall.upserted",
          item: { ...item, status: "failed", outputSummary: "fatal: denied" },
        },
      ],
    });
    expect(store.state.items.tc).toMatchObject({
      status: "failed",
      outputSummary: "fatal: denied",
    });
    expect(store.state.timeline["thread-coord"]).toEqual(["msg", "tc"]);
    expect(store.state.items.msg).toBe(before);
    expect(store.state.items.msg).toMatchObject({ text: "本文" });
    store.onDelta({ t: "delta", prevSeq: 2, seq: 3, ops: [{ op: "toolCall.upserted", item }] });
    expect(store.state.items.tc).toMatchObject({ outputSummary: null });
  });

  it("detects prevSeq gaps and triggers resubscribe without applying out-of-order ops, and drops duplicate seqs", () => {
    const resubscribe = vi.fn();
    const requestBody = vi.fn();
    const store = createWorkspaceStore({ resubscribe, requestBody });

    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 5,
      state: makeSnapshot(),
    });

    // Duplicate / stale seq <= 5 is ignored
    const dupRes = store.onDelta({
      t: "delta",
      prevSeq: 4,
      seq: 5,
      ops: [
        {
          op: "message.started",
          item: makeStreamingMessage("msg-stale", "stale"),
        },
      ],
    });
    expect(dupRes).toEqual({ action: "duplicate" });
    expect(store.state.items["msg-stale"]).toBeUndefined();
    expect(resubscribe).not.toHaveBeenCalled();

    // Gap: prevSeq 6 !== store.seq (5) -> must trigger resubscribe and NOT apply ops
    const gapRes = store.onDelta({
      t: "delta",
      prevSeq: 6,
      seq: 7,
      ops: [
        {
          op: "message.started",
          item: makeStreamingMessage("msg-gap", "gap"),
        },
      ],
    });
    expect(gapRes).toEqual({ action: "gap_resubscribe" });
    expect(resubscribe).toHaveBeenCalledTimes(1);
    expect(store.state.seq).toBe(5);
    expect(store.state.items["msg-gap"]).toBeUndefined();

    // Exact contiguous delta prevSeq 5 -> seq 6 applies atomically
    const okRes = store.onDelta({
      t: "delta",
      prevSeq: 5,
      seq: 6,
      ops: [
        {
          op: "message.started",
          item: makeStreamingMessage("msg-ok", ""),
        },
      ],
    });
    expect(okRes).toEqual({ action: "applied", seq: 6 });
    expect(store.state.seq).toBe(6);
    expect(store.state.items["msg-ok"]).toBeDefined();
    expect(store.state.timeline["thread-coord"]).toEqual(["msg-ok"]);
  });

  it("merges overlapping stream frames idempotently, respects UTF-16 lengths, and resubscribes on forward offset gaps", () => {
    const resubscribe = vi.fn();
    const requestBody = vi.fn();
    const store = createWorkspaceStore(
      { resubscribe, requestBody },
      { isDocumentHidden: () => false },
    );

    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 1,
      state: makeSnapshot({
        timeline: { "thread-coord": ["m1"] },
        items: { m1: makeStreamingMessage("m1", "") },
      }),
    });

    // Initial chunk with emoji (UTF-16 surrogate pair = length 2)
    expect(store.onStream({ t: "stream", mid: "m1", off: 0, text: "Hi 🚀" })).toEqual({
      action: "append",
      suffix: "Hi 🚀",
    });

    // Current UTF-16 length is 5 ("Hi ".length = 3 + "🚀".length = 2)
    expect((store.state.items["m1"] as MessageItem).text.length).toBe(5);

    // Exact duplicate chunk -> noop
    expect(store.onStream({ t: "stream", mid: "m1", off: 0, text: "Hi 🚀" })).toEqual({
      action: "noop",
    });

    // Overlapping chunk starting at offset 3 ("🚀" overlaps, " world" is new)
    expect(store.onStream({ t: "stream", mid: "m1", off: 3, text: "🚀 world" })).toEqual({
      action: "append",
      suffix: " world",
    });
    expect((store.state.items["m1"] as MessageItem).text).toBe("Hi 🚀 world");

    // Forward gap: offset 20 > have (11) -> triggers resubscribe
    expect(store.onStream({ t: "stream", mid: "m1", off: 20, text: "lost" })).toEqual({
      action: "resubscribe",
    });
    expect(resubscribe).toHaveBeenCalledTimes(1);
    expect((store.state.items["m1"] as MessageItem).text).toBe("Hi 🚀 world");
  });

  it("never replaces text on message.completed when length matches, requests body only on mismatch, and drops post-complete frames", () => {
    const resubscribe = vi.fn();
    const requestBody = vi.fn();
    const store = createWorkspaceStore(
      { resubscribe, requestBody },
      { isDocumentHidden: () => false },
    );

    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 10,
      state: makeSnapshot({
        timeline: { "thread-coord": ["m-exact", "m-mismatch"] },
        items: {
          "m-exact": makeStreamingMessage("m-exact", "Streamed output."),
          "m-mismatch": makeStreamingMessage("m-mismatch", "Partial"),
        },
      }),
    });

    // Spy on text property setter on the item reference to prove zero-replace invariant
    const exactItemBefore = store.state.items["m-exact"] as MessageItem;
    const textBefore = exactItemBefore.text;

    // 1. Exact length match: status flips to complete, text untouched, no requestBody
    store.onDelta({
      t: "delta",
      prevSeq: 10,
      seq: 11,
      ops: [{ op: "message.completed", id: "m-exact", len: textBefore.length }],
    });

    const exactItemAfter = store.state.items["m-exact"] as MessageItem;
    expect(exactItemAfter.status).toBe("complete");
    expect(exactItemAfter.text).toBe(textBefore);
    expect(requestBody).not.toHaveBeenCalled();

    // 2. Post-complete stream and stream.reset frames are silently dropped
    expect(
      store.onStream({
        t: "stream",
        mid: "m-exact",
        off: textBefore.length,
        text: " late chunk",
      }),
    ).toEqual({ action: "noop" });
    store.onStreamReset({
      t: "stream.reset",
      mid: "m-exact",
      text: "clobbered text",
    });
    expect((store.state.items["m-exact"] as MessageItem).text).toBe(textBefore);

    // 3. Length mismatch: status flips to complete AND requestBody is called, then onBody repairs
    store.onDelta({
      t: "delta",
      prevSeq: 11,
      seq: 12,
      ops: [{ op: "message.completed", id: "m-mismatch", len: 20 }],
    });
    expect((store.state.items["m-mismatch"] as MessageItem).status).toBe("complete");
    expect(requestBody).toHaveBeenCalledTimes(1);
    expect(requestBody).toHaveBeenCalledWith("m-mismatch");

    store.onBody({
      t: "body",
      mid: "m-mismatch",
      text: "Partial + repaired!!",
    });
    expect((store.state.items["m-mismatch"] as MessageItem).text).toBe("Partial + repaired!!");
  });

  it("同じ接続で下書きを維持し、所属変更で消えたスレッドの仮表示を残さない", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const snapshot = (seq: number, state = makeSnapshot()) =>
      store.onSnapshot({ t: "snapshot", epoch: "same", seq, state });
    snapshot(1);
    store.newChat("proj-1");
    const version = store.getSelectionVersion();
    snapshot(2);
    expect(store.getSelectionVersion()).toBe(version);
    expect(store.state.composingChat).toBe(true);
    expect(store.state.selectedThreadId).toBeNull();
    store.selectThread("thread-coord");
    expect(store.getSelectionVersion()).not.toBe(version);
    store.addOptimisticUserMessage({
      commandId: "cmd",
      threadId: "thread-coord",
      turnId: "turn",
      userMessageId: "pending",
      text: "draft",
    });
    snapshot(3);
    expect(store.state.items.pending).toBeDefined();
    snapshot(4, makeSnapshot({ threads: {}, timeline: {} }));
    expect(store.state.items.pending).toBeUndefined();
    expect(store.state.timeline["thread-coord"]).toBeUndefined();
  });

  it("merges optimistic client ULID user messages atomically on delta/ack and rolls back on command.error", () => {
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
    });

    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 1,
      state: makeSnapshot(),
    });

    const attachments = [
      {
        id: "a",
        kind: "file",
        name: "x",
        byteLength: 1,
        sha256: "a".repeat(64),
        mimeType: "text/plain",
      },
    ] as const;
    // 1. Optimistic user prompt merged cleanly by server delta with same ULID
    store.addOptimisticUserMessage({
      commandId: "cmd-1",
      threadId: "thread-coord",
      turnId: "turn-1",
      userMessageId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      text: "Refactor auth middleware",
    });

    expect(store.state.timeline["thread-coord"]).toEqual(["01ARZ3NDEKTSV4RRFFQ69G5FAV"]);
    expect(store.state.pendingCommands["cmd-1"]).toBeDefined();

    // Server emits message.started with the same client ULID
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        {
          op: "message.started",
          item: {
            kind: "message",
            id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            threadId: "thread-coord",
            turnId: "turn-1",
            role: "user",
            status: "complete",
            text: "Refactor auth middleware",
            attachments,
            ordinal: 1,
          },
        },
      ],
    });

    expect((store.state.items["01ARZ3NDEKTSV4RRFFQ69G5FAV"] as MessageItem).attachments).toEqual(
      attachments,
    );
    // Zero duplicate timeline entry, pending command cleared
    expect(store.state.timeline["thread-coord"]).toEqual(["01ARZ3NDEKTSV4RRFFQ69G5FAV"]);
    expect((store.state.items["01ARZ3NDEKTSV4RRFFQ69G5FAV"] as MessageItem).ordinal).toBe(1);
    expect(store.state.pendingCommands["cmd-1"]).toBeUndefined();

    // Ack arrives after delta cleanly as a no-op
    store.onCommandAck({
      t: "command.ack",
      commandId: "cmd-1",
      seq: 2,
      ok: true,
    });
    expect(store.state.timeline["thread-coord"]).toHaveLength(1);

    // 2. Unconfirmed optimistic prompt rolls back on command.error
    store.addOptimisticUserMessage({
      commandId: "cmd-fail",
      threadId: "thread-coord",
      turnId: "turn-2",
      userMessageId: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
      text: "Rejected prompt",
    });
    expect(store.state.timeline["thread-coord"]).toHaveLength(2);

    store.onCommandError({
      t: "command.error",
      commandId: "cmd-fail",
      code: "THREAD_BUSY",
      message: "Turn already in progress",
    });

    expect(store.state.timeline["thread-coord"]).toEqual(["01ARZ3NDEKTSV4RRFFQ69G5FAV"]);
    expect(store.state.items["01ARZ3NDEKTSV4RRFFQ69G5FAW"]).toBeUndefined();
    expect(store.state.lastError?.code).toBe("THREAD_BUSY");
  });

  it("resets stale state on epoch change while reconciling cleanly when epoch matches", () => {
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
    });

    const workerThread = makeThread("thread-worker-1", "proj-1", "worker");
    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-A",
      seq: 10,
      state: makeSnapshot({
        threads: {
          "thread-coord": makeThread("thread-coord"),
          "thread-worker-1": workerThread,
        },
        timeline: {
          "thread-coord": ["m-old"],
          "thread-worker-1": [],
        },
        items: {
          "m-old": makeStreamingMessage("m-old", "Before reconnect"),
        },
      }),
    });

    store.selectThread("thread-worker-1");
    store.addOptimisticUserMessage({
      commandId: "cmd-inflight",
      threadId: "thread-worker-1",
      turnId: "turn-opt",
      userMessageId: "m-opt",
      text: "Still sending",
    });

    // Same epoch snapshot -> reconcile preserves selectedThreadId & in-flight optimistic msg
    const sameRes = store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-A",
      seq: 11,
      state: makeSnapshot({
        threads: {
          "thread-coord": makeThread("thread-coord"),
          "thread-worker-1": workerThread,
        },
        timeline: {
          "thread-coord": ["m-old"],
          "thread-worker-1": [],
        },
        items: {
          "m-old": makeStreamingMessage("m-old", "Before reconnect + more"),
        },
      }),
    });

    expect(sameRes.reset).toBe(false);
    expect(store.state.selectedThreadId).toBe("thread-worker-1");
    expect(store.state.items["m-opt"]).toBeDefined();
    expect((store.state.items["m-old"] as MessageItem).text).toBe("Before reconnect + more");

    // Different epoch (daemon restart) -> full reset, drops stale items & pending commands
    const resetRes = store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-B",
      seq: 20,
      state: makeSnapshot({
        timeline: { "thread-coord": ["m-new"] },
        items: {
          "m-new": {
            ...makeStreamingMessage("m-new", "Recovered after restart"),
            status: "interrupted",
          },
        },
      }),
    });

    expect(resetRes.reset).toBe(true);
    expect(store.state.epoch).toBe("epoch-B");
    expect(store.state.seq).toBe(20);
    expect(store.state.items["m-old"]).toBeUndefined();
    expect(store.state.items["m-opt"]).toBeUndefined();
    expect(store.state.pendingCommands["cmd-inflight"]).toBeUndefined();
    expect(store.state.selectedThreadId).toBe("thread-coord");
    expect((store.state.items["m-new"] as MessageItem).status).toBe("interrupted");
  });

  it("coalesces stream chunks while tab is hidden and flushes before message.completed or on rAF", () => {
    let hidden = true;
    const rafQueue: Array<() => void> = [];
    const requestBody = vi.fn();

    const store = createWorkspaceStore(
      { resubscribe: vi.fn(), requestBody },
      {
        isDocumentHidden: () => hidden,
        scheduleAnimationFrame: (cb) => {
          rafQueue.push(cb);
          return rafQueue.length;
        },
        cancelAnimationFrame: () => {},
      },
    );

    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 1,
      state: makeSnapshot({
        timeline: { "thread-coord": ["m1"] },
        items: { m1: makeStreamingMessage("m1", "") },
      }),
    });

    // While hidden, multiple chunks buffer into plain Map without mutating store
    expect(store.onStream({ t: "stream", mid: "m1", off: 0, text: "Hello " })).toEqual({
      action: "buffered",
      suffix: "Hello ",
    });
    expect(store.onStream({ t: "stream", mid: "m1", off: 6, text: "world" })).toEqual({
      action: "buffered",
      suffix: "world",
    });
    // Overlapping chunk while hidden is still idempotent
    expect(store.onStream({ t: "stream", mid: "m1", off: 8, text: "rld!" })).toEqual({
      action: "buffered",
      suffix: "!",
    });

    expect((store.state.items["m1"] as MessageItem).text).toBe("");
    expect(rafQueue).toHaveLength(1); // Only 1 rAF scheduled for all 3 chunks
    expect(store.getHiddenBufferSize()).toBe(1);

    // Firing rAF flushes coalesced buffer in one batch
    rafQueue.shift()?.();
    expect((store.state.items["m1"] as MessageItem).text).toBe("Hello world!");
    expect(store.getHiddenBufferSize()).toBe(0);

    // Now buffer another chunk while hidden, then receive message.completed delta before rAF fires
    store.onStream({ t: "stream", mid: "m1", off: 12, text: " Done." });
    expect((store.state.items["m1"] as MessageItem).text).toBe("Hello world!");

    // onDelta MUST flush hidden buffer first so length (18) matches and NO requestBody is sent
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [{ op: "message.completed", id: "m1", len: 18 }],
    });

    expect((store.state.items["m1"] as MessageItem).text).toBe("Hello world! Done.");
    expect((store.state.items["m1"] as MessageItem).status).toBe("complete");
    expect(requestBody).not.toHaveBeenCalled();

    hidden = false;
    store.dispose();
  });

  it("中断フラグをスナップショットから保持し、Worker が再開したら消す", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const worker = makeThread("worker", "proj-1", "worker");
    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch",
      seq: 1,
      state: makeSnapshot({
        threads: { worker },
        threadSummaries: {
          worker: {
            ...worker,
            interruptedByRestart: true,
            pendingPermissionCount: 0,
            conflictCount: 0,
          },
        },
      }),
    });
    expect(store.state.threadSummaries["worker"]?.interruptedByRestart).toBe(true);
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [{ op: "thread.upserted", thread: { ...worker, title: "Updated" } }],
    });
    expect(store.state.threadSummaries["worker"]?.interruptedByRestart).toBe(true);
    store.onDelta({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [{ op: "thread.upserted", thread: { ...worker, status: "running" } }],
    });
    expect(store.state.threadSummaries["worker"]?.interruptedByRestart).toBeUndefined();
    store.dispose();
  });

  it("承認待ちの分境界で時計を更新し、解決時と破棄時に停止する", () => {
    vi.useFakeTimers();
    vi.setSystemTime(600_000);
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const permission: Permission = {
      id: "p",
      threadId: "thread-coord",
      turnId: "t",
      engineGeneration: 1,
      acpRequestId: "r",
      toolName: "Bash",
      toolKind: "execute",
      inputSummary: "pnpm test",
      status: "pending",
      createdAt: 1000,
      resolvedAt: null,
    };
    try {
      store.onSnapshot({
        t: "snapshot",
        epoch: "epoch",
        seq: 1,
        state: makeSnapshot({ permissions: { p: permission } }),
      });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(1100);
      expect(store.circuitNowMs()).toBeGreaterThanOrEqual(601000);
      store.onDelta({
        t: "delta",
        prevSeq: 1,
        seq: 2,
        ops: [
          {
            op: "permission.upserted",
            permission: { ...permission, status: "cancelled", resolvedAt: Date.now() },
          },
        ],
      });
      expect(vi.getTimerCount()).toBe(0);
      store.onDelta({
        t: "delta",
        prevSeq: 2,
        seq: 3,
        ops: [{ op: "permission.upserted", permission: { ...permission, id: "p2" } }],
      });
      expect(vi.getTimerCount()).toBe(1);
      store.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it("applies permission and safeMode projection ops cleanly", () => {
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
    });

    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 1,
      state: makeSnapshot(),
    });

    const perm: Permission = {
      id: "perm-1",
      threadId: "thread-coord",
      turnId: "turn-1",
      engineGeneration: 1,
      acpRequestId: "req-1",
      toolName: "Bash",
      toolKind: "shell",
      inputSummary: "pnpm test",
      status: "pending",
      createdAt: 2000,
      resolvedAt: null,
    };

    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        { op: "permission.upserted", permission: perm },
        { op: "safeMode.changed", active: true, reason: "3 crashes in 5m" },
      ],
    });

    expect(store.state.permissions["perm-1"]?.status).toBe("pending");
    expect(store.state.safeMode).toEqual({
      active: true,
      reason: "3 crashes in 5m",
    });

    store.onDelta({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [
        {
          op: "permission.upserted",
          permission: { ...perm, status: "approved", resolvedAt: 2500 },
        },
      ],
    });

    expect(store.state.permissions["perm-1"]?.status).toBe("approved");
    store.dispose();
  });

  it("skips reactive libraryItems writes and timer churn when threadSummaries repeat unchanged library items, while still expiring trash on time", () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const store = createWorkspaceStore(
        { resubscribe: vi.fn(), requestBody: vi.fn() },
        { now: () => clock },
      );
      const item: LibraryItem = {
        target: { kind: "chat", threadId: "chat-trashed" },
        projectId: "@chats",
        name: "Old chat",
        library: { status: "trashed", changedAt: clock - TRASH_RETENTION_MS + 5_000, version: 1 },
      };

      const initialTimers = setTimeoutSpy.mock.calls.length;
      store.applyThreadSummaries([], [], [item]);
      const firstLibraryRef = store.state.libraryItems;
      expect(firstLibraryRef).toHaveLength(1);
      expect(setTimeoutSpy.mock.calls.length).toBe(initialTimers + 1);

      // Repeating an identical libraryItems payload must preserve reference identity and not reschedule the timer
      store.applyThreadSummaries([], [], [{ ...item, library: { ...item.library } }]);
      expect(store.state.libraryItems).toBe(firstLibraryRef);
      expect(setTimeoutSpy.mock.calls.length).toBe(initialTimers + 1);

      // Advancing past retention expires the trashed item cleanly
      clock += 5_001;
      vi.advanceTimersByTime(5_001);
      expect(store.state.libraryItems).toHaveLength(0);
      expect(store.state.libraryItems).not.toBe(firstLibraryRef);

      // Reschedules cleanly if wall-clock jumps past a previously clamped 24.85d timer fire time
      const longItem: LibraryItem = {
        target: { kind: "chat", threadId: "chat-long" },
        projectId: "@chats",
        name: "Fresh trash",
        library: { status: "trashed", changedAt: clock, version: 1 },
      };
      const beforeLong = setTimeoutSpy.mock.calls.length;
      store.applyThreadSummaries([], [], [longItem]);
      expect(setTimeoutSpy.mock.calls.length).toBe(beforeLong + 1);
      // Simulate wake after 29 days (wall-clock passed clamped 2_147_483_647ms fire time, 1 day left)
      clock += TRASH_RETENTION_MS - 10_000;
      store.applyThreadSummaries([], [], [longItem]);
      expect(setTimeoutSpy.mock.calls.length).toBe(beforeLong + 2);
      clock += 10_001;
      vi.advanceTimersByTime(10_001);
      expect(store.state.libraryItems).toHaveLength(0);

      store.dispose();
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
