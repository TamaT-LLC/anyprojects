import type {
  ClientFrame,
  Project,
  PullRequestInfo,
  ServerFrame,
  Thread,
  ThreadConflictInfo,
  ThreadDiffPayload,
  ThreadWorktreeInfo,
  WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import { collectConflictFiles, formatConflictSummary } from "../src/components/EngineBadge.js";
import { createWorkspaceStore, MAX_CACHED_DIFFS, MOBILE_MAX_CACHED_DIFFS } from "../src/store.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: ClientFrame[] = [];

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientFrame);
  }

  close(): void {
    this.readyState = 3;
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  simulateMessage(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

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

function makeThread(id: string, title: string, role: "coordinator" | "worker" = "worker"): Thread {
  return {
    id,
    projectId: "proj-1",
    role,
    origin: role === "coordinator" ? "primary" : "spawned",
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    title,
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
    revision: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeSnapshot(
  overrides: Partial<WorkspaceProjectionSnapshot> = {},
): WorkspaceProjectionSnapshot {
  const project = makeProject();
  const coord = makeThread("t-coord", "Coordinator", "coordinator");
  const worker = makeThread("t-worker", "Auth Worker", "worker");
  return {
    projectId: project.id,
    projects: { [project.id]: project },
    repositories: {},
    threads: { [coord.id]: coord, [worker.id]: worker },
    turns: {},
    permissions: {},
    timeline: { [coord.id]: [], [worker.id]: [] },
    items: {},
    safeMode: { active: false },
    ...overrides,
  };
}

describe("Phase 2 Store, Diff, Conflict Badges, and PR State", () => {
  it.each(["primary変更", "切断"] as const)(
    "部分差分の取得中に%sしたら旧応答を破棄し、新しい既定で再取得できる",
    (change) => {
      vi.useFakeTimers();
      const projectId = "proj-1";
      const a = { id: "a", rootPath: "/a", isPrimary: true, projectId, defaultBaseBranch: "main" };
      const b = { ...a, id: "b", rootPath: "/b" };
      const threadId = "t-coord";
      const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
      const ws = new MockWebSocket("ws://127.0.0.1:43120/ws");
      const client = createWorkspaceWsClient({
        store,
        url: ws.url,
        initialProjectId: projectId,
        createSocket: () => ws,
        diffRequestTimeoutMs: 50,
      });
      const request = (repoId: string) => {
        expect(client.requestDiff(threadId, "latest_turn")).toBe(true);
        const req = ws.sent.at(-1);
        if (req?.t !== "requestDiff" || !req.requestId) throw new Error("差分要求がありません");
        const requestId = req.requestId;
        return () =>
          ws.simulateMessage({
            t: "diff",
            requestId,
            diff: {
              threadId,
              repoId,
              scope: "latest_turn",
              baseCommit: "base",
              headRef: "HEAD",
              truncated: false,
              files: [],
            },
          });
      };
      try {
        ws.simulateOpen();
        ws.simulateMessage({
          t: "snapshot",
          epoch: "e",
          seq: 1,
          state: makeSnapshot({ repositories: { a } }),
        });
        request("a")();
        expect(store.state.scopedDiff?.repoId).toBe("a");
        const oldResponse = request("a");
        expect(store.state.scopedDiffStatus?.error).toBeNull();
        ws.simulateMessage({
          t: "delta",
          prevSeq: 1,
          seq: 2,
          ops: [
            {
              op: "repositories.changed",
              projectId,
              repositories: change === "切断" ? [] : [{ ...a, isPrimary: false }, b],
            },
          ],
        });
        if (change === "primary変更") oldResponse();
        vi.advanceTimersByTime(60);
        expect(store.state.scopedDiffStatus).toBeNull();
        expect(store.state.scopedDiff).toBeNull();
        if (change === "切断") {
          ws.simulateMessage({
            t: "delta",
            prevSeq: 2,
            seq: 3,
            ops: [{ op: "repositories.changed", projectId, repositories: [b] }],
          });
          oldResponse();
        }
        request("b")();
        expect(store.state.scopedDiff?.repoId).toBe("b");
        expect(store.state.scopedDiffStatus).toBeNull();
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("既定の変更と切断で古い差分だけを破棄し、遅れた応答を無視する", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const projectId = "proj-1";
    const a = { id: "a", rootPath: "/a", isPrimary: true, projectId, defaultBaseBranch: "main" };
    const b = { ...a, id: "b", rootPath: "/b" };
    const worker = { ...makeThread("w", "Pinned"), repoId: "a" };
    const coord = makeThread("c", "Main", "coordinator");
    store.onSnapshot({
      t: "snapshot",
      epoch: "e",
      seq: 1,
      state: makeSnapshot({
        repositories: { a },
        threads: { c: coord, w: worker },
      }),
    });
    const diff = { repoId: "a", baseCommit: "old", headRef: "HEAD", truncated: false, files: [] };
    const respond = (threadId: string) => store.onDiff({ t: "diff", diff: { ...diff, threadId } });
    respond("c");
    respond("w");
    expect(store.state.diffs.c?.baseCommit).toBe("old");
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        { op: "repositories.changed", projectId, repositories: [{ ...a, isPrimary: false }, b] },
      ],
    });
    respond("c");
    expect(store.state.diffs.c).toBeUndefined();
    store.markDiffLoading("c", true, "since_last_review");
    const oldDiff = { ...diff, scope: "since_last_review" as const };
    store.onDiff({ t: "diff", diff: { ...oldDiff, threadId: "c", scope: "latest_turn" } });
    expect(store.state.scopedDiffStatus?.scope).toBe("since_last_review");
    store.onDiff({ t: "diff", diff: { ...oldDiff, threadId: "c" } });
    expect(store.state.scopedDiffStatus).toBeNull();
    expect(store.state.scopedDiff).toBeNull();
    expect(store.state.diffs.w?.baseCommit).toBe("old");
    store.onDelta({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [{ op: "repositories.changed", projectId, repositories: [b] }],
    });
    respond("w");
    expect(store.state.diffs.w).toBeUndefined();
    store.dispose();
  });

  it("同じ epoch で再接続すると既定が変わったスレッドと切断した Worker の差分だけを破棄する", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const a = {
      id: "a",
      rootPath: "/a",
      isPrimary: true,
      projectId: "proj-1",
      defaultBaseBranch: "main",
    };
    const b = { ...a, id: "b", rootPath: "/b" };
    const c = makeThread("c", "Main", "coordinator");
    const w = { ...makeThread("w", "Worker"), repoId: "a" };
    const snapshot = (seq: number, repositories: WorkspaceProjectionSnapshot["repositories"]) =>
      store.onSnapshot({
        t: "snapshot",
        epoch: "e",
        seq,
        state: makeSnapshot({ repositories, threads: { c, w } }),
      });
    snapshot(1, { a });
    for (const threadId of ["c", "w"]) {
      store.onDiff({
        t: "diff",
        diff: {
          threadId,
          repoId: "a",
          baseCommit: "old",
          headRef: "HEAD",
          truncated: false,
          files: [],
        },
      });
      store.markDiffLoading(threadId);
    }
    snapshot(2, { a: { ...a, isPrimary: false }, b });
    expect(store.state.diffs.c).toBeUndefined();
    expect(store.state.diffLoading.c).toBe(false);
    expect(store.state.diffError.c).toBeNull();
    expect(store.state.diffs.w?.baseCommit).toBe("old");
    store.markDiffError("w", "offline");
    snapshot(3, { b });
    expect(store.state.diffs.w).toBeUndefined();
    expect(store.state.diffError.w).toBeNull();
    store.dispose();
  });

  it("リポジトリを解決できなかった差分を成功扱いせず、再取得まで直前の内容を残す", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const empty = { threadId: "w", baseCommit: "", headRef: "HEAD", truncated: false, files: [] };
    store.markDiffLoading("w");
    store.onDiff({ t: "diff", diff: empty });
    expect(store.state.diffs.w).toBeUndefined();
    expect(store.state.diffLoading.w).toBe(false);
    expect(store.state.diffError.w).toBeTruthy();
    store.onDiff({ t: "diff", diff: { ...empty, repoId: "a", baseCommit: "previous" } });
    expect(store.state.diffError.w).toBeNull();
    store.markDiffLoading("w");
    store.onDiff({ t: "diff", diff: empty });
    expect(store.state.diffs.w?.baseCommit).toBe("previous");
    expect(store.state.diffReceivedCount.w).toBe(1);
    expect(store.state.diffError.w).toBeTruthy();
    store.dispose();
  });

  it("applies worktree, conflict, PR projection ops and diff frames cleanly", () => {
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
    });

    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-1",
      seq: 1,
      state: makeSnapshot({
        repositories: {
          "repo-1": {
            id: "repo-1",
            projectId: "proj-1",
            rootPath: "/repo",
            defaultBaseBranch: "main",
            isPrimary: true,
          },
        },
        threads: { "t-worker": { ...makeThread("t-worker", "Auth Worker"), repoId: "repo-1" } },
      }),
    });

    const wt: ThreadWorktreeInfo = {
      threadId: "t-worker",
      repoId: "repo-1",
      worktreePath: "/tmp/wt/t-worker",
      branchName: "ap/auth-worker-01",
      baseBranch: "main",
      baseCommit: "abc1234",
    };

    const conflicts: readonly ThreadConflictInfo[] = [
      {
        threadId: "t-worker",
        conflictingThreadId: "t-coord",
        conflictingFiles: ["src/auth.ts", "src/session.ts"],
      },
    ];

    const pr: PullRequestInfo = {
      threadId: "t-worker",
      repoId: "repo-1",
      prUrl: "https://github.com/TamaT-LLC/anyprojects/pull/42",
      branchName: "ap/auth-worker-01",
      title: "feat: harden auth token validation",
      createdAt: 2000,
    };

    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        { op: "worktree.created", worktree: wt },
        { op: "conflicts.updated", threadId: "t-worker", conflicts },
        { op: "pr.created", pr },
      ],
    });

    expect(store.state.worktrees["t-worker"]?.branchName).toBe("ap/auth-worker-01");
    expect(store.state.conflicts["t-worker"]).toHaveLength(1);
    expect(store.state.threads["t-worker"]?.conflictThreadIds).toEqual(["t-coord"]);
    expect(store.state.prs["t-worker"]).toHaveLength(1);
    expect(store.state.prs["t-worker"]?.[0]?.prUrl).toBe(
      "https://github.com/TamaT-LLC/anyprojects/pull/42",
    );

    // Duplicate PR op with same URL does not duplicate entry
    store.onDelta({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [{ op: "pr.created", pr }],
    });
    expect(store.state.prs["t-worker"]).toHaveLength(1);

    // Diff loading & diff frame reception
    store.markDiffLoading("t-worker", true);
    expect(store.state.diffLoading["t-worker"]).toBe(true);

    const diffPayload: ThreadDiffPayload = {
      threadId: "t-worker",
      repoId: "repo-1",
      baseCommit: "abc1234",
      headRef: "refs/anyprojects/checkpoints/t-worker/turn-1",
      truncated: false,
      files: [
        {
          path: "src/auth.ts",
          status: "modified",
          additions: 3,
          deletions: 1,
          binary: false,
          patch: "@@ -1,2 +1,4 @@\n-old\n+new\n",
        },
      ],
    };

    store.applyFrame({ t: "diff", diff: diffPayload });
    expect(store.state.diffLoading["t-worker"]).toBe(false);
    expect(store.state.diffs["t-worker"]?.files).toHaveLength(1);

    // Removing worktree removes entry cleanly
    store.onDelta({
      t: "delta",
      prevSeq: 3,
      seq: 4,
      ops: [{ op: "worktree.removed", threadId: "t-worker", repoId: "repo-1" }],
    });
    expect(store.state.worktrees["t-worker"]).toBeUndefined();

    // Epoch reset clears cached diffs & loading flags
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-2",
      seq: 1,
      state: makeSnapshot(),
    });
    expect(store.state.diffs["t-worker"]).toBeUndefined();
    expect(store.state.diffLoading["t-worker"]).toBeUndefined();
  });

  it("formats conflict summaries from file lists and falls back to conflicting thread titles", () => {
    const threads: Record<string, Thread> = {
      "t-coord": makeThread("t-coord", "Coordinator", "coordinator"),
      "t-worker-2": makeThread("t-worker-2", "API Types", "worker"),
    };

    const details: readonly ThreadConflictInfo[] = [
      {
        threadId: "t-worker",
        conflictingThreadId: "t-worker-2",
        conflictingFiles: ["src/api-types.ts", "src/auth.ts", "src/router.ts"],
      },
    ];

    expect(collectConflictFiles(details)).toEqual([
      "src/api-types.ts",
      "src/auth.ts",
      "src/router.ts",
    ]);
    expect(formatConflictSummary(["t-worker-2"], details, threads)).toBe(
      "! Conflicts: src/api-types.ts, src/auth.ts +1",
    );

    // Fallback when only conflictThreadIds are present
    expect(formatConflictSummary(["t-worker-2"], [], threads)).toBe("! Conflicts: API Types");
    expect(formatConflictSummary([], [], threads)).toBeNull();
  });

  it("sends requestDiff, CreatePullRequest, worktree CreateThread, and 4-engine SwitchEngine over WS", () => {
    const sockets: MockWebSocket[] = [];
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
    });

    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      initialProjectId: "proj-1",
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const ws = sockets[0];
    expect(ws).toBeDefined();
    if (!ws) {
      return;
    }
    ws.simulateOpen();

    expect(client.requestDiff("t-worker")).toBe(true);
    expect(store.state.diffLoading["t-worker"]).toBe(true);
    expect(ws.sent[1]).toEqual({ t: "requestDiff", threadId: "t-worker", requestId: "diff-1" });

    client.createThread({
      projectId: "proj-1",
      title: "Audit dependencies",
      preferredEngine: "grok",
      createWorktree: true,
      model: "grok-code-fast",
      effort: "high",
    });

    client.switchEngine({
      projectId: "proj-1",
      threadId: "t-worker",
      engine: "antigravity",
      model: "gemini-2.5-pro",
      effort: "medium",
    });

    client.createPullRequest({
      projectId: "proj-1",
      threadId: "t-worker",
      title: "feat: add diff viewer",
      body: "Off-main-thread Shiki diff viewer",
      baseBranch: "main",
      draft: true,
    });

    const types = ws.sent.map((frame) => (frame.t === "command" ? frame.payload.type : frame.t));
    expect(types).toEqual([
      "subscribe",
      "requestDiff",
      "CreateThread",
      "SwitchEngine",
      "CreatePullRequest",
    ]);

    const prFrame = ws.sent[4];
    expect(prFrame?.t).toBe("command");
    if (prFrame?.t === "command" && prFrame.payload.type === "CreatePullRequest") {
      expect(prFrame.payload.draft).toBe(true);
      expect(prFrame.payload.baseBranch).toBe("main");
    }

    // Incoming diff frame updates store through WS client
    ws.simulateMessage({
      t: "diff",
      diff: {
        threadId: "t-worker",
        repoId: "repo-1",
        baseCommit: "deadbeef",
        headRef: "refs/anyprojects/checkpoints/t-worker/t1",
        truncated: false,
        files: [],
      },
    });
    expect(store.state.diffLoading["t-worker"]).toBe(false);
    expect(store.state.diffs["t-worker"]?.baseCommit).toBe("deadbeef");

    client.dispose();
  });

  it("caps cached diffs with LRU eviction while preserving selected thread, active arena workers, and clearing foreign project diffs on project switch", () => {
    expect(MAX_CACHED_DIFFS).toBe(8);
    expect(MOBILE_MAX_CACHED_DIFFS).toBe(4);
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const repo = {
      id: "repo-1",
      projectId: "proj-1",
      rootPath: "/repo",
      defaultBaseBranch: "main",
      isPrimary: true,
    };
    const totalThreads = MAX_CACHED_DIFFS + 4;
    const threads: Record<string, Thread> = {};
    for (let i = 0; i < totalThreads; i += 1) {
      const id = `w-${i}`;
      threads[id] = { ...makeThread(id, `Worker ${i}`), repoId: "repo-1" };
    }
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-lru",
      seq: 1,
      state: makeSnapshot({
        repositories: { "repo-1": repo },
        threads,
        arenas: {
          "arena-1": {
            id: "arena-1",
            projectId: "proj-1",
            repoId: "repo-1",
            title: "Arena 1",
            prompt: "compare",
            baseCommit: "base-0",
            contextVersion: 1,
            sourceThreadId: "w-0",
            sourceSeq: 1,
            engines: ["codex"],
            status: "running",
            workerThreadIds: ["w-1"],
            winnerThreadId: null,
            createdAt: 1000,
            updatedAt: 1000,
          },
        },
      }),
    });

    // Select w-0 so it is protected as the active thread; w-1 is protected by the running arena;
    // w-4 is pinned as an inspector reviewTarget separate from the active thread.
    store.selectThread("w-0");
    store.setPinnedDiffThread("w-4");
    for (let i = 0; i < totalThreads; i += 1) {
      store.onDiff({
        t: "diff",
        diff: {
          threadId: `w-${i}`,
          repoId: "repo-1",
          baseCommit: `base-${i}`,
          headRef: "HEAD",
          truncated: false,
          files: [],
        },
      });
      // Touch w-2 right before capacity is exceeded so it moves to MRU and survives eviction.
      if (i === MAX_CACHED_DIFFS - 1) {
        store.selectThread("w-2");
        store.selectThread("w-0");
      }
    }

    expect(Object.keys(store.state.diffs)).toHaveLength(MAX_CACHED_DIFFS);
    expect(store.state.diffs["w-0"]?.baseCommit).toBe("base-0");
    expect(store.state.diffs["w-1"]?.baseCommit).toBe("base-1");
    expect(store.state.diffs["w-2"]?.baseCommit).toBe("base-2");
    expect(store.state.diffs["w-4"]?.baseCommit).toBe("base-4");
    expect(store.state.diffs["w-3"]).toBeUndefined();
    expect(store.state.diffs["w-5"]).toBeUndefined();
    expect(store.state.diffs[`w-${totalThreads - 1}`]?.baseCommit).toBe(`base-${totalThreads - 1}`);

    // Switching to another project within the same epoch evicts diffs from the previous project.
    const proj2 = makeProject("proj-2");
    const p2Coord = { ...makeThread("p2-coord", "Coord 2", "coordinator"), projectId: "proj-2" };
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-lru",
      seq: 2,
      state: makeSnapshot({
        projectId: "proj-2",
        projects: { "proj-1": makeProject("proj-1"), "proj-2": proj2 },
        threads: { "p2-coord": p2Coord },
        timeline: { "p2-coord": [] },
      }),
    });
    expect(Object.keys(store.state.diffs)).toEqual([]);

    store.dispose();
  });
});
