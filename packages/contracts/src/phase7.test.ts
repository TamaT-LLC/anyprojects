import { describe, expect, it } from "vitest";
import {
  DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  normalizePushSubscriptionFilter,
} from "./companion-e2ee.js";
import type { DesktopNotificationEvent } from "./daemon.js";
import {
  DEFAULT_PROJECT_AUTO_REPAIR_ENABLED,
  DEFAULT_PROJECT_MAX_REPAIR_ATTEMPTS,
  newConversation,
  type Project,
  resolveProjectRepairSettings,
  resolveThreadEvidenceFields,
  type Thread,
  type TurnTriggerKind,
} from "./domain.js";
import { EVIDENCE_EVENT_REGISTRY, EVIDENCE_EVENT_VERSIONS, type OutboxEffect } from "./events.js";
import {
  canonicalJsonStringify,
  computeVerificationSpecHash,
  DEFAULT_DECISION_ON_IDLE,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type DecisionKind,
  MAX_PLAN_DEPTH,
  MAX_PLAN_NODES,
  type RepositoryVerificationSpec,
  sha256Hex,
  type VerificationCommandSpec,
} from "./evidence.js";
import type { ProjectionOp, WorkspaceProjectionSnapshot } from "./protocol.js";
import {
  authorizeDecisionResolution,
  isCommandAllowedForRemoteScope,
  LOCAL_WS_TOKEN_HEADER,
  LOCAL_WS_TOKEN_PREFIX,
  LOCAL_WS_TOKEN_QUERY_PARAM,
  REMOTE_COMMAND_ACCESS,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
} from "./remote.js";

async function webCryptoSha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("pure-TS SHA-256 and computeVerificationSpecHash", () => {
  it("matches NIST FIPS 180-4 vectors and Web Crypto SHA-256 across ASCII, UTF-8, and emoji", async () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );

    const samples = [
      "anyprojects verification spec",
      "日本語と絵文字🚀✨を含む正規化JSON",
      "a".repeat(256),
      JSON.stringify({ z: 1, a: [true, null, "x"], m: { k: "v" } }),
    ];
    for (const sample of samples) {
      expect(sha256Hex(sample)).toBe(await webCryptoSha256Hex(sample));
    }
  });

  it("produces deterministic canonical hashes independent of object key order or repo metadata", async () => {
    const cmdA: VerificationCommandSpec = {
      id: "typecheck",
      label: "pnpm typecheck",
      executable: "pnpm",
      args: ["typecheck"],
      stages: ["contract", "implement"],
      networkMode: "none",
      timeoutMs: 120_000,
    };
    const cmdAReordered = {
      timeoutMs: 120_000,
      networkMode: "none",
      stages: ["contract", "implement"],
      args: ["typecheck"],
      executable: "pnpm",
      label: "pnpm typecheck",
      id: "typecheck",
      envAllowlist: undefined,
    } as unknown as VerificationCommandSpec;

    const hash1 = computeVerificationSpecHash({
      commands: [cmdA],
      surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
      testGlobs: DEFAULT_TEST_FILE_GLOBS,
    });
    const hash2 = computeVerificationSpecHash({
      commands: [cmdAReordered],
      surfaceGlobs: [...DEFAULT_VERIFICATION_SURFACE_GLOBS],
      testGlobs: [...DEFAULT_TEST_FILE_GLOBS],
    });
    const fullSpec: RepositoryVerificationSpec = {
      repoId: "repo-1",
      projectId: "proj-1",
      commands: [cmdA],
      surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
      testGlobs: DEFAULT_TEST_FILE_GLOBS,
      specHash: hash1,
      updatedAt: 9_999_999,
    };
    const hash3 = computeVerificationSpecHash(fullSpec);

    expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    expect(hash2).toBe(hash1);
    expect(hash3).toBe(hash1);

    const expectedCanonical = canonicalJsonStringify({
      commands: [cmdA],
      surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
      testGlobs: DEFAULT_TEST_FILE_GLOBS,
    });
    expect(hash1).toBe(await webCryptoSha256Hex(expectedCanonical));

    const modified = computeVerificationSpecHash({
      commands: [{ ...cmdA, args: ["test"] }],
      surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
      testGlobs: DEFAULT_TEST_FILE_GLOBS,
    });
    expect(modified).not.toBe(hash1);
  });

  it("includes exact spec §2.1 default surface and test file globs", () => {
    expect(DEFAULT_VERIFICATION_SURFACE_GLOBS).toContain("**/package.json");
    expect(DEFAULT_VERIFICATION_SURFACE_GLOBS).toContain("pnpm-lock.yaml");
    expect(DEFAULT_VERIFICATION_SURFACE_GLOBS).toContain("**/vitest.config.*");
    expect(DEFAULT_VERIFICATION_SURFACE_GLOBS).toContain(".github/**");
    expect(DEFAULT_VERIFICATION_SURFACE_GLOBS).toContain("**/tools/**");
    expect(DEFAULT_VERIFICATION_SURFACE_GLOBS).toHaveLength(36);
    expect(Object.isFrozen(DEFAULT_VERIFICATION_SURFACE_GLOBS)).toBe(true);

    expect(DEFAULT_TEST_FILE_GLOBS).toEqual([
      "**/*.test.*",
      "**/*.spec.*",
      "**/*_test.*",
      "**/test_*.py",
      "**/*Test.java",
      "**/*Tests.java",
      "**/*Test.kt",
      "**/test/**",
      "**/tests/**",
      "**/__tests__/**",
    ]);
    expect(Object.isFrozen(DEFAULT_TEST_FILE_GLOBS)).toBe(true);
  });
});

