import type {
  MessageItem,
  Project,
  ProjectThreadSummary,
  ToolCallItem,
  Turn,
} from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import {
  findLastUserPromptForTurn,
  formatCoordinatorViolationHeading,
  isEmptyCompletedTurn,
  RESUME_INTERRUPTED_TURN_PROMPT,
  shouldShowTurnInterruptedAlert,
} from "../src/components/ChatTimeline.js";
import {
  areTreeItemsVisuallyEqual,
  groupProjectTreeThreads,
  type ProjectTreeThreadItem,
} from "../src/components/LeftSidebar.js";

function makeMsg(overrides: Partial<MessageItem>): MessageItem {
  return {
    kind: "message",
    id: "m1",
    threadId: "th1",
    turnId: "t1",
    role: "user",
    status: "complete",
    text: "hello",
    ordinal: 0,
    createdAt: 1000,
    ...overrides,
  };
}

function makeTool(overrides: Partial<ToolCallItem> = {}): ToolCallItem {
  return {
    kind: "toolCall",
    id: "tc1",
    threadId: "th1",
    turnId: "t1",
    acpToolCallId: "acp1",
    toolName: "Bash",
    toolKind: "execute",
    status: "completed",
    inputSummary: "git status",
    outputBlobSha256: null,
    ordinal: 1,
    createdAt: 1001,
    ...overrides,
  };
}

describe("ChatTimeline UX log-driven helpers", () => {
  it("shows interrupted alert only on matching thread with non-user-cancelled interrupted latest turn", () => {
    expect(
      shouldShowTurnInterruptedAlert({ id: "th1" }, { threadId: "th1", status: "interrupted" }),
    ).toBe(true);
    expect(
      shouldShowTurnInterruptedAlert(
        { id: "th1" },
        { threadId: "th1", status: "interrupted", errorDetail: "graceful_shutdown" },
      ),
    ).toBe(true);
    expect(
      shouldShowTurnInterruptedAlert(
        { id: "th1" },
        { threadId: "th1", status: "interrupted", errorDetail: "daemon_restarted" },
      ),
    ).toBe(true);
    expect(
      shouldShowTurnInterruptedAlert(
        { id: "th1" },
        { threadId: "th1", status: "interrupted", errorDetail: "cancelled_by_user" },
      ),
    ).toBe(false);
    expect(
      shouldShowTurnInterruptedAlert(
        { id: "th1" },
        { threadId: "th1", status: "interrupted", errorDetail: "worktree_removed" },
      ),
    ).toBe(false);
    expect(
      shouldShowTurnInterruptedAlert(
        { id: "th1" },
        { threadId: "th1", status: "interrupted" },
        true,
      ),
    ).toBe(false);
    expect(
      shouldShowTurnInterruptedAlert({ id: "th1" }, { threadId: "th2", status: "interrupted" }),
    ).toBe(false);
    expect(
      shouldShowTurnInterruptedAlert({ id: "th1" }, { threadId: "th1", status: "completed" }),
    ).toBe(false);
  });

  it("detects empty completed turns accurately without flagging tool-only, thought-only, or non-user turns", () => {
    const turn: Pick<Turn, "id" | "threadId" | "status" | "triggerKind"> = {
      id: "t1",
      threadId: "th1",
      status: "completed",
      triggerKind: "user",
    };
    const onlyUser = { u1: makeMsg({ id: "u1", role: "user", text: "hi" }) };
    expect(isEmptyCompletedTurn(turn, ["u1"], onlyUser, false)).toBe(true);
    expect(isEmptyCompletedTurn(turn, ["u1"], onlyUser, true)).toBe(false);

    // Tool-only turn (e.g., Coordinator calling non-blocking spawn_worker) must NOT show Retry
    const withTool = { ...onlyUser, tc1: makeTool() };
    expect(isEmptyCompletedTurn(turn, ["u1", "tc1"], withTool, false)).toBe(false);

    // Thought-only turn must NOT show Retry
    const withThought = {
      ...onlyUser,
      th: makeMsg({ id: "th", role: "thought", text: "delegated" }),
    };
    expect(isEmptyCompletedTurn(turn, ["u1", "th"], withThought, false)).toBe(false);

    // Non-user (e.g. inbox) turn must NOT show Retry
    expect(isEmptyCompletedTurn({ ...turn, triggerKind: "inbox" }, ["u1"], onlyUser, false)).toBe(
      false,
    );

    const withAssistant = {
      ...onlyUser,
      a1: makeMsg({ id: "a1", role: "assistant", text: "Done!" }),
    };
    expect(isEmptyCompletedTurn(turn, ["u1", "a1"], withAssistant, false)).toBe(false);

    const withBlankAssistant = {
      ...onlyUser,
      a1: makeMsg({ id: "a1", role: "assistant", text: "   " }),
    };
    expect(isEmptyCompletedTurn(turn, ["u1", "a1"], withBlankAssistant, false)).toBe(true);
  });

  it("exports an English resume prompt constant", () => {
    expect(RESUME_INTERRUPTED_TURN_PROMPT.trim().length).toBeGreaterThan(0);
    expect(RESUME_INTERRUPTED_TURN_PROMPT).toMatch(/^[\x20-\x7E]+$/);
  });

  it("finds last non-empty user prompt for retry", () => {
    const items = {
      u1: makeMsg({ id: "u1", role: "user", text: "first prompt" }),
      u2: makeMsg({ id: "u2", role: "user", text: "   " }),
      a1: makeMsg({ id: "a1", role: "assistant", text: "reply" }),
    };
    expect(findLastUserPromptForTurn("t1", ["u1", "u2", "a1"], items)).toBe("first prompt");
    expect(findLastUserPromptForTurn("t-other", ["u1"], items)).toBeNull();
  });

  it("separates policy violation headings for Coordinator vs read-only worker", () => {
    expect(formatCoordinatorViolationHeading({ kind: "disallowed_tool" }, "coordinator")).toBe(
      "Tool blocked by Coordinator policy",
    );
    expect(formatCoordinatorViolationHeading({ kind: "disallowed_tool" }, "worker")).toBe(
      "Read-only worker policy blocked tool",
    );
  });
});

