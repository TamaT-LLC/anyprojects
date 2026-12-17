import { describe, expect, it } from "vitest";
import type { ClientCommandPayload, Command } from "./commands.js";
import type { Project } from "./domain.js";
import { EVIDENCE_EVENT_VERSIONS, type OutboxEffect } from "./events.js";
import {
  computeWorkspaceManifestHash,
  type Decision,
  deriveExecutionPlanFourPointSummary,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type IntegrationTrain,
  type RedGreenProof,
  type WorkspaceManifestEntry,
  type WorkspaceVerificationRun,
} from "./evidence.js";
import {
  matchesExtraAllowedCommands,
  tokenizeSingleShellFreeCommand,
} from "./permission-envelope.js";
import type { ProjectionOp, WorkspaceProjectionSnapshot } from "./protocol.js";
import {
  authorizeDecisionResolution,
  isCommandAllowedForRemoteScope,
  REMOTE_COMMAND_ACCESS,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
} from "./remote.js";
import { type RoutingRecommendation, resolveWorkerRoute } from "./routing.js";

describe("Phase 7.5 PermissionEnvelope tokenizer and matcher", () => {
  it("tokenizes valid single shell-free commands across string, array, and object rawInput forms", () => {
    expect(tokenizeSingleShellFreeCommand("pnpm test --filter @anyprojects/contracts")).toEqual([
      "pnpm",
      "test",
      "--filter",
      "@anyprojects/contracts",
    ]);
    expect(
      tokenizeSingleShellFreeCommand("vitest run 'src/a b.test.ts' \"--reporter=dot\""),
    ).toEqual(["vitest", "run", "src/a b.test.ts", "--reporter=dot"]);
    expect(tokenizeSingleShellFreeCommand(["cargo", "test", "--package", "core"])).toEqual([
      "cargo",
      "test",
      "--package",
      "core",
    ]);
    expect(tokenizeSingleShellFreeCommand({ command: "go test ./pkg/..." })).toEqual([
      "go",
      "test",
      "./pkg/...",
    ]);
    expect(tokenizeSingleShellFreeCommand({ cmd: "pytest -k unit" })).toEqual([
      "pytest",
      "-k",
      "unit",
    ]);
    expect(tokenizeSingleShellFreeCommand({ executable: "pnpm", args: ["lint", "."] })).toEqual([
      "pnpm",
      "lint",
      ".",
    ]);
    expect(tokenizeSingleShellFreeCommand({ argv: ["npm", "run", "build"] })).toEqual([
      "npm",
      "run",
      "build",
    ]);
  });

  it("rejects shell metacharacters, chaining, redirection, expansion, globs, newlines, and unclosed quotes", () => {
    const rejectedInputs: unknown[] = [
      "",
      "   ",
      null,
      undefined,
      123,
      {},
      { path: "package.json" },
      { command: "pnpm test", shell: true },
      "pnpm test; rm -rf /",
      "pnpm test && whoami",
      "pnpm test || true",
      "pnpm test | cat",
      "echo `id`",
      "echo $HOME",
      "echo $(whoami)",
      "pnpm test > out.txt",
      "pnpm test < in.txt",
      "pnpm test\nrm -rf /",
      "pnpm test\rrm -rf /",
      "ls *.ts",
      "ls file?.ts",
      "ls [ab].ts",
      "pnpm 'unclosed",
      'pnpm "unclosed',
      "pnpm trailing\\",
      ["pnpm", "test;bad"],
      ["pnpm", "test*.ts"],
      { executable: "pnpm", args: ["test", "$ENV"] },
    ];

    for (const input of rejectedInputs) {
      expect(tokenizeSingleShellFreeCommand(input)).toBeNull();
    }
  });

  it("matches executable + argsPrefix token-for-token on raw untruncated input", () => {
    const rules = [{ executable: "pnpm", argsPrefix: ["test"] }] as const;

    expect(matchesExtraAllowedCommands("pnpm test", rules)).toBe(true);
    expect(matchesExtraAllowedCommands("pnpm test -- --run src/a.test.ts", rules)).toBe(true);
    expect(matchesExtraAllowedCommands("pnpm testing", rules)).toBe(false);
    expect(matchesExtraAllowedCommands("npm test", rules)).toBe(false);
    expect(matchesExtraAllowedCommands("pnpm test && rm -rf /", rules)).toBe(false);

    // Raw untruncated input beyond 500 chars still enforces both match and metacharacter rejection.
    const longSafeArg = "a".repeat(600);
    expect(matchesExtraAllowedCommands(`pnpm test --filter ${longSafeArg}`, rules)).toBe(true);
    expect(matchesExtraAllowedCommands(`pnpm test --filter ${longSafeArg};id`, rules)).toBe(false);
  });
});

