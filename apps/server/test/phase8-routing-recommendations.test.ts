import {
  authorizeDecisionResolution,
  buildPresetPolicy,
  type Decision,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type RoutingOutcome,
  type RoutingSlot,
  type Thread,
} from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import type { EvidenceDecisionContext } from "../src/orchestrator/evidence.js";
import {
  buildRoutingRecommendationDecision,
  computeRoutingOutcomeUtility,
  computeSlotRoutingRecommendations,
  parseRoutingRecommendationMetadata,
  ROUTING_RECOMMENDATION_DECISION_REASON,
} from "../src/orchestrator/routing-recommendations.js";

let outcomeCounter = 0;

function makeOutcome(overrides: Partial<RoutingOutcome> = {}): RoutingOutcome {
  outcomeCounter += 1;
  return {
    id: `ro-${outcomeCounter}`,
    projectId: "proj-1",
    repoId: "repo-a",
    threadId: `thread-${outcomeCounter}`,
    slot: "implement",
    profileId: "impl-codex-high",
    engine: "codex",
    family: "openai",
    firstPassVerified: true,
    repairAttempts: 0,
    finalVerified: true,
    adopted: false,
    arenaGroupId: null,
    recordedAt: 1_700_000_000_000 + outcomeCounter * 1000,
    ...overrides,
  };
}

function makeClaudeOutcome(overrides: Partial<RoutingOutcome> = {}): RoutingOutcome {
  return makeOutcome({
    profileId: "impl-claude-high",
    engine: "claude",
    family: "anthropic",
    ...overrides,
  });
}

function makeWorkerThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "worker-active-1",
    projectId: "proj-1",
    repoId: "repo-a",
    role: "worker",
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: "coord-1",
    forkFromSeq: null,
    title: "Active worker",
    preferredEngine: "codex",
    preferredModel: null,
    preferredEffort: null,
    status: "running",
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    revision: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeCtx(now = 1_700_000_500_000): EvidenceDecisionContext {
  let seq = 0;
  return {
    now,
    commandId: "cmd-routing-rec",
    nextId: () => `dec-${++seq}`,
  };
}

