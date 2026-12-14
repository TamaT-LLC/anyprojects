import type {
  Project,
  ProjectThreadSummary,
  ServerFrame,
  Thread,
  WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { createMemo, createRoot, createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import {
  areStringListsEqual,
  areTreeItemsVisuallyEqual,
  buildLibraryMenuKey,
  buildWorkerThreadInput,
  computePendingPermissionCountsForLoadedProject,
  computeProjectAggregateStatus,
  getNewThreadDraftFromMap,
  groupProjectTreeThreads,
  type NewThreadDraft,
  type ProjectTreeThreadItem,
  partitionProjectTreeThreads,
  patchNewThreadDraftMap,
  resetNewThreadDraftInMap,
} from "../src/components/LeftSidebar.js";
import { createWorkspaceStore } from "../src/store.js";

function makeProject(id: string, name: string, createdAt = 1000): Project {
  return {
    id,
    name,
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
    autoFailoverEnabled: false,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: 6,
    worktreeSetupScript: null,
    createdAt,
    updatedAt: createdAt,
  };
}

function makeThread(
  id: string,
  projectId: string,
  role: "coordinator" | "worker",
  overrides: Partial<Thread> = {},
): Thread {
  return {
    id,
    projectId,
    role,
    origin: role === "coordinator" ? "primary" : "spawned",
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    title: `${projectId}-${id}`,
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
    ...overrides,
  };
}

function makeSnapshot(
  projectId: string,
  projects: Record<string, Project>,
  threads: Record<string, Thread>,
  threadSummaries: Record<string, ProjectThreadSummary>,
): WorkspaceProjectionSnapshot {
  return {
    projectId,
    projects,
    repositories: {},
    threads,
    threadSummaries,
    turns: {},
    permissions: {},
    timeline: Object.fromEntries(Object.keys(threads).map((id) => [id, []])),
    items: {},
    safeMode: { active: false },
  };
}

describe("Multi-project sidebar tree & cross-project summaries", () => {
  it("groups active threads + remote project summaries and computes aggregate status counts", () => {
    const p1 = makeProject("proj-1", "Alpha", 100);
    const p2 = makeProject("proj-2", "Beta", 200);

    const p1Coord = makeThread("t-p1-coord", "proj-1", "coordinator");
    const p1Worker = makeThread("t-p1-w1", "proj-1", "worker", {
      status: "running",
      conflictThreadIds: ["t-p1-coord"],
    });

    const summaries: Record<string, ProjectThreadSummary> = {
      "t-p2-coord": {
        id: "t-p2-coord",
        projectId: "proj-2",
        role: "coordinator",
        origin: "primary",
        title: "Beta Coord",
        preferredEngine: "claude",
        status: "awaiting_permission",
        remindAt: null,
        pendingPermissionCount: 2,
        conflictCount: 0,
        updatedAt: 300,
      },
      "t-p2-w1": {
        id: "t-p2-w1",
        projectId: "proj-2",
        role: "worker",
        origin: "spawned",
        title: "Beta Worker",
        preferredEngine: "grok",
        status: "running",
        readOnly: true,
        remindAt: null,
        pendingPermissionCount: 0,
        conflictCount: 1,
        updatedAt: 350,
      },
      "t-p2-archived": {
        id: "t-p2-archived",
        projectId: "proj-2",
        role: "worker",
        origin: "spawned",
        title: "Archived Worker",
        preferredEngine: "codex",
        status: "archived",
        remindAt: null,
        pendingPermissionCount: 0,
        conflictCount: 0,
        updatedAt: 400,
      },
    };

    const grouped = groupProjectTreeThreads({
      projects: [p1, p2],
      activeProjectId: "proj-1",
      activeThreads: [p1Coord, p1Worker],
      threadSummaries: summaries,
      pendingPermissionCountByThread: { "t-p1-coord": 1 },
      conflictsByThread: {},
    });

    const p1Stats = computeProjectAggregateStatus(grouped["proj-1"] ?? []);
    expect(p1Stats).toEqual({
      workerCount: 1,
      runningCount: 1,
      pendingPermissionCount: 1,
      conflictCount: 1,
    });

    const p2Items = grouped["proj-2"] ?? [];
    const p2Stats = computeProjectAggregateStatus(p2Items);
    expect(p2Stats).toEqual({
      workerCount: 1,
      runningCount: 1,
      pendingPermissionCount: 2,
      conflictCount: 1,
    });

    const partitionedP2 = partitionProjectTreeThreads(p2Items);
    expect(partitionedP2.coordinators).toHaveLength(1);
    expect(partitionedP2.activeWorkers.map((item) => item.id)).toEqual(["t-p2-w1"]);
    expect(partitionedP2.activeWorkers[0]?.readOnly).toBe(true);
    expect(partitionedP2.archivedWorkers.map((item) => item.id)).toEqual(["t-p2-archived"]);
  });

  it("applies cross-project threadSummaries frames without disturbing seq and preserves target thread when switching projects", () => {
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
    });

    const p1 = makeProject("proj-1", "Alpha", 100);
    const p2 = makeProject("proj-2", "Beta", 200);
    const p1Coord = makeThread("t-p1-coord", "proj-1", "coordinator");
    const p2Coord = makeThread("t-p2-coord", "proj-2", "coordinator");
    const p2Worker = makeThread("t-p2-w1", "proj-2", "worker", { status: "running" });

    store.applyFrame({
      t: "snapshot",
      epoch: "ep-1",
      seq: 5,
      state: makeSnapshot(
        "proj-1",
        { "proj-1": p1, "proj-2": p2 },
        { "t-p1-coord": p1Coord },
        {
          "t-p1-coord": {
            id: "t-p1-coord",
            projectId: "proj-1",
            role: "coordinator",
            origin: "primary",
            title: "Alpha Coord",
            preferredEngine: "claude",
            status: "idle",
            remindAt: null,
            pendingPermissionCount: 0,
            conflictCount: 0,
            updatedAt: 100,
          },
          "t-p2-w1": {
            id: "t-p2-w1",
            projectId: "proj-2",
            role: "worker",
            origin: "spawned",
            title: "Beta Worker",
            preferredEngine: "codex",
            status: "running",
            remindAt: null,
            pendingPermissionCount: 0,
            conflictCount: 0,
            updatedAt: 200,
          },
        },
      ),
    });

    const summaryFrame: ServerFrame = {
      t: "threadSummaries",
      summaries: [
        {
          id: "t-p2-w1",
          projectId: "proj-2",
          role: "worker",
          origin: "spawned",
          title: "Beta Worker",
          preferredEngine: "codex",
          status: "awaiting_permission",
          remindAt: null,
          pendingPermissionCount: 1,
          conflictCount: 0,
          updatedAt: 500,
        },
      ],
    };
    store.applyFrame(summaryFrame);

    expect(store.state.seq).toBe(5);
    expect(store.state.threadSummaries["t-p2-w1"]?.status).toBe("awaiting_permission");
    expect(store.state.threadSummaries["t-p2-w1"]?.pendingPermissionCount).toBe(1);

    // Click worker inside inactive proj-2, then receive proj-2 snapshot
    store.selectProjectThread("proj-2", "t-p2-w1");
    expect(store.state.projectId).toBe("proj-2");

    store.applyFrame({
      t: "snapshot",
      epoch: "ep-1",
      seq: 8,
      state: makeSnapshot(
        "proj-2",
        { "proj-1": p1, "proj-2": p2 },
        { "t-p2-coord": p2Coord, "t-p2-w1": p2Worker },
        store.state.threadSummaries,
      ),
    });

    expect(store.state.selectedThreadId).toBe("t-p2-w1");
    expect(store.state.loadedProjectId).toBe("proj-2");
  });

  it("clears pendingThreadSelection when explicitly selecting same-project thread or switching project", () => {
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
    });

    const p1 = makeProject("proj-1", "Alpha", 100);
    const p2 = makeProject("proj-2", "Beta", 200);
    const p3 = makeProject("proj-3", "Gamma", 300);
    const p1Coord = makeThread("t-p1-coord", "proj-1", "coordinator");
    const p2Coord = makeThread("t-p2-coord", "proj-2", "coordinator");
    const p2W1 = makeThread("t-p2-w1", "proj-2", "worker");
    const p2W2 = makeThread("t-p2-w2", "proj-2", "worker");

    store.applyFrame({
      t: "snapshot",
      epoch: "ep-1",
      seq: 1,
      state: makeSnapshot(
        "proj-1",
        { "proj-1": p1, "proj-2": p2, "proj-3": p3 },
        { "t-p1-coord": p1Coord },
        {},
      ),
    });

    // Click B1 while waiting for proj-2 snapshot, then click B2 (or selectThread) before snapshot arrives
    store.selectProjectThread("proj-2", "t-p2-w1");
    store.selectThread("t-p2-w2");

    store.applyFrame({
      t: "snapshot",
      epoch: "ep-1",
      seq: 2,
      state: makeSnapshot(
        "proj-2",
        { "proj-1": p1, "proj-2": p2, "proj-3": p3 },
        { "t-p2-coord": p2Coord, "t-p2-w1": p2W1, "t-p2-w2": p2W2 },
        {},
      ),
    });
    expect(store.state.selectedThreadId).toBe("t-p2-w2");

    // Click proj-3 worker, then switch back to proj-2 via selectProject before proj-3 arrives:
    // returning to proj-2 restores its previously selected thread (t-p2-w2) instead of resetting to coordinator.
    store.selectProjectThread("proj-3", "t-p3-w1");
    store.selectProject("proj-2");
    expect(store.state.projectId).toBe("proj-2");
    expect(store.state.selectedThreadId).toBe("t-p2-w2");

    // Stale proj-3 snapshot must not resurrect pending t-p3-w1 once selectProject cleared it
    // (or if user explicitly selects proj-2 coordinator while proj-2 is active)
    store.selectProjectThread("proj-3", "t-p3-w1");
    store.selectProject("proj-2");
    store.applyFrame({
      t: "snapshot",
      epoch: "ep-1",
      seq: 3,
      state: makeSnapshot(
        "proj-3",
        { "proj-1": p1, "proj-2": p2, "proj-3": p3 },
        {
          "t-p3-coord": makeThread("t-p3-coord", "proj-3", "coordinator"),
          "t-p3-w1": makeThread("t-p3-w1", "proj-3", "worker"),
        },
        {},
      ),
    });
    expect(store.state.selectedThreadId).toBe("t-p3-coord");
  });

  it("プロジェクト切り替え中は下書きを保持し、読み込み後に既定の作業先を使う", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const projects = { a: makeProject("a", "Alpha"), b: makeProject("b", "Beta") };
    const repo = {
      id: "git-b",
      projectId: "b",
      rootPath: "/b",
      defaultBaseBranch: "main",
      isPrimary: true,
    };
    const draft = { ...getNewThreadDraftFromMap({}, "b"), open: true, title: "Compare" };
    const input = (current: NewThreadDraft) =>
      buildWorkerThreadInput(
        store.state.projectId,
        store.state.loadedProjectId,
        current,
        Object.values(store.state.repositories),
      );
    store.applyFrame({
      t: "snapshot",
      epoch: "ep",
      seq: 1,
      state: makeSnapshot("a", projects, {}, {}),
    });
    expect(input(draft)).toMatchObject({ repoId: null, createWorktree: false });
    store.selectProject("b");
    expect(input(draft)).toBeUndefined();
    expect(input({ ...draft, repoId: null })).toBeUndefined();
    store.applyFrame({
      t: "snapshot",
      epoch: "ep",
      seq: 2,
      state: { ...makeSnapshot("b", projects, {}, {}), repositories: { [repo.id]: repo } },
    });
    expect(input(draft)).toMatchObject({ title: "Compare", repoId: "git-b", createWorktree: true });
    expect(input({ ...draft, repoId: null })).toMatchObject({
      repoId: null,
      createWorktree: false,
    });
    expect(input({ ...draft, repoId: "disconnected" })).toBeUndefined();
  });

  it("includes reminded workers in tree partitions and preserves summary rows until target project snapshot loads", () => {
    const p1 = makeProject("proj-1", "Alpha", 100);
    const p2 = makeProject("proj-2", "Beta", 200);
    const p1Coord = makeThread("t-p1-coord", "proj-1", "coordinator");

    const summaries: Record<string, ProjectThreadSummary> = {
      "t-p2-reminded": {
        id: "t-p2-reminded",
        projectId: "proj-2",
        role: "worker",
        origin: "spawned",
        title: "Reminded Remote Worker",
        preferredEngine: "codex",
        status: "reminded",
        remindAt: 999999,
        pendingPermissionCount: 0,
        conflictCount: 0,
        updatedAt: 200,
      },
    };

    // Switching proj-1 -> proj-2 before proj-2 snapshot arrives (loadedProjectId still proj-1)
    const pendingSwitchGrouped = groupProjectTreeThreads({
      projects: [p1, p2],
      activeProjectId: "proj-2",
      loadedProjectId: "proj-1",
      activeThreads: [p1Coord],
      threadSummaries: summaries,
      pendingPermissionCountByThread: {},
      conflictsByThread: {},
    });

    const p2PendingPartition = partitionProjectTreeThreads(pendingSwitchGrouped["proj-2"] ?? []);
    expect(p2PendingPartition.remindedWorkers.map((item) => item.id)).toEqual(["t-p2-reminded"]);

    // Once proj-2 snapshot arrives (loadedProjectId becomes proj-2), even an empty proj-2 snapshot wins
    const loadedEmptyGrouped = groupProjectTreeThreads({
      projects: [p1, p2],
      activeProjectId: "proj-2",
      loadedProjectId: "proj-2",
      activeThreads: [],
      threadSummaries: summaries,
      pendingPermissionCountByThread: {},
      conflictsByThread: {},
    });
    expect(loadedEmptyGrouped["proj-2"]).toEqual([]);
  });

  it("preserves stable thread ID array references across unrelated summary updates and isolates new-thread drafts per project", () => {
    createRoot((dispose) => {
      const p1 = makeProject("proj-1", "Alpha", 100);
      const p2 = makeProject("proj-2", "Beta", 200);
      const p1Coord = makeThread("t-p1-coord", "proj-1", "coordinator");
      const [summaries, setSummaries] = createSignal<Record<string, ProjectThreadSummary>>({
        "t-p2-w1": {
          id: "t-p2-w1",
          projectId: "proj-2",
          role: "worker",
          origin: "spawned",
          title: "Beta Worker",
          preferredEngine: "codex",
          status: "running",
          remindAt: null,
          pendingPermissionCount: 0,
          conflictCount: 0,
          updatedAt: 200,
        },
      });

      const tree = createMemo(() =>
        groupProjectTreeThreads({
          projects: [p1, p2],
          activeProjectId: "proj-1",
          loadedProjectId: "proj-1",
          activeThreads: [p1Coord],
          threadSummaries: summaries(),
          pendingPermissionCountByThread: {},
          conflictsByThread: {},
        }),
      );
      const p1Ids = createMemo(() => (tree()["proj-1"] ?? []).map((item) => item.id), undefined, {
        equals: areStringListsEqual,
      });

      const initialP1IdsRef = p1Ids();
      setSummaries({
        "t-p2-w1": {
          id: "t-p2-w1",
          projectId: "proj-2",
          role: "worker",
          origin: "spawned",
          title: "Beta Worker Updated",
          preferredEngine: "codex",
          status: "awaiting_permission",
          remindAt: null,
          pendingPermissionCount: 1,
          conflictCount: 0,
          updatedAt: 300,
        },
      });

      expect(p1Ids()).toBe(initialP1IdsRef);
      dispose();
    });

    let drafts: Record<string, NewThreadDraft> = {};
    drafts = patchNewThreadDraftMap(drafts, "proj-1", {
      open: true,
      title: "Alpha Draft",
      engine: "grok",
    });
    expect(getNewThreadDraftFromMap(drafts, "proj-2")).toEqual({
      open: false,
      title: "",
      engine: "codex",
      model: "",
      effort: "",
      createWorktree: true,
    });
    expect(getNewThreadDraftFromMap(drafts, "proj-1").title).toBe("Alpha Draft");
    drafts = resetNewThreadDraftInMap(drafts, "proj-1");
    expect(getNewThreadDraftFromMap(drafts, "proj-1").open).toBe(false);
    expect(getNewThreadDraftFromMap(drafts, "proj-1").title).toBe("");
  });

  it("preserves loaded project pending permission counts in tree while switching projects", () => {
    const p1 = makeProject("proj-1", "Alpha", 100);
    const p2 = makeProject("proj-2", "Beta", 200);
    const p1Worker = makeThread("t-p1-w1", "proj-1", "worker", {
      status: "awaiting_permission",
    });

    // Simulate activeProjectId already switched to proj-2 while proj-1 full projection is still loaded
    const counts = computePendingPermissionCountsForLoadedProject(
      {
        "perm-1": {
          threadId: "t-p1-w1",
          status: "pending",
        },
        "perm-resolved": {
          threadId: "t-p1-w1",
          status: "approved",
        },
      },
      { "t-p1-w1": p1Worker },
      "proj-1",
    );
    expect(counts).toEqual({ "t-p1-w1": 1 });

    const grouped = groupProjectTreeThreads({
      projects: [p1, p2],
      activeProjectId: "proj-2",
      loadedProjectId: "proj-1",
      activeThreads: [p1Worker],
      threadSummaries: {
        "t-p1-w1": {
          id: "t-p1-w1",
          projectId: "proj-1",
          role: "worker",
          origin: "spawned",
          title: "Alpha Worker",
          preferredEngine: "codex",
          status: "awaiting_permission",
          remindAt: null,
          pendingPermissionCount: 1,
          conflictCount: 0,
          updatedAt: 100,
        },
      },
      pendingPermissionCountByThread: counts,
      conflictsByThread: {},
    });

    expect(grouped["proj-1"]?.[0]?.pendingPermissionCount).toBe(1);
    expect(computeProjectAggregateStatus(grouped["proj-1"] ?? []).pendingPermissionCount).toBe(1);
  });

  it("areTreeItemsVisuallyEqual detects changes in #16-#18 thread fields (repoId, revision, library, summary->loaded)", () => {
    const baseThread = makeThread("t-1", "proj-1", "worker", {
      repoId: "repo-a",
      revision: 1,
      library: { status: "active", version: 1, changedAt: 1000 },
    });
    const base: ProjectTreeThreadItem = {
      id: "t-1",
      projectId: "proj-1",
      role: "worker",
      origin: "spawned",
      title: "Worker",
      preferredEngine: "codex",
      status: "idle",
      readOnly: false,
      remindAt: null,
      pendingPermissionCount: 0,
      conflictCount: 0,
      createdAt: 1000,
      thread: baseThread,
    };

    expect(areTreeItemsVisuallyEqual(base, { ...base, thread: { ...baseThread } })).toBe(true);
    // Summary-only -> loaded thread transition
    const { thread: _omitted, ...summaryOnly } = base;
    expect(areTreeItemsVisuallyEqual(summaryOnly, base)).toBe(false);
    // #16 multi-repo target change
    expect(
      areTreeItemsVisuallyEqual(base, { ...base, thread: { ...baseThread, repoId: "repo-b" } }),
    ).toBe(false);
    // #17 optimistic concurrency revision change for chat move
    expect(
      areTreeItemsVisuallyEqual(base, { ...base, thread: { ...baseThread, revision: 2 } }),
    ).toBe(false);
    // #18 library version / status change for rename/archive/trash
    expect(
      areTreeItemsVisuallyEqual(base, {
        ...base,
        thread: { ...baseThread, library: { status: "active", version: 2, changedAt: 2000 } },
      }),
    ).toBe(false);
    expect(
      areTreeItemsVisuallyEqual(base, {
        ...base,
        thread: { ...baseThread, library: { status: "archived", version: 1, changedAt: 2000 } },
      }),
    ).toBe(false);
  });

  it("builds collision-free library menu keys for IDs containing delimiters and preserves localeCompare tie-breakers", () => {
    expect(buildLibraryMenuKey("a:b", "c")).not.toBe(buildLibraryMenuKey("a", "b:c"));
    expect(buildLibraryMenuKey("a:b")).not.toBe(buildLibraryMenuKey("a", "b"));
    expect(buildLibraryMenuKey("a:b", "c")).toBe(buildLibraryMenuKey("a:b", "c"));

    const p1 = makeProject("proj-1", "Alpha", 100);
    const tAlpha = makeThread("alpha", "proj-1", "worker", { createdAt: 500, updatedAt: 500 });
    const tBeta = makeThread("Beta", "proj-1", "worker", { createdAt: 500, updatedAt: 500 });
    const grouped = groupProjectTreeThreads({
      projects: [p1],
      activeProjectId: "proj-1",
      loadedProjectId: "proj-1",
      activeThreads: [tBeta, tAlpha],
      threadSummaries: {},
      pendingPermissionCountByThread: {},
      conflictsByThread: {},
    });
    expect((grouped["proj-1"] ?? []).map((item) => item.id)).toEqual(
      ["Beta", "alpha"].sort((a, b) => a.localeCompare(b)),
    );
  });
});
