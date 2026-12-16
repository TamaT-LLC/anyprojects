import {
  type Project,
  previewProjectRoutingSlots,
  type Thread,
  type WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import { COORDINATOR_TASK_DISPATCH_TEMPLATE, resolveCoordinatorTaskDraft } from "../src/App.js";
import {
  applySlashCommandToDraft,
  buildEngineModelDraftKey,
  formatMiddleTruncate,
  stripLeadingSlashCommand,
} from "../src/components/ChatTimeline.js";
import {
  buildPullRequestDraftKey,
  estimateDiffLineColumns,
  isPrDraftDirty,
  shouldClearPrDraftOnAck,
} from "../src/components/DiffViewer.js";
import {
  getNewThreadDraftFromMap,
  groupProjectTreeThreads,
  inferProjectNameFromPath,
  patchNewThreadDraftMap,
  resetNewThreadDraftInMap,
  shouldResetNewProjectForm,
} from "../src/components/LeftSidebar.js";
import {
  formatRoutingCandidateLabel,
  shouldClearSetupScriptDraftOnAck,
} from "../src/components/RightInspector.js";
import {
  buildContextEntryDraftKey,
  isArchEditSectionDraftDirty,
  isArchNewSectionDraftDirty,
  isContextEntryDraftDirty,
  isGoalDraftDirty,
  resolveGoalDraftForProject,
  shouldClearArchEditSectionDraftOnAck,
  shouldClearArchNewSectionDraftOnAck,
  shouldClearContextEntryDraftOnAck,
  shouldClearGoalDraftOnAck,
} from "../src/components/SharedContextPanel.js";
import {
  getLiveSlashValidationError,
  matchLeadingSlashCommand,
  SLASH_COMMAND_HINTS,
} from "../src/slash-commands.js";
import { createWorkspaceStore } from "../src/store.js";
import { loadPersistedUiSession, savePersistedUiSession } from "../src/ui-session-storage.js";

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

  it("distinguishes exact vs partial slash commands and strips only parser-valid command args on Clear", () => {
    const partial = matchLeadingSlashCommand("/as 質問文");
    expect(partial?.hint.command).toBe("/ask");
    expect(partial?.isExact).toBe(false);

    const exact = matchLeadingSlashCommand("/ask 質問文");
    expect(exact?.hint.command).toBe("/ask");
    expect(exact?.isExact).toBe(true);

    expect(stripLeadingSlashCommand("/arena claude,codex 差分確認")).toBe("差分確認");
    expect(stripLeadingSlashCommand("/arena foo,bar を比較")).toBe("foo,bar を比較");
    expect(stripLeadingSlashCommand("/arena claude,claude 比較")).toBe("claude,claude 比較");
    expect(stripLeadingSlashCommand("/arena agy,antigravity 比較")).toBe("agy,antigravity 比較");
    expect(stripLeadingSlashCommand("/btw --engine grok --read-only 差分確認")).toBe("差分確認");
    expect(stripLeadingSlashCommand("/ask --engine=claude 質問文")).toBe("質問文");
    expect(stripLeadingSlashCommand("/fork --engine codex My Fork")).toBe("My Fork");
  });

  it("isolates New Worker form model/effort per engine and restores previous engine config on switch back", () => {
    let drafts = patchNewThreadDraftMap({}, "proj-1", {
      open: true,
      engine: "codex",
      model: "codex-only",
      effort: "xhigh",
    });
    expect(drafts["proj-1"]?.model).toBe("codex-only");
    expect(drafts["proj-1"]?.effort).toBe("xhigh");

    drafts = patchNewThreadDraftMap(drafts, "proj-1", { engine: "claude" });
    expect(drafts["proj-1"]?.engine).toBe("claude");
    expect(drafts["proj-1"]?.model).toBe("");
    expect(drafts["proj-1"]?.effort).toBe("");

    drafts = patchNewThreadDraftMap(drafts, "proj-1", { model: "claude-opus", effort: "max" });
    drafts = patchNewThreadDraftMap(drafts, "proj-1", { engine: "codex" });
    expect(drafts["proj-1"]?.model).toBe("codex-only");
    expect(drafts["proj-1"]?.effort).toBe("xhigh");
  });

  it("isolates Architecture, Decisions/Discoveries, and Setup Script drafts with ACK snapshot matching", () => {
    expect(buildContextEntryDraftKey("proj-1", "decisions")).not.toBe(
      buildContextEntryDraftKey("proj-1", "discoveries"),
    );
    expect(buildContextEntryDraftKey("proj-1", "decisions")).not.toBe(
      buildContextEntryDraftKey("proj-2", "decisions"),
    );

    expect(
      shouldClearArchNewSectionDraftOnAck(
        { open: true, sectionId: "ap-int", heading: "AP", body: "only" },
        { sectionId: "ap-int", heading: "AP", body: "only" },
      ),
    ).toBe(true);
    expect(
      shouldClearArchNewSectionDraftOnAck(
        { open: true, sectionId: "ap-int", heading: "AP", body: "edited in flight" },
        { sectionId: "ap-int", heading: "AP", body: "only" },
      ),
    ).toBe(false);

    expect(
      shouldClearArchEditSectionDraftOnAck(
        { sectionId: "s1", heading: "H1", body: "B1" },
        { sectionId: "s1", heading: "H1", body: "B1" },
      ),
    ).toBe(true);
    expect(
      shouldClearContextEntryDraftOnAck(
        { title: "Decision 1", body: "Reason" },
        { title: "Decision 1", body: "Reason" },
      ),
    ).toBe(true);
    expect(
      shouldClearContextEntryDraftOnAck(
        { title: "Decision 2", body: "Reason" },
        { title: "Decision 1", body: "Reason" },
      ),
    ).toBe(false);
    expect(shouldClearSetupScriptDraftOnAck("pnpm install", "pnpm install")).toBe(true);
    expect(shouldClearSetupScriptDraftOnAck("pnpm install && pnpm build", "pnpm install")).toBe(
      false,
    );
  });

  it("formats routing fallback candidates with effort, middle-truncates branches, preserves inactive worktree branches, and persists session drafts", () => {
    const balanced = previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
    });
    const implHard = balanced.find((s) => s.slot === "implement_hard");
    expect(implHard?.fallbacks.map((f) => formatRoutingCandidateLabel(f))).toEqual([
      "codex (high)",
      "claude (max)",
      "claude (high)",
    ]);

    const branch = "ap/review-draft-isolation-t251e429";
    const truncated = formatMiddleTruncate(branch, 24);
    expect(truncated.length).toBeLessThanOrEqual(24);
    expect(truncated.startsWith("ap/")).toBe(true);
    expect(truncated.endsWith("t251e429")).toBe(true);

    const p1 = makeProject("proj-1", "AnyProjects", 100);
    const p2 = makeProject("proj-2", "Fern", 200);
    const grouped = groupProjectTreeThreads({
      projects: [p1, p2],
      activeProjectId: "proj-2",
      loadedProjectId: "proj-2",
      activeThreads: [makeThread("p2-coord", "proj-2", "coordinator", 201)],
      threadSummaries: {
        "p1-worker": {
          id: "p1-worker",
          projectId: "proj-1",
          role: "worker",
          origin: "spawned",
          title: "Review draft isolation",
          preferredEngine: "codex",
          status: "idle",
          remindAt: null,
          worktreeBranch: branch,
          pendingPermissionCount: 0,
          conflictCount: 0,
          updatedAt: 102,
        },
      },
      pendingPermissionCountByThread: {},
      conflictsByThread: {},
    });
    expect(grouped["proj-1"]?.[0]?.worktreeBranch).toBe(branch);

    expect(resolveCoordinatorTaskDraft("")).toBe(COORDINATOR_TASK_DISPATCH_TEMPLATE);
    expect(resolveCoordinatorTaskDraft("existing user text")).toBe("existing user text");

    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
      clear: () => {
        backing.clear();
      },
      key: (_i: number) => null,
      length: 0,
    } as Storage;

    savePersistedUiSession(
      {
        selectedProjectId: "proj-1",
        selectedThreadId: "p1-worker",
        chatOptions: { "@chats": { engine: "codex", model: "custom", effort: "high" } },
        rightTab: "context",
        selectedContextDoc: "architecture",
        taskViewMode: "list",
        taskShowCancelled: true,
        setupScriptDraftsByProject: { "proj-1": "pnpm install" },
      },
      fakeStorage,
    );
    const loaded = loadPersistedUiSession(fakeStorage);
    expect(loaded.selectedProjectId).toBe("proj-1");
    expect(loaded.selectedThreadId).toBe("p1-worker");
    expect(loaded.chatOptions?.["@chats"]).toEqual({
      engine: "codex",
      model: "custom",
      effort: "high",
    });
    expect(loaded.taskViewMode).toBe("list");
    expect(loaded.setupScriptDraftsByProject).toEqual({ "proj-1": "pnpm install" });

    // Malformed per-entry sessionStorage drafts must be dropped without crashing valid entries
    backing.set(
      "anyprojects.ui.session.v1",
      JSON.stringify({
        chatOptions: {
          bad: { engine: "missing" },
          invalid: { engine: "claude", model: 4 },
          ok: { engine: "codex" },
        },
        archNewByProject: {
          "proj-bad": { open: false },
          "proj-ok": { open: true, sectionId: "s1", heading: "Valid", body: "Body" },
        },
        entryDraftsByKey: {
          "proj-bad:decisions": { body: "missing title" },
          "proj-ok:decisions": { title: "Valid", body: "Body" },
        },
      }),
    );
    const sanitized = loadPersistedUiSession(fakeStorage);
    expect(sanitized.chatOptions).toEqual({ ok: { engine: "codex" } });
    expect(sanitized.archNewByProject).toEqual({
      "proj-ok": { open: true, sectionId: "s1", heading: "Valid", body: "Body" },
    });
    expect(sanitized.entryDraftsByKey).toEqual({
      "proj-ok:decisions": { title: "Valid", body: "Body" },
    });

    // __proto__ keys in persisted JSON must remain own properties without mutating prototypes
    backing.set(
      "anyprojects.ui.session.v1",
      '{"chatOptions":{"__proto__":{"engine":"codex","model":"gpt-5.4","effort":"high"}},"draftsByThread":{"__proto__":"draft"}}',
    );
    const protoSafe = loadPersistedUiSession(fakeStorage);
    expect(Object.getPrototypeOf(protoSafe.chatOptions)).toBe(Object.prototype);
    expect(Object.hasOwn(protoSafe.chatOptions ?? {}, "__proto__")).toBe(true);
    expect((protoSafe.chatOptions as Record<string, unknown>)["engine"]).toBeUndefined();
    expect(Object.getPrototypeOf(protoSafe.draftsByThread)).toBe(Object.prototype);
    expect(Object.hasOwn(protoSafe.draftsByThread ?? {}, "__proto__")).toBe(true);
  });

  it("aligns unsaved dot dirtiness across Goal, Architecture, Entries, and PR and validates live slash args", () => {
    // Opening Goal or Architecture editor without changes is NOT dirty
    expect(isGoalDraftDirty({ editing: true, heading: "Project Goal", body: "" }, undefined)).toBe(
      false,
    );
    expect(
      isGoalDraftDirty({ editing: true, heading: "Project Goal", body: "Updated body" }, undefined),
    ).toBe(true);
    expect(isArchNewSectionDraftDirty({ open: true, sectionId: "", heading: "", body: "" })).toBe(
      false,
    );
    expect(
      isArchNewSectionDraftDirty({ open: true, sectionId: "", heading: "API", body: "" }),
    ).toBe(true);
    expect(
      isArchEditSectionDraftDirty({ sectionId: "s1", heading: "Core", body: "Details" }, [
        { sectionId: "s1", heading: "Core", body: "Details" },
      ]),
    ).toBe(false);
    expect(
      isArchEditSectionDraftDirty({ sectionId: "s1", heading: "Core", body: "Modified" }, [
        { sectionId: "s1", heading: "Core", body: "Details" },
      ]),
    ).toBe(true);
    expect(isContextEntryDraftDirty({ title: "  ", body: "" })).toBe(false);
    expect(isContextEntryDraftDirty({ title: "D1", body: "" })).toBe(true);

    // PR baseBranch change or draft toggle IS dirty even when title/body are empty
    expect(isPrDraftDirty({ title: "", body: "", baseBranch: "main", draft: false }, "main")).toBe(
      false,
    );
    expect(
      isPrDraftDirty({ title: "", body: "", baseBranch: "review-base", draft: false }, "main"),
    ).toBe(true);
    expect(isPrDraftDirty({ title: "", body: "", baseBranch: "main", draft: true }, "main")).toBe(
      true,
    );

    // Live slash command argument validation
    expect(getLiveSlashValidationError("/arena claude,codex ")).toBeNull();
    expect(getLiveSlashValidationError("/arena claude,codex Compare diffs")).toBeNull();
    expect(getLiveSlashValidationError("/arena foo,bar を比較")).toMatch(/Unknown engine/i);
    expect(getLiveSlashValidationError("/arena claude,claude 比較")).toMatch(
      /between 2 and 4 distinct engines/i,
    );
    expect(getLiveSlashValidationError("/arena claude,codex,claude Compare")).toMatch(
      /Duplicate engine "claude"/i,
    );
    expect(getLiveSlashValidationError("/arena agy,antigravity,claude Compare")).toMatch(
      /Duplicate engine "antigravity"/i,
    );
    expect(getLiveSlashValidationError("/btw --unknown-flag test")).toMatch(/Unknown option/i);
    expect(getLiveSlashValidationError("/as 質問")).toBeNull();

    // Virtualized diff horizontal width sizer accounts for tab-size: 2, CJK wide glyphs, and emojis
    expect(
      estimateDiffLineColumns({
        kind: "add",
        raw: "+\tabc",
        code: "\tabc",
        oldLineNumber: null,
        newLineNumber: 1,
      }),
    ).toBe(5);
    expect(
      estimateDiffLineColumns({
        kind: "add",
        raw: "+a\tb",
        code: "a\tb",
        oldLineNumber: null,
        newLineNumber: 2,
      }),
    ).toBe(3);
    expect(
      estimateDiffLineColumns({
        kind: "context",
        raw: " 日本語a",
        code: "日本語a",
        oldLineNumber: 1,
        newLineNumber: 1,
      }),
    ).toBe(7);
    expect(
      estimateDiffLineColumns({
        kind: "context",
        raw: " 🚀a",
        code: "🚀a",
        oldLineNumber: 2,
        newLineNumber: 2,
      }),
    ).toBe(3);
  });
});
