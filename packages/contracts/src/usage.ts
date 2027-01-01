import { ALL_ENGINE_IDS, type EngineId } from "./engines.js";

export type EngineQuotaSource = "acp_quota" | "cli_usage" | "tier_only" | "unavailable";

export type EngineQuotaMeterStatus = "ok" | "warning" | "exceeded";

/** Threshold (usedPercent >= 80, i.e. <= 20% remaining) where quiet indicators surface warnings. */
export const ENGINE_QUOTA_WARNING_USED_PERCENT = 80;

export interface EngineQuotaMeter {
  readonly meterId: string;
  readonly label: string | null;
  /** Provider-reported used percentage (0..100+). Null when unreported; never inferred from local tokens. */
  readonly usedPercent: number | null;
  readonly used: number | null;
  readonly limit: number | null;
  readonly remaining: number | null;
  readonly unit: string | null;
  /** ISO 8601 duration (e.g. "PT5H", "P7D", "P1M"). */
  readonly window: string | null;
  /** Epoch milliseconds parsed from provider RFC 3339 reset timestamp. */
  readonly resetsAt: number | null;
  readonly status: EngineQuotaMeterStatus | null;
}

export type EngineQuotaPoolState = "available" | "exhausted" | "unavailable";

export interface EngineQuotaPool {
  readonly poolId: string;
  readonly label: string | null;
  readonly description: string | null;
  readonly state: EngineQuotaPoolState;
  /** Normalized model-family hint when this pool applies to a specific model (e.g. "opus", "fable", "sonnet"). */
  readonly modelHint: string | null;
  readonly meters: readonly EngineQuotaMeter[];
}

export interface ModelConsumptionRow {
  readonly model: string | null;
  readonly turnsLast5h: number;
  readonly turnsLast24h: number;
  readonly turnsLast7d: number;
  readonly totalTokensLast24h: number | null;
  readonly totalTokensLast7d: number | null;
}

export interface EngineConsumptionSummary {
  readonly turnsLast5h: number;
  readonly turnsLast24h: number;
  readonly turnsLast7d: number;
  readonly totalTokensLast24h: number | null;
  readonly totalTokensLast7d: number | null;
  readonly byModel: readonly ModelConsumptionRow[];
}

export interface EngineUsageEntry {
  readonly engine: EngineId;
  readonly quotaSource: EngineQuotaSource;
  readonly planLabel: string | null;
  readonly pools: readonly EngineQuotaPool[];
  readonly quotaFetchedAt: number | null;
  readonly quotaError: string | null;
  readonly consumption: EngineConsumptionSummary;
}

export type EngineAuthState =
  | "not_installed"
  | "login_required"
  | "authenticated"
  | "reauth_required"
  | "unknown";

export interface EngineAuthStatus {
  readonly state: EngineAuthState;
  readonly reason:
    | "logged_out"
    | "unchecked"
    | "binary_unresolved"
    | "profile_dir_missing"
    | "status_authenticated"
    | "status_logged_out"
    | "session_new"
    | "turn_completed"
    | "rpc_auth_required";
  readonly nextAction: "install" | "login" | "check_profile" | "refresh" | "none";
  readonly profilePath: string;
  readonly retention: "persist_profile_and_credential_store";
  readonly importsOtherClients: false;
  readonly checking: boolean;
}

export interface EngineAccountProfileView {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly profilePath: string;
  readonly authState?: EngineAuthState;
}

export interface EngineAccountsState {
  readonly supportsMultiple: boolean;
  readonly activeAccountId: string;
  readonly accounts: readonly EngineAccountProfileView[];
}

export type EngineBinarySource = "managed" | "bundled" | "local_cli" | "explicit" | "unresolved";
export type EngineBinaryUpdateBlockReason =
  | "externally_managed"
  | "explicit_override"
  | "bundled_only"
  | "not_installed";

export interface EngineBinaryStatus {
  readonly version: string | null;
  readonly source: EngineBinarySource;
  readonly selfUpdateSupported: boolean;
  readonly selfUpdateBlockedReason: EngineBinaryUpdateBlockReason | null;
  readonly updating: boolean;
  readonly pendingIdle: boolean;
  readonly lastCheckedAt: number | null;
  readonly lastUpdatedAt: number | null;
  readonly updateError: string | null;
}

