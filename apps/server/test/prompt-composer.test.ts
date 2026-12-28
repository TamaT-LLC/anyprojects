import { deriveEngineCaps } from "@anyprojects/acp-adapters";
import { describe, expect, it } from "vitest";
import {
  composeBriefPacket,
  composeRehydrationPacket,
  composeTurnPrompt,
  DEFAULT_CONTRACT_REINJECT_INTERVAL,
  INTERRUPTED_TURN_PREAMBLE,
  isEngineHandledSlashCommand,
  isEngineLocalOnlySlashCommand,
  isLeadingSlashCommandPrompt,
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

  it("再水和時に直近25件を残し、プロンプトと退避先にHTMLの省略件数を記載する", () => {
    const input = {
      threadId: "th",
      threadTitle: "図",
      role: "worker",
      generation: 2,
      targetEngine: "claude",
      previousEngine: "codex",
      reason: "engine_switch",
      contractVersion: 1,
      contextVersion: 1,
      contextSnapshotText: null,
      taskDefinition: "続行",
      messages: [],
      htmlArtifacts: Array.from({ length: 60 }, (_, i) => ({
        id: `card-${i}`,
        title: "図".repeat(30),
        byteLength: 10,
        untrusted: i === 0,
      })),
      spillFilePath: "/tmp/rehydration.txt",
    } as const;
    const res = composeRehydrationPacket({ ...input, maxDigestChars: 2000 });
    expect(res.spilled).toBe(true);
    for (const text of [res.packet, res.spillContent]) {
      expect(text).toContain("35 earlier HTML artifacts omitted");
      expect(text).toContain("[card-35]");
      expect(text).toContain("[card-59]");
    }
    expect(res.packet).not.toContain("[card-34]");
    expect(res.spillContent).toContain("[card-0, untrusted]");
    const full = composeRehydrationPacket(input);
    expect(full.packet).toContain("[card-0, untrusted]");
    expect(full.packet).not.toContain("earlier HTML artifacts omitted");
  });

  it.each(["worker", "coordinator"] as const)(
    "1500 ターンでも最新の指示と応答を保護する %s",
    (role) => {
      const turns = Array.from({ length: 1500 }, (_, i) => i);
      const messages = turns.flatMap((i) => {
        const turnId = String(i);
        const triggerKind =
          i % 15 === 0 ? "user" : role === "worker" ? "coordinator_steer" : "inbox";
        const base = { turnId, status: "complete", triggerKind } as const;
        return [
          {
            ...base,
            id: `u${i}`,
            ordinal: i * 2,
            role: "user" as const,
            text: `${triggerKind === "inbox" ? "[Inbox Batch]" : "指示"}${i} ${"あ".repeat(300)}`,
          },
          {
            ...base,
            id: `a${i}`,
            ordinal: i * 2 + 1,
            role: "assistant" as const,
            text: `回答${i} ${"い".repeat(200)}`,
          },
        ];
      });
      const input = {
        threadId: "th",
        threadTitle: "test",
        role,
        generation: 3,
        targetEngine: "codex",
        previousEngine: "claude",
        reason: "engine_switch",
        contractVersion: 1,
        contextVersion: 1,
        contextSnapshotText: null,
        taskDefinition: "初回タスク",
        messages,
        toolCalls: turns.map((i) => ({
          turnId: String(i),
          ordinal: i,
          toolName: "read",
          toolKind: "read",
          status: "completed" as const,
          inputSummary: "test",
        })),
      } as const;
      const result = composeRehydrationPacket(input);
      const digest =
        result.packet.split("## 3. Conversation Digest\n")[1]?.split("\n\n## 4.")[0] ?? "";
      expect(result.packet).toContain("初回タスク");
      expect(digest.length).toBeLessThanOrEqual(24000);
      expect(digest).toContain(`指示${role === "worker" ? 1499 : 1485} ${"あ".repeat(300)}`);
      for (const i of [1497, 1498, 1499]) expect(digest).toContain(`回答${i} ${"い".repeat(200)}`);
      if (role === "coordinator") expect(digest).toContain("inbox: 1400");
      expect(digest).toContain("earlier user messages omitted");
      const instruction = `最新指示${"中".repeat(4000)}終端`;
      const long = composeRehydrationPacket({
        ...input,
        messages: messages.slice(-6).map((m) => ({
          ...m,
          triggerKind: role === "worker" ? "coordinator_steer" : "user",
          text:
            m.role === "assistant"
              ? "応".repeat(10000)
              : m === messages.at(-2)
                ? instruction
                : "過去の指示",
        })),
      });
      expect(long.packet).toContain(instruction);
      expect(long.packet).toContain(input.taskDefinition);
      expect(
        long.packet.split("## 3. Conversation Digest\n")[1]?.split("\n\n## 4.")[0]?.length,
      ).toBeLessThanOrEqual(24000);
      const huge = `先頭${"😀".repeat(30000)}末尾`;
      const clipped = composeRehydrationPacket({
        ...input,
        taskDefinition: huge,
        messages: messages.slice(-8).map((m) => ({ ...m, triggerKind: "user", text: huge })),
      });
      expect(clipped.packet.match(/末尾/g)).toHaveLength(5);
      expect(clipped.packet).not.toMatch(/[\uD800-\uDFFF]/u);
    },
  );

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

describe("composeBriefPacket", () => {
  it("composes all 7 sections in order with Coordinator seq range, resolved mentions, selected worker checkpoint, active workers, and baseCommit + finish rule", () => {
    const res = composeBriefPacket({
      workerThreadId: "th-btw-1",
      workerTitle: "Fix login typo",
      contractVersion: 1,
      contextVersion: 5,
      contextSnapshotText: "Goal: Keep auth middleware clean.",
      btwPrompt: "Fix the typo in @src/auth/login.ts mentioned just now.",
      resolvedMentions: [{ mention: "@src/auth/login.ts", resolvedPath: "src/auth/login.ts" }],
      coordinatorMessages: [
        {
          id: "m1",
          turnId: "ct1",
          role: "user",
          text: "Let's plan auth refactor.",
          ordinal: 0,
          seq: 10,
        },
        {
          id: "m2",
          turnId: "ct1",
          role: "assistant",
          text: "Scoped into JWT and login tasks.",
          ordinal: 1,
          seq: 11,
        },
        {
          id: "m3",
          turnId: "ct2",
          role: "thought",
          text: "INTERNAL_THOUGHT_MUST_BE_EXCLUDED",
          ordinal: 2,
          seq: 12,
        },
        {
          id: "m4",
          turnId: "ct2",
          role: "user",
          text: "Notice the typo in login error message.",
          ordinal: 3,
          seq: 13,
        },
        {
          id: "m5",
          turnId: "ct2",
          role: "assistant",
          text: "Yes, 'Unathorized' should be 'Unauthorized'.",
          ordinal: 4,
          seq: 14,
        },
      ],
      selectedWorker: {
        threadId: "th-w1",
        title: "auth-jwt",
        engine: "codex",
        status: "running",
        latestCheckpointSummary: "Implemented token verifier",
        latestCheckpointNextSteps: "Add unit tests",
        latestCheckpointRef: "refs/anyprojects/checkpoints/th-w1/t1",
      },
      activeWorkers: [
        {
          threadId: "th-w1",
          title: "auth-jwt",
          engine: "codex",
          status: "running",
          branchName: "ap/auth-jwt-1234",
          modifiedFiles: ["src/auth/jwt.ts", "src/auth/types.ts"],
        },
      ],
      baseBranch: "main",
      baseCommit: "deadbeef1234567890abcdef1234567890abcdef",
      readOnly: false,
    });

    expect(res.readOnly).toBe(false);
    expect(res.contextVersion).toBe(5);
    expect(res.includedCoordinatorTurns).toBe(2);
    expect(res.includedCoordinatorMessages).toBe(4);
    expect(res.contextFromSeq).toBe(10);
    expect(res.contextToSeq).toBe(14);
    expect(res.truncatedCoordinatorContext).toBe(false);

    const s1 = res.packet.indexOf("## 1. Worker Role Contract");
    const s2 = res.packet.indexOf("## 2. Shared Context Snapshot");
    const s3 = res.packet.indexOf("## 3. /btw Instruction & Resolved @file Mentions");
    const s4 = res.packet.indexOf("## 4. Recent Coordinator Conversation Excerpt");
    const s5 = res.packet.indexOf("## 5. Selected Worker Checkpoint Summary");
    const s6 = res.packet.indexOf("## 6. Active Workers & Modified Files (Conflict Awareness)");
    const s7 = res.packet.indexOf("## 7. Base Commit & Completion Contract");
    expect(s1).toBeGreaterThan(-1);
    expect(s2).toBeGreaterThan(s1);
    expect(s3).toBeGreaterThan(s2);
    expect(s4).toBeGreaterThan(s3);
    expect(s5).toBeGreaterThan(s4);
    expect(s6).toBeGreaterThan(s5);
    expect(s7).toBeGreaterThan(s6);

    expect(res.packet).toContain("[Shared Context v5]");
    expect(res.packet).toContain("Fix the typo in @src/auth/login.ts");
    expect(res.packet).toContain("@src/auth/login.ts -> src/auth/login.ts");
    expect(res.packet).toContain("contextSeq: 10..14");
    expect(res.packet).toContain("Unathorized");
    expect(res.packet).not.toContain("INTERNAL_THOUGHT_MUST_BE_EXCLUDED");
    expect(res.packet).toContain("Implemented token verifier");
    expect(res.packet).toContain("src/auth/jwt.ts, src/auth/types.ts");
    expect(res.packet).toContain("deadbeef1234567890abcdef1234567890abcdef");
    expect(res.packet).toContain('finish({ status: "done" | "blocked" | "needs_input"');
  });

  it("caps Coordinator excerpt at ~6,000 tokens (24,000 chars) preserving freshest turns and supports readOnly quick-answer contract", () => {
    const bigText = "A".repeat(1_200);
    const coordinatorMessages = [
      {
        id: "m1",
        turnId: "t1",
        role: "user" as const,
        text: `OLDEST ${bigText}`,
        ordinal: 0,
        seq: 1,
      },
      {
        id: "m2",
        turnId: "t2",
        role: "user" as const,
        text: `MIDDLE ${bigText}`,
        ordinal: 1,
        seq: 2,
      },
      {
        id: "m3",
        turnId: "t3",
        role: "user" as const,
        text: "FRESHEST question context",
        ordinal: 2,
        seq: 3,
      },
    ];

    const res = composeBriefPacket({
      workerThreadId: "th-ask-1",
      workerTitle: "Quick Answer",
      contractVersion: 1,
      contextVersion: 2,
      contextSnapshotText: null,
      btwPrompt: "Where is retry logic defined?",
      coordinatorMessages,
      maxCoordinatorContextChars: 1_500,
      baseCommit: "1234567890abcdef",
      readOnly: true,
    });

    expect(res.readOnly).toBe(true);
    expect(res.truncatedCoordinatorContext).toBe(true);
    expect(res.packet).toContain("Read-Only Quick Answer");
    expect(res.packet).toContain("Read-Only No-Edit Rule");
    expect(res.packet).not.toContain('finish({ status: "done"');
    expect(res.packet).toContain("FRESHEST question context");
    expect(res.packet).not.toContain("OLDEST");
    expect(res.contextToSeq).toBe(3);
  });

  it("tail-clips oversized latest Coordinator message within maxChars, supports mcpAvailable=false, and preserves readOnly contract in Rehydration", () => {
    const longTurnId = `turn-${"x".repeat(260)}`;
    const maxChars = 256;
    const res = composeBriefPacket({
      workerThreadId: "th-clip-1",
      workerTitle: "Tail Clip",
      contractVersion: 1,
      contextVersion: 1,
      contextSnapshotText: null,
      btwPrompt: "Check tail",
      coordinatorMessages: [
        {
          id: "m-long",
          turnId: longTurnId,
          role: "user",
          text: `OLD_START_PREFIX ${"z".repeat(260)} IMPORTANT_TAIL_CORRECTION`,
          ordinal: 0,
          seq: 1,
        },
      ],
      maxCoordinatorContextChars: maxChars,
      baseCommit: null,
      mcpAvailable: false,
    });

    const excerptLine = res.packet.split("\n").find((l) => l.startsWith("- [USER")) ?? "";
    expect(excerptLine.length).toBeLessThanOrEqual(maxChars);
    expect(excerptLine).toContain("IMPORTANT_TAIL_CORRECTION");
    expect(excerptLine).not.toContain("OLD_START_PREFIX");
    expect(res.packet).not.toContain("MUST call the built-in MCP tool `finish(");
    expect(res.packet).toContain("MCP tools are not enabled");

    const rehydrated = composeRehydrationPacket({
      threadId: "th-ro-rehydrate",
      threadTitle: "ReadOnly Switch",
      role: "worker",
      origin: "btw",
      generation: 2,
      targetEngine: "codex",
      previousEngine: "claude",
      reason: "engine_switch",
      contractVersion: 1,
      contextVersion: 1,
      contextSnapshotText: null,
      taskDefinition: "Inspect auth flow",
      messages: [],
      readOnly: true,
    });
    expect(rehydrated.packet).toContain("Read-Only");
    expect(rehydrated.packet).toContain("Read-Only No-Edit Rule");
    expect(rehydrated.packet).not.toContain("isolated Worker running in a dedicated Git worktree");
  });

  it("orders promptBlocks per engine for slash commands and defers preamble on engine-local commands", () => {
    expect(isLeadingSlashCommandPrompt("/compact")).toBe(true);
    expect(isLeadingSlashCommandPrompt("  /create-pr fix bug")).toBe(true);
    expect(isLeadingSlashCommandPrompt("/$skill")).toBe(true);
    expect(isLeadingSlashCommandPrompt("/etc/hosts check")).toBe(false);
    expect(isLeadingSlashCommandPrompt("hello /compact")).toBe(false);
    expect(isLeadingSlashCommandPrompt(null)).toBe(false);

    expect(isEngineHandledSlashCommand("codex", "/status")).toBe(true);
    expect(isEngineHandledSlashCommand("codex", "/plan")).toBe(true);
    expect(isEngineHandledSlashCommand("codex", "/compact")).toBe(true);
    expect(isEngineHandledSlashCommand("codex", "/prompts:create-pr")).toBe(false);
    expect(isEngineHandledSlashCommand("codex", "$cross-review")).toBe(false);
    expect(isEngineHandledSlashCommand("claude", "/compact")).toBe(true);
    expect(isEngineHandledSlashCommand("claude", "/mcp")).toBe(true);
    expect(isEngineHandledSlashCommand("claude", "/create-pr")).toBe(false);

    // Claude requires the slash command in the LAST block
    const claudeCaps = deriveEngineCaps("claude", { protocolVersion: 1 });
    const claudeSkillResult = composeTurnPrompt({
      role: "chat",
      caps: claudeCaps,
      contractVersion: 1,
      contextVersion: 0,
      injected: null,
      contextSnapshotText: null,
      inboxSummaryLines: [],
      userText: "  /create-pr Ship feature",
    });
    expect(claudeSkillResult.preambleDeferred).toBeUndefined();
    expect(claudeSkillResult.promptBlocks).toHaveLength(2);
    expect(claudeSkillResult.promptBlocks?.[0]?.text).toContain("[Role Contract v1]");
    expect(claudeSkillResult.promptBlocks?.[1]).toEqual({
      type: "text",
      text: "/create-pr Ship feature",
    });

    // Codex custom prompts (/prompts:...) keep command in the FIRST block
    const codexCaps = deriveEngineCaps("codex", { protocolVersion: 1 });
    const codexCustomResult = composeTurnPrompt({
      role: "chat",
      caps: codexCaps,
      contractVersion: 1,
      contextVersion: 0,
      injected: null,
      contextSnapshotText: null,
      inboxSummaryLines: [],
      userText: "/prompts:create-pr Ship feature",
    });
    expect(codexCustomResult.preambleDeferred).toBeUndefined();
    expect(codexCustomResult.promptBlocks).toHaveLength(2);
    expect(codexCustomResult.promptBlocks?.[0]).toEqual({
      type: "text",
      text: "/prompts:create-pr Ship feature",
    });
    expect(codexCustomResult.promptBlocks?.[1]?.text).toContain("[Role Contract v1]");

    // Codex local command (/status) defers preamble and does NOT advance injection state
    const codexLocalResult = composeTurnPrompt({
      role: "coordinator",
      caps: codexCaps,
      contractVersion: 2,
      contextVersion: 3,
      injected: { contract: 1, context: 2 },
      contextSnapshotText: "Goal",
      inboxSummaryLines: ["- [done] worker-1"],
      userText: "  /status",
    });
    expect(codexLocalResult.preambleDeferred).toBe(true);
    expect(codexLocalResult.skipFinishNudge).toBe(true);
    expect(codexLocalResult.preamble).toBeNull();
    expect(codexLocalResult.roleContractInjected).toBe(false);
    expect(codexLocalResult.contextInjectedMode).toBe("none");
    expect(codexLocalResult.injectedContractVersion).toBe(1);
    expect(codexLocalResult.injectedContextVersion).toBe(2);
    expect(codexLocalResult.promptBlocks).toEqual([{ type: "text", text: "/status" }]);

    // Codex `/compact` is a local history-compaction RPC and must skip Worker `finish` auto-nudge
    expect(isEngineLocalOnlySlashCommand("codex", "/compact")).toBe(true);
    const codexCompactResult = composeTurnPrompt({
      role: "worker",
      caps: codexCaps,
      contractVersion: 1,
      contextVersion: 1,
      injected: null,
      contextSnapshotText: null,
      inboxSummaryLines: [],
      userText: "/compact",
    });
    expect(codexCompactResult.preambleDeferred).toBe(true);
    expect(codexCompactResult.skipFinishNudge).toBe(true);

    // Codex model-turn slash command (/review, /goal <obj>) defers preamble WITHOUT skipping finish nudge
    expect(isEngineLocalOnlySlashCommand("codex", "/review")).toBe(false);
    expect(isEngineLocalOnlySlashCommand("codex", "/review-branch")).toBe(true);
    expect(isEngineLocalOnlySlashCommand("codex", "/review-branch main")).toBe(false);
    expect(isEngineLocalOnlySlashCommand("codex", "/goal pause")).toBe(true);
    expect(isEngineLocalOnlySlashCommand("codex", "/goal Implement fix")).toBe(false);
    const codexReviewResult = composeTurnPrompt({
      role: "worker",
      caps: codexCaps,
      contractVersion: 1,
      contextVersion: 1,
      injected: null,
      contextSnapshotText: null,
      inboxSummaryLines: [],
      userText: "/review",
    });
    expect(codexReviewResult.preambleDeferred).toBe(true);
    expect(codexReviewResult.skipFinishNudge).toBeUndefined();

    // Non-ASCII and `@` command tokens are recognized as leading slash commands (while file paths are not)
    expect(isLeadingSlashCommandPrompt("/レビュー チェック")).toBe(true);
    expect(isLeadingSlashCommandPrompt("/plugin@v2 deploy")).toBe(true);
    const claudeUnicodeResult = composeTurnPrompt({
      role: "chat",
      caps: claudeCaps,
      contractVersion: 1,
      contextVersion: 0,
      injected: null,
      contextSnapshotText: null,
      inboxSummaryLines: [],
      userText: "/レビュー チェック",
    });
    expect(claudeUnicodeResult.promptBlocks).toHaveLength(2);
    expect(claudeUnicodeResult.promptBlocks?.[1]).toEqual({
      type: "text",
      text: "/レビュー チェック",
    });

    const claudeAtResult = composeTurnPrompt({
      role: "chat",
      caps: claudeCaps,
      contractVersion: 1,
      contextVersion: 0,
      injected: null,
      contextSnapshotText: null,
      inboxSummaryLines: [],
      userText: "/plugin@v2 deploy",
    });
    expect(claudeAtResult.promptBlocks).toHaveLength(2);
    expect(claudeAtResult.promptBlocks?.[1]).toEqual({
      type: "text",
      text: "/plugin@v2 deploy",
    });

    // Plain file path passes through untouched
    const plainResult = composeTurnPrompt({
      role: "chat",
      caps: claudeCaps,
      contractVersion: 1,
      contextVersion: 0,
      injected: null,
      contextSnapshotText: null,
      inboxSummaryLines: [],
      userText: "/etc/hosts check",
    });
    expect(plainResult.promptBlocks).toBeUndefined();

    // Claude local-only commands include adapter REPLAY_HIDDEN_COMMANDS & LOCAL_ONLY_COMMANDS
    for (const cmd of ["/usage", "/status", "/model", "/heapdump", "/extra-usage"]) {
      expect(isEngineLocalOnlySlashCommand("claude", cmd)).toBe(true);
      expect(isEngineHandledSlashCommand("claude", cmd)).toBe(true);
    }

    // Overridable Claude commands (/new, /reset, /clear, /plugin) defer to user/project definitions
    expect(isEngineLocalOnlySlashCommand("claude", "/new Button")).toBe(true);
    expect(
      isEngineLocalOnlySlashCommand("claude", "/new Button", {
        availableCommandNames: new Set(["new"]),
      }),
    ).toBe(false);
    expect(
      isEngineHandledSlashCommand("claude", "/reset", {
        userDefinedCommandNames: new Set(["reset"]),
      }),
    ).toBe(false);
    expect(
      isEngineLocalOnlySlashCommand("claude", "/plugin install foo", {
        availableCommandNames: new Set(["plugin"]),
      }),
    ).toBe(true);
    expect(
      isEngineLocalOnlySlashCommand("claude", "/plugin install foo", {
        userDefinedCommandNames: new Set(["plugin"]),
      }),
    ).toBe(false);
  });
});
