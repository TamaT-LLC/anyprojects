import {
  type EngineQuotaProbeResult,
  isCliQuotaEngine,
  probeEngineQuota,
} from "@anyprojects/acp-adapters";
import {
  ALL_ENGINE_IDS,
  createEmptyEngineUsageEntry,
  type EngineConsumptionSummary,
  type EngineId,
  type EngineQuotaPool,
  type EngineQuotaSource,
  type EngineUsageEntry,
  type EngineUsageSnapshot,
} from "@anyprojects/contracts";
import type { MainDb } from "../db/main-db.js";

const DEFAULT_REFRESH_COOLDOWN_MS = 15_000;
const DEFAULT_CONSUMPTION_CACHE_MS = 5_000;
const TIER_ONLY_POOL_MAX_AGE_MS = 15 * 60_000;

export interface EngineUsageServiceOptions {
  readonly mainDb: MainDb;
  readonly requestLiveQuota?: (engine: EngineId) => Promise<readonly EngineQuotaPool[] | null>;
  readonly isEngineBusy?: (engine: EngineId) => boolean;
  readonly probeQuota?: (engine: EngineId) => Promise<EngineQuotaProbeResult>;
  readonly onUpdated?: (snapshot: EngineUsageSnapshot) => void;
  readonly now?: () => number;
  readonly refreshCooldownMs?: number;
}

export interface RefreshEngineUsageOptions {
  readonly engine?: EngineId;
  readonly force?: boolean;
  /** When false, only live ACP sessions and local DB consumption are queried (no subprocess spawn). */
  readonly allowSubprocessProbe?: boolean;
}

export class EngineUsageService {
  private readonly mainDb: MainDb;
  private readonly requestLiveQuota: EngineUsageServiceOptions["requestLiveQuota"];
  private readonly isEngineBusy: EngineUsageServiceOptions["isEngineBusy"];
  private readonly probeQuota: (engine: EngineId) => Promise<EngineQuotaProbeResult>;
  private readonly onUpdated: EngineUsageServiceOptions["onUpdated"];
  private readonly now: () => number;
  private readonly refreshCooldownMs: number;

  private readonly entries = new Map<EngineId, EngineUsageEntry>();
  private readonly inFlight = new Map<EngineId, Promise<void>>();
  private readonly lastProbeAttemptAt = new Map<EngineId, number>();
  private readonly lastLiveOnlyAttemptAt = new Map<EngineId, number>();
  private consumptionCachedAt = 0;
  private updatedAt = 0;

  constructor(options: EngineUsageServiceOptions) {
    this.mainDb = options.mainDb;
    this.requestLiveQuota = options.requestLiveQuota;
    this.isEngineBusy = options.isEngineBusy;
    this.probeQuota =
      options.probeQuota ??
      ((engine) =>
        probeEngineQuota(engine, {
          shouldAbortFallback: () => Boolean(this.isEngineBusy?.(engine)),
        }));
    this.onUpdated = options.onUpdated;
    this.now = options.now ?? (() => Date.now());
    this.refreshCooldownMs = options.refreshCooldownMs ?? DEFAULT_REFRESH_COOLDOWN_MS;

    for (const engine of ALL_ENGINE_IDS) {
      this.entries.set(engine, createEmptyEngineUsageEntry(engine));
    }
    this.syncConsumption(true);
  }

  getSnapshot(): EngineUsageSnapshot {
    this.syncConsumption(false);
    const engines = {} as Record<EngineId, EngineUsageEntry>;
    for (const engine of ALL_ENGINE_IDS) {
      engines[engine] = this.entries.get(engine) ?? createEmptyEngineUsageEntry(engine);
    }
    const refreshingEngines = ALL_ENGINE_IDS.filter((engine) => this.inFlight.has(engine));
    return {
      updatedAt: this.updatedAt,
      refreshingEngines,
      engines,
    };
  }

