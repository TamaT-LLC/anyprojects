import { describe, expect, it } from "vitest";
import { ALL_ENGINE_IDS } from "./engines.js";
import {
  ALL_ROUTING_PRESETS,
  buildPresetPolicy,
  inferModelFamily,
  mirroredSlotProfileId,
  parseSlotRouteOverrides,
  resolveSlotPin,
  resolveWorkerRoute,
  toSlotRouteOverride,
} from "./routing.js";

describe("Claude Fable の組み込みプロファイル", () => {
  const fable = { engine: "claude", model: "fable", effort: "high" } as const;
  const review = {
    role: "review",
    defaultWorkerEngine: "codex",
    profileId: "review-claude-fable-high",
  } as const;

  it.each(["fable", "Fable", "claude-fable-5-2"])(
    "%s は他のエンジンでも Anthropic と判定する",
    (model) => {
      expect(inferModelFamily("antigravity", model)).toBe("anthropic");
    },
  );

  it.each([
    ["impl-claude-fable-high", "implement", "high"],
    ["impl-claude-fable-max", "implement_hard", "max"],
    ["visual-claude-fable-high", "visual", "high"],
    ["visual-claude-fable-max", "visual", "max"],
    ["review-claude-fable-high", "review", "high"],
  ] as const)("%s を明示指定と ID を省いた固定の両方で解決する", (profileId, slot, effort) => {
    const target = { ...fable, effort };
    const input = {
      defaultWorkerEngine: "codex",
      role: slot === "review" ? "review" : "implement",
      workClass:
        slot === "visual" ? "visual" : slot === "implement_hard" ? "high_repair_cost" : "standard",
    } as const;
    const routing = { slot, profileId, ...target, family: "anthropic" };
    expect(resolveWorkerRoute({ ...input, profileId })).toMatchObject({
      ok: true,
      routing: { ...routing, requestedProfileId: profileId },
    });
    const pin = toSlotRouteOverride(target, 1, slot);
    expect(mirroredSlotProfileId(pin)).toBe(profileId);
    expect(parseSlotRouteOverrides({ [slot]: target })).toMatchObject({ [slot]: { profileId } });
    const slotRouteOverrides = { [slot]: { ...target, source: "user", updatedAt: 1 } };
    expect(resolveWorkerRoute({ ...input, slotRouteOverrides })).toMatchObject({
      ok: true,
      routing,
    });
  });

  it("Codex の実装はレビューでき、Claude と同系統なら候補から外れる", () => {
    expect(resolveWorkerRoute({ ...review, authorFamilies: ["openai"] })).toMatchObject({
      ok: true,
      routing: { profileId: review.profileId, independence: "independent" },
    });
    expect(resolveWorkerRoute({ ...review, authorFamilies: ["anthropic"] })).toMatchObject({
      ok: false,
      code: "NO_INDEPENDENT_REVIEWER",
      skipped: [
        { profileId: review.profileId, family: "anthropic", reason: "separation_conflict" },
      ],
    });
  });

  it("経路に合う明示 ID を優先し、対応する ID のない固定は独自設定のままにする", () => {
    const explicit = toSlotRouteOverride({ ...fable, profileId: review.profileId }, 1, "implement");
    expect(mirroredSlotProfileId(explicit)).toBe(review.profileId);
    const pin = toSlotRouteOverride(
      { ...fable, effort: "max", profileId: review.profileId },
      1,
      "review",
    );
    expect(mirroredSlotProfileId(pin)).toBeNull();
    expect(resolveSlotPin("review", { slotRouteOverrides: { review: pin } })?.profile.id).toBe(
      "custom:claude:fable:max",
    );
    expect(
      toSlotRouteOverride({ engine: "claude", effort: "high" }, 1, "implement"),
    ).not.toHaveProperty("profileId");
  });

  it.each(ALL_ROUTING_PRESETS)("%s では既定候補にも代替候補にも Fable を含めない", (preset) => {
    for (const engine of ALL_ENGINE_IDS) {
      const { slots, profiles } = buildPresetPolicy(preset, engine);
      for (const id of Object.values(slots).flat()) {
        expect(profiles[id]?.model).not.toBe("fable");
      }
    }
  });
});
