import type {
  ClientFrame,
  CoordinatorViolation,
  Project,
  ServerFrame,
  SharedContextDoc,
  SharedContextEntry,
  SharedContextProposal,
  TaskItem,
  Thread,
  WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  formatCoordinatorViolationHeading,
  partitionThreadCoordinatorViolations,
  shouldShowTurnFailureAlert,
} from "../src/components/ChatTimeline.js";
import {
  getContextEntriesByDoc,
  partitionContextProposals,
  searchProjectContext,
} from "../src/components/SharedContextPanel.js";
import { groupTasksByStatus } from "../src/components/TaskBoard.js";
import { createWorkspaceStore } from "../src/store.js";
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
  const worker = makeThread("t-worker", "Worker — Auth", "worker");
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

describe("Phase 3 Shared Task Board, Shared Context, Autonomous Guard & WS Commands", () => {
  it("hydrates tasks, sharedContext, inbox, and autonomous state from snapshot and applies Phase 3 deltas", () => {
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
    });

    const initialTask: TaskItem = {
      id: "task-1",
      projectId: "proj-1",
      title: "Implement MCP UDS Bridge",
      assignedThreadId: "t-worker",
      arenaGroupId: null,
      status: "in_progress",
      createdAt: 1000,
      updatedAt: 1500,
    };

    const initialGoal: SharedContextDoc = {
      projectId: "proj-1",
      docName: "goal",
      version: 1,
      sections: [
        {
          sectionId: "goal-primary",
          heading: "Control Plane Goal",
          body: "Local-first multi-agent orchestration.",
        },
      ],
      updatedAt: 1000,
    };

    const initialArch: SharedContextDoc = {
      projectId: "proj-1",
      docName: "architecture",
      version: 2,
      sections: [
        {
          sectionId: "uds-mcp",
          heading: "Role-Scoped MCP",
          body: "Connect via stdio <-> UDS 0600.",
        },
      ],
      updatedAt: 1100,
    };

    const initialProposal: SharedContextProposal = {
      id: "prop-1",
      projectId: "proj-1",
      workerThreadId: "t-worker",
      targetDoc: "decisions",
      title: "Use flat MCP schemas",
      body: "Ensure all 4 engines parse tool arguments reliably.",
      status: "pending",
      createdAt: 1200,
    };

    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-p3",
      seq: 1,
      state: makeSnapshot({
        tasks: { [initialTask.id]: initialTask },
        sharedContext: {
          docs: { goal: initialGoal, architecture: initialArch },
          entries: [],
          proposals: [initialProposal],
          overallVersion: 2,
        },
        inboxPendingCount: 2,
        autonomousPaused: false,
        autonomousTurnsSinceUser: 2,
      }),
    });

    expect(store.state.tasks["task-1"]?.status).toBe("in_progress");
    expect(store.state.sharedContext.overallVersion).toBe(2);
    expect(store.state.sharedContext.docs.architecture?.version).toBe(2);
    expect(store.state.sharedContext.proposals).toHaveLength(1);
    expect(store.state.inboxPendingCount).toBe(2);
    expect(store.state.autonomousPaused).toBe(false);
    expect(store.state.autonomousTurnsSinceUser).toBe(2);

    // Apply all Phase 3 ProjectionOps in a single delta
    const updatedTask: TaskItem = {
      ...initialTask,
      status: "review",
      updatedAt: 2000,
    };
    const cancelledTask: TaskItem = {
      id: "task-2",
      projectId: "proj-1",
      title: "Obsolete Prototype",
      assignedThreadId: null,
      arenaGroupId: null,
      status: "cancelled",
      createdAt: 900,
      updatedAt: 1800,
    };
    const updatedArch: SharedContextDoc = {
      ...initialArch,
      version: 3,
      sections: [
        {
          sectionId: "uds-mcp",
          heading: "Role-Scoped MCP (0600)",
          body: "Authenticate strictly via ANYPROJECTS_CAP_TOKEN.",
        },
      ],
      updatedAt: 2100,
    };
    const newEntry: SharedContextEntry = {
      id: "entry-1",
      projectId: "proj-1",
      docName: "decisions",
      authorRole: "coordinator",
      sourceThreadId: "t-coord",
      title: "Use flat MCP schemas",
      body: "Ensure all 4 engines parse tool arguments reliably.",
      versionAdded: 1,
      createdAt: 2200,
    };
    const acceptedProposal: SharedContextProposal = {
      ...initialProposal,
      status: "accepted",
    };
    const violation: CoordinatorViolation = {
      id: "viol-1",
      projectId: "proj-1",
      threadId: "t-coord",
      turnId: "turn-9",
      kind: "dirty_worktree",
      detail: "Auto-reverted unauthorized edit in coordinator-ro",
      revertedFiles: ["src/index.ts"],
      createdAt: 2300,
    };

    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        { op: "task.upserted", task: updatedTask },
        { op: "task.upserted", task: cancelledTask },
        { op: "context.docUpdated", doc: updatedArch, overallVersion: 3 },
        { op: "context.entryAppended", entry: newEntry, docVersion: 1, overallVersion: 4 },
        { op: "context.proposalUpserted", proposal: acceptedProposal },
        { op: "inbox.summaryUpdated", threadId: "t-coord", pendingCount: 3 },
        {
          op: "autonomous.changed",
          paused: true,
          consecutiveTurns: 6,
          maxAutonomousTurns: 6,
          reason: "Reached 6 consecutive autonomous turns.",
        },
        { op: "coordinator.violationRecorded", violation },
      ],
    });

    expect(store.state.tasks["task-1"]?.status).toBe("review");
    expect(store.state.tasks["task-2"]?.status).toBe("cancelled");
    expect(store.state.sharedContext.docs.architecture?.version).toBe(3);
    expect(store.state.sharedContext.docs.decisions?.version).toBe(1);
    expect(store.state.sharedContext.overallVersion).toBe(4);
    expect(store.state.sharedContext.entries).toHaveLength(1);
    expect(store.state.sharedContext.proposals[0]?.status).toBe("accepted");
    expect(store.state.inboxPendingCount).toBe(3);
    expect(store.state.inboxPendingByThread["t-coord"]).toBe(3);
    expect(store.state.autonomousPaused).toBe(true);
    expect(store.state.autonomousTurnsSinceUser).toBe(6);
    expect(store.state.autonomousPauseReason).toBe("Reached 6 consecutive autonomous turns.");
    expect(store.state.coordinatorViolations).toHaveLength(1);

    // Resuming clears paused state & pause reason
    store.onDelta({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [
        {
          op: "autonomous.changed",
          paused: false,
          consecutiveTurns: 0,
          maxAutonomousTurns: 6,
        },
        // Duplicate entry id updates in place without duplicating
        { op: "context.entryAppended", entry: newEntry, docVersion: 1, overallVersion: 4 },
      ],
    });

    expect(store.state.autonomousPaused).toBe(false);
    expect(store.state.autonomousTurnsSinceUser).toBe(0);
    expect(store.state.autonomousPauseReason).toBeNull();
    expect(store.state.sharedContext.entries).toHaveLength(1);

    // Verify TaskBoard grouping & cancelled filter helpers
    const tasksList = Object.values(store.state.tasks);
    const withoutCancelled = groupTasksByStatus(tasksList, false);
    expect(withoutCancelled.review).toHaveLength(1);
    expect(withoutCancelled.cancelled).toHaveLength(0);

    const withCancelled = groupTasksByStatus(tasksList, true);
    expect(withCancelled.cancelled).toHaveLength(1);

    // Verify SharedContext helper partitioning & doc filtering
    expect(getContextEntriesByDoc(store.state.sharedContext.entries, "decisions")).toHaveLength(1);
    expect(getContextEntriesByDoc(store.state.sharedContext.entries, "discoveries")).toHaveLength(
      0,
    );
    const partitioned = partitionContextProposals(store.state.sharedContext.proposals);
    expect(partitioned.pending).toHaveLength(0);
    expect(partitioned.resolved).toHaveLength(1);

    // Epoch reset cleans up violations & inbox map
    store.onSnapshot({
      t: "snapshot",
      epoch: "ep-p3-next",
      seq: 1,
      state: makeSnapshot(),
    });
    expect(store.state.coordinatorViolations).toHaveLength(0);
    expect(store.state.inboxPendingCount).toBe(0);
    expect(store.state.autonomousPaused).toBe(false);

    // Dismissing removes only the targeted violation and ignores unknown IDs
    const secondViolation: CoordinatorViolation = {
      ...violation,
      id: "viol-2",
      turnId: "turn-missing",
      kind: "disallowed_tool",
      detail: 'Mechanically denied Coordinator tool "run_command" (kind=execute): ls',
    };
    store.onDelta({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        { op: "coordinator.violationRecorded", violation },
        { op: "coordinator.violationRecorded", violation: secondViolation },
      ],
    });
    expect(store.state.coordinatorViolations).toHaveLength(2);
    store.dismissCoordinatorViolation("missing-id");
    expect(store.state.coordinatorViolations).toHaveLength(2);

    const partitionedViolations = partitionThreadCoordinatorViolations(
      [
        ...store.state.coordinatorViolations,
        { ...violation, id: "viol-other-thread", threadId: "t-other" },
      ],
      "t-coord",
      new Map([["turn-9", "item-1"]]),
    );
    expect(partitionedViolations.byTurnId.get("turn-9")?.map((entry) => entry.id)).toEqual([
      "viol-1",
    ]);
    expect(partitionedViolations.orphan.map((entry) => entry.id)).toEqual(["viol-2"]);
    expect(formatCoordinatorViolationHeading({ kind: "disallowed_tool" })).toContain(
      "Tool blocked",
    );
    expect(
      formatCoordinatorViolationHeading({ kind: "dirty_worktree", revertedFiles: ["src/a.ts"] }),
    ).toContain("reverted");
    expect(formatCoordinatorViolationHeading({ kind: "dirty_worktree", revertedFiles: [] })).toBe(
      "Coordinator read-only worktree modified",
    );
    expect(formatCoordinatorViolationHeading({ kind: "wall_clock_exceeded" })).toContain("budget");

    store.dismissCoordinatorViolation("viol-1");
    expect(store.state.coordinatorViolations.map((entry) => entry.id)).toEqual(["viol-2"]);
  });

  it("sends all Phase 3 commands with optimistic expectedVersion and preserves zero-flicker streaming", () => {
    const sockets: MockWebSocket[] = [];
    const requestBody = vi.fn();
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody,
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

    ws.simulateMessage({
      t: "snapshot",
      epoch: "ep-1",
      seq: 1,
      state: makeSnapshot({
        autonomousPaused: true,
        autonomousTurnsSinceUser: 6,
      }),
    });

    client.updateGoalDocument({
      projectId: "proj-1",
      expectedVersion: 1,
      sections: [
        { sectionId: "goal-primary", heading: "Phase 3 Goal", body: "Ship MCP & Task Board." },
      ],
    });

    client.replaceContextSection({
      projectId: "proj-1",
      docName: "architecture",
      sectionId: "sync-spine",
      heading: "Sync Spine",
      body: "UTF-16 stream + SQLite single writer.",
      expectedVersion: 2,
    });

    const appendRes = client.appendContextEntry({
      projectId: "proj-1",
      docName: "discoveries",
      title: "Grok requires --no-leader",
      body: "Must precede stdio flag.",
      sourceThreadId: "t-worker",
    });
    expect(appendRes.sent).toBe(true);
    expect(appendRes.entryId.length).toBeGreaterThan(0);

    client.reviewContextProposal({
      projectId: "proj-1",
      proposalId: "prop-1",
      decision: "reject",
    });

    client.updateTaskStatus({
      projectId: "proj-1",
      taskId: "task-1",
      status: "merged",
    });

    client.resumeAutonomousLoop({
      projectId: "proj-1",
      threadId: "t-coord",
    });

    const commandTypes = ws.sent.map((frame) =>
      frame.t === "command" ? frame.payload.type : frame.t,
    );
    expect(commandTypes).toEqual([
      "subscribe",
      "UpdateGoalDocument",
      "ReplaceContextSection",
      "AppendContextEntry",
      "ReviewContextProposal",
      "UpdateTaskStatus",
      "ResumeAutonomousLoop",
    ]);

    const replaceFrame = ws.sent[2];
    expect(replaceFrame?.t).toBe("command");
    if (replaceFrame?.t === "command" && replaceFrame.payload.type === "ReplaceContextSection") {
      expect(replaceFrame.payload.expectedVersion).toBe(2);
      expect(replaceFrame.payload.sectionId).toBe("sync-spine");
    }

    // Simulate optimistic version conflict error from server
    if (replaceFrame?.t === "command") {
      ws.simulateMessage({
        t: "command.error",
        commandId: replaceFrame.commandId,
        code: "VERSION_CONFLICT",
        message: "Expected version 2, current version is 3.",
      });
      expect(store.state.lastError?.code).toBe("VERSION_CONFLICT");
      expect(store.state.pendingCommands[replaceFrame.commandId]).toBeUndefined();
    }

    // Zero-flicker stream invariant holds alongside Phase 3 ops
    ws.simulateMessage({
      t: "delta",
      prevSeq: 1,
      seq: 2,
      ops: [
        {
          op: "message.started",
          item: {
            kind: "message",
            id: "msg-stream-1",
            threadId: "t-coord",
            turnId: "turn-1",
            role: "assistant",
            status: "streaming",
            text: "",
          },
        },
        {
          op: "inbox.summaryUpdated",
          threadId: "t-coord",
          pendingCount: 1,
        },
      ],
    });
    ws.simulateMessage({ t: "stream", mid: "msg-stream-1", off: 0, text: "Hello " });
    ws.simulateMessage({ t: "stream", mid: "msg-stream-1", off: 6, text: "Phase 3" });
    ws.simulateMessage({
      t: "delta",
      prevSeq: 2,
      seq: 3,
      ops: [{ op: "message.completed", id: "msg-stream-1", len: "Hello Phase 3".length }],
    });

    const msg = store.state.items["msg-stream-1"];
    expect(msg?.kind).toBe("message");
    if (msg?.kind === "message") {
      expect(msg.text).toBe("Hello Phase 3");
      expect(msg.status).toBe("complete");
    }
    expect(requestBody).not.toHaveBeenCalled();

    client.dispose();
  });
});