  recordLiveQuotaPools(
    engine: EngineId,
    pools: readonly EngineQuotaPool[],
    source: EngineQuotaSource = "acp_quota",
  ): void {
    const ts = this.now();
    const prev = this.entries.get(engine) ?? createEmptyEngineUsageEntry(engine);
    const next: EngineUsageEntry = {
      ...prev,
      quotaSource: pools.length > 0 ? source : prev.quotaSource,
      pools: pools.length > 0 ? pools : prev.pools,
      quotaFetchedAt: pools.length > 0 ? ts : prev.quotaFetchedAt,
      quotaError: null,
    };
    this.entries.set(engine, next);
    this.updatedAt = ts;
    this.emitUpdated();
  }

  recordPlanLabel(engine: EngineId, planLabel: string): void {
    const trimmed = planLabel.trim();
    if (!trimmed) {
      return;
    }
    const prev = this.entries.get(engine) ?? createEmptyEngineUsageEntry(engine);
    if (prev.planLabel === trimmed) {
      return;
    }
    const ts = this.now();
    this.entries.set(engine, {
      ...prev,
      planLabel: trimmed,
      quotaSource: prev.quotaSource === "unavailable" ? "tier_only" : prev.quotaSource,
      quotaFetchedAt: prev.quotaFetchedAt ?? ts,
    });
    this.updatedAt = ts;
    this.emitUpdated();
  }

  notifyConsumptionChanged(): void {
    this.syncConsumption(true);
    this.emitUpdated();
  }

  changeAntigravityProfile() {
    this.changeAccount("antigravity");
  }

  changeAccount(engine: EngineId) {
    this.inFlight.delete(engine);
    this.lastProbeAttemptAt.delete(engine);
    this.lastLiveOnlyAttemptAt.delete(engine);
    this.entries.set(engine, createEmptyEngineUsageEntry(engine));
    void this.refresh({ engine, force: true });
  }

  async refresh(options?: RefreshEngineUsageOptions): Promise<EngineUsageSnapshot> {
    this.syncConsumption(true);
    const targets: readonly EngineId[] = options?.engine ? [options.engine] : ALL_ENGINE_IDS;
    const allowSubprocessProbe = options?.allowSubprocessProbe ?? true;
    const force = options?.force ?? false;

    const tasks: Promise<void>[] = [];
    for (const engine of targets) {
      const existing = this.inFlight.get(engine);
      if (existing) {
        tasks.push(existing);
        continue;
      }
      const lastAttempt = this.lastProbeAttemptAt.get(engine) ?? 0;
      const elapsed = this.now() - lastAttempt;
      if (!force && lastAttempt > 0 && elapsed < this.refreshCooldownMs) {
        continue;
      }
      if (force && lastAttempt > 0 && elapsed < 3_000) {
        // Protect CLIs from rapid-fire double clicks while still allowing responsive manual refresh.
        continue;
      }
      if (this.liveOnly(engine, allowSubprocessProbe)) {
        const lastLiveOnly = this.lastLiveOnlyAttemptAt.get(engine) ?? 0;
        if (lastLiveOnly > 0 && this.now() - lastLiveOnly < 3_000) {
          continue;
        }
      }
      const task: Promise<void> = Promise.resolve().then(() =>
        this.refreshSingleEngine(
          engine,
          allowSubprocessProbe,
          () => this.inFlight.get(engine) === task,
        ),
      );
      this.inFlight.set(engine, task);
      tasks.push(task);
    }

    if (tasks.length > 0) {
      this.emitUpdated();
      await Promise.allSettled(tasks);
    }

    return this.getSnapshot();
  }

  private liveOnly(engine: EngineId, allowSubprocessProbe: boolean): boolean {
    return (
      !allowSubprocessProbe || (!isCliQuotaEngine(engine) && Boolean(this.isEngineBusy?.(engine)))
    );
  }