describe("Phase 8 WorkspaceManifestHash and ExecutionPlan 4-point summary", () => {
  it("computes deterministic manifest hashes independent of entry order", () => {
    const a: WorkspaceManifestEntry = {
      path: "src/index.ts",
      sha256: "a".repeat(64),
      size: 120,
      executable: false,
    };
    const b: WorkspaceManifestEntry = {
      path: "bin/run.sh",
      sha256: "b".repeat(64),
      size: 48,
      executable: true,
    };

    const h1 = computeWorkspaceManifestHash([a, b]);
    const h2 = computeWorkspaceManifestHash([b, a]);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h2).toBe(h1);

    const hChangedExec = computeWorkspaceManifestHash([{ ...a }, { ...b, executable: false }]);
    expect(hChangedExec).not.toBe(h1);
  });

  it("derives the 4-point ExecutionPlan summary across states and pending decisions", () => {
    const basePlan: ExecutionPlan = {
      id: "plan-1",
      projectId: "proj-1",
      coordinatorThreadId: "coord-1",
      title: "Implement auth + audit",
      goal: "Add token validation and audit tests",
      template: "contract_separated",
      status: "running",
      planVersion: 2,
      linkedPrUrlsByRepoId: { "repo-1": "https://github.com/org/repo/pull/1" },
      permissionEnvelope: {
        allowedRepoIds: ["repo-1"],
        allowWorktreeMutations: true,
        allowedVerificationSpecHashes: { "repo-1": "f".repeat(64) },
        extraAllowedCommands: [],
      },
      revision: 1,
      createdAt: 100,
      updatedAt: 200,
    };

    const nodes: ExecutionPlanNode[] = [
      {
        planId: "plan-1",
        nodeId: "n1",
        stage: "contract",
        title: "Contract tests",
        prompt: "Write contract tests",
        repoId: "repo-1",
        dependsOn: [],
        scopeHints: ["src/auth.test.ts"],
        lockUpstreamTests: false,
        lockedTestPaths: ["src/auth.test.ts"],
        requestedSlot: "implement",
        assignedThreadId: "w-1",
        status: "verified",
        verifiedRunId: "vr-1",
        proofMode: "red_green",
        reproCommandIds: ["test"],
      },
      {
        planId: "plan-1",
        nodeId: "n2",
        stage: "implement",
        title: "Implement fix",
        prompt: "Fix bug",
        repoId: "repo-1",
        dependsOn: ["n1"],
        scopeHints: ["src/auth.ts"],
        lockUpstreamTests: true,
        lockedTestPaths: ["src/auth.test.ts"],
        requestedSlot: "implement",
        assignedThreadId: "w-2",
        status: "blocked",
        verifiedRunId: null,
      },
      {
        planId: "plan-1",
        nodeId: "n3",
        stage: "audit",
        title: "Audit",
        prompt: "Review",
        repoId: "repo-1",
        dependsOn: ["n2"],
        scopeHints: [],
        lockUpstreamTests: false,
        lockedTestPaths: [],
        requestedSlot: "review",
        assignedThreadId: null,
        status: "pending",
        verifiedRunId: null,
      },
    ];

    const repairDecision: Decision = {
      id: "dec-repair",
      projectId: "proj-1",
      threadId: "w-2",
      kind: "repair_exhausted",
      status: "pending",
      trustLevel: "trusted",
      sourceRefId: "vr-2",
      reason: "max_attempts_reached",
      question: "Auto-repair reached max attempts for auth fix. How to proceed?",
      options: [{ id: "steer", label: "Steer worker", riskLevel: "low" }],
      recommendedOptionId: "steer",
      evidence: null,
      blockingScope: {
        blockedThreadIds: ["w-2"],
        blockedNodeIds: ["n2", "n3"],
        continuingCount: 0,
        impactSummary: "Blocks implement and audit",
      },
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: 300,
      resolvedAt: null,
    };

    const adoptDecision: Decision = {
      ...repairDecision,
      id: "dec-adopt",
      threadId: "w-1",
      kind: "adopt",
      createdAt: 250,
      question: "Adopt w-1?",
      blockingScope: {
        blockedThreadIds: [],
        blockedNodeIds: [],
        continuingCount: 1,
        impactSummary: "Ready to adopt",
      },
    };

    const blockedSummary = deriveExecutionPlanFourPointSummary(
      { ...basePlan, status: "blocked" },
      nodes,
      [adoptDecision, repairDecision],
    );
    expect(blockedSummary.planId).toBe("plan-1");
    expect(blockedSummary.goal).toBe("Add token validation and audit tests");
    expect(blockedSummary.verifiedCount).toBe(1);
    expect(blockedSummary.totalCount).toBe(3);
    expect(blockedSummary.isBlocked).toBe(true);
    expect(blockedSummary.blockedNodeIds).toEqual(["n2", "n3"]);
    // repair_exhausted has higher priority than adopt even when created later
    expect(blockedSummary.nextDecisionId).toBe("dec-repair");
    expect(blockedSummary.nextDecisionQuestion).toBe(repairDecision.question);

    const runningNodes = nodes.map((n) =>
      n.nodeId === "n2" ? { ...n, status: "running" as const } : n,
    );
    const runningSummary = deriveExecutionPlanFourPointSummary(basePlan, runningNodes, []);
    expect(runningSummary.isBlocked).toBe(false);
    expect(runningSummary.activeStages).toEqual(["implement"]);
    expect(runningSummary.progressLabel).toContain("implement");
    expect(runningSummary.progressLabel).toContain("Verified 1 / 3");
    expect(runningSummary.nextDecisionId).toBeNull();
  });
});

