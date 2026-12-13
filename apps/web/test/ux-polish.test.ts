import {
  type Project,
  previewProjectRoutingSlots,
  type Thread,
  type WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import {
  applySlashCommandToDraft,
  buildEngineModelDraftKey,
  stripLeadingSlashCommand,
} from "../src/components/ChatTimeline.js";
import { buildPullRequestDraftKey, shouldClearPrDraftOnAck } from "../src/components/DiffViewer.js";
import {
  getNewThreadDraftFromMap,
  inferProjectNameFromPath,
  resetNewThreadDraftInMap,
  shouldResetNewProjectForm,
} from "../src/components/LeftSidebar.js";
import {
  resolveGoalDraftForProject,
  shouldClearGoalDraftOnAck,
} from "../src/components/SharedContextPanel.js";
import { SLASH_COMMAND_HINTS } from "../src/slash-commands.js";
import { createWorkspaceStore } from "../src/store.js";

function makeProject(id: string, name: string, createdAt: number): Project {
  return {
    id,
    name,
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
    autoFailoverEnabled: false,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: 6,
    worktreeSetupScript: null,
    routingPreset: "balanced",
    requireIndependentReview: true,
    createdAt,
    updatedAt: createdAt,
  };
}

function makeThread(
  id: string,
  projectId: string,
  role: "coordinator" | "worker",
  createdAt = 100,
): Thread {
  return {
    id,
    projectId,
    role,
    origin: role === "coordinator" ? "primary" : "spawned",
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    title: role === "coordinator" ? "Coordinator" : `Worker ${id}`,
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
    createdAt,
    updatedAt: createdAt,
  };
}

function makeSnapshot(
  projectId: string,
  projects: Record<string, Project>,
  threads: Record<string, Thread>,
): WorkspaceProjectionSnapshot {
  return {
    projectId,
    projects,
    repositories: {},
    threads,
    turns: {},
    permissions: {},
    timeline: Object.fromEntries(Object.keys(threads).map((id) => [id, []])),
    items: {},
    safeMode: { active: false },
  };
}

describe("Astra UX polish regression guards", () => {
  it("isolates Goal drafts per project and falls back cleanly to target project's canonical sections", () => {
    const apDraft = { editing: true, heading: "AP only", body: "unsaved AP memo" };
    const apResolved = resolveGoalDraftForProject(apDraft, [
      { sectionId: "g1", heading: "Old AP", body: "old" },
    ]);
    expect(apResolved).toEqual(apDraft);

    // Switching to another project with no draft must NOT inherit AP's editing state or text
    const fernResolved = resolveGoalDraftForProject(undefined, [
      { sectionId: "g2", heading: "Fern Goal", body: "fern canonical" },
    ]);
    expect(fernResolved).toEqual({
      editing: false,
      heading: "Fern Goal",
      body: "fern canonical",
    });
  });

  it("keys PR drafts by (projectId, threadId) and model drafts by (threadId, engine)", () => {
    expect(buildPullRequestDraftKey("proj-ap", "th-1")).not.toBe(
      buildPullRequestDraftKey("proj-fern", "th-1"),
    );
    expect(buildPullRequestDraftKey("proj-ap", "th-1")).not.toBe(
      buildPullRequestDraftKey("proj-ap", "th-2"),
    );
    expect(buildEngineModelDraftKey("th-1", "grok")).not.toBe(
      buildEngineModelDraftKey("th-1", "codex"),
    );
  });

  it("applies and replaces slash commands without discarding already-typed prompt text", () => {
    const btw = SLASH_COMMAND_HINTS.find((h) => h.command === "/btw");
    const ask = SLASH_COMMAND_HINTS.find((h) => h.command === "/ask");
    const fork = SLASH_COMMAND_HINTS.find((h) => h.command === "/fork");
    const arena = SLASH_COMMAND_HINTS.find((h) => h.command === "/arena");
    expect(btw && ask && fork && arena).toBeTruthy();
    if (!btw || !ask || !fork || !arena) {
      return;
    }

    expect(applySlashCommandToDraft("", ask)).toBe("/ask ");
    expect(applySlashCommandToDraft("Check sidebar contrast", ask)).toBe(
      "/ask Check sidebar contrast",
    );
    expect(applySlashCommandToDraft("/btw Check sidebar contrast", fork)).toBe(
      "/fork Check sidebar contrast",
    );
    expect(applySlashCommandToDraft("/arena claude,codex Compare diff UX", ask)).toBe(
      "/ask Compare diff UX",
    );
    expect(applySlashCommandToDraft("Compare diff UX", arena)).toBe(
      "/arena claude,codex Compare diff UX",
    );
    expect(stripLeadingSlashCommand("/ask Check sidebar contrast")).toBe("Check sidebar contrast");
    expect(stripLeadingSlashCommand("/arena claude,codex Compare diff UX")).toBe("Compare diff UX");
    // Partial slash prefixes recognized by matchingSlashHint() must also clear cleanly
    expect(stripLeadingSlashCommand("/as")).toBe("");
    expect(stripLeadingSlashCommand("/as Check sidebar contrast")).toBe("Check sidebar contrast");
    expect(applySlashCommandToDraft("/as Check sidebar contrast", ask)).toBe(
      "/ask Check sidebar contrast",
    );
    expect(stripLeadingSlashCommand("/unknown keep me")).toBe("/unknown keep me");
  });

  it("only clears Goal, PR, and New Project drafts on ACK when no newer edits occurred in flight", () => {
    expect(
      shouldClearGoalDraftOnAck(
        { editing: true, heading: "Goal A", body: "Body A" },
        { heading: "Goal A", body: "Body A" },
      ),
    ).toBe(true);
    expect(
      shouldClearGoalDraftOnAck(
        { editing: true, heading: "Goal A", body: "Body B edited in flight" },
        { heading: "Goal A", body: "Body A" },
      ),
    ).toBe(false);

    expect(
      shouldClearPrDraftOnAck(
        { title: "PR A", body: "Desc A", baseBranch: "main", draft: false },
        { title: "PR A", body: "Desc A", baseBranch: "main", draft: false },
      ),
    ).toBe(true);
    expect(
      shouldClearPrDraftOnAck(
        { title: "PR B edited in flight", body: "Desc A", baseBranch: "main", draft: false },
        { title: "PR A", body: "Desc A", baseBranch: "main", draft: false },
      ),
    ).toBe(false);

    expect(
      shouldResetNewProjectForm(
        { name: "", rootPath: "/repos/project-a" },
        { tick: 1, submittedName: "project-a", submittedPath: "/repos/project-a" },
      ),
    ).toBe(true);
    expect(
      shouldResetNewProjectForm(
        { name: "project-b", rootPath: "/repos/project-b" },
        { tick: 1, submittedName: "project-a", submittedPath: "/repos/project-a" },
      ),
    ).toBe(false);
  });

  it("infers project name from repository path and initializes worker draft from project default engine", () => {
    expect(
      inferProjectNameFromPath("/Users/takehiro/repos/github.com/TamaT-LLC/anyprojects/"),
    ).toBe("anyprojects");
    expect(inferProjectNameFromPath("")).toBe("");

    const draft = getNewThreadDraftFromMap({}, "proj-1", "grok");
    expect(draft.engine).toBe("grok");

    const reset = resetNewThreadDraftInMap(
      {
        "proj-1": {
          open: true,
          title: "temp",
          engine: "claude",
          model: "x",
          effort: "high",
          createWorktree: false,
        },
      },
      "proj-1",
      "antigravity",
    );
    expect(reset["proj-1"]?.engine).toBe("antigravity");
    expect(reset["proj-1"]?.open).toBe(false);
  });

  it("explains Speed-First vs Balanced routing preview rationale and fallback ordering", () => {
    const balanced = previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
    });
    const speed = previewProjectRoutingSlots({
      preset: "speed",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
    });

    const balancedImpl = balanced.find((s) => s.slot === "implement");
    const speedImpl = speed.find((s) => s.slot === "implement");
    expect(balancedImpl?.resolved?.engine).toBe("codex");
    expect(speedImpl?.resolved?.engine).toBe("codex");
    expect(balancedImpl?.prioritizedDefaultWorker).toBe(false);
    expect(speedImpl?.prioritizedDefaultWorker).toBe(true);
    expect(speedImpl?.selectionReason).toBe("Default worker preference");
    expect(speedImpl?.fallbacks[0]?.engine).toBe("grok");
    expect(balancedImpl?.fallbacks[0]?.engine).toBe("claude");

    const reviewSlot = speed.find((s) => s.slot === "review");
    expect(reviewSlot?.selectionReason).toMatch(/independent family enforced at spawn/i);

    // Lower-priority breaker_open must NOT label the primary candidate as a Fallback
    const withLowerPriorityOpen = previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
      nowMs: 1_000,
      engineCircuits: {
        grok: {
          engine: "grok",
          state: "open",
          consecutiveQuotaErrors: 3,
          openedAt: 500,
          cooldownUntil: 60_000,
          lastError: "429",
        },
      },
    });
    const implLowerOpen = withLowerPriorityOpen.find((s) => s.slot === "implement");
    expect(implLowerOpen?.resolved?.engine).toBe("codex");
    expect(implLowerOpen?.selectionReason).toBe("Preset default");
    expect(implLowerOpen?.skipped.some((s) => s.engine === "grok")).toBe(true);

    // Primary candidate breaker_open MUST report Fallback
    const withPrimaryOpen = previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
      nowMs: 1_000,
      engineCircuits: {
        codex: {
          engine: "codex",
          state: "open",
          consecutiveQuotaErrors: 3,
          openedAt: 500,
          cooldownUntil: 60_000,
          lastError: "429",
        },
      },
    });
    const implPrimaryOpen = withPrimaryOpen.find((s) => s.slot === "implement");
    expect(implPrimaryOpen?.resolved?.engine).toBe("claude");
    expect(implPrimaryOpen?.selectionReason).toBe("Fallback (codex: breaker_open)");
  });

  it("restores last selected thread when returning to a project and notifies onCommandSettled", () => {
    const settled: Array<{ commandId: string; ok: boolean }> = [];
    const store = createWorkspaceStore({
      resubscribe: () => {},
      requestBody: () => {},
      onCommandSettled: (commandId, ok) => {
        settled.push({ commandId, ok });
      },
    });

    const p1 = makeProject("proj-1", "AnyProjects", 100);
    const p2 = makeProject("proj-2", "Fern", 200);
    const p1Coord = makeThread("p1-coord", "proj-1", "coordinator", 101);
    const p1Worker = makeThread("p1-worker", "proj-1", "worker", 102);
    const p2Coord = makeThread("p2-coord", "proj-2", "coordinator", 201);

    store.applyFrame({
      t: "snapshot",
      epoch: "ep-1",
      seq: 1,
      state: makeSnapshot(
        "proj-1",
        { "proj-1": p1, "proj-2": p2 },
        { "p1-coord": p1Coord, "p1-worker": p1Worker },
      ),
    });

    store.selectThread("p1-worker");
    expect(store.state.selectedThreadId).toBe("p1-worker");

    // Switch to proj-2 and load its snapshot
    store.selectProject("proj-2");
    store.applyFrame({
      t: "snapshot",
      epoch: "ep-1",
      seq: 2,
      state: makeSnapshot("proj-2", { "proj-1": p1, "proj-2": p2 }, { "p2-coord": p2Coord }),
    });
    expect(store.state.selectedThreadId).toBe("p2-coord");

    // Return to proj-1 by clicking project row -> should restore p1-worker once snapshot arrives
    store.selectProject("proj-1");
    store.applyFrame({
      t: "snapshot",
      epoch: "ep-1",
      seq: 3,
      state: makeSnapshot(
        "proj-1",
        { "proj-1": p1, "proj-2": p2 },
        { "p1-coord": p1Coord, "p1-worker": p1Worker },
      ),
    });
    expect(store.state.selectedThreadId).toBe("p1-worker");

    // Verify onCommandSettled fires accurately for both ack and error
    store.trackPendingCommand({ commandId: "cmd-ok", type: "UpdateGoalDocument" });
    store.applyFrame({ t: "command.ack", commandId: "cmd-ok", seq: 4, ok: true });
    store.trackPendingCommand({ commandId: "cmd-err", type: "CreatePullRequest" });
    store.applyFrame({
      t: "command.error",
      commandId: "cmd-err",
      code: "PR_FAILED",
      message: "gh failed",
    });

    expect(settled).toEqual([
      { commandId: "cmd-ok", ok: true },
      { commandId: "cmd-err", ok: false },
    ]);
  });
});