  private async refreshSingleEngine(
    engine: EngineId,
    allowSubprocessProbe: boolean,
    current: () => boolean,
  ): Promise<void> {
    if (!current()) return;
    try {
      // 1. Prefer live ACP session when available (zero subprocess spawn).
      if (this.requestLiveQuota) {
        const livePools = await this.requestLiveQuota(engine).catch(() => null);
        if (!current()) return;
        if (livePools && livePools.length > 0) {
          const ts = this.now();
          this.lastProbeAttemptAt.set(engine, ts);
          const prev = this.entries.get(engine) ?? createEmptyEngineUsageEntry(engine);
          this.entries.set(engine, {
            ...prev,
            quotaSource: "acp_quota",
            pools: livePools,
            quotaFetchedAt: ts,
            quotaError: null,
          });
          this.updatedAt = ts;
          return;
        }
      }

      if (this.liveOnly(engine, allowSubprocessProbe)) {
        this.lastLiveOnlyAttemptAt.set(engine, this.now());
        return;
      }

      this.lastProbeAttemptAt.set(engine, this.now());
      // 2. ターン実行中は読み取り専用の CLI に限定し、新しい ACP は起動しない。
      const probed = await this.probeQuota(engine);
      if (!current()) return;
      const prev = this.entries.get(engine) ?? createEmptyEngineUsageEntry(engine);
      const ts = probed.fetchedAt || this.now();
      if (probed.ok) {
        const nextPlanLabel = probed.planLabel ?? prev.planLabel;
        const keepPools =
          probed.quotaSource === "tier_only" &&
          probed.pools.length === 0 &&
          prev.pools.length > 0 &&
          prev.quotaFetchedAt !== null &&
          ts - prev.quotaFetchedAt <= TIER_ONLY_POOL_MAX_AGE_MS &&
          prev.pools.every((pool) =>
            pool.meters.every((meter) => meter.resetsAt === null || meter.resetsAt > ts),
          );
        const emptySource = nextPlanLabel !== null ? "tier_only" : "unavailable";
        this.entries.set(engine, {
          ...prev,
          quotaSource: keepPools
            ? prev.quotaSource
            : probed.pools.length > 0
              ? probed.quotaSource
              : emptySource,
          planLabel: nextPlanLabel,
          pools: keepPools ? prev.pools : probed.pools,
          quotaFetchedAt: keepPools ? prev.quotaFetchedAt : ts,
          quotaError: null,
        });
      } else {
        this.entries.set(engine, {
          ...prev,
          quotaError: probed.error ?? "Quota probe failed",
        });
      }
      this.updatedAt = ts;
    } catch (err) {
      if (!current()) return;
      const prev = this.entries.get(engine) ?? createEmptyEngineUsageEntry(engine);
      this.entries.set(engine, {
        ...prev,
        quotaError: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (current()) {
        this.inFlight.delete(engine);
        this.syncConsumption(true);
        this.emitUpdated();
      }
    }
  }

  private syncConsumption(force: boolean): void {
    const nowMs = this.now();
    if (!force && nowMs - this.consumptionCachedAt < DEFAULT_CONSUMPTION_CACHE_MS) {
      return;
    }
    let summaryByEngine: Record<EngineId, EngineConsumptionSummary>;
    try {
      summaryByEngine = this.mainDb.queryEngineConsumptionSummary(nowMs);
    } catch {
      return;
    }
    this.consumptionCachedAt = nowMs;
    for (const engine of ALL_ENGINE_IDS) {
      const prev = this.entries.get(engine) ?? createEmptyEngineUsageEntry(engine);
      const nextConsumption = summaryByEngine[engine];
      if (nextConsumption) {
        this.entries.set(engine, {
          ...prev,
          consumption: nextConsumption,
        });
      }
    }
    if (this.updatedAt === 0) {
      this.updatedAt = nowMs;
    }
  }

  private emitUpdated(): void {
    if (!this.onUpdated) {
      return;
    }
    this.onUpdated(this.getSnapshot());
  }
}
