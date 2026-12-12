import { deriveEngineCaps } from "@anyprojects/acp-adapters";
import { describe, expect, it } from "vitest";
import {
  composeRehydrationPacket,
  composeTurnPrompt,
  DEFAULT_CONTRACT_REINJECT_INTERVAL,
  INTERRUPTED_TURN_PREAMBLE,
} from "../src/index.js";

describe("PromptComposer", () => {
  it("injects preamble only when contract/context versions advance", () => {
    const caps = deriveEngineCaps("grok", { protocolVersion: 1 });
    const first = composeTurnPrompt({
      role: "worker",
      caps,
      contractVersion: 1,
      contextVersion: 2,
      injected: null,
      contextSnapshotText: "Decision: use SQLite WAL.",
      inboxSummaryLines: [],
      userText: "Implement schema.",
    });
    expect(first.preamble).toContain("[Role Contract v1]");
    expect(first.preamble).toContain("[Shared Context v2]");
    expect(first.roleContractInjected).toBe(true);
    expect(first.contextInjectedMode).toBe("full");
    expect(first.injectedContractVersion).toBe(1);
    expect(first.injectedContextVersion).toBe(2);
    expect(first.systemPromptAppend).toBeNull();

    const second = composeTurnPrompt({
      role: "worker",
      caps,
      contractVersion: 1,
      contextVersion: 2,
      injected: { contract: 1, context: 2 },
      contextSnapshotText: "Decision: use SQLite WAL.",
      inboxSummaryLines: [],
      userText: "Run tests.",
    });
    expect(second.preamble).toBeNull();
    expect(second.body).toBe("Run tests.");
    expect(second.roleContractInjected).toBe(false);
    expect(second.contextInjectedMode).toBe("none");
  });

  it("reinjects Role Contract periodically every N=8 turns", () => {
    const caps = deriveEngineCaps("codex", { protocolVersion: 1 });
    const turn7 = composeTurnPrompt({
      role: "coordinator",
      caps,
      contractVersion: 1,
      contextVersion: 1,
      injected: { contract: 1, context: 1 },
      turnsSinceContractInjection: DEFAULT_CONTRACT_REINJECT_INTERVAL - 1,
      contextSnapshotText: "Goal: ship Phase 2.",
      inboxSummaryLines: [],
      userText: "Check status.",
    });
    expect(turn7.preamble).toBeNull();
    expect(turn7.roleContractInjected).toBe(false);

    const turn8 = composeTurnPrompt({
      role: "coordinator",
      caps,
      contractVersion: 1,
      contextVersion: 1,
      injected: { contract: 1, context: 1 },
      turnsSinceContractInjection: DEFAULT_CONTRACT_REINJECT_INTERVAL,
      contextSnapshotText: "Goal: ship Phase 2.",
      inboxSummaryLines: [],
      userText: "Check status again.",
    });
    expect(turn8.roleContractInjected).toBe(true);
    expect(turn8.preamble).toContain("[Role Contract v1]");
    expect(turn8.preamble).toContain("Project Coordinator");
    expect(turn8.preamble).not.toContain("[Shared Context");
    expect(turn8.body).toContain("---\n\nCheck status again.");
  });

  it("injects Shared Context delta when contextVersion advances above injected version", () => {
    const caps = deriveEngineCaps("claude", { protocolVersion: 1 });
    const result = composeTurnPrompt({
      role: "worker",
      caps,
      contractVersion: 1,
      contextVersion: 4,
      injected: { contract: 1, context: 2 },
      contextSnapshotText: "Full snapshot v4",
      contextDeltaText: "- Added ADR-4: use merge-tree for conflict checks",
      inboxSummaryLines: [],
      userText: "Continue.",
    });
    expect(result.contextInjectedMode).toBe("delta");
    expect(result.injectedContextVersion).toBe(4);
    expect(result.roleContractInjected).toBe(false);
    expect(result.preamble).toContain("[Shared Context Delta v2 -> v4]");
    expect(result.preamble).toContain("Added ADR-4");
    expect(result.preamble).not.toContain("Full snapshot v4");
    // Never populates systemPromptAppend for Claude (`override`)
    expect(result.systemPromptAppend).toBeNull();
  });

  it("populates systemPromptAppend ONLY for engines with systemPrompt === 'append' (Antigravity)", () => {
    const agyCaps = deriveEngineCaps("antigravity", {
      protocolVersion: 1,
      agentCapabilities: {
        _meta: {
          antigravity: {
            systemPrompt: { append: true },
          },
        },
      },
    });
    const res = composeTurnPrompt({
      role: "worker",
      caps: agyCaps,
      contractVersion: 2,
      contextVersion: 1,
      injected: null,
      contextSnapshotText: null,
      inboxSummaryLines: [],
      userText: "Hello",
    });
    expect(res.systemPromptAppend).toContain("[Role Contract v2]");
    expect(res.systemPromptAppend).toContain("isolated Worker");

    const claudeOverrideCaps = deriveEngineCaps("claude", {
      protocolVersion: 1,
      agentCapabilities: {
        sessionCapabilities: {
          systemPrompt: { mode: { override: true } },
        },
      },
    });
    const claudeRes = composeTurnPrompt({
      role: "worker",
      caps: claudeOverrideCaps,
      contractVersion: 2,
      contextVersion: 1,
      injected: null,
      contextSnapshotText: null,
      inboxSummaryLines: [],
      userText: "Hello",
    });
    expect(claudeRes.systemPromptAppend).toBeNull();
  });

  it("injects mandatory post-TurnInterrupted verification preamble and pending inbox pointer lines", () => {
    const caps = deriveEngineCaps("grok", { protocolVersion: 1 });
    const res = composeTurnPrompt({
      role: "coordinator",
      caps,
      contractVersion: 1,
      contextVersion: 1,
      injected: { contract: 1, context: 1 },
      contextSnapshotText: null,
      inboxSummaryLines: [
        "- [worker_finished] th-w1 (rev 3): Implemented worktree service",
        "- [conflict] th-w1 <-> th-w2: src/index.ts",
      ],
      previousTurnInterrupted: true,
      previousInterruptReason: "daemon_restart",
      userText: null,
    });

    expect(res.preamble).toContain(INTERRUPTED_TURN_PREAMBLE);
    expect(res.preamble).toContain(
      "Previous turn was interrupted; verify git status before continuing",
    );
    expect(res.preamble).toContain("daemon_restart");
    expect(res.preamble).toContain("[Pending Inbox Notifications]");
    expect(res.preamble).toContain("worker_finished");
    expect(res.body).toContain("Process the pending inbox notifications above.");
  });
});

