import { describe, expect, it, vi } from "vitest";
import { MainDb } from "../src/db/main-db.js";
import { EngineUsageService } from "../src/runtime/engine-usage-service.js";

describe("EngineUsageService & MainDb consumption aggregation", () => {
  it("aggregates per-model token usage and prefers live ACP session quotas over subprocess probes", async () => {
    const db = new MainDb(":memory:");
    const nowMs = 1_800_000_000_000;

    db.recordTurnTokenUsage([
      {
        turnId: "turn-1",
        engine: "claude",
        model: "claude-opus-5[1m]",
        inputTokens: 1_000,
        outputTokens: 500,
        cachedTokens: 2_000,
        totalTokens: 3_500,
        recordedAt: nowMs - 60_000,
      },
      {
        turnId: "turn-2",
        engine: "claude",
        model: "claude-opus-5[1m]",
        inputTokens: 500,
        outputTokens: 200,
        cachedTokens: 0,
        totalTokens: 700,
        recordedAt: nowMs - 3 * 24 * 60 * 60 * 1_000,
      },
    ]);

    const probeQuota = vi.fn(async (engine) => ({
      engine,
      ok: true,
      quotaSource: engine === "antigravity" ? ("tier_only" as const) : ("cli_usage" as const),
      planLabel: engine === "antigravity" ? "Google AI Ultra" : null,
      pools: [],
      fetchedAt: nowMs,
    }));

    const requestLiveQuota = vi.fn(async (engine) => {
      if (engine === "claude") {
        return [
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
                usedPercent: 25,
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
        ];
      }
      return null;
    });

    const updates: number[] = [];
    const service = new EngineUsageService({
      mainDb: db,
      requestLiveQuota,
      probeQuota,
      onUpdated: (snap) => updates.push(snap.updatedAt),
      now: () => nowMs,
    });

    const snap = await service.refresh({ force: true, allowSubprocessProbe: true });
    expect(snap.engines.claude.quotaSource).toBe("acp_quota");
    expect(snap.engines.claude.pools[0]?.meters[0]?.usedPercent).toBe(25);
    expect(snap.engines.claude.consumption.totalTokensLast24h).toBe(3_500);
    expect(snap.engines.claude.consumption.totalTokensLast7d).toBe(4_200);
    expect(snap.engines.claude.consumption.byModel[0]?.model).toBe("claude-opus-5[1m]");

    // Claude answered from live session so subprocess probe was skipped for claude.
    expect(probeQuota).not.toHaveBeenCalledWith("claude");
    expect(probeQuota).toHaveBeenCalledWith("antigravity");
    expect(snap.engines.antigravity.planLabel).toBe("Google AI Ultra");
    expect(updates.length).toBeGreaterThan(0);

    db.close();
  });

  it("never spawns subprocess probes when allowSubprocessProbe is false (Remote Supervisor)", async () => {
    const db = new MainDb(":memory:");
    const probeQuota = vi.fn(async (engine) => ({
      engine,
      ok: true,
      quotaSource: "unavailable" as const,
      planLabel: null,
      pools: [],
      fetchedAt: Date.now(),
    }));
    const service = new EngineUsageService({
      mainDb: db,
      probeQuota,
      now: () => 1_800_000_000_000,
    });

    const snap = await service.refresh({ force: true, allowSubprocessProbe: false });
    expect(probeQuota).not.toHaveBeenCalled();
    expect(snap.refreshingEngines).toEqual([]);
    expect(service.getSnapshot().refreshingEngines).toEqual([]);

    db.close();
  });

  it("clears stale quota pools when a subsequent probe succeeds with empty pools", async () => {
    const db = new MainDb(":memory:");
    let nowMs = 1_800_000_000_000;
    let returnPools = true;

    const service = new EngineUsageService({
      mainDb: db,
      probeQuota: async (engine) => ({
        engine,
        ok: true,
        quotaSource: returnPools ? "cli_usage" : "unavailable",
        planLabel: null,
        pools: returnPools
          ? [
              {
                poolId: "plan",
                label: "Plan usage",
                description: null,
                state: "available",
                modelHint: null,
                meters: [
                  {
                    meterId: "monthly",
                    label: "Monthly limit",
                    usedPercent: 95,
                    used: null,
                    limit: null,
                    remaining: null,
                    unit: null,
                    window: "P1M",
                    resetsAt: nowMs + 86_400_000,
                    status: "warning",
                  },
                ],
              },
            ]
          : [],
        fetchedAt: nowMs,
      }),
      now: () => nowMs,
    });

    const first = await service.refresh({ engine: "grok", force: true });
    expect(first.engines.grok.pools).toHaveLength(1);

    returnPools = false;
    nowMs += 20_000;
    const second = await service.refresh({ engine: "grok", force: true });
    expect(second.engines.grok.pools).toHaveLength(0);
    expect(second.engines.grok.quotaSource).toBe("unavailable");

    db.close();
  });

  it("merges turn counts and token counts under the reported model instead of splitting into Default", () => {
    const db = new MainDb(":memory:");
    const nowMs = 1_800_000_000_000;

    db.writer
      .prepare(
        `INSERT INTO projects (id, name, default_coordinator_engine, default_worker_engine, created_at, updated_at)
         VALUES ('proj-1', 'Test', 'claude', 'claude', ?, ?)`,
      )
      .run(nowMs, nowMs);
    db.writer
      .prepare(
        `INSERT INTO threads (id, project_id, role, origin, title, preferred_engine, preferred_model, status, created_at, updated_at)
         VALUES ('thread-1', 'proj-1', 'coordinator', 'primary', 'Main', 'claude', NULL, 'idle', ?, ?)`,
      )
      .run(nowMs, nowMs);
    db.writer
      .prepare(
        `INSERT INTO turns (id, thread_id, trigger_kind, trust_level, status, started_at, ended_at)
         VALUES ('turn-a', 'thread-1', 'user', 'trusted', 'completed', ?, ?)`,
      )
      .run(nowMs - 30_000, nowMs - 20_000);

    db.recordTurnTokenUsage([
      {
        turnId: "turn-a",
        engine: "claude",
        model: "claude-opus-5[1m]",
        inputTokens: 1000,
        outputTokens: 500,
        cachedTokens: 0,
        totalTokens: 1500,
        recordedAt: nowMs - 20_000,
      },
    ]);

    const summary = db.queryEngineConsumptionSummary(nowMs);
    expect(summary.claude.turnsLast24h).toBe(1);
    expect(summary.claude.byModel).toHaveLength(1);
    expect(summary.claude.byModel[0]?.model).toBe("claude-opus-5[1m]");
    expect(summary.claude.byModel[0]?.turnsLast24h).toBe(1);
    expect(summary.claude.byModel[0]?.totalTokensLast24h).toBe(1500);

    db.close();
  });

  it("defers subprocess quota probes while an engine has an active turn without burning refresh cooldown", async () => {
    const db = new MainDb(":memory:");
    let nowMs = 1_800_000_000_000;
    let antigravityBusy = true;

    const probeQuota = vi.fn(async (engine) => ({
      engine,
      ok: true,
      quotaSource: "cli_usage" as const,
      planLabel: engine === "antigravity" ? "Google AI Ultra" : null,
      pools: [
        {
          poolId: "gemini_models",
          label: "Gemini Models",
          description: null,
          state: "available" as const,
          modelHint: null,
          meters: [
            {
              meterId: "gemini-5h",
              label: "5-hour limit",
              usedPercent: 10,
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
      fetchedAt: nowMs,
    }));

    const service = new EngineUsageService({
      mainDb: db,
      isEngineBusy: (engine) => engine === "antigravity" && antigravityBusy,
      probeQuota,
      now: () => nowMs,
    });

    const whileBusy = await service.refresh({ engine: "antigravity", force: false });
    expect(probeQuota).not.toHaveBeenCalled();
    expect(whileBusy.engines.antigravity.pools).toHaveLength(0);

    // Rapid repeated live-only refresh while busy is throttled for 3s,
    // yet once busy clears, non-forced subprocess probe still runs immediately!
    const requestLiveQuota = vi.fn(async () => null);
    const throttledService = new EngineUsageService({
      mainDb: db,
      requestLiveQuota,
      isEngineBusy: (engine) => engine === "antigravity" && antigravityBusy,
      probeQuota,
      now: () => nowMs,
    });
    await throttledService.refresh({ engine: "antigravity", force: false });
    nowMs += 500;
    await throttledService.refresh({ engine: "antigravity", force: false });
    expect(requestLiveQuota).toHaveBeenCalledTimes(1);

    // 1 second later the turn finishes: non-forced refresh must still run immediately because
    // the skipped busy refresh did not consume the 15s subprocess probe cooldown.
    antigravityBusy = false;
    nowMs += 500;
    const afterTurn = await throttledService.refresh({ engine: "antigravity", force: false });
    expect(probeQuota).toHaveBeenCalledTimes(1);
    expect(afterTurn.engines.antigravity.pools).toHaveLength(1);

    db.close();
  });
});

it("切替時に使用量を破棄して再取得し、古いプローブの完了を無視する", async () => {
  const db = new MainDb(":memory:");
  try {
    let finish = () => {};
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let calls = 0;
    const service = new EngineUsageService({
      mainDb: db,
      probeQuota: async (engine) => {
        const stale = ++calls === 1;
        if (stale) await wait;
        return {
          engine,
          ok: true,
          quotaSource: "tier_only",
          planLabel: stale ? "old" : "new",
          pools: [],
          fetchedAt: Date.now(),
        };
      },
    });
    const entry = () => service.getSnapshot().engines.antigravity;
    service.recordPlanLabel("antigravity", "original");
    const first = service.refresh({ engine: "antigravity" });
    await Promise.resolve();
    service.changeAntigravityProfile();
    expect(entry().planLabel).toBeNull();
    await vi.waitFor(() => expect(entry().planLabel).toBe("new"));
    finish();
    await first;
    expect(entry().planLabel).toBe("new");
  } finally {
    db.close();
  }
});
