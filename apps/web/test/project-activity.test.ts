import { fileURLToPath } from "node:url";
import type {
  ArenaGroup,
  Decision,
  FailoverSuggestion,
  Permission,
  PrivilegedCommandSummary,
  SharedContextProposal,
  SharedContextState,
  TaskItem,
  Thread,
  WorkRequestView,
} from "@anyprojects/contracts";
import { renderToString } from "solid-js/web";
import { createServer } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it, vi } from "vitest";
import {
  chatComparisons,
  contextForProject,
  groupComparisonTasks,
  nextProjectAction,
  projectActivity,
} from "../src/project-activity.js";

function worker(id: string, status: Thread["status"], overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    projectId: "a",
    role: "worker",
    origin: "spawned",
    status,
    preferredEngine: "codex",
    preferredModel: null,
    preferredEffort: null,
    revision: 1,
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function task(id: string, status: TaskItem["status"], assignedThreadId: string | null): TaskItem {
  return {
    id,
    status,
    assignedThreadId,
    title: id,
    projectId: "a",
    arenaGroupId: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

const permission: Permission = {
  id: "gate",
  threadId: "blocked",
  turnId: "turn",
  engineGeneration: 1,
  acpRequestId: "request",
  toolName: "spawn_worker",
  toolKind: "mcp",
  inputSummary: "Review change",
  trustLevel: "untrusted",
  status: "pending",
  createdAt: 1,
  resolvedAt: null,
};
const failover: FailoverSuggestion = {
  id: "switch",
  projectId: "a",
  threadId: "paused",
  failedEngine: "claude",
  suggestedEngine: "codex",
  reason: "quota",
  status: "pending",
  createdAt: 1,
  resolvedAt: null,
};
const proposal: SharedContextProposal = {
  id: "update",
  projectId: "a",
  workerThreadId: "review",
  targetDoc: "decisions",
  title: "Decision",
  body: "Use this approach",
  status: "pending",
  createdAt: 1,
};
const arena: ArenaGroup = {
  id: "compare",
  projectId: "a",
  title: "Compare",
  prompt: "Implement",
  baseCommit: "abc",
  contextVersion: 0,
  sourceThreadId: "main",
  sourceSeq: 1,
  engines: ["claude", "codex"],
  workerThreadIds: ["one", "two"],
  status: "ready",
  winnerThreadId: null,
  createdAt: 1,
  updatedAt: 1,
};

const empty = {
  projectId: "a",
  threads: [],
  tasks: [],
  arenas: [],
  proposals: [],
  failovers: [],
  permissions: [],
};

describe("Project progress and inbox", () => {
  it.each(["blocked", "needs_input"] as const)(
    "停止通知単位で質問と待機行を重複計上しない %s",
    (status) => {
      const question: Decision = {
        id: "q",
        projectId: "a",
        threadId: "w",
        kind: "question",
        reason: "needs_input",
        status: "pending",
        trustLevel: "trusted",
        sourceRefId: "w",
        question: "Choose",
        options: [],
        recommendedOptionId: null,
        evidence: null,
        blockingScope: {
          blockedThreadIds: ["w"],
          blockedNodeIds: [],
          continuingCount: 0,
          impactSummary: "",
        },
        defaultOnIdle: "hold_blocked_continue_others",
        chosenOptionId: null,
        responseNote: null,
        createdAt: 1,
        resolvedAt: null,
      };
      const activity = (decisions: Decision[]) =>
        projectActivity({ ...empty, threads: [worker("w", status)], decisions });
      for (const work of [
        activity([]),
        activity([{ ...question, status: "resolved", chosenOptionId: "dismiss" }]),
      ]) {
        expect(work.waiting).toHaveLength(1);
        expect(work.attention).toBe(1);
      }
      expect(activity([question])).toMatchObject({
        waiting: [],
        attention: 1,
        blockingAttention: 1,
      });
    },
  );
  it("特権要求を最優先で示し通常の一括操作リストから除外する", () => {
    const request: PrivilegedCommandSummary = {
      threadId: "blocked",
      projectId: "a",
      operationId: "root",
      hostId: "server",
      requestDigest: "a".repeat(64),
      createdAt: 1,
      updatedAt: 1,
      approvalExpiresAt: 2,
      status: "awaiting_approval",
      argv: ["/usr/bin/true"],
      cwd: "/tmp",
      reason: "test",
      mutableInputs: [],
      outcome: "not_started",
      commandMayHaveRun: false,
    };
    const activity = projectActivity({
      ...empty,
      threads: [worker("blocked", "blocked")],
      permissions: [permission],
      privilegedCommands: [request],
    });
    expect(activity).toMatchObject({ attention: 2, blockingAttention: 2, advisoryAttention: 0 });
    expect(activity.permissions.map((p) => p.id)).toEqual(["gate"]);
    expect(nextProjectAction(activity, "blocked")).toMatchObject({
      kind: "privileged",
      id: "root",
    });

    const main = worker("main", "running", { role: "coordinator", origin: "primary" });
    const simultaneous = projectActivity({
      ...empty,
      threads: [main, worker("blocked", "blocked")],
      privilegedCommands: [{ ...request, threadId: main.id, operationId: "own" }, request],
    });
    expect(nextProjectAction(simultaneous, main.id)).toMatchObject({
      kind: "privileged",
      id: request.operationId,
    });
    expect(nextProjectAction(simultaneous, request.threadId)).toMatchObject({
      kind: "privileged",
      id: request.operationId,
    });
    expect(nextProjectAction(simultaneous)).toMatchObject({ kind: "privileged", id: "own" });
  });
  it("counts assignments once, excludes cancelled work, and includes independent side tasks", () => {
    const activity = projectActivity({
      ...empty,
      threads: [
        worker("main", "running", { role: "coordinator", origin: "primary" }),
        worker("assigned", "running"),
        worker("side", "running", { origin: "btw" }),
        worker("done", "completed"),
        worker("cancelled", "completed"),
        worker("later", "reminded"),
        worker("old", "archived"),
        worker("empty", "idle"),
        worker("one", "completed", { origin: "arena", arenaGroupId: "compare" }),
        worker("two", "completed", { origin: "arena" }),
      ],
      tasks: [
        task("active", "in_progress", "assigned"),
        task("queue", "queued", null),
        task("finished", "merged", null),
        task("ignore", "cancelled", "cancelled"),
      ],
    });
    expect(activity.independent.map((t) => t.id)).toEqual(["side", "done"]);
    expect(activity.tasks).toHaveLength(3);
    expect(activity.manualWorkerCount).toBe(3); // includes the idle thread, unlike progress
    expect(activity).toMatchObject({ inProgress: 2, queued: 1, done: 2, attention: 0 });
  });

  it("limits chat to two comparisons including any featured action, keeping the full queue", () => {
    const another = { ...arena, id: "second" };
    const running = { ...arena, id: "waiting", status: "running" as const };
    const busy = projectActivity({ ...empty, arenas: [running, arena, another] });
    expect(chatComparisons(busy, nextProjectAction(busy))).toEqual({
      visible: [another],
      total: 3,
      hasMore: true,
    });
    expect(chatComparisons(busy, null).visible).toEqual([arena, another]);
    expect(busy.comparing).toEqual([running]);
    expect(busy.ready).toEqual([arena, another]);
    const gated = projectActivity({
      ...empty,
      threads: [worker("blocked", "blocked")],
      permissions: [permission],
      arenas: [running, arena],
    });
    expect(chatComparisons(gated, nextProjectAction(gated))).toEqual({
      visible: [arena, running],
      total: 2,
      hasMore: false,
    });
  });

  it("counts a concrete request once, even when its worker is blocked", () => {
    const activity = projectActivity({
      ...empty,
      threads: [
        worker("blocked", "blocked"),
        worker("paused", "failed"),
        worker("question", "needs_input"),
        worker("review", "completed"),
      ],
      tasks: [
        task("standalone", "review", "review"),
        { ...task("variants", "review", null), arenaGroupId: arena.id },
      ],
      permissions: [permission, { ...permission, id: "resolved", status: "approved" }],
      failovers: [failover, { ...failover, id: "old", status: "dismissed" }],
      arenas: [arena],
      proposals: [proposal, { ...proposal, id: "closed", status: "accepted" }],
    });
    expect(activity.waiting.map((t) => t.id)).toEqual(["question"]);
    expect(activity.review.map((t) => t.id)).toEqual(["standalone"]);
    expect(activity.attention).toBe(6);
    expect(activity.external).toBe(1);
    expect(activity.permissions).toEqual([permission]);
  });

  it("isolates other projects, including unresolved permission owners", () => {
    const activity = projectActivity({
      projectId: "b",
      threads: [worker("blocked", "blocked")],
      tasks: [task("a", "review", "blocked")],
      arenas: [arena],
      proposals: [proposal],
      failovers: [failover],
      permissions: [permission, { ...permission, threadId: "unloaded" }],
    });
    expect(activity.byId.size).toBe(0);
    expect(activity.tasks).toEqual([]);
    expect(activity.attention).toBe(0);
  });

  it("does not show a previous project's goal, notes or proposals during a switch", () => {
    const context: SharedContextState = {
      docs: { goal: { projectId: "a", docName: "goal", version: 2, sections: [] } },
      entries: [
        {
          id: "note",
          projectId: "a",
          docName: "decisions",
          authorRole: "user",
          sourceThreadId: null,
          title: "A",
          body: "A",
          versionAdded: 1,
          createdAt: 1,
        },
      ],
      proposals: [proposal],
      overallVersion: 3,
    };
    expect(contextForProject(context, "a")).toEqual(context);
    expect(contextForProject(context, "b")).toEqual({
      docs: {},
      entries: [],
      proposals: [],
      overallVersion: 0,
    });
  });
});

describe("One next action per project", () => {
  it("チャットにはその会話の承認だけを出し、Worker の件数に含めない", () => {
    const chat = worker("chat", "running", { role: "chat" });
    const other = worker("blocked", "blocked");
    const activity = projectActivity({
      ...empty,
      threads: [chat, other],
      permissions: [permission],
      arenas: [arena],
    });
    expect(activity.manualWorkerCount).toBe(1);
    expect(nextProjectAction(activity, chat.id)).toBeNull();
    const own = projectActivity({
      ...empty,
      threads: [chat, other],
      permissions: [{ ...permission, threadId: chat.id }],
    });
    expect(nextProjectAction(own, chat.id)).toMatchObject({
      kind: "permission",
      id: permission.id,
    });
  });

  it("skips the open chat before choosing the next action and only offers each comparison once", () => {
    const main = worker("main", "needs_input", { role: "coordinator" });
    const other = worker("other", "needs_input");
    const activity = projectActivity({ ...empty, threads: [main, other], arenas: [arena] });
    expect(nextProjectAction(activity, main.id)).toMatchObject({ kind: "input", id: other.id });
    expect(nextProjectAction(activity, other.id)).toBeNull();
    const ready = projectActivity({ ...empty, threads: [main], arenas: [arena] });
    const action = nextProjectAction(ready, main.id);
    expect(action).toMatchObject({ kind: "comparison", id: arena.id });
    expect(chatComparisons(ready, action).visible).toEqual([]);
    expect(chatComparisons(ready, null).visible).toEqual([arena]);
  });

  it("surfaces only the most actionable outstanding decision", () => {
    const inbox = {
      ...empty,
      threads: [
        worker("blocked", "blocked"),
        worker("paused", "failed"),
        worker("question", "needs_input"),
        worker("review", "completed"),
      ],
      tasks: [task("job", "review", "review")],
      permissions: [permission],
      failovers: [failover],
      proposals: [proposal],
      arenas: [arena],
    };
    const progress = projectActivity(inbox);
    expect(nextProjectAction(progress, "paused")).toMatchObject({ kind: "limit", id: failover.id });
    expect(nextProjectAction(progress, "blocked")).toMatchObject({
      kind: "permission",
      id: permission.id,
    });
    expect(nextProjectAction(progress, "review")).toBeNull();
    expect(nextProjectAction(progress)).toMatchObject({
      kind: "permission",
      label: "1 request needs approval · 1 external",
    });
    progress.permissions = [];
    expect(nextProjectAction(progress)?.kind).toBe("limit");
    progress.failovers = [];
    expect(nextProjectAction(progress)).toMatchObject({ kind: "input", id: "question" });
    progress.waiting = [];
    expect(nextProjectAction(progress)).toMatchObject({
      kind: "comparison",
      id: arena.id,
      action: "Compare 2 versions",
    });
    progress.ready = [];
    expect(nextProjectAction(progress)).toMatchObject({ kind: "review", id: "review" });
    progress.review = [];
    expect(nextProjectAction(progress)?.kind).toBe("context");
    expect(nextProjectAction(projectActivity(empty))).toBeNull();
  });

  it.each([2, 3, 4])(
    "counts %i parallel assignments as one decision, then exposes the adopted PR",
    (size) => {
      const workerThreadIds = ["one", "two", "three", "four"].slice(0, size);
      const group = { ...arena, workerThreadIds };
      const assignments = workerThreadIds.map((id) => ({
        ...task(id, "review", id),
        arenaGroupId: group.id,
      }));
      const input = {
        ...empty,
        tasks: assignments,
        threads: workerThreadIds.map((id) =>
          worker(id, "completed", { origin: "arena", arenaGroupId: group.id }),
        ),
      };
      const running = projectActivity({ ...input, arenas: [{ ...group, status: "running" }] });
      expect(running).toMatchObject({ attention: 0, inProgress: 1, tasks: [], independent: [] });
      const ready = projectActivity({ ...input, arenas: [group] });
      expect(ready).toMatchObject({
        attention: 1,
        blockingAttention: 1,
        advisoryAttention: 0,
        inProgress: 0,
        review: [],
      });
      expect(nextProjectAction(ready)?.action).toBe(`Compare ${size} versions`);
      const adopted = projectActivity({
        ...input,
        tasks: assignments.map((job) => (job.id === "one" ? job : { ...job, status: "cancelled" })),
        arenas: [{ ...group, status: "adopted", winnerThreadId: "one" }],
      });
      expect(adopted).toMatchObject({
        attention: 1,
        inProgress: 0,
        ready: [],
        review: [assignments[0]],
      });
      expect(nextProjectAction(adopted)).toMatchObject({ kind: "review", id: "one" });
    },
  );
});

it("uses the same task count before and after the individual comparison tasks arrive", () => {
  const single = task("normal", "in_progress", "w");
  const candidates = arena.workerThreadIds.map((id) => ({
    ...task(id, "review", id),
    arenaGroupId: arena.id,
  }));
  const initial = groupComparisonTasks([single], [arena]);
  const full = groupComparisonTasks([...candidates, single], [arena]);
  expect(initial.count).toBe(2);
  expect(full.count).toBe(initial.count);
  expect(full.normal).toEqual([single]);
  expect(full.groups.get(arena.id)).toEqual(candidates);
  expect(
    groupComparisonTasks([single, candidates[0] ?? single], [{ ...arena, status: "adopted" }])
      .groups.size,
  ).toBe(0);
});

it("excludes archived assignments and counts read-only reviews as done", () => {
  const activity = projectActivity({
    ...empty,
    threads: [worker("past", "archived"), worker("research", "completed", { readOnly: true })],
    tasks: [
      task("old", "review", "past"),
      task("old-active", "in_progress", "past"),
      task("old-queued", "queued", "past"),
      task("report", "review", "research"),
    ],
  });
  expect(activity).toMatchObject({ review: [], attention: 0, inProgress: 0, queued: 0, done: 1 });
  expect(nextProjectAction(activity)).toBeNull();
});

it("renders only active progress and keeps completed edits accessible in NextAction and Tasks", async () => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../", import.meta.url)),
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [
      {
        name: "stub-icons",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith("/Icon.js")) return "\0icon";
        },
        load(id) {
          if (id === "\0icon") return "export function Icon(){return null}";
        },
      },
      solidPlugin({ ssr: true }),
    ],
  });
  try {
    const { WorkspaceHeader } = await server.ssrLoadModule("/src/components/WorkspaceHeader.tsx");
    for (const blockingAttention of [0, 1]) {
      const header = renderToString(() =>
        WorkspaceHeader({
          panels: { left: () => true, right: () => false },
          projectName: "Project",
          attention: 1,
          blockingAttention,
          space: { open: () => false, canReturn: () => false },
        }),
      );
      expect(header).toContain(`data-tone="${blockingAttention ? "privileged" : "neutral"}"`);
    }
    const { SilentTurnGroup, BackgroundTrigger } = await server.ssrLoadModule(
      "/src/components/ChatTimeline.tsx",
    );
    const trace = renderToString(() =>
      BackgroundTrigger({
        trigger: "inbox",
        item: { id: "m", text: "[Inbox Batch: 1 notification(s)]" },
      }),
    );
    expect(trace).toContain('data-background-trigger="inbox"');
    expect(trace).toContain("[Inbox Batch");
    const silent = renderToString(() =>
      SilentTurnGroup({
        group: new Map([
          ["a", ["input", "tool"]],
          ["b", ["output"]],
        ]),
        renderItem: (id: string) => id,
      }),
    );
    expect(silent.match(/data-silent-turn-group="true"/g)).toHaveLength(1);
    expect(silent).toContain("Checked 2 background event(s) · all clear");
    expect(silent).toContain('data-flag-silent-turn="b"');
    expect(silent).toContain("Should have notified me");
    expect(silent).not.toMatch(/<details[^>]* open/);
    expect(
      renderToString(() =>
        SilentTurnGroup({
          group: new Map([["a", []]]),
          turns: { a: { dispositionHeadline: "Checked once" } },
        }),
      ),
    ).toContain("Checked once");
    expect(trace).not.toMatch(/ap-bubble|<details[^>]* open/);
    const { WorkSummary, NextAction } = await server.ssrLoadModule(
      "/src/components/ProjectActivity.tsx",
    );
    const { TaskBoard } = await server.ssrLoadModule("/src/components/TaskBoard.tsx");
    const threads = [
      worker("edit", "completed", { repoId: "repo" }),
      worker("readonly", "completed", { readOnly: true }),
      worker("old", "archived"),
      worker("side", "completed"),
      worker("stale", "completed"),
    ];
    const tasks = [
      task("pending-edit", "review", "edit"),
      task("research", "review", "readonly"),
      task("archived-task", "queued", "old"),
      task("finished", "merged", null),
      task("cancel", "cancelled", null),
      task("stale-task", "in_progress", "stale"),
      task("unassigned-review", "review", null),
    ];
    const finished = projectActivity({ ...empty, threads, tasks });
    const render = (activity: typeof finished) =>
      renderToString(() => WorkSummary({ activity, next: nextProjectAction(activity) }));
    const active = projectActivity({
      ...empty,
      threads: [...threads, worker("live", "running"), worker("waiting", "queued")],
      tasks: [...tasks, task("current", "in_progress", "live")],
    });
    const html = render(active);
    expect(html).toContain("1 in progress · 1 queued");
    expect(html).toContain("current");
    expect(html).toContain("waiting");
    expect(html.match(/ap-work-row/g)).toHaveLength(2);
    expect(html).not.toMatch(
      /in review| done|archived-task|pending-edit|research|finished|stale-task/,
    );
    expect(render(finished)).not.toContain("Project progress");
    const closed: WorkRequestView = {
      id: "closed",
      projectId: "a",
      title: "Closed request",
      originTurnId: null,
      originMessageId: null,
      threadIds: ["live", "waiting"],
      planIds: [],
      arenaIds: [arena.id],
      waits: [],
      next: null,
      closure: { closedAt: 2, closedBy: "user" },
      revision: 1,
      createdAt: 1,
      updatedAt: 2,
      derivedStatus: "closed",
      statusReason: "closed",
      subStatus: "closed",
      canClose: false,
      closeBlockers: [],
      closedSinceLastUserPrompt: false,
    };
    const resumed = (request: WorkRequestView) =>
      projectActivity({
        ...empty,
        requests: [request],
        threads: [worker("live", "running"), worker("waiting", "queued")],
        tasks: [task("current", "in_progress", "live")],
        arenas: [arena],
      });
    const afterClose = resumed(closed);
    expect(render(afterClose)).toContain("1 in progress · 1 queued");
    expect(chatComparisons(afterClose, null).visible).toEqual([arena]);
    const reopened = resumed({
      ...closed,
      closure: null,
      derivedStatus: "running",
      subStatus: "worker",
      statusReason: "worker",
    });
    expect(render(reopened)).not.toContain("Project progress");
    expect(chatComparisons(reopened, null).visible).toEqual([]);

    for (const status of ["awaiting_permission", "needs_input", "blocked", "failed"] as const) {
      const attention = render(
        projectActivity({
          ...empty,
          threads: [worker("assigned", status), worker("independent", "blocked")],
          tasks: [task("action-required", "in_progress", "assigned")],
        }),
      );
      expect(attention).toContain("2 needs attention");
      expect(attention).toContain("action-required");
      expect(attention).toContain("independent");
      expect(attention).not.toMatch(/in progress|queued/i);
    }

    const comparison = render(
      projectActivity({ ...empty, arenas: [{ ...arena, status: "running" }] }),
    );
    expect(comparison).not.toContain("<details");
    expect(comparison).toContain('class="ap-compare"');
    expect(comparison).toContain("0 of 2 ready");

    expect(renderToString(() => NextAction({ next: nextProjectAction(finished) }))).toContain(
      "Ready for review · pending-edit",
    );
    const board = renderToString(() =>
      TaskBoard({
        tasks,
        comparisons: [],
        threads: Object.fromEntries(threads.map((t) => [t.id, t])),
        repositories: [{ id: "repo", name: "Repo", rootPath: "/repo" }],
        conflictsByThread: {},
        prsByThread: {},
        onOpenThreadDiff: vi.fn(),
      }),
    );
    expect(board).toContain("View diff for pending-edit");
  } finally {
    await server.close();
  }
});

