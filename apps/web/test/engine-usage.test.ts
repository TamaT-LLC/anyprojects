import { createEmptyEngineUsageSnapshot } from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEngineUsageFooterSummary,
  findModelSpecificMeter,
  formatModelPickerEngineSummary,
} from "../src/engine-usage.js";
import { resetLocaleForTests, setLocalePreference } from "../src/i18n/index.js";

describe("web engine-usage view helpers", () => {
  const nowMs = 1_800_000_000_000;

  afterEach(() => {
    resetLocaleForTests();
  });

  it("keeps the footer completely neutral and quiet when all engines are healthy", () => {
    const base = createEmptyEngineUsageSnapshot(nowMs);
    const snap = {
      ...base,
      engines: {
        ...base.engines,
        claude: {
          ...base.engines.claude,
          quotaSource: "acp_quota" as const,
          pools: [
            {
              poolId: "plan",
              label: "Plan usage",
              description: null,
              state: "available" as const,
              modelHint: null,
              meters: [
                {
                  meterId: "five_hour",
                  label: "5-hour limit",
                  usedPercent: 40,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "PT5H",
                  resetsAt: nowMs + 3_600_000,
                  status: "ok" as const,
                },
              ],
            },
          ],
        },
      },
    };

    const summary = buildEngineUsageFooterSummary(snap, {}, nowMs);
    expect(summary.hasAttention).toBe(false);
    expect(summary.alertHeadline).toBeNull();
    expect(summary.compactAlertHeadline).toBeNull();
    expect(summary.indicators.every((i) => i.tone === "neutral")).toBe(true);
    expect(summary.indicators.map((i) => i.engine)).toEqual([
      "claude",
      "codex",
      "antigravity",
      "grok",
    ]);
  });

  it("surfaces a single concise headline when an engine drops to <= 20% left or is overloaded", () => {
    const base = createEmptyEngineUsageSnapshot(nowMs);
    const snap = {
      ...base,
      engines: {
        ...base.engines,
        codex: {
          ...base.engines.codex,
          quotaSource: "acp_quota" as const,
          pools: [
            {
              poolId: "codex",
              label: null,
              description: null,
              state: "available" as const,
              modelHint: null,
              meters: [
                {
                  meterId: "primary",
                  label: null,
                  usedPercent: 86,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "P7D",
                  resetsAt: nowMs + 86_400_000,
                  status: "warning" as const,
                },
              ],
            },
          ],
        },
      },
    };

    const warningSummary = buildEngineUsageFooterSummary(snap, {}, nowMs);
    expect(warningSummary.hasAttention).toBe(true);
    expect(warningSummary.alertTone).toBe("warning");
    expect(warningSummary.alertHeadline).toBe("Codex 14% left");

    const overloadedSummary = buildEngineUsageFooterSummary(
      snap,
      {
        grok: {
          engine: "grok",
          state: "open",
          consecutiveQuotaErrors: 1,
          openedAt: nowMs - 10_000,
          cooldownUntil: nowMs + 60_000,
          lastError: "model is currently overloaded",
          limitKind: "overloaded",
        },
      },
      nowMs,
    );
    expect(overloadedSummary.alertTone).toBe("limited");
    expect(overloadedSummary.alertHeadline).toBe("Grok Overloaded");
  });

  it("matches model-specific pools and formats ModelPicker inline summaries", () => {
    const base = createEmptyEngineUsageSnapshot(nowMs);
    const snap = {
      ...base,
      engines: {
        ...base.engines,
        claude: {
          ...base.engines.claude,
          quotaSource: "acp_quota" as const,
          pools: [
            {
              poolId: "plan",
              label: "Plan usage",
              description: null,
              state: "available" as const,
              modelHint: null,
              meters: [
                {
                  meterId: "five_hour",
                  label: "5-hour limit",
                  usedPercent: 0,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "PT5H",
                  resetsAt: nowMs + 3_600_000,
                  status: "ok" as const,
                },
              ],
            },
            {
              poolId: "seven_day_fable",
              label: "Fable weekly",
              description: null,
              state: "available" as const,
              modelHint: "fable",
              meters: [
                {
                  meterId: "seven_day",
                  label: "Weekly limit",
                  usedPercent: 7.8,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "P7D",
                  resetsAt: nowMs + 86_400_000,
                  status: "ok" as const,
                },
              ],
            },
          ],
        },
      },
    };

    const specific = findModelSpecificMeter(
      snap.engines.claude,
      "claude-fable-5-2",
      "Fable",
      nowMs,
    );
    expect(specific?.remainingPercent).toBe(92.2);

    const inline = formatModelPickerEngineSummary(snap.engines.claude, undefined, nowMs);
    expect(inline.tone).toBe("neutral");
    expect(inline.text).toContain("5h 100% left");
  });

  it("produces compact footer headlines for narrow sidebars across en and ja while keeping full alertHeadline", () => {
    const base = createEmptyEngineUsageSnapshot(nowMs);
    const snap = {
      ...base,
      engines: {
        ...base.engines,
        antigravity: {
          ...base.engines.antigravity,
          quotaSource: "acp_quota" as const,
          pools: [
            {
              poolId: "ag",
              label: "Quota",
              description: null,
              state: "available" as const,
              modelHint: null,
              meters: [
                {
                  meterId: "primary",
                  label: null,
                  usedPercent: 85,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: null,
                  window: "P7D",
                  resetsAt: nowMs + 86_400_000,
                  status: "warning" as const,
                },
              ],
            },
          ],
        },
      },
    };

    setLocalePreference("en");
    const enWarn = buildEngineUsageFooterSummary(snap, {}, nowMs);
    expect(enWarn.alertHeadline).toBe("Antigravity 15% left");
    expect(enWarn.compactAlertHeadline).toBe("Antigravity 15%");

    setLocalePreference("ja");
    const jaWarn = buildEngineUsageFooterSummary(snap, {}, nowMs);
    expect(jaWarn.alertHeadline).toBe("Antigravity 残り 15%");
    expect(jaWarn.compactAlertHeadline).toBe("Antigravity 15%");
    expect(jaWarn.indicators.find((i) => i.engine === "claude")?.label).toBe(
      "Claude Code: 利用可能",
    );

    const jaLimited = buildEngineUsageFooterSummary(
      snap,
      {
        antigravity: {
          engine: "antigravity",
          state: "open",
          consecutiveQuotaErrors: 1,
          openedAt: nowMs - 10_000,
          cooldownUntil: nowMs + 60_000,
          lastError: "rate limited",
          limitKind: "rate_limit",
        },
      },
      nowMs,
    );
    expect(jaLimited.alertHeadline).toBe("Antigravity 制限中");
    expect(jaLimited.compactAlertHeadline).toBe("Antigravity 制限中");
  });
});
