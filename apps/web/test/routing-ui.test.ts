import { previewProjectRoutingSlots } from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";

describe("Routing settings UI preview helper", () => {
  it("computes live 5-slot preview reacting to preset, defaultWorkerEngine, and circuit breakers", () => {
    const balanced = previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "claude",
      requireIndependentReview: true,
    });
    expect(balanced.map((entry) => entry.slot)).toEqual([
      "implement",
      "implement_hard",
      "visual",
      "review",
      "explore",
    ]);
    expect(balanced.find((e) => e.slot === "implement")?.resolved?.engine).toBe("claude");
    expect(balanced.find((e) => e.slot === "visual")?.resolved?.engine).toBe("antigravity");
    expect(balanced.find((e) => e.slot === "explore")?.resolved?.engine).toBe("grok");

    const withOpenGrok = previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
      nowMs: 1_000,
      engineCircuits: {
        grok: {
          engine: "grok",
          state: "open",
          consecutiveQuotaErrors: 1,
          openedAt: 500,
          cooldownUntil: 60_000,
          lastError: "quota",
        },
      },
    });
    expect(withOpenGrok.find((e) => e.slot === "explore")?.resolved?.engine).toBe("antigravity");
  });
});
