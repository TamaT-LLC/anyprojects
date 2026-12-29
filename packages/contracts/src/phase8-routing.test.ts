import { describe, expect, it } from "vitest";
import type { RoutingOutcome } from "./evidence.js";
import {
  authorizeDecisionResolution,
  isCommandAllowedForRemoteScope,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
} from "./remote.js";
import {
  ALL_ROUTING_SLOTS,
  buildPresetPolicy,
  computeRoutingPolicyHash,
  previewProjectRoutingSlots,
  type RoutingRecommendation,
  resolveWorkerRoute,
} from "./routing.js";

describe("Phase 8 contracts: outcome-fed routing, slot overrides, and human-gated approval", () => {
  it("実装の既定候補を保ち、Codex low を明示指定できる", () => {
    expect(buildPresetPolicy("speed", "codex").slots.implement).toEqual([
      "impl-codex-high",
      "impl-grok-high",
      "impl-agy-high",
      "impl-claude-high",
    ]);
    expect(buildPresetPolicy("quality", "claude").slots.implement[0]).toBe("impl-claude-max");
    for (const selection of [
      { profileId: "impl-codex-low" },
      { slotProfileOverrides: { implement: "impl-codex-low" } },
    ]) {
      expect(
        resolveWorkerRoute({ role: "implement", defaultWorkerEngine: "codex", ...selection }),
      ).toMatchObject({
        ok: true,
        routing: {
          profileId: "impl-codex-low",
          engine: "codex",
          family: "openai",
          model: null,
          effort: "low",
        },
      });
    }
  });

  it.each([
    ["balanced", "codex", "visual-codex-high"],
    ["speed", "codex", "visual-codex-high"],
    ["balanced", "claude", "visual-claude-high"],
    ["speed", "claude", "visual-claude-high"],
    ["quality", "claude", "visual-claude-max"],
    ["quality", "codex", "visual-codex-high"],
    ["quality", "grok", "visual-claude-max"],
    ["balanced", "antigravity", "visual-codex-high"],
  ] as const)("visual は %s / %s で %s を優先する", (preset, defaultWorkerEngine, profileId) => {
    const input = { role: "implement", workClass: "visual", preset, defaultWorkerEngine } as const;
    expect(resolveWorkerRoute(input)).toMatchObject({ routing: { slot: "visual", profileId } });
    expect(resolveWorkerRoute({ ...input, installedEngines: { codex: false } })).toMatchObject({
      routing: { engine: "claude", effort: preset === "quality" ? "max" : "high" },
    });
    expect(resolveWorkerRoute({ ...input, installedEngines: { claude: false } })).toMatchObject({
      routing: { profileId: "visual-codex-high" },
    });
    expect(
      resolveWorkerRoute({ ...input, installedEngines: { codex: false, claude: false } }),
    ).toMatchObject({
      routing: { profileId: "visual-agy" },
    });
  });

  it("supports slotProfileOverrides across all slots with fallback when overridden engine is unavailable", () => {
    const policy = buildPresetPolicy("balanced", "codex");
    expect(ALL_ROUTING_SLOTS).toEqual([
      "implement",
      "implement_hard",
      "visual",
      "perf",
      "review",
      "explore",
      "chore",
    ]);
    expect(policy.slots.implement[0]).toBe("impl-codex-high");

    const preview = previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
      slotProfileOverrides: {
        implement: "impl-claude-max",
        visual: "visual-claude-high",
      },
    });
    const implementPreview = preview.find((entry) => entry.slot === "implement");
    expect(implementPreview?.resolved?.id).toBe("impl-claude-max");
    expect(implementPreview?.selectionReason).toBe("Approved slot override");

    const visualPreview = preview.find((entry) => entry.slot === "visual");
    expect(visualPreview?.resolved?.id).toBe("visual-claude-high");
    expect(visualPreview?.selectionReason).toBe("Approved slot override");

    // When override engine has open breaker, resolveWorkerRoute deterministically falls back
    const fallbackRoute = resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "codex",
      preset: "balanced",
      slotProfileOverrides: { implement: "impl-claude-max" },
      engineCircuits: {
        claude: {
          engine: "claude",
          state: "open",
          consecutiveQuotaErrors: 2,
          openedAt: 100,
          cooldownUntil: 10_000,
          lastError: "quota",
        },
      },
      nowMs: 500,
    });
    expect(fallbackRoute.ok).toBe(true);
    if (fallbackRoute.ok) {
      expect(fallbackRoute.routing.profileId).toBe("impl-codex-high");
      expect(fallbackRoute.routing.skipped).toEqual([
        {
          profileId: "impl-claude-max",
          engine: "claude",
          family: "anthropic",
          reason: "breaker_open",
          retryAt: 10_000,
        },
        {
          profileId: "impl-claude-high",
          engine: "claude",
          family: "anthropic",
          reason: "breaker_open",
          retryAt: 10_000,
        },
      ]);
    }
  });

  it("ignores unknown or prototype-inherited slotProfileOverrides safely", () => {
    const route = resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "codex",
      preset: "balanced",
      slotProfileOverrides: {
        implement: "constructor",
      },
    });
    expect(route.ok).toBe(true);
    if (route.ok) {
      expect(route.routing.profileId).toBe("impl-codex-high");
    }

    const policyA = buildPresetPolicy("balanced", "codex");
    const policyB = buildPresetPolicy("quality", "codex");
    expect(computeRoutingPolicyHash(policyA)).not.toBe(computeRoutingPolicyHash(policyB));
  });

  it("defines RoutingOutcome and RoutingRecommendation contracts with pure structure", () => {
    const outcome: RoutingOutcome = {
      id: "ro:vr-1",
      projectId: "proj-1",
      repoId: "repo-1",
      threadId: "w-1",
      slot: "implement",
      profileId: "impl-claude-high",
      engine: "claude",
      family: "anthropic",
      firstPassVerified: true,
      repairAttempts: 0,
      finalVerified: true,
      adopted: true,
      arenaGroupId: "arena-1",
      recordedAt: 1_700_000_000_000,
    };
    const rec: RoutingRecommendation = {
      id: "routing:proj-1:implement:impl-claude-high",
      projectId: outcome.projectId,
      repoId: outcome.repoId,
      slot: "implement",
      currentProfileId: "impl-codex-high",
      recommendedProfileId: outcome.profileId,
      recommendedEngine: outcome.engine,
      recommendedFamily: outcome.family,
      sampleSize: 6,
      slotSampleSize: 12,
      pairedArenaCount: 6,
      rawPassRate: 1,
      currentAdjustedScore: -0.15,
      recommendedAdjustedScore: 0.15,
      advantageScore: 0.3,
      summary: "impl-claude-high outperformed impl-codex-high on implement",
      computedAt: 1_700_000_000_100,
    };
    expect(rec.id).toBe("routing:proj-1:implement:impl-claude-high");
    expect(rec.advantageScore).toBeCloseTo(0.3, 6);
  });

  it("enforces human-gated approval: supervisor cannot resolve routing_recommendation decisions or UpdateProjectSettings", () => {
    const supervisorResult = authorizeDecisionResolution({
      scope: "supervisor",
      kind: "question",
      decisionReason: "routing_recommendation",
    });
    expect(supervisorResult.allowed).toBe(false);
    if (!supervisorResult.allowed) {
      expect(supervisorResult.code).toBe(REMOTE_SCOPE_FORBIDDEN_ERROR_CODE);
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

    expect(isCommandAllowedForRemoteScope("UpdateProjectSettings", "supervisor")).toBe(false);
    expect(isCommandAllowedForRemoteScope("UpdateProjectSettings", "full")).toBe(true);
  });
});
