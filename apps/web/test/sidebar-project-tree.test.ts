import type {
  Project,
  ProjectThreadSummary,
  ServerFrame,
  Thread,
  WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  computeProjectAggregateStatus,
  groupProjectTreeThreads,
  partitionProjectTreeThreads,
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
  });
});