describe("Phase 8 slotProfileOverrides routing and remote authorization", () => {
  it("promotes slotProfileOverrides[slot] while honoring explicit profileId, circuit breakers, and review independence", () => {
    const overridden = resolveWorkerRoute({
      role: "implement",
      preset: "balanced",
      defaultWorkerEngine: "codex",
      slotProfileOverrides: {
        implement: "impl-claude-max",
      },
    });
    expect(overridden.ok).toBe(true);
    if (overridden.ok) {
      expect(overridden.routing.profileId).toBe("impl-claude-max");
      expect(overridden.routing.engine).toBe("claude");
    }

    // Explicit profileId still wins over slotProfileOverrides
    const explicitWins = resolveWorkerRoute({
      role: "implement",
      preset: "balanced",
      defaultWorkerEngine: "codex",
      profileId: "impl-grok-high",
      slotProfileOverrides: {
        implement: "impl-claude-max",
      },
    });
    expect(explicitWins.ok).toBe(true);
    if (explicitWins.ok) {
      expect(explicitWins.routing.profileId).toBe("impl-grok-high");
    }

    // Circuit breaker open on overridden engine falls back to next eligible candidate
    const breakerFallback = resolveWorkerRoute({
      role: "implement",
      preset: "balanced",
      defaultWorkerEngine: "codex",
      slotProfileOverrides: {
        implement: "impl-claude-max",
      },
      engineCircuits: {
        claude: {
          engine: "claude",
          state: "open",
          consecutiveQuotaErrors: 3,
          openedAt: 1_000,
          cooldownUntil: 60_000,
          lastError: "quota",
        },
      },
      nowMs: 10_000,
    });
    expect(breakerFallback.ok).toBe(true);
    if (breakerFallback.ok) {
      expect(breakerFallback.routing.engine).toBe("codex");
      expect(breakerFallback.routing.skipped.some((s) => s.profileId === "impl-claude-max")).toBe(
        true,
      );
    }

    // Independent review family separation rejects an override from the author's family
    const reviewSeparation = resolveWorkerRoute({
      role: "review",
      preset: "balanced",
      defaultWorkerEngine: "codex",
      authorFamilies: ["anthropic"],
      requireIndependentReview: true,
      slotProfileOverrides: {
        review: "review-claude-high",
      },
    });
    expect(reviewSeparation.ok).toBe(true);
    if (reviewSeparation.ok) {
      expect(reviewSeparation.routing.family).not.toBe("anthropic");
      expect(reviewSeparation.routing.independence).toBe("independent");
      expect(
        reviewSeparation.routing.skipped.some(
          (s) => s.profileId === "review-claude-high" && s.reason === "separation_conflict",
        ),
      ).toBe(true);
    }
  });

  it("rejects routing_recommendation decisions for supervisor scope and enforces full scope on new Phase 8 client commands", () => {
    const supRejected = authorizeDecisionResolution({
      scope: "supervisor",
      kind: "question",
      decisionReason: "routing_recommendation",
    });
    expect(supRejected.allowed).toBe(false);
    if (!supRejected.allowed) {
      expect(supRejected.code).toBe(REMOTE_SCOPE_FORBIDDEN_ERROR_CODE);
    }

    expect(
      authorizeDecisionResolution({
        scope: "full",
        kind: "question",
        decisionReason: "routing_recommendation",
      }),
    ).toEqual({ allowed: true });

    expect(
      authorizeDecisionResolution({
        scope: "local",
        kind: "question",
        decisionReason: "routing_recommendation",
      }),
    ).toEqual({ allowed: true });

    expect(REMOTE_COMMAND_ACCESS.RunIntegrationTrain).toBe("full");
    expect(REMOTE_COMMAND_ACCESS.RunWorkspaceVerification).toBe("full");
    expect(isCommandAllowedForRemoteScope("RunIntegrationTrain", "supervisor")).toBe(false);
    expect(isCommandAllowedForRemoteScope("RunIntegrationTrain", "full")).toBe(true);
    expect(isCommandAllowedForRemoteScope("RunWorkspaceVerification", "supervisor")).toBe(false);
    expect(isCommandAllowedForRemoteScope("RunWorkspaceVerification", "full")).toBe(true);
  });

  it("type-checks Phase 8 contracts, events, outbox effects, and snapshot fields", () => {
    const project: Project = {
      id: "p1",
      name: "Demo",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
      autoFailoverEnabled: true,
      maxConcurrentWorkers: 4,
      maxAutonomousTurns: 6,
      worktreeSetupScript: null,
      slotProfileOverrides: { implement: "impl-claude-max" },
      createdAt: 1,
      updatedAt: 2,
    };
    expect(project.slotProfileOverrides?.implement).toBe("impl-claude-max");

    const rec: RoutingRecommendation = {
      id: "rec-1",
      projectId: "p1",
      repoId: "r1",
      slot: "implement",
      currentProfileId: "impl-codex-high",
      recommendedProfileId: "impl-claude-max",
      recommendedEngine: "claude",
      recommendedFamily: "anthropic",
      sampleSize: 20,
      slotSampleSize: 12,
      pairedArenaCount: 4,
      rawPassRate: 0.9,
      currentAdjustedScore: 0.65,
      recommendedAdjustedScore: 0.85,
      advantageScore: 0.2,
      summary: "Claude max outperformed codex high on implement slot",
      computedAt: 1000,
    };
    expect(rec.advantageScore).toBe(0.2);

    const proof: RedGreenProof = {
      required: true,
      satisfied: true,
      reproCommandIds: ["test"],
      reproTestPaths: ["src/bug.test.ts"],
      baseSha: "a".repeat(40),
      redTreeHash: "b".repeat(40),
      mergedTreeHash: "c".repeat(40),
      redExitCode: 1,
      greenExitCode: 0,
      failureReason: null,
    };
    expect(proof.satisfied).toBe(true);

    const train: IntegrationTrain = {
      id: "train-1",
      projectId: "p1",
      repoId: "r1",
      planId: "plan-1",
      targetNodeId: "audit-1",
      members: [{ threadId: "w1", checkpointRef: "refs/anyprojects/checkpoints/w1/t1" }],
      baseRef: "refs/heads/main",
      baseSha: "a".repeat(40),
      combinedTreeHash: "d".repeat(40),
      verifiedCommitSha: "e".repeat(40),
      verificationRunId: "vr-1",
      specHash: "f".repeat(64),
      adoptable: true,
      conflictingThreadId: null,
      conflictingFiles: [],
      prUrl: null,
      adoptedCommit: null,
      status: "passed",
      createdAt: 10,
      updatedAt: 20,
    };

    const wsRun: WorkspaceVerificationRun = {
      id: "ws-run-1",
      projectId: "p1",
      threadId: "w-nongit",
      turnId: "turn-1",
      manifestSha256: "1".repeat(64),
      fileCount: 3,
      totalBytes: 1024,
      commands: [{ id: "test", label: "pytest", executable: "pytest", args: [] }],
      executedCommandIds: ["test"],
      status: "passed",
      exitCode: 0,
      failedCommandId: null,
      logBlobSha256: null,
      logDigest: "2".repeat(64),
      sandboxMode: "os_sandbox",
      startedAt: 10,
      endedAt: 20,
    };

    const trainEffect: OutboxEffect = {
      id: "ob-train",
      projectId: "p1",
      effectType: "RUN_INTEGRATION_TRAIN",
      idempotencyClass: "at-most-once",
      payload: { trainId: train.id, repoId: "r1", threadIds: ["w1"] },
    };
    const wsEffect: OutboxEffect = {
      id: "ob-ws",
      projectId: "p1",
      effectType: "RUN_WORKSPACE_VERIFICATION",
      idempotencyClass: "at-most-once",
      payload: {
        runId: wsRun.id,
        threadId: wsRun.threadId,
        turnId: wsRun.turnId,
        commands: wsRun.commands,
      },
    };
    expect(trainEffect.idempotencyClass).toBe("at-most-once");
    expect(wsEffect.idempotencyClass).toBe("at-most-once");
    expect(EVIDENCE_EVENT_VERSIONS.IntegrationTrainUpdated).toBe(1);
    expect(EVIDENCE_EVENT_VERSIONS.WorkspaceVerificationRecorded).toBe(1);

    const ops: ProjectionOp[] = [
      { op: "integrationTrain.upserted", train },
      { op: "workspaceVerificationRun.upserted", run: wsRun },
    ];
    const snapshot: Partial<WorkspaceProjectionSnapshot> = {
      integrationTrains: { [train.id]: train },
      workspaceVerificationRuns: { [wsRun.id]: wsRun },
    };
    const clientCmd: ClientCommandPayload = {
      type: "RunVerification",
      projectId: "p1",
      threadId: "w1",
      proofMode: "red_green",
      reproCommandIds: ["test"],
    };
    const internalCmd: Command = {
      type: "RecordCrossRepoLinkedPrs",
      projectId: "p1",
      planId: "plan-1",
      linkedPrUrlsByRepoId: { "repo-1": "https://github.com/org/repo/pull/1" },
    };
    expect(ops).toHaveLength(2);
    expect(snapshot.integrationTrains?.[train.id]?.adoptable).toBe(true);
    expect(clientCmd.type).toBe("RunVerification");
    expect(internalCmd.type).toBe("RecordCrossRepoLinkedPrs");
  });
});
