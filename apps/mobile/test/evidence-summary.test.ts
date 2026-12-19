import {
  DEFAULT_DECISION_ON_IDLE,
  type Decision,
  type Elicitation,
  EMPTY_TEST_DELTA_SUMMARY,
  type ReviewVerdict,
  type VerificationRun,
} from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import {
  buildTestDeltaWarningPills,
  deriveEvidenceBadge,
  mapMobileDecisionSummaryCard,
} from "../src/evidence-summary.js";

function makeRun(overrides: Partial<VerificationRun> = {}): VerificationRun {
  return {
    id: "run-1",
    projectId: "proj-1",
    repoId: "repo-1",
    threadId: "thread-1",
    turnId: "turn-1",
    checkpointRef: "refs/anyprojects/checkpoints/thread-1/turn-1",
    baseRef: "refs/heads/main",
    baseSha: "1111111abcdef",
    headTreeHash: "2222222abcdef",
    mergedTreeHash: "3333333abcdef",
    verifiedCommitSha: "4444444abcdef",
    specHash: "spec-hash-1",
    requestedScope: "full_adoptable",
    adoptable: true,
    executedCommandIds: ["typecheck", "test"],
    status: "passed",
    failureKind: null,
    exitCode: 0,
    failedCommandId: null,
    errorKind: null,
    logBlobSha256: null,
    logDigest: null,
    testDelta: EMPTY_TEST_DELTA_SUMMARY,
    conflictingFiles: [],
    sandboxMode: "os_sandbox",
    envFingerprint: "env-1",
    startedAt: 100,
    endedAt: 200,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<Decision> = {}): Decision {
  return {
    id: "dec-1",
    projectId: "proj-1",
    threadId: "thread-1",
    kind: "adopt",
    status: "pending",
    trustLevel: "trusted",
    sourceRefId: "run-1",
    riskLevel: "low",
    reason: null,
    question: "Merge verified implementation into main?",
    options: [
      { id: "merge_local", label: "Merge into main", riskLevel: "low", action: "merge_local" },
      { id: "create_pr", label: "Create PR", riskLevel: "low", action: "create_pr" },
    ],
    recommendedOptionId: "merge_local",
    evidence: {
      verificationRunId: "run-1",
      baseSha: "1111111abcdef",
      headTreeHash: "2222222abcdef",
      mergedTreeHash: "3333333abcdef",
    },
    blockingScope: {
      blockedThreadIds: ["thread-1"],
      blockedNodeIds: ["node-impl"],
      continuingCount: 2,
      impactSummary: "1 thread waiting; 2 parallel workers continuing",
    },
    defaultOnIdle: DEFAULT_DECISION_ON_IDLE,
    chosenOptionId: null,
    responseNote: null,
    createdAt: 300,
    resolvedAt: null,
    ...overrides,
  };
}

describe("Mobile 1-screen Decision & Evidence summary mapping", () => {
  it("maps full adoptable evidence, review axis, and short bound hashes", () => {
    const run = makeRun();
    const verdict: ReviewVerdict = {
      id: "rev-1",
      projectId: "proj-1",
      repoId: "repo-1",
      reviewerThreadId: "rev-thread",
      targetThreadId: "thread-1",
      targetTreeHash: "3333333abcdef",
      verdict: "approve",
      independence: "independent",
      reviewerFamily: "google",
      summary: "Clean implementation with tests.",
      findings: [],
      createdAt: 250,
    };
    const card = mapMobileDecisionSummaryCard({
      decision: makeDecision(),
      run,
      reviewVerdict: verdict,
      context: {
        isGitRepo: true,
        hasVerificationSpec: true,
        currentBaseSha: "1111111abcdef",
        currentSpecHash: "spec-hash-1",
        liveWorktreeTreeHash: "2222222abcdef",
      },
    });

    expect(card.evidence.badge).toBe("verified_full");
    expect(card.evidence.badgeLabel).toBe("Verified (Full)");
    expect(card.evidence.adoptAllowed).toBe(true);
    expect(card.evidence.shortBaseSha).toBe("1111111");
    expect(card.evidence.shortMergedTreeHash).toBe("3333333");
    expect(card.evidence.reviewAxis).toEqual({
      verdict: "approve",
      independence: "independent",
      summary: "Clean implementation with tests.",
    });
    expect(card.recommendedOptionId).toBe("merge_local");
    expect(card.lockScreenApprovalBlocked).toBe(false);
    expect(card.blockingSummary).toEqual({
      blockedCount: 2,
      continuingCount: 2,
      impactSummary: "1 thread waiting; 2 parallel workers continuing",
    });
  });

  it("blocks adoption for contract_partial, stale, failed, unmergeable, and unverifiable runs", () => {
    expect(
      deriveEvidenceBadge(makeRun({ requestedScope: "contract_partial", adoptable: false })),
    ).toEqual({ badge: "contract_partial", adoptAllowed: false });

    expect(deriveEvidenceBadge(makeRun(), { currentBaseSha: "9999999" })).toEqual({
      badge: "stale",
      adoptAllowed: false,
    });

    expect(deriveEvidenceBadge(makeRun(), { currentSpecHash: "different-spec" })).toEqual({
      badge: "stale",
      adoptAllowed: false,
    });

    expect(deriveEvidenceBadge(makeRun(), { liveWorktreeTreeHash: "dirty-live-tree" })).toEqual({
      badge: "stale",
      adoptAllowed: false,
    });

    expect(deriveEvidenceBadge(makeRun({ status: "failed", adoptable: false }))).toEqual({
      badge: "failed",
      adoptAllowed: false,
    });

    expect(deriveEvidenceBadge(makeRun({ status: "unmergeable", adoptable: false }))).toEqual({
      badge: "unmergeable",
      adoptAllowed: false,
    });

    expect(deriveEvidenceBadge(makeRun(), { isGitRepo: false })).toEqual({
      badge: "unverifiable",
      adoptAllowed: false,
    });

    expect(deriveEvidenceBadge(null, { hasVerificationSpec: false })).toEqual({
      badge: "unconfigured",
      adoptAllowed: false,
    });
  });

  it("extracts TestDelta warning pills and forces lock-screen block + null recommendation on high-risk or untrusted decisions", () => {
    const run = makeRun({
      status: "awaiting_approval",
      adoptable: false,
      sandboxMode: "human_approved_unsandboxed",
      testDelta: {
        verificationSurfaceTouched: true,
        touchedSurfacePaths: ["apps/web/package.json"],
        upstreamLockedTestsTouched: true,
        testFilesAdded: 0,
        testFilesModified: 1,
        testFilesDeleted: 1,
        skipMarkersAdded: 2,
        skipMarkersRemoved: 0,
      },
    });
    expect(buildTestDeltaWarningPills(run.testDelta)).toEqual([
      "Surface Modified",
      "Locked Test Touched",
      "Tests Deleted",
      "Skip Added",
    ]);

    const criticalCard = mapMobileDecisionSummaryCard({
      decision: makeDecision({
        kind: "permission",
        riskLevel: "critical",
        trustLevel: "untrusted",
        recommendedOptionId: "approve_once",
      }),
      run,
    });
    expect(criticalCard.lockScreenApprovalBlocked).toBe(true);
    expect(criticalCard.requiresInteractiveReview).toBe(true);
    expect(criticalCard.recommendedOptionId).toBeNull();
    expect(criticalCard.evidence.badge).toBe("awaiting_approval");
    expect(criticalCard.evidence.adoptAllowed).toBe(false);
    expect(criticalCard.evidence.warnings).toEqual([
      "Surface Modified",
      "Locked Test Touched",
      "Tests Deleted",
      "Skip Added",
    ]);
  });

  it("enforces fail-closed interactive review on elicitation decisions when elicitation is omitted or has freeform/secret fields", () => {
    const decision = makeDecision({
      kind: "question",
      reason: "elicitation",
      sourceRefId: "elicit-1",
    });
    const pureEnumElicitation: Elicitation = {
      id: "elicit-1",
      threadId: "thread-1",
      turnId: "turn-1",
      acpRequestId: "elicit:1",
      engineGeneration: 1,
      toolCallId: "tc-1",
      sourceKind: "ask_user_question",
      delivery: "sync",
      trustLevel: "trusted",
      message: "Pick strategy",
      requestedSchema: {
        type: "object",
        properties: { strategy: { type: "string", enum: ["fast", "safe"] } },
      },
      hasSecretField: false,
      hasFreeformField: false,
      autoResolutionAt: null,
      status: "pending",
      deliveryStatus: "pending",
      responseAction: null,
      responseContent: null,
      createdAt: 100,
      resolvedAt: null,
    };

    expect(mapMobileDecisionSummaryCard({ decision }).requiresInteractiveReview).toBe(true);
    expect(
      mapMobileDecisionSummaryCard({ decision, elicitation: pureEnumElicitation })
        .requiresInteractiveReview,
    ).toBe(false);
    expect(
      mapMobileDecisionSummaryCard({
        decision,
        elicitation: { ...pureEnumElicitation, hasSecretField: true },
      }).requiresInteractiveReview,
    ).toBe(true);
  });
});