it("操作待ちの Worker は重複集計せず、別プロジェクトの画面は除く", () => {
  const t = worker("t", "needs_input");
  const summary = { ...t, conflictCount: 0, pendingPermissionCount: 0, pendingInteractiveCount: 2 };
  expect(
    projectActivity({
      ...empty,
      threads: [t],
      threadSummaries: { t: summary, b: { ...summary, id: "b", projectId: "b" } },
    }),
  ).toMatchObject({ attention: 2, pendingInteractiveCount: 2, waiting: [] });
});

it("Global Home はプロジェクトを横断して表示中のスレッドのみ集計する", () => {
  const t = {
    ...worker("t", "idle"),
    pendingInteractiveCount: 1,
    pendingPermissionCount: 0,
    conflictCount: 0,
  };
  const activity = projectActivity({
    ...empty,
    projectId: "@global",
    threadSummaries: {
      t,
      b: { ...t, id: "b", projectId: "b", pendingInteractiveCount: 2 },
      archived: { ...t, id: "archived", status: "archived" },
    },
  });
  expect(activity.attention).toBe(3);
});

it.each(["failed", "blocked", "idle"] as const)(
  "操作画面があっても %s の Worker の再開行を残す",
  (status) => {
    const t = worker("paused", status);
    const summary = {
      ...t,
      conflictCount: 0,
      pendingPermissionCount: 0,
      pendingInteractiveCount: 1,
      interruptedByRestart: status === "idle",
    };
    const activity = projectActivity({
      ...empty,
      threads: [t],
      threadSummaries: { paused: summary },
    });
    expect(activity.waiting).toEqual([t]);
    expect(activity.attention).toBe(2);
  },
);
