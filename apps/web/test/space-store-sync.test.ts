import { newConversation, type Turn } from "@anyprojects/contracts";
import { expect, it, vi } from "vitest";
import { createWorkspaceStore } from "../src/store.js";

it("単一 Project の再同期で横断カタログとロックを維持し、世代と Host を分離する", () => {
  const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
  const repositorySummaries = ["a", "b"].map((projectId) => ({
    projectId,
    id: projectId,
    kind: "folder" as const,
  }));
  const arenaSummaries = [
    { id: "arena", projectId: "b", status: "running" as const, candidateThreadIds: ["worker"] },
  ];
  store.applyFrame({ t: "threadSummaries", summaries: [], repositorySummaries, arenaSummaries });
  const snapshot = (epoch: string) =>
    store.onSnapshot({
      t: "snapshot",
      epoch,
      seq: 1,
      state: {
        projectId: "a",
        projects: {},
        threads: {},
        repositories: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
        safeMode: { active: false },
      },
    });
  const locks = (epoch: string, revision: number, id: string) =>
    store.applyFrame({
      t: "space.folderLocks",
      epoch,
      revision,
      byRepoId: { [id]: { held: true } },
    });
  locks("e", 3, "b");
  snapshot("e");
  locks("e", 2, "a");
  locks("e", 3, "a");
  locks("other", 8, "a");
  expect(store.state.spaceFolderLocksByRepoId).toEqual({ b: { held: true } });
  locks("e", 4, "a");
  expect(store.state.spaceFolderLocksByRepoId).toEqual({ a: { held: true } });
  snapshot("next");
  expect(store.state.spaceFolderLocksByRepoId).toEqual({});
  expect(store.state.spaceRepositorySummaries).toEqual(repositorySummaries);
  expect(store.state.spaceArenaSummaries).toEqual(arenaSummaries);
  store.onDelta({
    t: "delta",
    seq: 2,
    prevSeq: 1,
    ops: [
      {
        op: "repositories.changed",
        projectId: "a",
        repositories: [
          {
            id: "c",
            projectId: "a",
            rootPath: "private",
            defaultBaseBranch: "main",
            isPrimary: true,
          },
        ],
      },
      {
        op: "arena.upserted",
        arena: {
          id: "new",
          projectId: "a",
          status: "ready",
          title: "",
          prompt: "private",
          baseCommit: "",
          sourceSeq: 1,
          contextVersion: 1,
          sourceThreadId: "t",
          workerThreadIds: ["w"],
          engines: [],
          winnerThreadId: null,
          createdAt: 1,
          updatedAt: 1,
        },
      },
    ],
  });
  expect(store.state.spaceRepositorySummaries).toEqual([
    repositorySummaries[1],
    { id: "c", projectId: "a", kind: "git" },
  ]);
  expect(store.state.spaceArenaSummaries).toEqual([
    ...arenaSummaries,
    { id: "new", projectId: "a", status: "ready", candidateThreadIds: ["w"] },
  ]);
  locks("next", 1, "a");
  store.resetForHostSwitch();
  expect(store.state).toMatchObject({
    spaceRepositorySummaries: [],
    spaceArenaSummaries: [],
    spaceFolderLocksEpoch: null,
    spaceFolderLocksRevision: 0,
    spaceFolderLocksByRepoId: {},
  });
  store.dispose();
});

it.each([
  [10, 2],
  [1, 2],
  [10, 1],
])("時刻 %i・順序 %i のターンを購読切替前後で一致させる", (startedAt, ordinal) => {
  const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
  const thread = newConversation(
    { id: "w", projectId: "a", preferredEngine: "codex", title: "w", role: "coordinator" },
    1,
  );
  const old: Turn = {
    id: "old",
    threadId: "w",
    engineSessionId: null,
    triggerKind: "user",
    trustLevel: "trusted",
    status: "completed",
    ordinal: 1,
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    startedAt: 10,
    endedAt: 10,
    executionModel: "old",
  };
  const next = { ...old, id: "next", startedAt, ordinal, executionModel: "new" };
  const snapshot = (projectId: string, turns: Record<string, Turn>) =>
    store.onSnapshot({
      t: "snapshot",
      epoch: "e",
      seq: 1,
      state: {
        projectId,
        projects: {},
        repositories: {},
        threads: projectId === "a" ? { w: thread } : {},
        turns,
        ...(turns.next && startedAt === 10 && ordinal === 1
          ? { latestTurnTieBreaks: { w: "next" } }
          : {}),
        permissions: {},
        timeline: {},
        items: {},
        safeMode: { active: false },
      },
    });
  snapshot("a", { old });
  store.onDelta({
    t: "delta",
    prevSeq: 1,
    seq: 2,
    ops: [
      { op: "turn.upserted", turn: next },
      { op: "turn.upserted", turn: old },
    ],
  });
  expect(store.state.threadSummaries.w?.executionModel).toBe("new");
  snapshot("b", {});
  snapshot("a", { next, old });
  expect(store.state.threadSummaries.w?.executionModel).toBe("new");
  store.dispose();
});
