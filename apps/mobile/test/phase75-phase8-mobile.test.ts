import {
  DEFAULT_DECISION_ON_IDLE,
  type Decision,
  EMPTY_TEST_DELTA_SUMMARY,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type IntegrationTrain,
  type VerificationRun,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  deriveEvidenceBadge,
  deriveMobileExecutionPlanSummaries,
  mapMobileDecisionSummaryCard,
  mapMobileEvidenceSummary,
} from "../src/evidence-summary.js";
import {
  createMobileShellRuntime,
  extractMobileWorkspaceSummaryFromSnapshot,
  extractSummarySnapshotSlice,
} from "../src/main.js";
import {
  createInMemorySecureStorageFallback,
  resolveNativePlugins,
} from "../src/native-plugins.js";
import {
  createMockE2eeServerSocketFactory,
  createTestHostIdentity,
} from "./server-crypto-helper.js";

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

function makeWorkspaceRun(
  overrides: Partial<WorkspaceVerificationRun> = {},
): WorkspaceVerificationRun {
  return {
    id: "ws-run-1",
    projectId: "proj-1",
    threadId: "thread-nongit",
    turnId: "turn-1",
    manifestSha256: "deadbeef12345678".repeat(4),
    fileCount: 5,
    totalBytes: 4096,
    commands: [{ id: "pytest", label: "pytest", executable: "pytest", args: [] }],
    executedCommandIds: ["pytest"],
    status: "passed",
    exitCode: 0,
    failedCommandId: null,
    logBlobSha256: null,
    logDigest: "log-ws-1",
    sandboxMode: "os_sandbox",
    startedAt: 500,
    endedAt: 600,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<Decision> = {}): Decision {
  return {
    id: "dec-1",
    projectId: "proj-1",
    threadId: "thread-1",
    kind: "question",
    status: "pending",
    trustLevel: "trusted",
    sourceRefId: "plan-1",
    riskLevel: "low",
    reason: null,
    question: "Approve contract schema?",
    options: [{ id: "approve", label: "Approve", riskLevel: "low" }],
    recommendedOptionId: "approve",
    evidence: null,
    blockingScope: {
      blockedThreadIds: ["thread-1"],
      blockedNodeIds: ["n1"],
      continuingCount: 1,
      impactSummary: "Blocks n1; 1 continuing",
    },
    defaultOnIdle: DEFAULT_DECISION_ON_IDLE,
    chosenOptionId: null,
    responseNote: null,
    createdAt: 300,
    resolvedAt: null,
    ...overrides,
  };
}

describe("Phase 7.5 & Phase 8 Mobile Evidence & 4-Point Plan Summary", () => {
  it("supports Non-Git manifest verified, stale, and unverifiable while strictly keeping adoptAllowed=false", () => {
    const wsRun = makeWorkspaceRun();

    expect(deriveEvidenceBadge(null, { isGitRepo: false })).toEqual({
      badge: "unverifiable",
      adoptAllowed: false,
    });

    expect(
      deriveEvidenceBadge(null, {
        isGitRepo: false,
        workspaceRun: wsRun,
        liveManifestSha256: wsRun.manifestSha256,
      }),
    ).toEqual({
      badge: "workspace_manifest_verified",
      adoptAllowed: false,
    });

    const verifiedSummary = mapMobileEvidenceSummary({
      workspaceRun: wsRun,
      context: {
        isGitRepo: false,
        workspaceRun: wsRun,
        liveManifestSha256: wsRun.manifestSha256,
      },
    });
    expect(verifiedSummary.badge).toBe("workspace_manifest_verified");
    expect(verifiedSummary.badgeLabel).toBe("Manifest Verified (Non-Git — No Git Adopt)");
    expect(verifiedSummary.adoptAllowed).toBe(false);
    expect(verifiedSummary.shortManifestSha256).toBe("deadbee");

    const staleSummary = mapMobileEvidenceSummary({
      workspaceRun: wsRun,
      context: {
        isGitRepo: false,
        workspaceRun: wsRun,
        liveManifestSha256: "0".repeat(64),
      },
    });
    expect(staleSummary.badge).toBe("workspace_manifest_stale");
    expect(staleSummary.badgeLabel).toBe("Manifest Stale (Non-Git)");
    expect(staleSummary.adoptAllowed).toBe(false);

    const unsandboxedWsCard = mapMobileDecisionSummaryCard({
      decision: makeDecision({ kind: "permission", riskLevel: "critical" }),
      workspaceRun: makeWorkspaceRun({
        status: "awaiting_approval",
        sandboxMode: "human_approved_unsandboxed",
      }),
      context: { isGitRepo: false },
    });
    expect(unsandboxedWsCard.lockScreenApprovalBlocked).toBe(true);
    expect(unsandboxedWsCard.evidence.adoptAllowed).toBe(false);
    expect(unsandboxedWsCard.evidence.badge).toBe("awaiting_approval");
  });

  it("maps Red→Green proof state and blocks adoption when required && !satisfied", () => {
    const okSummary = mapMobileEvidenceSummary({
      run: makeRun({
        redGreenProof: {
          required: true,
          satisfied: true,
          reproCommandIds: ["test"],
          reproTestPaths: ["src/bug.test.ts"],
          baseSha: "1111111abcdef",
          redTreeHash: "9999999abcdef",
          mergedTreeHash: "3333333abcdef",
          redExitCode: 1,
          greenExitCode: 0,
          failureReason: null,
        },
      }),
    });
    expect(okSummary.badge).toBe("verified_full");
    expect(okSummary.adoptAllowed).toBe(true);
    expect(okSummary.redGreenProof?.label).toBe("Verified (Red → Green)");
    expect(okSummary.warnings).toEqual([]);

    const failSummary = mapMobileEvidenceSummary({
      run: makeRun({
        status: "passed",
        adoptable: true,
        redGreenProof: {
          required: true,
          satisfied: false,
          reproCommandIds: ["test"],
          reproTestPaths: ["src/bug.test.ts"],
          baseSha: "1111111abcdef",
          redTreeHash: "9999999abcdef",
          mergedTreeHash: "3333333abcdef",
          redExitCode: 0,
          greenExitCode: null,
          failureReason: "red_passed_on_base",
        },
      }),
    });
    expect(failSummary.badge).toBe("failed");
    expect(failSummary.adoptAllowed).toBe(false);
    expect(failSummary.redGreenProof?.label).toBe("Red Did Not Fail");
    expect(failSummary.warnings).toContain("Red Did Not Fail");
  });

  it("derives 4-point ExecutionPlan summaries and extracts snapshot summaries in mobile main.ts", async () => {
    const plan: ExecutionPlan = {
      id: "plan-1",
      projectId: "proj-1",
      coordinatorThreadId: "coord-1",
      title: "Mobile Plan",
      goal: "Verify mobile 4-point summary",
      template: "contract_separated",
      status: "running",
      planVersion: 2,
      permissionEnvelope: {
        allowedRepoIds: ["repo-1"],
        allowWorktreeMutations: true,
        allowedVerificationSpecHashes: { "repo-1": "spec-1" },
        extraAllowedCommands: [],
      },
      revision: 1,
      createdAt: 100,
      updatedAt: 500,
    };
    const nodes: ExecutionPlanNode[] = [
      {
        planId: "plan-1",
        nodeId: "n1",
        stage: "contract",
        title: "Contract",
        prompt: "Write contract",
        repoId: "repo-1",
        dependsOn: [],
        scopeHints: [],
        lockUpstreamTests: false,
        lockedTestPaths: ["test/a.test.ts"],
        requestedSlot: "implement",
        assignedThreadId: "t-1",
        status: "verified",
        verifiedRunId: "r-1",
      },
      {
        planId: "plan-1",
        nodeId: "n2",
        stage: "implement",
        title: "Implement",
        prompt: "Implement feature",
        repoId: "repo-1",
        dependsOn: ["n1"],
        scopeHints: [],
        lockUpstreamTests: true,
        lockedTestPaths: ["test/a.test.ts"],
        requestedSlot: "implement",
        assignedThreadId: "t-2",
        status: "running",
        verifiedRunId: null,
      },
    ];
    const decision = makeDecision({
      id: "dec-plan",
      sourceRefId: "plan-1",
      question: "Confirm API timeout value?",
    });
    const wsRun = makeWorkspaceRun();
    const train: IntegrationTrain = {
      id: "train-1",
      projectId: "proj-1",
      repoId: "repo-1",
      planId: "plan-1",
      targetNodeId: "audit-1",
      members: [{ threadId: "t-2", checkpointRef: "refs/anyprojects/checkpoints/t-2/1" }],
      baseRef: "refs/heads/main",
      baseSha: "1111111",
      combinedTreeHash: "2222222",
      verifiedCommitSha: "3333333",
      verificationRunId: "vr-train-1",
      specHash: "spec-1",
      adoptable: true,
      conflictingThreadId: null,
      conflictingFiles: [],
      prUrl: null,
      adoptedCommit: null,
      status: "passed",
      createdAt: 400,
      updatedAt: 500,
    };

    const planSummaries = deriveMobileExecutionPlanSummaries(
      { [plan.id]: plan },
      { [plan.id]: nodes },
      { [decision.id]: decision },
    );
    expect(planSummaries).toHaveLength(1);
    expect(planSummaries[0]).toMatchObject({
      planId: "plan-1",
      goal: "Verify mobile 4-point summary",
      verifiedCount: 1,
      totalCount: 2,
      nextDecisionId: "dec-plan",
      nextDecisionQuestion: "Confirm API timeout value?",
    });
    expect(planSummaries[0]?.progressLabel).toContain("implement");
    expect(planSummaries[0]?.progressLabel).toContain("Verified 1 / 2");

    const snapshotFrame = {
      t: "snapshot",
      epoch: "ep-1",
      seq: 1,
      state: {
        executionPlans: { [plan.id]: plan },
        executionPlanNodes: { [plan.id]: nodes },
        decisions: { [decision.id]: decision },
        workspaceVerificationRuns: { [wsRun.id]: wsRun },
        integrationTrains: { [train.id]: train },
        verificationRuns: {},
        reviewVerdicts: {},
      },
    };
    const extracted = extractMobileWorkspaceSummaryFromSnapshot(snapshotFrame, {
      [wsRun.threadId]: wsRun.manifestSha256,
    });
    expect(extracted.plans).toHaveLength(1);
    expect(extracted.plans[0]?.goal).toBe("Verify mobile 4-point summary");
    expect(extracted.nonGitEvidence).toHaveLength(1);
    expect(extracted.nonGitEvidence[0]?.evidence.badgeLabel).toBe(
      "Manifest Verified (Non-Git — No Git Adopt)",
    );
    expect(extracted.nonGitEvidence[0]?.evidence.adoptAllowed).toBe(false);
    expect(extracted.integrationTrains[0]?.status).toBe("passed");
    expect(extracted.decisions[0]?.decisionId).toBe("dec-plan");

    // Non-Git workspace verification permission decision receives workspaceRun + non-Git context (Claude F6)
    const wsAwaitingRun: WorkspaceVerificationRun = {
      ...wsRun,
      id: "ws-await-1",
      status: "awaiting_approval",
      sandboxMode: "human_approved_unsandboxed",
    };
    const wsPermDec = makeDecision({
      id: "dec-ws-perm",
      threadId: wsRun.threadId,
      kind: "permission",
      sourceRefId: wsAwaitingRun.id,
      riskLevel: "critical",
      reason: "os_sandbox_unavailable",
      question: "Approve UNSANDBOXED workspace verification?",
      recommendedOptionId: null,
      evidence: { summary: "os_sandbox_unavailable" },
    });
    const wsExtracted = extractMobileWorkspaceSummaryFromSnapshot({
      ...snapshotFrame,
      state: {
        ...snapshotFrame.state,
        workspaceVerificationRuns: { [wsAwaitingRun.id]: wsAwaitingRun },
        decisions: { [wsPermDec.id]: wsPermDec },
      },
    });
    expect(wsExtracted.decisions[0]?.evidence.badge).toBe("awaiting_approval");
    expect(wsExtracted.decisions[0]?.lockScreenApprovalBlocked).toBe(true);

    // Verify runtime tracks latest workspace summary when snapshot arrives over E2EE socket
    const identity = await createTestHostIdentity("host_p8_1", "Phase 8 Mac");
    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_p8",
      expectedTicketSecret: "sec_p8",
    });
    const secureStorage = createInMemorySecureStorageFallback();
    const plugins = await resolveNativePlugins({ secureStorage });
    const runtime = await createMobileShellRuntime({
      createRawSocket: server.createRawSocket,
      plugins,
    });
    expect(runtime.getLatestWorkspaceSummary()).toBeNull();
    await runtime.vault.beginPairing({
      v: 1,
      hostId: identity.hostId,
      hostName: identity.hostName,
      hostPubKey: identity.hostPubKey,
      ticketId: "tkt_p8",
      ticketSecret: "sec_p8",
      expiresAt: Date.now() + 60_000,
      suggestedDeviceName: "iPhone",
      scope: "full",
      routes: [{ kind: "tailscale", wsUrl: "wss://mac.ts.net/ws", label: "Tailscale" }],
    });
    const createSocket = runtime.bridge.createSocket;
    if (!createSocket) {
      throw new Error("Expected mobile bridge createSocket");
    }
    const ws = createSocket("ws://127.0.0.1:43120/ws");
    await new Promise<void>((resolveOpen) => {
      ws.onopen = () => resolveOpen();
    });
    await server.sessions[0]?.sendEncryptedFromServer(JSON.stringify(snapshotFrame));
    await vi.waitFor(() => {
      expect(runtime.getLatestWorkspaceSummary()).not.toBeNull();
    });
    const latestWithoutLive = runtime.getLatestWorkspaceSummary();
    expect(latestWithoutLive?.plans[0]?.goal).toBe("Verify mobile 4-point summary");
    // Without liveManifestSha256ByThread, Non-Git evidence fails closed to stale instead of assuming fresh
    expect(latestWithoutLive?.nonGitEvidence[0]?.evidence.badgeLabel).toBe(
      "Manifest Stale (Non-Git)",
    );
    expect(latestWithoutLive?.nonGitEvidence[0]?.evidence.adoptAllowed).toBe(false);

    await server.sessions[0]?.sendEncryptedFromServer(
      JSON.stringify({
        ...snapshotFrame,
        state: {
          ...snapshotFrame.state,
          liveManifestSha256ByThread: { [wsRun.threadId]: wsRun.manifestSha256 },
        },
      }),
    );
    await vi.waitFor(() => {
      expect(runtime.getLatestWorkspaceSummary()?.nonGitEvidence[0]?.evidence.badgeLabel).toBe(
        "Manifest Verified (Non-Git — No Git Adopt)",
      );
    });
    expect(runtime.getLatestWorkspaceSummary()?.nonGitEvidence[0]?.evidence.adoptAllowed).toBe(
      false,
    );

    // Slim snapshot slice drops bulky history fields while preserving live manifest refresh support
    const slimSlice = extractSummarySnapshotSlice({
      ...snapshotFrame,
      state: {
        ...snapshotFrame.state,
        items: { "msg-huge": { kind: "message", text: "x".repeat(50_000) } },
        timeline: { "th-1": ["msg-huge"] },
        threads: { "th-1": { id: "th-1" } },
      },
    });
    const slimState = slimSlice["state"] as Record<string, unknown>;
    expect(slimState["items"]).toBeUndefined();
    expect(slimState["timeline"]).toBeUndefined();
    expect(slimState["threads"]).toBeUndefined();
    expect(slimState["executionPlans"]).toBeDefined();

    await server.sessions[0]?.sendEncryptedFromServer(
      JSON.stringify({
        t: "system",
        event: {
          type: "LiveWorkspaceManifestUpdated",
          threadId: wsRun.threadId,
          manifestSha256: "0".repeat(64),
        },
      }),
    );
    await vi.waitFor(() => {
      expect(runtime.getLatestWorkspaceSummary()?.nonGitEvidence[0]?.evidence.badgeLabel).toBe(
        "Manifest Stale (Non-Git)",
      );
    });
    await runtime.stop();
  });
});
