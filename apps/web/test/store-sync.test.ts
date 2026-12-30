import {
  type Decision,
  type LibraryItem,
  type MessageItem,
  type Permission,
  type Project,
  type Thread,
  type ToolCallItem,
  TRASH_RETENTION_MS,
  type WorkRequestView,
  type WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  cloneDecision,
  createWorkspaceStore,
  MAX_HYDRATED_ARCHIVED_THREADS,
  MAX_REMEMBERED_PROJECT_THREADS,
  MOBILE_MAX_HYDRATED_ARCHIVED_THREADS,
} from "../src/store.js";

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
  it("プロジェクトの依頼を差分更新し、別プロジェクトの依頼や旧スナップショットを混ぜない", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const r: WorkRequestView = {
      id: "request",
      projectId: "proj-1",
      title: "Build",
      originTurnId: null,
      originMessageId: null,
      threadIds: [],
      planIds: [],
      arenaIds: [],
      waits: [],
      next: null,
      closure: null,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      derivedStatus: "waiting",
      statusReason: "queued",
      subStatus: "queued",
      canClose: true,
      closeBlockers: [],
      closedSinceLastUserPrompt: false,
    };
    store.onSnapshot({
      t: "snapshot",
      epoch: "e",
      seq: 1,
      state: makeSnapshot({ workRequests: { request: r } }),
    });
    expect(store.state.workRequests["request"]?.title).toBe("Build");
    store.onDelta({
      t: "delta",
      seq: 2,
      prevSeq: 1,
      ops: [
        { op: "workRequest.upserted", workRequest: { ...r, title: "Test" } },
        { op: "workRequest.upserted", workRequest: { ...r, id: "other", projectId: "proj-2" } },
      ],
    });
    expect(Object.values(store.state.workRequests).map((row) => row.title)).toEqual(["Test"]);
    store.onSnapshot({
      t: "snapshot",
      epoch: "e",
      seq: 3,
      state: makeSnapshot({ projectId: "proj-2" }),
    });
    expect(store.state.workRequests).toEqual({});
  });
  it("一覧未取得の操作待ち件数を連続するタイトル変更で失わない", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const thread = makeThread();
    const summary = {
      ...thread,
      conflictCount: 0,
      pendingPermissionCount: 0,
      pendingInteractiveCount: 2,
    };
    store.onSnapshot({
      t: "snapshot",
      epoch: "e",
      seq: 1,
      state: makeSnapshot({ threadSummaries: { [thread.id]: summary } }),
    });
    for (const seq of [2, 3, 4]) {
      store.onDelta({
        t: "delta",
        seq,
        prevSeq: seq - 1,
        ops: [{ op: "thread.upserted", thread: { ...thread, title: String(seq) } }],
      });
      expect(store.state.threadSummaries[thread.id]?.pendingInteractiveCount).toBe(2);
      expect(store.state.threadSummaries[thread.id]?.pendingInteractive).toBeUndefined();
    }
  });
  it("操作画面への移動は対象の選択確定まで待ち、別の移動やキャンセル後に再開しない", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const thread = makeThread();
    const snapshot = (seq: number) =>
      store.onSnapshot({ t: "snapshot", epoch: "e", seq, state: makeSnapshot() });
    store.selectSurface(thread.projectId, thread.id, "old");
    expect(store.surfaceTarget()).toBeUndefined();
    store.clearSurfaceTarget();
    snapshot(1);
    expect(store.surfaceTarget()).toBeUndefined();
    for (const leave of [
      () => store.selectThread("other"),
      () => store.selectArena("compare"),
      () => store.selectProject("other"),
    ]) {
      store.selectSurface(thread.projectId, thread.id, "old");
      expect(store.surfaceTarget()?.id).toBe("old");
      leave();
      store.selectProjectThread(thread.projectId, thread.id);
      expect(store.surfaceTarget()).toBeUndefined();
    }
    store.newChat("@global");
    store.onSnapshot({
      t: "snapshot",
      epoch: "e",
      seq: 2,
      state: makeSnapshot({ projectId: "@global", threads: {} }),
    });
    store.selectSurface(thread.projectId, thread.id, "next");
    expect(store.surfaceTarget()).toBeUndefined();
    snapshot(3);
    expect(store.surfaceTarget()?.id).toBe("next");
  });
  it("操作画面は最新版だけを集計し、送信・再提示・アーカイブ・ゴミ箱を反映する", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const thread = makeThread();
    const base = {
      kind: "interactive" as const,
      threadId: thread.id,
      projectId: thread.projectId,
      turnId: "t",
      title: "入力",
      ordinal: 1,
      createdAt: 1,
      byteLength: 2,
      sha256: "a".repeat(64),
      untrusted: false,
    };
    let seq = 1;
    store.onSnapshot({ t: "snapshot", epoch: "e", seq, state: makeSnapshot() });
    const count = () => store.state.threadSummaries[thread.id]?.pendingInteractiveCount;
    function present(surfaceId: string, revision: number, submittedRevision?: number) {
      const item = {
        ...base,
        id: surfaceId + revision,
        surfaceId,
        revision,
        ...(submittedRevision ? { submittedRevision } : {}),
      };
      store.onDelta({
        t: "delta",
        prevSeq: seq,
        seq: ++seq,
        ops: [{ op: "htmlArtifact.presented", item }],
      });
    }
    present("a", 1);
    expect(count()).toBe(1);
    present("a", 1, 1);
    expect(count()).toBe(0);
    present("a", 2, 1);
    present("a", 3, 1);
    present("b", 1);
    expect(count()).toBe(2);
    present("a", 3, 3);
    expect(count()).toBe(1);
    for (const update of [
      { status: "archived" as const },
      { library: { status: "trashed" as const, version: 1, changedAt: 10 } },
    ]) {
      store.onDelta({
        t: "delta",
        prevSeq: seq,
        seq: ++seq,
        ops: [{ op: "thread.upserted", thread: { ...thread, ...update } }],
      });
      expect(count()).toBe(0);
    }
  });
  it("HTML の履歴再送では参照を維持し、信頼度が変わればカードを差し替える", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const item = {
      kind: "htmlArtifact",
      id: "card",
      threadId: "thread-coord",
      projectId: "proj-1",
      turnId: "turn",
      ordinal: 1,
      title: "図",
      byteLength: 10,
      sha256: "a".repeat(64),
      createdAt: 1,
      untrusted: false,
    } as const;
    const history = (untrusted: boolean) =>
      store.onThreadHistory({
        t: "threadHistory",
        requestId: "history",
        threadId: item.threadId,
        timeline: [item.id],
        items: { [item.id]: { ...item, untrusted } },
      });
    store.onSnapshot({ t: "snapshot", epoch: "e", seq: 1, state: makeSnapshot() });
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [{ op: "htmlArtifact.presented", item }],
    });
    const original = store.state.items[item.id];
    expect(original).toEqual(item);
    history(false);
    expect(store.state.items[item.id]).toBe(original);
    history(true);
    expect(store.state.items[item.id]).not.toBe(original);
    expect(store.state.items[item.id]).toMatchObject({ untrusted: true });
    expect(store.state.timeline[item.threadId]).toEqual([item.id]);
  });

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
    expect(store.state.items.tc).toMatchObject({ failureAttribution: null, outputSummary: null });
    const before = store.state.items.msg;
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        {
          op: "toolCall.upserted",
          item: {
            ...item,
            status: "failed",
            failureAttribution: { cause: "user_denied" },
            outputSummary: "fatal: denied",
          },
        },
      ],
    });
    expect(store.state.items.tc).toMatchObject({
      status: "failed",
      failureAttribution: { cause: "user_denied" },
      outputSummary: "fatal: denied",
    });
    expect(store.state.timeline["thread-coord"]).toEqual(["msg", "tc"]);
    expect(store.state.items.msg).toBe(before);
    expect(store.state.items.msg).toMatchObject({ text: "本文" });
    store.onDelta({ t: "delta", prevSeq: 2, seq: 3, ops: [{ op: "toolCall.upserted", item }] });
    expect(store.state.items.tc).toMatchObject({ failureAttribution: null, outputSummary: null });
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
    const onCommandSettled = vi.fn();
    const store = createWorkspaceStore({
      onCommandSettled,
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

    expect(onCommandSettled).toHaveBeenCalledExactlyOnceWith("cmd-1", true);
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

  it("releases only commands settled by a same-epoch snapshot on a live socket", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const snapshot = (
      seq: number,
      ids: readonly string[],
      phase: "running" | "draining",
    ): Parameters<typeof store.onSnapshot>[0] => ({
      t: "snapshot",
      epoch: "epoch-A",
      seq,
      state: {
        ...makeSnapshot({
          threads: { "thread-coord": makeThread("thread-coord") },
          timeline: { "thread-coord": [...ids] },
          items: Object.fromEntries(ids.map((id) => [id, makeStreamingMessage(id, id)])),
        }),
        daemonStatus: {
          phase,
          pid: 1,
          version: "0.6.1",
          protocolVersion: 1,
          startedAt: 1,
          wsPort: 43120,
          safeMode: false,
          activeTurnCount: 0,
          pendingPermissionCount: 0,
          activeWorkerCount: 0,
        },
      },
    });
    store.onSnapshot(snapshot(1, [], "running"));
    for (const id of ["confirmed", "inflight", "gone"]) {
      store.addOptimisticUserMessage({
        commandId: id,
        threadId: id === "gone" ? "removed-thread" : "thread-coord",
        turnId: id,
        userMessageId: id,
        text: id,
      });
    }
    store.trackPendingCommand({ commandId: "drain", type: "BeginDaemonDrain" });
    store.trackPendingCommand({ commandId: "other", type: "CreateProject" });

    store.onSnapshot(snapshot(2, ["confirmed"], "running"));
    expect(Object.keys(store.state.pendingCommands).sort()).toEqual(["drain", "inflight", "other"]);
    expect(store.state.timeline["thread-coord"]).toEqual(["confirmed", "inflight"]);

    store.onSnapshot(snapshot(3, ["confirmed", "inflight"], "draining"));
    expect(Object.keys(store.state.pendingCommands)).toEqual(["other"]);
    expect(store.state.lastError).toBeNull();
  });

  it("別プロジェクトの snapshot では送信を判定せず、同じプロジェクトで解決する", () => {
    const setup = () => {
      const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
      const load = (projectId: string, threadIds: readonly string[], epoch = "epoch-A") =>
        store.onSnapshot({
          t: "snapshot",
          epoch,
          seq: 1,
          state: makeSnapshot({
            projectId,
            projects: { [projectId]: makeProject(projectId) },
            threads: Object.fromEntries(threadIds.map((id) => [id, makeThread(id, projectId)])),
            timeline: {},
            items: {},
          }),
        });
      load("proj-1", ["a"]);
      store.addOptimisticUserMessage({
        commandId: "cmd",
        threadId: "a",
        turnId: "t",
        userMessageId: "m",
        text: "hello",
      });
      return { store, load };
    };

    // 応答待ち: 別プロジェクトでは維持し、同じプロジェクトでスレッドが消えたら外す。
    const live = setup();
    expect(live.store.state.pendingCommands.cmd?.projectId).toBe("proj-1");
    live.load("proj-2", ["b"]);
    expect(live.store.state.pendingCommands.cmd).toBeDefined();
    live.load("proj-1", ["other"]);
    expect(live.store.state.pendingCommands).toEqual({});

    // 切断済み: epoch が変わっても保留し、元のプロジェクトに戻ったとき未到達と判定する。
    for (const epoch of ["epoch-A", "epoch-B"]) {
      const held = setup();
      expect(held.store.releaseDisconnectedCommands()).toBe(true);
      expect(held.store.releaseDisconnectedCommands()).toBe(false);
      held.load("proj-2", ["b"], epoch);
      expect(held.store.state.lastError).toBeNull();
      held.load("proj-1", ["a"], epoch);
      expect(held.store.state.lastError?.code).toBe("CONNECTION_LOST");
    }

    // スレッドの削除後は、同じ ID が再び現れても未到達と報告しない。
    const removed = setup();
    removed.store.releaseDisconnectedCommands();
    removed.load("proj-1", ["other"]);
    removed.load("proj-1", ["a"]);
    expect(removed.store.state.lastError).toBeNull();

    // 差分で到達を確認した送信は、以後の snapshot で判定し直さない。
    const started = setup();
    started.store.releaseDisconnectedCommands();
    started.store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        {
          op: "message.started",
          item: {
            kind: "message",
            id: "m",
            threadId: "a",
            turnId: "t",
            role: "user",
            status: "complete",
            text: "hello",
          },
        },
      ],
    });
    started.load("proj-1", ["a"]);
    expect(started.store.state.lastError).toBeNull();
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

  it("defers requestBody on message.completed mismatch for background threads, requests immediately for selected thread or selected arena worker, and clears on body/history/snapshot/reset", () => {
    const requestBody = vi.fn();
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody });

    const coord = makeThread("thread-coord", "proj-1", "coordinator");
    const bgWorker = makeThread("thread-bg", "proj-1", "worker");
    const arenaWorker = makeThread("thread-arena-w", "proj-1", "worker");

    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 1,
      state: makeSnapshot({
        threads: {
          [coord.id]: coord,
          [bgWorker.id]: bgWorker,
          [arenaWorker.id]: arenaWorker,
        },
        arenas: {
          "arena-1": {
            id: "arena-1",
            projectId: "proj-1",
            repoId: "repo-1",
            title: "Arena",
            prompt: "compare",
            baseCommit: "abc",
            contextVersion: 1,
            sourceThreadId: coord.id,
            sourceSeq: 1,
            engines: ["codex"],
            status: "running",
            workerThreadIds: [arenaWorker.id],
            winnerThreadId: null,
            createdAt: 1000,
            updatedAt: 1000,
          },
        },
        timeline: {
          [coord.id]: ["m-sel"],
          [bgWorker.id]: ["m-bg-1", "m-bg-2"],
          [arenaWorker.id]: ["m-arena"],
        },
        items: {
          "m-sel": makeStreamingMessage("m-sel", "short", coord.id),
          "m-bg-1": makeStreamingMessage("m-bg-1", "part", bgWorker.id),
          "m-bg-2": makeStreamingMessage("m-bg-2", "part2", bgWorker.id),
          "m-arena": makeStreamingMessage("m-arena", "half", arenaWorker.id),
        },
      }),
    });

    // Selected thread (thread-coord) immediately calls requestBody and is NOT deferred
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        { op: "message.completed", id: "m-sel", len: 25 },
        { op: "message.completed", id: "m-bg-1", len: 30 },
        { op: "message.completed", id: "m-bg-2", len: 40 },
        // Duplicate completion op for same background message must not duplicate stale entry
        { op: "message.completed", id: "m-bg-1", len: 30 },
      ],
    });

    expect(requestBody).toHaveBeenCalledTimes(1);
    expect(requestBody).toHaveBeenCalledWith("m-sel");
    // 表示中・背景のどちらでも、全文が届くまで本文は未確定とする。
    const incomplete = (ids: string[]) => ids.filter(store.isMessageBodyIncomplete);
    expect(incomplete(["m-sel", "m-bg-1", "m-bg-2", "m-arena"])).toEqual([
      "m-sel",
      "m-bg-1",
      "m-bg-2",
    ]);
    store.onBody({ t: "body", mid: "m-sel", text: "x".repeat(25) });
    expect(incomplete(["m-sel", "m-bg-1"])).toEqual(["m-bg-1"]);
    expect(store.state.staleBodyMessagesByThread[coord.id]).toBeUndefined();
    expect(store.state.staleBodyMessagesByThread[bgWorker.id]).toEqual(["m-bg-1", "m-bg-2"]);

    // Selecting an arena causes its worker threads to immediately call requestBody on mismatch
    store.selectArena("arena-1");
    store.onDelta({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [{ op: "message.completed", id: "m-arena", len: 50 }],
    });
    expect(requestBody).toHaveBeenCalledTimes(2);
    expect(requestBody).toHaveBeenLastCalledWith("m-arena");
    expect(store.state.staleBodyMessagesByThread[arenaWorker.id]).toBeUndefined();

    // onBody clears the delivered message ID and repairs text, keeping remaining stale IDs
    store.onBody({ t: "body", mid: "m-bg-1", text: "b".repeat(30) });
    expect((store.state.items["m-bg-1"] as MessageItem).text).toBe("b".repeat(30));
    expect(store.state.staleBodyMessagesByThread[bgWorker.id]).toEqual(["m-bg-2"]);

    expect(incomplete(["m-bg-1", "m-bg-2"])).toEqual(["m-bg-2"]);

    // Clearing the final message removes the thread key cleanly
    // 確定した長さと違う本文は表示に使うが、長さが一致するまで未確定のままにする
    for (const [length, remaining] of [
      [39, ["m-bg-2"]],
      [41, ["m-bg-2"]],
      [40, []],
    ] as const) {
      store.onBody({ t: "body", mid: "m-bg-2", text: "c".repeat(length) });
      expect((store.state.items["m-bg-2"] as MessageItem).text).toHaveLength(length);
      expect(incomplete(["m-bg-2"])).toEqual(remaining);
    }
    expect(store.state.staleBodyMessagesByThread[bgWorker.id]).toBeUndefined();

    // Record another stale background message and verify onSnapshot clears staleBodyMessagesByThread
    store.onDelta({
      t: "delta",
      prevSeq: 3,
      seq: 4,
      ops: [
        { op: "message.started", item: makeStreamingMessage("m-bg-3", "x", bgWorker.id) },
        { op: "message.completed", id: "m-bg-3", len: 100 },
      ],
    });
    expect(store.state.staleBodyMessagesByThread[bgWorker.id]).toEqual(["m-bg-3"]);

    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 5,
      state: makeSnapshot({
        threads: { [coord.id]: coord, [bgWorker.id]: bgWorker },
        timeline: { [coord.id]: [], [bgWorker.id]: ["m-bg-3"] },
        items: {
          "m-bg-3": {
            ...makeStreamingMessage("m-bg-3", "x".repeat(100), bgWorker.id),
            status: "complete",
          },
        },
      }),
    });
    expect(store.state.staleBodyMessagesByThread).toEqual({});
    expect(store.state.incompleteBodyLengths).toEqual({});

    // Verify resetForHostSwitch also clears staleBodyMessagesByThread
    store.onDelta({
      t: "delta",
      prevSeq: 5,
      seq: 6,
      ops: [
        { op: "message.started", item: makeStreamingMessage("m-bg-4", "y", bgWorker.id) },
        { op: "message.completed", id: "m-bg-4", len: 50 },
      ],
    });
    expect(store.state.staleBodyMessagesByThread[bgWorker.id]).toEqual(["m-bg-4"]);
    store.resetForHostSwitch();
    expect(store.state.staleBodyMessagesByThread).toEqual({});
    expect(store.state.incompleteBodyLengths).toEqual({});

    store.dispose();
  });

  it("keeps threadSummaries.worktreeBranch in sync on worktree.created, worktree.removed, and subsequent thread ops", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const worker = makeThread("w-1", "proj-1", "worker");
    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-1",
      seq: 1,
      state: makeSnapshot({
        threads: { [worker.id]: worker },
        worktrees: {},
      }),
    });
    expect(store.state.threadSummaries[worker.id]?.worktreeBranch).toBeNull();

    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        {
          op: "worktree.created",
          worktree: {
            threadId: worker.id,
            repoId: "repo-1",
            worktreePath: "/tmp/wt/w-1",
            branchName: "ap/feat-sync",
            baseBranch: "main",
            baseCommit: "abc123",
          },
        },
      ],
    });
    expect(store.state.threadSummaries[worker.id]?.worktreeBranch).toBe("ap/feat-sync");

    // Subsequent thread.upserted must preserve worktreeBranch from state.worktrees
    store.onDelta({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [{ op: "thread.upserted", thread: { ...worker, title: "Renamed Worker" } }],
    });
    expect(store.state.threadSummaries[worker.id]?.title).toBe("Renamed Worker");
    expect(store.state.threadSummaries[worker.id]?.worktreeBranch).toBe("ap/feat-sync");

    // worktree.removed clears worktreeBranch back to null
    store.onDelta({
      t: "delta",
      prevSeq: 3,
      seq: 4,
      ops: [{ op: "worktree.removed", threadId: worker.id, repoId: "repo-1" }],
    });
    expect(store.state.threadSummaries[worker.id]?.worktreeBranch).toBeNull();

    store.dispose();
  });

  it("evicts oldest non-selected hydrated archived thread histories via LRU (desktop 5, mobile 3) and marks them omitted again", () => {
    expect(MAX_HYDRATED_ARCHIVED_THREADS).toBe(5);
    expect(MOBILE_MAX_HYDRATED_ARCHIVED_THREADS).toBe(3);

    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const coord = makeThread("coord", "proj-1", "coordinator");
    const threads: Record<string, Thread> = { [coord.id]: coord };
    const timeline: Record<string, string[]> = { [coord.id]: [] };
    const omittedIds: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const id = `arch-${i}`;
      threads[id] = { ...makeThread(id, "proj-1", "worker"), status: "archived" };
      timeline[id] = [];
      omittedIds.push(id);
    }

    store.onSnapshot({
      t: "snapshot",
      epoch: "epoch-arch",
      seq: 1,
      state: makeSnapshot({
        threads,
        timeline,
        omittedHistoryThreadIds: omittedIds,
        arenas: {
          "arena-arch": {
            id: "arena-arch",
            projectId: "proj-1",
            repoId: "repo-1",
            title: "Archived Arena",
            prompt: "compare",
            baseCommit: "abc",
            contextVersion: 1,
            sourceThreadId: coord.id,
            sourceSeq: 1,
            engines: ["codex"],
            status: "ready",
            workerThreadIds: ["arch-1"],
            winnerThreadId: null,
            createdAt: 1000,
            updatedAt: 1000,
          },
        },
      }),
    });

    const hydrate = (idx: number) => {
      const tid = `arch-${idx}`;
      const mid = `msg-${idx}`;
      store.onThreadHistory({
        t: "threadHistory",
        requestId: `req-${idx}`,
        threadId: tid,
        timeline: [mid],
        items: {
          [mid]: { ...makeStreamingMessage(mid, `History ${idx}`, tid), status: "complete" },
        },
      });
    };

    // Hydrate 5 archived threads (desktop cap = 5)
    for (let i = 0; i < 5; i += 1) {
      hydrate(i);
    }
    for (let i = 0; i < 5; i += 1) {
      expect(store.state.omittedHistoryThreads[`arch-${i}`]).toBeUndefined();
      expect(store.state.items[`msg-${i}`]).toBeDefined();
    }

    // Protect arch-0 by selecting it, and protect arch-1 by selecting arena-arch;
    // touching arch-2 promotes it to MRU before hydrating arch-5 and arch-6.
    store.selectThread("arch-2");
    store.selectThread("arch-0");
    store.selectArena("arena-arch");

    hydrate(5);
    hydrate(6);

    // arch-0 (selectedThreadId), arch-1 (selectedArenaId), and arch-2 (LRU touched) stay hydrated;
    // oldest unprotected arch-3 and arch-4 are evicted and marked omitted again.
    expect(store.state.items["msg-0"]).toBeDefined();
    expect(store.state.items["msg-1"]).toBeDefined();
    expect(store.state.items["msg-2"]).toBeDefined();
    expect(store.state.items["msg-3"]).toBeUndefined();
    expect(store.state.timeline["arch-3"]).toEqual([]);
    expect(store.state.omittedHistoryThreads["arch-3"]).toBe(true);
    expect(store.state.items["msg-4"]).toBeUndefined();
    expect(store.state.timeline["arch-4"]).toEqual([]);
    expect(store.state.omittedHistoryThreads["arch-4"]).toBe(true);
    expect(store.state.items["msg-5"]).toBeDefined();
    expect(store.state.items["msg-6"]).toBeDefined();

    // Verify mobile shell tightens cap to 3
    const g = globalThis as { __ANYPROJECTS_MOBILE__?: unknown };
    const prevBridge = g.__ANYPROJECTS_MOBILE__;
    g.__ANYPROJECTS_MOBILE__ = {
      platform: "ios",
      getHosts: () => [],
      getActiveHostId: () => null,
      getActiveRouteLabel: () => null,
      selectHost: () => {},
      scanPairingQr: async () => null,
      removeHost: () => {},
      updateHostSettings: () => {},
      haptic: async () => {},
      onDeepLink: () => () => {},
      onHostStateChanged: () => () => {},
      getPushSettings: async () => ({
        enabled: false,
        permissions: true,
        taskCompleted: true,
        errors: true,
      }),
      updatePushSettings: async () => {},
    };
    try {
      store.selectThread(coord.id);
      hydrate(7);
      // Only 3 most-recently-hydrated/touched archived threads remain hydrated on mobile
      const remainingHydrated = [0, 1, 2, 3, 4, 5, 6, 7].filter(
        (i) => store.state.items[`msg-${i}`] !== undefined,
      );
      expect(remainingHydrated).toEqual([5, 6, 7]);
      expect(store.state.omittedHistoryThreads["arch-0"]).toBe(true);
      expect(store.state.omittedHistoryThreads["arch-2"]).toBe(true);
    } finally {
      if (prevBridge === undefined) {
        delete g.__ANYPROJECTS_MOBILE__;
      } else {
        g.__ANYPROJECTS_MOBILE__ = prevBridge;
      }
      store.dispose();
    }
  });

  it("evicts foreign diffReceivedCount and inboxPendingByThread on project switch and bounds lastSelectedThreadByProject to 32", () => {
    expect(MAX_REMEMBERED_PROJECT_THREADS).toBe(32);
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });

    const repo1 = {
      id: "repo-1",
      projectId: "proj-0",
      rootPath: "/repo-0",
      defaultBaseBranch: "main",
      isPrimary: true,
    };
    const p0Coord = makeThread("p0-coord", "proj-0", "coordinator");
    const p0Worker = { ...makeThread("p0-worker", "proj-0", "worker"), repoId: "repo-1" };

    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-bound",
      seq: 1,
      state: makeSnapshot({
        projectId: "proj-0",
        projects: { "proj-0": makeProject("proj-0") },
        repositories: { "repo-1": repo1 },
        threads: { [p0Coord.id]: p0Coord, [p0Worker.id]: p0Worker },
        timeline: { [p0Coord.id]: [], [p0Worker.id]: [] },
      }),
    });
    store.selectThread(p0Worker.id);
    store.onDiff({
      t: "diff",
      diff: {
        threadId: p0Worker.id,
        repoId: "repo-1",
        baseCommit: "abc",
        headRef: "HEAD",
        truncated: false,
        files: [],
      },
    });
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [{ op: "inbox.summaryUpdated", threadId: p0Worker.id, pendingCount: 3 }],
    });
    expect(store.state.diffReceivedCount[p0Worker.id]).toBe(1);
    expect(store.state.inboxPendingByThread[p0Worker.id]).toBe(3);

    // Visit 34 more projects (total 35 > 32), selecting each project's worker thread
    for (let i = 1; i <= MAX_REMEMBERED_PROJECT_THREADS + 2; i += 1) {
      const pid = `proj-${i}`;
      const c = makeThread(`p${i}-coord`, pid, "coordinator");
      const w = makeThread(`p${i}-worker`, pid, "worker");
      store.onSnapshot({
        t: "snapshot",
        epoch: "ep-bound",
        seq: i + 2,
        state: makeSnapshot({
          projectId: pid,
          projects: { [pid]: makeProject(pid) },
          threads: { [c.id]: c, [w.id]: w },
          timeline: { [c.id]: [], [w.id]: [] },
        }),
      });
      if (i === 1) {
        // Switching from proj-0 -> proj-1 evicted foreign diffReceivedCount & inboxPendingByThread
        expect(store.state.diffReceivedCount[p0Worker.id]).toBeUndefined();
        expect(store.state.inboxPendingByThread[p0Worker.id]).toBeUndefined();
      }
      store.selectThread(w.id);
    }

    // Returning to proj-0 (evicted from 32-project LRU) falls back to coordinator default
    store.selectProject("proj-0");
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-bound",
      seq: 100,
      state: makeSnapshot({
        projectId: "proj-0",
        projects: { "proj-0": makeProject("proj-0") },
        threads: { [p0Coord.id]: p0Coord, [p0Worker.id]: p0Worker },
        timeline: { [p0Coord.id]: [], [p0Worker.id]: [] },
      }),
    });
    expect(store.state.selectedThreadId).toBe(p0Coord.id);

    // Returning to a recent project (proj-34) still remembers its selected worker thread
    const recentPid = `proj-${MAX_REMEMBERED_PROJECT_THREADS + 2}`;
    const recentC = makeThread(
      `p${MAX_REMEMBERED_PROJECT_THREADS + 2}-coord`,
      recentPid,
      "coordinator",
    );
    const recentW = makeThread(
      `p${MAX_REMEMBERED_PROJECT_THREADS + 2}-worker`,
      recentPid,
      "worker",
    );
    store.selectProject(recentPid);
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-bound",
      seq: 101,
      state: makeSnapshot({
        projectId: recentPid,
        projects: { [recentPid]: makeProject(recentPid) },
        threads: { [recentC.id]: recentC, [recentW.id]: recentW },
        timeline: { [recentC.id]: [], [recentW.id]: [] },
      }),
    });
    expect(store.state.selectedThreadId).toBe(recentW.id);

    store.dispose();
  });
});

it("cloneDecision は Routing の変更案を共有しない", () => {
  const target = { engine: "claude", model: "claude-opus-5-6" } as const;
  const decision = {
    id: "d",
    options: [],
    blockingScope: { blockedThreadIds: [], blockedNodeIds: [] },
    evidence: {
      summary: "s",
      routingPatch: {
        source: "research",
        summary: "s",
        updates: [
          { slot: "visual", target },
          { slot: "review", target: null },
        ],
      },
    },
  } as unknown as Decision;
  const copy = cloneDecision(decision);
  const original = decision.evidence?.routingPatch;
  const cloned = copy.evidence?.routingPatch;
  expect(copy).toEqual(decision);
  expect(cloned).not.toBe(original);
  expect(cloned?.updates).not.toBe(original?.updates);
  expect(cloned?.updates[0]).not.toBe(original?.updates[0]);
  expect(cloned?.updates[0]?.target).not.toBe(target);
});