describe("LeftSidebar restart-interrupted propagation", () => {
  it("propagates interruptedByRestart for inactive project summaries and detects visual changes", () => {
    const project: Project = {
      id: "p-inactive",
      name: "Inactive",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
      autoFailoverEnabled: false,
      maxConcurrentWorkers: 2,
      maxAutonomousTurns: 6,
      worktreeSetupScript: null,
      routingPreset: "balanced",
      requireIndependentReview: true,
      autoRepairEnabled: false,
      permissionMode: "standard",
      maxRepairAttempts: 2,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const summary: ProjectThreadSummary = {
      id: "w-restart",
      projectId: "p-inactive",
      role: "worker",
      origin: "spawned",
      title: "Interrupted Worker",
      preferredEngine: "claude",
      status: "idle",
      remindAt: null,
      pendingPermissionCount: 0,
      conflictCount: 0,
      interruptedByRestart: true,
      updatedAt: 2000,
    };
    const grouped = groupProjectTreeThreads({
      projects: [project],
      activeProjectId: "p-active",
      loadedProjectId: "p-active",
      activeThreads: [],
      threadSummaries: { [summary.id]: summary },
      pendingPermissionCountByThread: {},
      conflictsByThread: {},
    });
    const item = grouped["p-inactive"]?.[0];
    expect(item?.interruptedByRestart).toBe(true);

    const baseItem: ProjectTreeThreadItem = {
      id: "w-restart",
      projectId: "p-inactive",
      role: "worker",
      origin: "spawned",
      title: "Interrupted Worker",
      preferredEngine: "claude",
      status: "idle",
      readOnly: false,
      remindAt: null,
      pendingPermissionCount: 0,
      conflictCount: 0,
      createdAt: 2000,
    };
    expect(areTreeItemsVisuallyEqual(baseItem, { ...baseItem, interruptedByRestart: true })).toBe(
      false,
    );
    expect(areTreeItemsVisuallyEqual(baseItem, { ...baseItem, interruptedByRestart: false })).toBe(
      false,
    );
    expect(
      areTreeItemsVisuallyEqual(
        { ...baseItem, interruptedByRestart: true },
        { ...baseItem, interruptedByRestart: true },
      ),
    ).toBe(true);
  });
});
