import type { ProjectThreadSummary, TaskItem, Thread, Turn } from "@anyprojects/contracts";
import { expect, it, vi } from "vitest";
import { formatConsumptionSummary } from "./components/EngineUsagePopover.js";
import { projectActivity, workerAttentionLabel } from "./project-activity.js";
import { runningLabel } from "./running-turn.js";
import { createWorkspaceStore } from "./store.js";

it.each([
  ["failed", "Failed — open worker"],
  ["blocked", "Blocked — open worker"],
  ["needs_input", "Needs input"],
  ["awaiting_permission", "Waiting for approval"],
] as const)("shows %s on the task board and counts the worker once", (status, label) => {
  const thread = { id: "w", role: "worker", projectId: "p", status } as Thread;
  const task = { assignedThreadId: "w", projectId: "p", status: "in_progress" } as TaskItem;
  expect(workerAttentionLabel(thread)).toBe(label);
  expect(
    projectActivity({
      projectId: "p",
      threads: [thread],
      tasks: [task],
      permissions: [],
      arenas: [],
      proposals: [],
      failovers: [],
    }),
  ).toMatchObject({ attention: 1, inProgress: 0 });
});
it("formats elapsed turn time with a tool, clock skew and unloaded history", () => {
  const turn = { status: "streaming", startedAt: 1000 } as Turn;
  expect(runningLabel(turn, 81000, "pnpm check")).toBe("Running: pnpm check · 1m 20s");
  expect(runningLabel(turn, 900)).toBe("Working · 0s");
  expect(runningLabel(undefined, 900)).toBe("Working…");
  expect(runningLabel({ ...turn, status: "completed" }, 900)).toBe("Working…");
});
it("distinguishes missing CLI totals from zero tokens and no turns", () => {
  const usage = {
    turnsLast5h: 0,
    turnsLast24h: 29,
    turnsLast7d: 29,
    totalTokensLast24h: null,
    totalTokensLast7d: null,
    byModel: [],
  };
  expect(formatConsumptionSummary(usage)).toBe(
    "Via AnyProjects: 29 turns (24h) · tokens unreported",
  );
  expect(formatConsumptionSummary({ ...usage, turnsLast24h: 0 })).toContain(
    "29 turns (7d) · tokens unreported",
  );
  expect(formatConsumptionSummary({ ...usage, totalTokensLast7d: 0 })).not.toContain("unreported");
  expect(formatConsumptionSummary({ ...usage, turnsLast24h: 0, turnsLast7d: 0 })).toBe(
    "No turns via AnyProjects in 7d",
  );
});

it("shares one clock while tracking turns and stops when tracking ends", () => {
  vi.useFakeTimers();
  const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
  try {
    store.setTrackRunningTurns(true);
    store.setTrackRunningTurns(true);
    const start = store.circuitNowMs();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1100);
    expect(store.circuitNowMs()).toBeGreaterThan(start);
    store.setTrackRunningTurns(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    store.dispose();
    vi.useRealTimers();
  }
});

it("keeps restart-interrupted assignments out of active progress", () => {
  const thread = { id: "w", role: "worker", projectId: "p", status: "idle" } as Thread;
  const activity = projectActivity({
    projectId: "p",
    threads: [thread],
    threadSummaries: { w: { interruptedByRestart: true } as ProjectThreadSummary },
    tasks: [{ assignedThreadId: "w", projectId: "p", status: "in_progress" } as TaskItem],
    permissions: [],
    arenas: [],
    proposals: [],
    failovers: [],
  });
  expect(activity).toMatchObject({ attention: 1, inProgress: 0 });
  expect(workerAttentionLabel(activity.byId.get("w"), activity.threadSummaries)).toBe(
    "Interrupted — resume",
  );
});