it("keeps the match in the snippet after Unicode expansion", () => {
  const context = {
    docs: {
      goal: {
        projectId: "p",
        docName: "goal",
        version: 1,
        sections: [
          { sectionId: "one", heading: "One", body: `${"ﬁ".repeat(200)}同期` },
          { sectionId: "two", heading: "Two", body: `${"İ".repeat(200)}同期` },
        ],
      },
    },
    entries: [],
    proposals: [],
    overallVersion: 1,
  } as const;
  expect(searchProjectContext(context, "同期")).toMatchObject([
    { id: "one", snippet: expect.stringContaining("同期") },
    { id: "two", snippet: expect.stringContaining("同期") },
  ]);
});

it("finds published notes and sections across scripts without exposing pending proposals", () => {
  const context = {
    docs: {
      architecture: {
        projectId: "p",
        docName: "architecture",
        version: 2,
        sections: [{ sectionId: "s", heading: "ＡＰＩの設計", body: "モバイルで\nカードを表示" }],
      },
    },
    entries: [
      {
        projectId: "p",
        docName: "decisions",
        id: "n",
        authorRole: "user",
        sourceThreadId: null,
        title: "表示",
        body: "確認用のAPIを追加する",
        versionAdded: 3,
        createdAt: 3,
      },
    ],
    proposals: [
      {
        projectId: "p",
        workerThreadId: "b",
        targetDoc: "decisions",
        id: "proposal",
        status: "pending",
        title: "API",
        body: "未承認",
        createdAt: 4,
      },
    ],
    overallVersion: 3,
  } as const;
  expect(searchProjectContext(context, "  Api ").map((m) => m.id)).toEqual(["s", "n"]);
  expect(searchProjectContext(context, "ｶｰﾄﾞ")).toMatchObject([
    { doc: "architecture", id: "s", snippet: "モバイルで カードを表示" },
  ]);
  expect(searchProjectContext(context, "未承認")).toEqual([]);
  expect(searchProjectContext(context, "  ")).toEqual([]);
});

it("shows the turn failure alert for failed turns on chat, coordinator, and worker threads", () => {
  expect(
    shouldShowTurnFailureAlert({ id: "th-1" }, { threadId: "th-1", status: "failed" }, false),
  ).toBe(true);
  expect(shouldShowTurnFailureAlert({ id: "th-1" }, { threadId: "th-1", status: "failed" })).toBe(
    true,
  );
  expect(
    shouldShowTurnFailureAlert({ id: "th-1" }, { threadId: "th-1", status: "failed" }, true),
  ).toBe(false);
  expect(
    shouldShowTurnFailureAlert({ id: "th-1" }, { threadId: "th-other", status: "failed" }),
  ).toBe(false);
  expect(
    shouldShowTurnFailureAlert({ id: "th-1" }, { threadId: "th-1", status: "completed" }),
  ).toBe(false);
  expect(
    shouldShowTurnFailureAlert({ id: "th-1" }, { threadId: "th-1", status: "streaming" }),
  ).toBe(false);
  expect(shouldShowTurnFailureAlert(undefined, { threadId: "th-1", status: "failed" })).toBe(false);
  expect(shouldShowTurnFailureAlert({ id: "th-1" }, undefined)).toBe(false);
});
