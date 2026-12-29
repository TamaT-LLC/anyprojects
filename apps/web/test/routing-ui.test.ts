import { previewProjectRoutingSlots } from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import { handleRoutingPresetSelectChange } from "../src/components/RightInspector.js";

describe("Routing settings UI preview helper", () => {
  it("computes live 7-slot preview reacting to preset, defaultWorkerEngine, and circuit breakers", () => {
    const balanced = previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "claude",
      requireIndependentReview: true,
    });
    expect(balanced.map((entry) => entry.slot)).toEqual([
      "implement",
      "implement_hard",
      "visual",
      "perf",
      "review",
      "explore",
      "chore",
    ]);
    expect(balanced.find((e) => e.slot === "implement")?.resolved?.engine).toBe("claude");
    expect(balanced.find((e) => e.slot === "visual")).toMatchObject({
      resolved: { id: "visual-claude-high" },
      prioritizedDefaultWorker: true,
    });
    expect(balanced.find((e) => e.slot === "perf")).toMatchObject({
      resolved: { id: "perf-agy-neon", model: "gemini-4-neon-high" },
      prioritizedDefaultWorker: false,
    });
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

  it("reverts routing preset select value back to saved preset before submitting update command", () => {
    const fakeSelect = { value: "speed" };
    const onUpdate = vi.fn();
    handleRoutingPresetSelectChange(fakeSelect, "balanced", onUpdate);
    expect(fakeSelect.value).toBe("balanced");
    expect(onUpdate).toHaveBeenCalledWith({ routingPreset: "speed" });

    // Defaults to balanced when savedPreset is undefined
    fakeSelect.value = "quality";
    handleRoutingPresetSelectChange(fakeSelect, undefined, onUpdate);
    expect(fakeSelect.value).toBe("balanced");
    expect(onUpdate).toHaveBeenLastCalledWith({ routingPreset: "quality" });
  });
});