describe("Phase 8 Confounder-Separated Outcome-Fed Routing Engine (AC-803)", () => {
  it("computes bounded utility scores and zeroes out failed verifications", () => {
    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: true,
          finalVerified: true,
          adopted: true,
          repairAttempts: 0,
        }),
      ),
    ).toBe(1);

    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: true,
          finalVerified: true,
          adopted: false,
          repairAttempts: 0,
        }),
      ),
    ).toBeCloseTo(0.85, 6);

    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: false,
          finalVerified: true,
          adopted: true,
          repairAttempts: 2,
        }),
      ),
    ).toBeCloseTo(0.4, 6);

    // Repair penalty is capped at 3 attempts (0.30)
    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: false,
          finalVerified: true,
          adopted: false,
          repairAttempts: 10,
        }),
      ),
    ).toBeCloseTo(0.05, 6);

    // finalVerified === false always scores 0 regardless of adopted/repairAttempts
    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: false,
          finalVerified: false,
          adopted: true,
          repairAttempts: 0,
        }),
      ),
    ).toBe(0);
  });

  it("gates recommendations below minSlotSamples or minProfileSamples", () => {
    const policy = buildPresetPolicy("balanced", "codex");

    // 5 samples < default minSlotSamples (6), even with huge gap in paired arenas
    const tooFewSlot = [
      makeOutcome({ arenaGroupId: "a1", finalVerified: false, firstPassVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a1", adopted: true }),
      makeOutcome({ arenaGroupId: "a2", finalVerified: false, firstPassVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a2", adopted: true }),
      makeOutcome({ repoId: "repo-a", finalVerified: false, firstPassVerified: false }),
    ];
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes: tooFewSlot,
        now: 10_000,
      }),
    ).toEqual([]);

    // 6 slot samples total, but candidate only has 2 matched comparisons (< minProfileSamples = 3)
    const tooFewCandidate = [
      makeOutcome({ arenaGroupId: "a1", finalVerified: false, firstPassVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a1", adopted: true }),
      makeOutcome({ arenaGroupId: "a2", finalVerified: false, firstPassVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a2", adopted: true }),
      makeOutcome({ repoId: "repo-solo-only", finalVerified: false, firstPassVerified: false }),
      makeOutcome({ repoId: "repo-solo-only", finalVerified: false, firstPassVerified: false }),
    ];
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes: tooFewCandidate,
        now: 10_000,
      }),
    ).toEqual([]);
  });

  it("resists task-difficulty confounding when Profile B runs only on easy repos and Profile A runs on hard repos", () => {
    const policy = buildPresetPolicy("balanced", "codex");

    // Profile B (impl-claude-high) has 100% raw pass rate exclusively on repo-easy (10/10)
    // Profile A (impl-codex-high) has 60% raw pass rate exclusively on repo-hard (6/10)
    const outcomes: RoutingOutcome[] = [];
    for (let i = 0; i < 10; i += 1) {
      outcomes.push(
        makeClaudeOutcome({
          repoId: "repo-easy",
          firstPassVerified: true,
          finalVerified: true,
          adopted: true,
        }),
      );
      outcomes.push(
        makeOutcome({
          repoId: "repo-hard",
          firstPassVerified: i < 6,
          finalVerified: i < 6,
          adopted: i < 4,
        }),
      );
    }

    // Naive raw pass rate strongly favors B (100% vs 60%), yet strata are completely disjoint -> 0 recs
    const recs = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes,
      now: 10_000,
    });
    expect(recs).toEqual([]);
  });

  it("defeats Simpson's Paradox when Profile B has higher aggregate raw pass rate via easy-repo skew but loses inside repo-hard", () => {
    const policy = buildPresetPolicy("balanced", "codex");
    const outcomes: RoutingOutcome[] = [];

    // repo-easy: both A (2/2 = 100%) and B (10/10 = 100%) pass identically
    for (let i = 0; i < 2; i += 1) {
      outcomes.push(
        makeOutcome({ repoId: "repo-easy", firstPassVerified: true, finalVerified: true }),
      );
    }
    for (let i = 0; i < 10; i += 1) {
      outcomes.push(
        makeClaudeOutcome({ repoId: "repo-easy", firstPassVerified: true, finalVerified: true }),
      );
    }

    // repo-hard: A passes 6/10 (60%), B passes 1/5 (20%)
    for (let i = 0; i < 10; i += 1) {
      outcomes.push(
        makeOutcome({
          repoId: "repo-hard",
          firstPassVerified: i < 6,
          finalVerified: i < 6,
        }),
      );
    }
    for (let i = 0; i < 5; i += 1) {
      outcomes.push(
        makeClaudeOutcome({
          repoId: "repo-hard",
          firstPassVerified: i < 1,
          finalVerified: i < 1,
        }),
      );
    }

    // Verify naive aggregate raw pass rate favors B (11/15 = 73.3% > 8/12 = 66.7%)
    const aOutcomes = outcomes.filter((o) => o.profileId === "impl-codex-high");
    const bOutcomes = outcomes.filter((o) => o.profileId === "impl-claude-high");
    const rawPassA = aOutcomes.filter((o) => o.finalVerified).length / aOutcomes.length;
    const rawPassB = bOutcomes.filter((o) => o.finalVerified).length / bOutcomes.length;
    expect(rawPassB).toBeGreaterThan(rawPassA);

    // When current profile is A (impl-codex-high), engine MUST NOT falsely recommend B!
    const recsWhenCurrentA = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes,
      now: 10_000,
    });
    expect(recsWhenCurrentA).toEqual([]);

    // When current profile is overridden to B (impl-claude-high), engine recommends A (impl-codex-high)!
    const recsWhenCurrentB = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      slotProfileOverrides: { implement: "impl-claude-high" },
      outcomes,
      now: 10_000,
    });
    expect(recsWhenCurrentB).toHaveLength(1);
    const rec = recsWhenCurrentB[0];
    expect(rec?.slot).toBe("implement");
    expect(rec?.currentProfileId).toBe("impl-claude-high");
    expect(rec?.recommendedProfileId).toBe("impl-codex-high");
    expect(rec?.advantageScore).toBeGreaterThanOrEqual(0.12);
    expect(rec?.recommendedAdjustedScore).toBeGreaterThan(rec?.currentAdjustedScore ?? 0);
  });

  it("emits RoutingRecommendation and Decision on paired arena superiority and respects minPairedArenaAdvantage", () => {
    const policy = buildPresetPolicy("balanced", "codex");

    // 3 paired arenas where impl-claude-high scores 1.0 (adopted) and impl-codex-high scores 0.85 (not adopted).
    // Advantage = (3 * 2 * 0.075 / 8.5) - (-3 * 2 * 0.075 / 8.5) = 0.9 / 8.5 ≈ 0.1059
    // This passes minPairedArenaAdvantage (0.10) even though it is below solo minAdvantage (0.12)!
    const pairedOutcomes: RoutingOutcome[] = [
      makeOutcome({ arenaGroupId: "arena-1", adopted: false }),
      makeClaudeOutcome({ arenaGroupId: "arena-1", adopted: true }),
      makeOutcome({ arenaGroupId: "arena-2", adopted: false }),
      makeClaudeOutcome({ arenaGroupId: "arena-2", adopted: true }),
      makeOutcome({ arenaGroupId: "arena-3", adopted: false }),
      makeClaudeOutcome({ arenaGroupId: "arena-3", adopted: true }),
    ];

    const pairedRecs = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes: pairedOutcomes,
      now: 50_000,
    });
    expect(pairedRecs).toHaveLength(1);
    const rec = pairedRecs[0];
    expect(rec).toBeDefined();
    if (!rec) {
      throw new Error("Expected recommendation");
    }
    expect(rec.id).toBe("routing:proj-1:implement:impl-claude-high");
    expect(rec.slot).toBe("implement");
    expect(rec.currentProfileId).toBe("impl-codex-high");
    expect(rec.recommendedProfileId).toBe("impl-claude-high");
    expect(rec.recommendedEngine).toBe("claude");
    expect(rec.recommendedFamily).toBe("anthropic");
    expect(rec.pairedArenaCount).toBe(3);
    expect(rec.sampleSize).toBe(3);
    expect(rec.slotSampleSize).toBe(6);
    expect(rec.advantageScore).toBeGreaterThanOrEqual(0.1);
    expect(rec.advantageScore).toBeLessThan(0.12);

    // Same 1.0 vs 0.85 scores in solo strata (weight 1.0 -> advantage ≈ 0.0818 < 0.12) does NOT emit
    const soloSmallGapOutcomes = pairedOutcomes.map((o) => ({ ...o, arenaGroupId: null }));
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes: soloSmallGapOutcomes,
        now: 50_000,
      }),
    ).toEqual([]);

    // Build Decision + round-trip metadata + verify supervisor rejection
    const state = {
      threads: {
        "worker-active-1": makeWorkerThread({ id: "worker-active-1", status: "running" }),
        "worker-other-proj": makeWorkerThread({
          id: "worker-other-proj",
          projectId: "proj-2",
          status: "running",
        }),
      },
    };
    const decision = buildRoutingRecommendationDecision(state, makeCtx(60_000), rec);
    expect(decision.kind).toBe("question");
    expect(decision.reason).toBe(ROUTING_RECOMMENDATION_DECISION_REASON);
    expect(decision.sourceRefId).toBe(rec.id);
    expect(decision.trustLevel).toBe("trusted");
    expect(decision.riskLevel).toBe("low");
    expect(decision.recommendedOptionId).toBe("apply");
    expect(decision.blockingScope.blockedThreadIds).toEqual([]);
    expect(decision.blockingScope.continuingCount).toBe(1);
    expect(decision.options.map((opt) => ({ id: opt.id, action: opt.action }))).toEqual([
      { id: "apply", action: "apply" },
      { id: "dismiss", action: "dismiss" },
    ]);

    const parsedMeta = parseRoutingRecommendationMetadata(decision);
    expect(parsedMeta).toEqual({
      slot: "implement",
      recommendedProfileId: "impl-claude-high",
      currentProfileId: "impl-codex-high",
      advantageScore: rec.advantageScore,
      sampleSize: 3,
    });

    // Human-gated approval only: supervisor rejected, full/local allowed
    const supervisorAuth = authorizeDecisionResolution({
      scope: "supervisor",
      kind: decision.kind,
      decisionReason: decision.reason ?? null,
    });
    expect(supervisorAuth.allowed).toBe(false);
    if (!supervisorAuth.allowed) {
      expect(supervisorAuth.code).toBe(REMOTE_SCOPE_FORBIDDEN_ERROR_CODE);
    }
    expect(
      authorizeDecisionResolution({
        scope: "full",
        kind: decision.kind,
        decisionReason: decision.reason ?? null,
      }),
    ).toEqual({ allowed: true });
    expect(
      authorizeDecisionResolution({
        scope: "local",
        kind: decision.kind,
        decisionReason: decision.reason ?? null,
      }),
    ).toEqual({ allowed: true });
  });

  it("emits on solo within-stratum superiority (including Non-Git __workspace__ strata) and filters single-profile arena groups", () => {
    const policy = buildPresetPolicy("balanced", "codex");

    // Non-Git workspace outcomes (repoId: null) where impl-claude-high clearly beats impl-codex-high
    const workspaceOutcomes: RoutingOutcome[] = [
      // Single-profile arena group must NOT be counted as paired arena comparison
      makeClaudeOutcome({ repoId: null, arenaGroupId: "solo-arena-1", adopted: true }),
      makeOutcome({ repoId: null, firstPassVerified: false, finalVerified: false }),
      makeOutcome({ repoId: null, firstPassVerified: false, finalVerified: false }),
      makeOutcome({ repoId: null, firstPassVerified: false, finalVerified: false }),
      makeClaudeOutcome({ repoId: null, firstPassVerified: true, finalVerified: true }),
      makeClaudeOutcome({ repoId: null, firstPassVerified: true, finalVerified: true }),
      makeClaudeOutcome({ repoId: null, firstPassVerified: true, finalVerified: true }),
    ];

    const recs = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes: workspaceOutcomes,
      now: 70_000,
    });
    expect(recs).toHaveLength(1);
    expect(recs[0]?.recommendedProfileId).toBe("impl-claude-high");
    expect(recs[0]?.pairedArenaCount).toBe(0);
    expect(recs[0]?.sampleSize).toBe(3);
    expect(recs[0]?.slotSampleSize).toBe(7);
  });

  it("suppresses duplicate pending decisions, respects optional dismiss cooldown, and checks availability & project isolation", () => {
    const policy = buildPresetPolicy("balanced", "codex");
    const outcomes: RoutingOutcome[] = [
      // Other project outcomes must be ignored
      makeClaudeOutcome({ projectId: "proj-other", repoId: "repo-a" }),
      // Paired superiority in proj-1
      makeOutcome({ arenaGroupId: "a1", firstPassVerified: false, finalVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a1", adopted: true }),
      makeOutcome({ arenaGroupId: "a2", firstPassVerified: false, finalVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a2", adopted: true }),
      makeOutcome({ arenaGroupId: "a3", firstPassVerified: false, finalVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a3", adopted: true }),
    ];

    const initial = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes,
      now: 100_000,
    });
    expect(initial).toHaveLength(1);
    const rec = initial[0];
    expect(rec).toBeDefined();
    if (!rec) {
      throw new Error("Expected recommendation");
    }

    const pendingDecision = buildRoutingRecommendationDecision(
      { threads: {} },
      makeCtx(100_000),
      rec,
    );

    // Pending decision for same (projectId, slot, recommendedProfileId) suppresses re-emission
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        existingDecisions: [pendingDecision],
        now: 105_000,
      }),
    ).toEqual([]);

    // Pending decision in another project does NOT suppress proj-1
    const otherProjDecision: Decision = { ...pendingDecision, projectId: "proj-other" };
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        existingDecisions: [otherProjDecision],
        now: 105_000,
      }),
    ).toHaveLength(1);

    // Dismiss cooldown suppresses within window and permits after expiry
    const dismissedDecision: Decision = {
      ...pendingDecision,
      status: "resolved",
      chosenOptionId: "dismiss",
      resolvedAt: 101_000,
    };
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        existingDecisions: [dismissedDecision],
        dismissCooldownMs: 60_000,
        now: 130_000,
      }),
    ).toEqual([]);
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        existingDecisions: [dismissedDecision],
        dismissCooldownMs: 60_000,
        now: 170_000,
      }),
    ).toHaveLength(1);

    // Unavailable engine is skipped
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        installedEngines: { claude: false },
        now: 100_000,
      }),
    ).toEqual([]);

    // parseRoutingRecommendationMetadata returns null for unrelated or malformed decisions
    expect(
      parseRoutingRecommendationMetadata({
        kind: "adopt",
        reason: ROUTING_RECOMMENDATION_DECISION_REASON,
        evidence: pendingDecision.evidence,
      }),
    ).toBeNull();
    expect(
      parseRoutingRecommendationMetadata({
        kind: "question",
        reason: "other_reason",
        evidence: pendingDecision.evidence,
      }),
    ).toBeNull();
    expect(
      parseRoutingRecommendationMetadata({
        kind: "question",
        reason: ROUTING_RECOMMENDATION_DECISION_REASON,
        evidence: { summary: "{not valid json" },
      }),
    ).toBeNull();
    expect(
      parseRoutingRecommendationMetadata({
        kind: "question",
        reason: ROUTING_RECOMMENDATION_DECISION_REASON,
        evidence: {
          summary: JSON.stringify({
            slot: "nonexistent_slot" as RoutingSlot,
            recommendedProfileId: "impl-claude-high",
          }),
        },
      }),
    ).toBeNull();
  });
});