describe("composeRehydrationPacket", () => {
  it("produces deterministic LLM-free 5-section Handoff Packet with all user messages verbatim, last 3 assistant turns verbatim, older checkpoints, tools, and git state", () => {
    const messages = [
      {
        id: "u1",
        turnId: "t1",
        role: "user" as const,
        status: "complete" as const,
        text: "Step 1: scaffold",
        ordinal: 0,
      },
      {
        id: "a1",
        turnId: "t1",
        role: "assistant" as const,
        status: "complete" as const,
        text: "OLD_ASSISTANT_1_SHOULD_NOT_APPEAR_VERBATIM",
        ordinal: 1,
      },
      {
        id: "th1",
        turnId: "t1",
        role: "thought" as const,
        status: "complete" as const,
        text: "INTERNAL_THOUGHT_EXCLUDED",
        ordinal: 2,
      },
      {
        id: "u2",
        turnId: "t2",
        role: "user" as const,
        status: "complete" as const,
        text: "Step 2: add tests",
        ordinal: 3,
      },
      {
        id: "a2",
        turnId: "t2",
        role: "assistant" as const,
        status: "complete" as const,
        text: "RECENT_ASSISTANT_2",
        ordinal: 4,
      },
      {
        id: "u3",
        turnId: "t3",
        role: "user" as const,
        status: "complete" as const,
        text: "Step 3: fix lint",
        ordinal: 5,
      },
      {
        id: "a3",
        turnId: "t3",
        role: "assistant" as const,
        status: "complete" as const,
        text: "RECENT_ASSISTANT_3",
        ordinal: 6,
      },
      {
        id: "u4",
        turnId: "t4",
        role: "user" as const,
        status: "complete" as const,
        text: "Step 4: verify",
        ordinal: 7,
      },
      {
        id: "a4",
        turnId: "t4",
        role: "assistant" as const,
        status: "interrupted" as const,
        text: "RECENT_ASSISTANT_4_PARTIAL",
        ordinal: 8,
      },
    ];

    const res = composeRehydrationPacket({
      threadId: "th-worker-1",
      threadTitle: "Implement Git Worktrees",
      role: "worker",
      origin: "spawned",
      generation: 2,
      targetEngine: "grok",
      previousEngine: "claude",
      reason: "engine_switch",
      contractVersion: 1,
      contextVersion: 3,
      contextSnapshotText: "Goal: Multi-engine orchestrator.\nArchitecture: Pure state machine.",
      taskDefinition: "Build GitWorktreeService with Semaphore(1) locking.",
      acceptanceCriteria: ["gc.auto=0 set", "disjoint pairs skip merge-tree"],
      messages,
      checkpointSummaries: [
        { turnId: "t1", summary: "Scaffolded worktree module", nextSteps: "Add unit tests" },
      ],
      toolCalls: [
        {
          turnId: "t1",
          toolName: "write_file",
          toolKind: "edit",
          status: "completed",
          inputSummary: "apps/server/src/git/worktree.ts",
          ordinal: 2,
        },
      ],
      baseBranch: "main",
      baseCommit: "abcdef1234567890abcdef1234567890abcdef12",
      latestCheckpointRef: "refs/anyprojects/checkpoints/th-worker-1/t4",
      gitDiffStat:
        " apps/server/src/git/worktree.ts | 120 +++++++++++\n 1 file changed, 120 insertions(+)",
      gitStatusShort: " M apps/server/src/git/worktree.ts",
      lastCheckpointSummary: "Implemented worktree create/remove",
      lastCheckpointNextSteps: "Finish merge-tree conflict parser",
      previousTurnInterrupted: true,
      previousInterruptReason: "cancelled_by_user",
    });

    expect(res.spilled).toBe(false);
    expect(res.spillContent).toBeNull();
    expect(res.verbatimUserCount).toBe(4);
    expect(res.verbatimAssistantCount).toBe(3);
    expect(res.summarizedOlderAssistantCount).toBe(1);
    expect(res.toolCallCount).toBe(1);

    // All 5 sections present in exact order
    const s1 = res.packet.indexOf("## 1. Role Contract & Shared Context");
    const s2 = res.packet.indexOf("## 2. Task Definition");
    const s3 = res.packet.indexOf("## 3. Conversation Digest");
    const s4 = res.packet.indexOf("## 4. Filesystem State");
    const s5 = res.packet.indexOf("## 5. Resume Instructions");
    expect(s1).toBeGreaterThan(-1);
    expect(s2).toBeGreaterThan(s1);
    expect(s3).toBeGreaterThan(s2);
    expect(s4).toBeGreaterThan(s3);
    expect(s5).toBeGreaterThan(s4);

    // Section 1
    expect(res.packet).toContain("[Role Contract v1]");
    expect(res.packet).toContain("[Shared Context v3]");
    expect(res.packet).toContain("Multi-engine orchestrator");

    // Section 2
    expect(res.packet).toContain("Build GitWorktreeService");
    expect(res.packet).toContain("disjoint pairs skip merge-tree");

    // Section 3: all 4 user messages verbatim, older assistant summarized, last 3 verbatim, no thoughts
    expect(res.packet).toContain("Step 1: scaffold");
    expect(res.packet).toContain("Step 2: add tests");
    expect(res.packet).toContain("Step 3: fix lint");
    expect(res.packet).toContain("Step 4: verify");
    expect(res.packet).not.toContain("OLD_ASSISTANT_1_SHOULD_NOT_APPEAR_VERBATIM");
    expect(res.packet).not.toContain("INTERNAL_THOUGHT_EXCLUDED");
    expect(res.packet).toContain("Scaffolded worktree module");
    expect(res.packet).toContain("RECENT_ASSISTANT_2");
    expect(res.packet).toContain("RECENT_ASSISTANT_3");
    expect(res.packet).toContain("RECENT_ASSISTANT_4_PARTIAL");
    expect(res.packet).toContain("[completed] write_file (edit): apps/server/src/git/worktree.ts");

    // Section 4
    expect(res.packet).toContain("apps/server/src/git/worktree.ts | 120");
    expect(res.packet).toContain("M apps/server/src/git/worktree.ts");

    // Section 5
    expect(res.packet).toContain("Session Generation: 2 (claude -> grok, reason=engine_switch)");
    expect(res.packet).toContain("Finish merge-tree conflict parser");
    expect(res.packet).toContain(INTERRUPTED_TURN_PREAMBLE);
  });

  it("spills oversized transcripts deterministically and includes spillFilePath in the packet", () => {
    const hugeChunk = "X".repeat(2_500);
    const messages = [
      {
        id: "u1",
        turnId: "t1",
        role: "user" as const,
        status: "complete" as const,
        text: `First huge prompt: ${hugeChunk}`,
        ordinal: 0,
      },
      {
        id: "a1",
        turnId: "t1",
        role: "assistant" as const,
        status: "complete" as const,
        text: `First huge reply: ${hugeChunk}`,
        ordinal: 1,
      },
      {
        id: "u2",
        turnId: "t2",
        role: "user" as const,
        status: "complete" as const,
        text: `Second huge prompt: ${hugeChunk}`,
        ordinal: 2,
      },
      {
        id: "a2",
        turnId: "t2",
        role: "assistant" as const,
        status: "complete" as const,
        text: `Second huge reply: ${hugeChunk}`,
        ordinal: 3,
      },
    ];

    const spillPath = "/tmp/anyprojects-rehydration/th-1-gen3.txt";
    const res = composeRehydrationPacket({
      threadId: "th-1",
      threadTitle: "Oversized Thread",
      role: "worker",
      generation: 3,
      targetEngine: "antigravity",
      previousEngine: "codex",
      reason: "session_load_failed",
      contractVersion: 1,
      contextVersion: 1,
      contextSnapshotText: null,
      taskDefinition: "Handle huge history",
      messages,
      maxDigestChars: 1_500,
      spillFilePath: spillPath,
    });

    expect(res.spilled).toBe(true);
    expect(res.spillFilePath).toBe(spillPath);
    expect(res.spillContent).not.toBeNull();
    expect(res.spillContent).toContain(`First huge prompt: ${hugeChunk}`);
    expect(res.spillContent).toContain(`Second huge reply: ${hugeChunk}`);
    expect(res.packet).toContain(spillPath);
    expect(res.packet).toContain("Transcript exceeded inline budget");
  });
});
