import { describe, expect, it } from "vitest";
import {
  classifyAcpError,
  extractAntigravityTierLabel,
  extractTurnUsageMeta,
  parseAcpQuotaPools,
  parseAgyUsageJson,
  parseGrokUsageJson,
  QuotaExceededError,
} from "../src/index.js";

describe("ACP quota & usage parsing", () => {
  it("parses Claude ACP quota/status pools including model-specific weekly pools", () => {
    const pools = parseAcpQuotaPools({
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
          state: "available",
          meters: [
            {
              meterId: "five_hour",
              label: "5-hour limit",
              usedPercent: 12.5,
              window: "PT5H",
              resetsAt: "2026-12-18T02:10:00.000Z",
            },
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 38.9,
              window: "P7D",
              resetsAt: "2026-12-18T22:00:00.000Z",
            },
          ],
        },
        {
          poolId: "seven_day_fable",
          label: "Fable weekly",
          state: "available",
          meters: [
            {
              meterId: "seven_day",
              label: "Weekly limit",
              usedPercent: 7.8,
              window: "P7D",
              resetsAt: "2026-12-18T22:00:00.000Z",
            },
          ],
        },
      ],
    });

    expect(pools).toHaveLength(2);
    expect(pools[0]?.modelHint).toBeNull();
    expect(pools[0]?.meters[0]?.usedPercent).toBe(12.5);
    expect(pools[0]?.meters[0]?.resetsAt).toBe(Date.parse("2026-12-18T02:10:00.000Z"));
    expect(pools[1]?.modelHint).toBe("fable");
    expect(pools[1]?.meters[0]?.usedPercent).toBe(7.8);
  });

  it("parses grok usage --json output into monthly plan and PAYG pools", () => {
    const parsed = parseGrokUsageJson(
      JSON.stringify({
        status: "ok",
        plan: "Ultra",
        period: "monthly",
        usedPercent: 0.9603,
        resetsAt: "2027-01-13T01:25:58Z",
        payAsYouGo: {
          mode: "limited",
          usedCents: 1250,
          limitCents: 10000,
        },
      }),
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.planLabel).toBe("Ultra");
    expect(parsed?.pools).toHaveLength(2);
    expect(parsed?.pools[0]?.meters[0]?.usedPercent).toBe(1);
    expect(parsed?.pools[0]?.meters[0]?.window).toBe("P1M");
    expect(parsed?.pools[1]?.poolId).toBe("pay_as_you_go");
    expect(parsed?.pools[1]?.meters[0]?.used).toBe(12.5);
    expect(parsed?.pools[1]?.meters[0]?.limit).toBe(100);
    expect(parsed?.pools[1]?.meters[0]?.unit).toBe("USD");
  });

  it("extracts Antigravity tier label from session/new _meta", () => {
    const label = extractAntigravityTierLabel({
      _meta: {
        antigravity: {
          tier: { name: "Google AI Ultra", id: "g1-ultra-tier" },
        },
      },
    });
    expect(label).toBe("Google AI Ultra");
  });

  it("parses agy usage --json output into model group pools with remaining_fraction converted to usedPercent", () => {
    const parsed = parseAgyUsageJson(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
                buckets: [
                  {
                    id: "gemini-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0.4155375,
                    reset_time: "2026-12-21T03:31:24Z",
                  },
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 0.9205619,
                    reset_time: "2026-12-18T07:29:39Z",
                  },
                ],
              },
              {
                name: "Claude and GPT models",
                description: "Models within this group: Claude Opus 5.5",
                buckets: [
                  {
                    id: "3p-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0,
                  },
                ],
              },
            ],
          },
        },
      }),
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.pools).toHaveLength(2);
    expect(parsed?.pools[0]?.poolId).toBe("gemini_models");
    expect(parsed?.pools[0]?.label).toBe("Gemini Models");
    expect(parsed?.pools[0]?.state).toBe("available");
    expect(parsed?.pools[0]?.modelHint).toBeNull();
    expect(parsed?.pools[0]?.meters[0]).toMatchObject({
      meterId: "gemini-weekly",
      label: "Weekly limit",
      usedPercent: 58.4,
      window: "P7D",
      resetsAt: Date.parse("2026-12-21T03:31:24Z"),
      status: "ok",
    });
    expect(parsed?.pools[0]?.meters[1]).toMatchObject({
      meterId: "gemini-5h",
      label: "5-hour limit",
      usedPercent: 7.9,
      window: "PT5H",
      resetsAt: Date.parse("2026-12-18T07:29:39Z"),
      status: "ok",
    });
    expect(parsed?.pools[1]?.poolId).toBe("claude_and_gpt_models");
    expect(parsed?.pools[1]?.state).toBe("exhausted");
    expect(parsed?.pools[1]?.meters[0]?.usedPercent).toBe(100);
    expect(parsed?.pools[1]?.meters[0]?.status).toBe("exceeded");
    expect(parseAgyUsageJson("not json")).toBeNull();
  });

  it("extracts per-model token usage from Claude _meta.quota.model_usage", () => {
    const rows = extractTurnUsageMeta({
      _meta: {
        quota: {
          model_usage: [
            {
              model: "claude-opus-5[1m]",
              token_count: {
                inputTokens: 1200,
                outputTokens: 350,
                cachedInputTokens: 4000,
                cachedWriteTokens: 500,
                totalTokens: 6050,
              },
            },
          ],
        },
      },
    });
    expect(rows).toEqual([
      {
        model: "claude-opus-5[1m]",
        inputTokens: 1200,
        outputTokens: 350,
        cachedTokens: 4500,
        totalTokens: 6050,
      },
    ]);
  });

  it("separates provider overload from quota exhaustion and extracts -32003 resetsAt", () => {
    const overloaded = classifyAcpError({
      engine: "claude",
      message: "overloaded_error: model is currently overloaded",
    });
    expect(overloaded).toBeInstanceOf(QuotaExceededError);
    expect((overloaded as QuotaExceededError).limitKind).toBe("overloaded");

    const burst = classifyAcpError({
      engine: "codex",
      rpcCode: 429,
      message: "Too many requests: rate limit exceeded",
    });
    expect(burst).toBeInstanceOf(QuotaExceededError);
    expect((burst as QuotaExceededError).limitKind).toBe("rate_limit");

    const quota = classifyAcpError({
      engine: "claude",
      rpcCode: -32003,
      message: "Quota exceeded",
      rpcData: {
        resetsAt: "2026-12-18T05:00:00.000Z",
      },
    });
    expect(quota).toBeInstanceOf(QuotaExceededError);
    expect((quota as QuotaExceededError).limitKind).toBe("quota");
    expect((quota as QuotaExceededError).providerResetsAt).toBe(
      Date.parse("2026-12-18T05:00:00.000Z"),
    );

    const gcpOverloaded = classifyAcpError({
      engine: "antigravity",
      message: "RESOURCE_EXHAUSTED",
      rpcData: { status: "RESOURCE_EXHAUSTED", details: [{ reason: "MODEL_CAPACITY_EXHAUSTED" }] },
    });
    expect(gcpOverloaded).toBeInstanceOf(QuotaExceededError);
    expect((gcpOverloaded as QuotaExceededError).limitKind).toBe("overloaded");

    const gcpRateLimit = classifyAcpError({
      engine: "antigravity",
      message: "RESOURCE_EXHAUSTED",
      rpcData: { status: "RESOURCE_EXHAUSTED", details: [{ reason: "RATE_LIMIT_EXCEEDED" }] },
    });
    expect(gcpRateLimit).toBeInstanceOf(QuotaExceededError);
    expect((gcpRateLimit as QuotaExceededError).limitKind).toBe("rate_limit");

    const gcpQuota = classifyAcpError({
      engine: "antigravity",
      message: "RESOURCE_EXHAUSTED",
    });
    expect(gcpQuota).toBeInstanceOf(QuotaExceededError);
    expect((gcpQuota as QuotaExceededError).limitKind).toBe("quota");
  });
});