describe("Phase 7 domain defaults, notifications, and event registry", () => {
  it("defaults legacy Project and Thread fields gracefully", () => {
    expect(DEFAULT_PROJECT_AUTO_REPAIR_ENABLED).toBe(false);
    expect(DEFAULT_PROJECT_MAX_REPAIR_ATTEMPTS).toBe(2);
    expect(resolveProjectRepairSettings(undefined)).toEqual({
      autoRepairEnabled: false,
      maxRepairAttempts: 2,
    });
    const legacyProject = {
      id: "p1",
      name: "Legacy",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
      autoFailoverEnabled: true,
      maxConcurrentWorkers: 4,
      maxAutonomousTurns: 6,
      worktreeSetupScript: null,
      createdAt: 1,
      updatedAt: 1,
    } satisfies Project;
    expect(resolveProjectRepairSettings(legacyProject)).toEqual({
      autoRepairEnabled: false,
      maxRepairAttempts: 2,
    });
    expect(resolveProjectRepairSettings({ autoRepairEnabled: true, maxRepairAttempts: 3 })).toEqual(
      {
        autoRepairEnabled: true,
        maxRepairAttempts: 3,
      },
    );

    const conv = newConversation(
      { id: "t1", projectId: "p1", preferredEngine: "claude", title: "Coord", role: "coordinator" },
      100,
    );
    expect(conv.repairAttemptsSinceUser).toBe(0);
    expect(conv.pendingVerificationTurnId).toBeNull();
    expect(conv.planId).toBeNull();
    expect(conv.planNodeId).toBeNull();

    const legacyThread: Partial<Thread> = {};
    expect(resolveThreadEvidenceFields(legacyThread)).toEqual({
      repairAttemptsSinceUser: 0,
      pendingVerificationTurnId: null,
      planId: null,
      planNodeId: null,
    });
    expect(
      resolveThreadEvidenceFields({
        repairAttemptsSinceUser: 2,
        pendingVerificationTurnId: "turn-1",
        planId: "plan-1",
        planNodeId: "node-1",
      }),
    ).toEqual({
      repairAttemptsSinceUser: 2,
      pendingVerificationTurnId: "turn-1",
      planId: "plan-1",
      planNodeId: "node-1",
    });

    const triggers: readonly TurnTriggerKind[] = ["verification_repair", "coordinator_steer"];
    expect(triggers).toHaveLength(2);
    expect(MAX_PLAN_NODES).toBe(8);
    expect(MAX_PLAN_DEPTH).toBe(3);
    expect(DEFAULT_DECISION_ON_IDLE).toBe("hold_blocked_continue_others");
  });

  it("defaults new PushSubscriptionFilter booleans to true and supports decision notifications", () => {
    expect(DEFAULT_PUSH_SUBSCRIPTION_FILTER.decisionRequested).toBe(true);
    expect(DEFAULT_PUSH_SUBSCRIPTION_FILTER.verificationReady).toBe(true);
    expect(
      normalizePushSubscriptionFilter({
        untrustedApproval: true,
        permissionRequested: false,
        workerFinished: true,
        workerFailed: true,
        quotaFailover: true,
        reminderTriggered: true,
        conflictDetected: false,
      }),
    ).toEqual({
      untrustedApproval: true,
      permissionRequested: false,
      workerFinished: true,
      workerFailed: true,
      quotaFailover: true,
      reminderTriggered: true,
      conflictDetected: false,
      decisionRequested: true,
      verificationReady: true,
    });

    const event: DesktopNotificationEvent = {
      id: "notif-1",
      kind: "decision_requested",
      projectId: "p1",
      threadId: "t1",
      decisionId: "dec-1",
      verificationRunId: "run-1",
      riskLevel: "critical",
      requiresInteractiveReview: true,
      title: "Approval needed",
      body: "Verification requires unsandboxed approval",
      createdAt: 1000,
    };
    expect(event.kind).toBe("decision_requested");
    expect(event.requiresInteractiveReview).toBe(true);
  });

  it("registers all 21 Phase 7/7.5/8 domain events at version 1 and RUN_VERIFICATION as at-most-once", () => {
    expect(Object.keys(EVIDENCE_EVENT_VERSIONS)).toHaveLength(21);
    expect(EVIDENCE_EVENT_REGISTRY).toHaveLength(21);
    for (const entry of EVIDENCE_EVENT_REGISTRY) {
      expect(entry.currentVersion).toBe(1);
    }

    const effect: OutboxEffect = {
      id: "ob-1",
      projectId: "p1",
      effectType: "RUN_VERIFICATION",
      idempotencyClass: "at-most-once",
      payload: {
        runId: "run-1",
        repoId: "repo-1",
        threadId: "t1",
        turnId: "turn-1",
        checkpointRef: "refs/anyprojects/checkpoints/t1/turn-1",
        specHash: "0".repeat(64),
        requestedScope: "full_adoptable",
      },
    };
    expect(effect.idempotencyClass).toBe("at-most-once");

    const op: ProjectionOp = {
      op: "decision.upserted",
      decision: {
        id: "dec-1",
        projectId: null,
        threadId: "t1",
        kind: "permission",
        status: "pending",
        trustLevel: "trusted",
        sourceRefId: "perm-1",
        question: "Allow tool execution?",
        options: [{ id: "approve", label: "Approve", riskLevel: "medium" }],
        recommendedOptionId: "approve",
        evidence: null,
        blockingScope: {
          blockedThreadIds: ["t1"],
          blockedNodeIds: [],
          continuingCount: 0,
          impactSummary: "Blocks chat thread t1",
        },
        defaultOnIdle: "hold_blocked_continue_others",
        chosenOptionId: null,
        responseNote: null,
        createdAt: 100,
        resolvedAt: null,
      },
    };
    const snapshot: Partial<WorkspaceProjectionSnapshot> = {
      verificationSpecs: {},
      verificationRuns: {},
      reviewVerdicts: {},
      decisions: { "dec-1": op.decision },
      executionPlans: {},
      executionPlanNodes: {},
    };
    expect(snapshot.decisions?.["dec-1"]?.projectId).toBeNull();
  });
});