export interface EngineUsageSnapshot {
  readonly binaries?: Readonly<Record<EngineId, EngineBinaryStatus>>;
  readonly accounts?: Readonly<Record<EngineId, EngineAccountsState>>;
  readonly authActions?: {
    readonly login: readonly EngineId[];
    readonly logout: readonly EngineId[];
  };
  readonly auth?: Readonly<Record<EngineId, EngineAuthStatus>>;
  readonly updatedAt: number;
  readonly refreshingEngines: readonly EngineId[];
  readonly engines: Readonly<Record<EngineId, EngineUsageEntry>>;
}

export const EMPTY_ENGINE_CONSUMPTION: EngineConsumptionSummary = Object.freeze({
  turnsLast5h: 0,
  turnsLast24h: 0,
  turnsLast7d: 0,
  totalTokensLast24h: null,
  totalTokensLast7d: null,
  byModel: Object.freeze([]),
});

export function createEmptyEngineUsageEntry(engine: EngineId): EngineUsageEntry {
  return {
    engine,
    quotaSource: "unavailable",
    planLabel: null,
    pools: [],
    quotaFetchedAt: null,
    quotaError: null,
    consumption: EMPTY_ENGINE_CONSUMPTION,
  };
}

export function createEmptyEngineUsageSnapshot(updatedAt = 0): EngineUsageSnapshot {
  const engines = {} as Record<EngineId, EngineUsageEntry>;
  for (const engine of ALL_ENGINE_IDS) {
    engines[engine] = createEmptyEngineUsageEntry(engine);
  }
  return {
    updatedAt,
    refreshingEngines: [],
    engines,
  };
}

/**
 * Converts a provider-reported `usedPercent` (0..100+) into remaining percent clamped to `0..100`.
 */
export function computeRemainingPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) {
    return 0;
  }
  const remaining = 100 - usedPercent;
  if (remaining <= 0) return 0;
  if (remaining >= 100) return 100;
  return Math.round(remaining * 10) / 10;
}

/**
 * Returns true when a meter's provider-reported reset timestamp has already elapsed.
 * Callers must treat expired meters as unconfirmed rather than assuming 100% recovery.
 */
export function isMeterResetExpired(
  meter: Pick<EngineQuotaMeter, "resetsAt">,
  nowMs: number,
): boolean {
  return meter.resetsAt !== null && Number.isFinite(meter.resetsAt) && meter.resetsAt <= nowMs;
}

const GENERIC_POOL_IDS = new Set([
  "plan",
  "codex",
  "credits",
  "extra_usage",
  "pay_as_you_go",
  "default",
  "account",
]);

/**
 * Infers a normalized model hint from an ACP quota pool identifier/label when the pool
 * scopes a specific model family (e.g. Claude `seven_day_fable` / `"Fable weekly"` -> `"fable"`).
 */
export function inferQuotaPoolModelHint(poolId: string, label?: string | null): string | null {
  const normalizedId = poolId.trim().toLowerCase();
  if (!normalizedId || GENERIC_POOL_IDS.has(normalizedId)) {
    return null;
  }
  const sevenDayMatch = normalizedId.match(/^seven_day_([a-z0-9][a-z0-9_-]*)$/);
  if (sevenDayMatch?.[1] && sevenDayMatch[1] !== "overage_included") {
    return sevenDayMatch[1];
  }
  const fiveHourMatch = normalizedId.match(/^five_hour_([a-z0-9][a-z0-9_-]*)$/);
  if (fiveHourMatch?.[1]) {
    return fiveHourMatch[1];
  }
  if (label) {
    const labelMatch = label
      .trim()
      .toLowerCase()
      .match(/^([a-z0-9][a-z0-9._-]*)\s+(?:weekly|daily|5-hour|limit)$/);
    if (
      labelMatch?.[1] &&
      !["plan", "extra", "monthly", "weekly", "5-hour"].includes(labelMatch[1])
    ) {
      return labelMatch[1];
    }
  }
  return null;
}

/**
 * Returns true if a model-specific quota pool matches the given model id or display label.
 */
export function doesQuotaPoolMatchModel(
  pool: Pick<EngineQuotaPool, "modelHint">,
  modelIdOrLabel: string | null | undefined,
): boolean {
  if (!pool.modelHint || !modelIdOrLabel) {
    return false;
  }
  const needle = pool.modelHint.toLowerCase();
  const haystack = modelIdOrLabel.toLowerCase();
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(haystack);
}
