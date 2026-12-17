import { describe, expect, it } from "vitest";
import {
  computeRemainingPercent,
  createEmptyEngineUsageSnapshot,
  doesQuotaPoolMatchModel,
  inferQuotaPoolModelHint,
  isMeterResetExpired,
} from "./usage.js";

describe("usage contracts helpers", () => {
  it("computes remaining percent clamped to 0..100", () => {
    expect(computeRemainingPercent(0)).toBe(100);
    expect(computeRemainingPercent(38.9)).toBe(61.1);
    expect(computeRemainingPercent(100)).toBe(0);
    expect(computeRemainingPercent(125)).toBe(0);
    expect(computeRemainingPercent(-5)).toBe(100);
    expect(computeRemainingPercent(Number.NaN)).toBe(0);
  });

  it("detects expired meter reset timestamps without fabricating recovery", () => {
    expect(isMeterResetExpired({ resetsAt: null }, 1_000)).toBe(false);
    expect(isMeterResetExpired({ resetsAt: 2_000 }, 1_000)).toBe(false);
    expect(isMeterResetExpired({ resetsAt: 1_000 }, 1_000)).toBe(true);
    expect(isMeterResetExpired({ resetsAt: 500 }, 1_000)).toBe(true);
  });

  it("infers model hints for model-specific pools and ignores account-wide pools", () => {
    expect(inferQuotaPoolModelHint("plan", "Plan usage")).toBeNull();
    expect(inferQuotaPoolModelHint("codex", null)).toBeNull();
    expect(inferQuotaPoolModelHint("credits", "Credits")).toBeNull();
    expect(inferQuotaPoolModelHint("extra_usage", "Extra usage")).toBeNull();
    expect(inferQuotaPoolModelHint("seven_day_overage_included", "Weekly limit")).toBeNull();

    expect(inferQuotaPoolModelHint("seven_day_fable", "Fable weekly")).toBe("fable");
    expect(inferQuotaPoolModelHint("seven_day_opus", "Opus weekly")).toBe("opus");
    expect(inferQuotaPoolModelHint("seven_day_sonnet", "Sonnet weekly")).toBe("sonnet");
  });

  it("matches model hints on token boundaries", () => {
    const opusPool = { modelHint: "opus" };
    expect(doesQuotaPoolMatchModel(opusPool, "claude-opus-5[1m]")).toBe(true);
    expect(doesQuotaPoolMatchModel(opusPool, "Claude Opus 5.5")).toBe(true);
    expect(doesQuotaPoolMatchModel(opusPool, "claude-sonnet-4-5")).toBe(false);
    expect(doesQuotaPoolMatchModel({ modelHint: null }, "claude-opus-5")).toBe(false);
  });

  it("creates an empty snapshot covering all 4 engines", () => {
    const snap = createEmptyEngineUsageSnapshot(1234);
    expect(snap.updatedAt).toBe(1234);
    expect(Object.keys(snap.engines)).toEqual(["claude", "codex", "antigravity", "grok"]);
    expect(snap.engines.claude.quotaSource).toBe("unavailable");
  });
});