describe("Phase 7 remote scope and authorizeDecisionResolution", () => {
  it("exports local WS token constants and command access classifications", () => {
    expect(LOCAL_WS_TOKEN_PREFIX).toBe("apl_");
    expect(LOCAL_WS_TOKEN_HEADER).toBe("x-anyprojects-local-token");
    expect(LOCAL_WS_TOKEN_QUERY_PARAM).toBe("localToken");

    expect(REMOTE_COMMAND_ACCESS.UpdateRepositoryVerificationSpec).toBe("full");
    expect(REMOTE_COMMAND_ACCESS.RunVerification).toBe("full");
    expect(REMOTE_COMMAND_ACCESS.ResolveDecision).toBe("supervisor");

    expect(isCommandAllowedForRemoteScope("UpdateRepositoryVerificationSpec", "supervisor")).toBe(
      false,
    );
    expect(isCommandAllowedForRemoteScope("UpdateRepositoryVerificationSpec", "full")).toBe(true);
    expect(isCommandAllowedForRemoteScope("RunVerification", "supervisor")).toBe(false);
    expect(isCommandAllowedForRemoteScope("RunVerification", "full")).toBe(true);
    expect(isCommandAllowedForRemoteScope("ResolveDecision", "supervisor")).toBe(true);
  });

  it("enforces spec §4.1 payload authorization boundaries for supervisor vs full/local", () => {
    // Allowed supervisor cases
    expect(
      authorizeDecisionResolution({
        scope: "supervisor",
        kind: "plan_approval",
        hasExtraCommands: false,
      }),
    ).toEqual({ allowed: true });
    expect(
      authorizeDecisionResolution({
        scope: "supervisor",
        kind: "permission",
        serverDerivedSandboxMode: "os_sandbox",
      }),
    ).toEqual({ allowed: true });
    expect(
      authorizeDecisionResolution({
        scope: "supervisor",
        kind: "permission",
        serverDerivedSandboxMode: null,
      }),
    ).toEqual({ allowed: true });
    expect(
      authorizeDecisionResolution({
        scope: "supervisor",
        kind: "question",
        hasCustomNote: false,
        recordToDecisionsDoc: false,
      }),
    ).toEqual({ allowed: true });

    // Rejected supervisor cases
    const unsandboxed = authorizeDecisionResolution({
      scope: "supervisor",
      kind: "permission",
      serverDerivedSandboxMode: "human_approved_unsandboxed",
    });
    expect(unsandboxed.allowed).toBe(false);
    if (!unsandboxed.allowed) {
      expect(unsandboxed.code).toBe(REMOTE_SCOPE_FORBIDDEN_ERROR_CODE);
      expect(unsandboxed.reason.length).toBeGreaterThan(0);
    }

    const customNote = authorizeDecisionResolution({
      scope: "supervisor",
      kind: "question",
      hasCustomNote: true,
    });
    expect(customNote.allowed).toBe(false);

    const recordDoc = authorizeDecisionResolution({
      scope: "supervisor",
      kind: "question",
      recordToDecisionsDoc: true,
    });
    expect(recordDoc.allowed).toBe(false);

    const extraCmds = authorizeDecisionResolution({
      scope: "supervisor",
      kind: "plan_approval",
      hasExtraCommands: true,
    });
    expect(extraCmds.allowed).toBe(false);

    // Cross-kind enforcement matching Lean model (supervisor_cannot_escalate_via_decision)
    for (const kind of ["plan_approval", "permission", "question"] as const) {
      expect(
        authorizeDecisionResolution({ scope: "supervisor", kind, hasCustomNote: true }).allowed,
      ).toBe(false);
      expect(
        authorizeDecisionResolution({ scope: "supervisor", kind, recordToDecisionsDoc: true })
          .allowed,
      ).toBe(false);
      expect(
        authorizeDecisionResolution({ scope: "supervisor", kind, hasExtraCommands: true }).allowed,
      ).toBe(false);
      expect(
        authorizeDecisionResolution({
          scope: "supervisor",
          kind,
          serverDerivedSandboxMode: "human_approved_unsandboxed",
        }).allowed,
      ).toBe(false);
    }

    const fullOnlyKinds: readonly DecisionKind[] = [
      "adopt",
      "repair_exhausted",
      "failover",
      "context_proposal",
    ];
    for (const kind of fullOnlyKinds) {
      const supRes = authorizeDecisionResolution({ scope: "supervisor", kind });
      expect(supRes.allowed).toBe(false);
      if (!supRes.allowed) {
        expect(supRes.code).toBe(REMOTE_SCOPE_FORBIDDEN_ERROR_CODE);
      }
      expect(authorizeDecisionResolution({ scope: "full", kind })).toEqual({ allowed: true });
      expect(authorizeDecisionResolution({ scope: "local", kind })).toEqual({ allowed: true });
    }

    // Full and local allow elevated decision payloads
    expect(
      authorizeDecisionResolution({
        scope: "full",
        kind: "permission",
        serverDerivedSandboxMode: "human_approved_unsandboxed",
      }),
    ).toEqual({ allowed: true });
    expect(
      authorizeDecisionResolution({
        scope: "full",
        kind: "question",
        hasCustomNote: true,
        recordToDecisionsDoc: true,
      }),
    ).toEqual({ allowed: true });
    expect(
      authorizeDecisionResolution({
        scope: "local",
        kind: "plan_approval",
        hasExtraCommands: true,
      }),
    ).toEqual({ allowed: true });
  });
});
