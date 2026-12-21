import {
  ALL_ENGINE_IDS,
  computeRemainingPercent,
  doesQuotaPoolMatchModel,
  ENGINE_QUOTA_WARNING_USED_PERCENT,
  type EngineCircuitStatus,
  type EngineId,
  type EngineQuotaMeter,
  type EngineQuotaPool,
  type EngineUsageEntry,
  type EngineUsageSnapshot,
  isMeterResetExpired,
} from "@anyprojects/contracts";
import { ENGINE_META } from "./components/EngineBadge.js";
import { resolveEffectiveCircuitState } from "./components/inspector-helpers.js";
import { t as tr } from "./i18n/index.js";
import { SHORT_NAMES } from "./model-options.js";

export type EngineIndicatorTone = "neutral" | "warning" | "limited";

export interface EngineIndicatorItem {
  readonly engine: EngineId;
  readonly tone: EngineIndicatorTone;
  readonly label: string;
}

export interface EngineUsageFooterSummary {
  readonly indicators: readonly EngineIndicatorItem[];
  /** Non-null ONLY when at least one engine is limited, overloaded, or <= 20% remaining. */
  readonly alertHeadline: string | null;
  /** Compact variant tailored for the narrow 252px sidebar footer without truncating percentages. */
  readonly compactAlertHeadline: string | null;
  readonly alertTone: EngineIndicatorTone;
  readonly hasAttention: boolean;
}

export interface HighlightedMeter {
  readonly pool: EngineQuotaPool;
  readonly meter: EngineQuotaMeter;
  readonly remainingPercent: number;
  readonly expired: boolean;
}

export function formatCompactTokens(tokens: number | null): string | null {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) {
    return null;
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.round(tokens));
}

export function formatWindowShortLabel(meter: Pick<EngineQuotaMeter, "window" | "label">): string {
  switch (meter.window) {
    case "PT5H":
      return tr("5h");
    case "P7D":
      return tr("Weekly");
    case "P1M":
      return tr("Monthly");
    case "P1D":
      return tr("Daily");
    case "PT1H":
      return tr("1h");
    default:
      return meter.label ?? tr("Limit");
  }
}

function formatCompactRemainingPercent(usedPercent: number): string {
  const left = computeRemainingPercent(usedPercent);
  const rounded =
    left < 10 && left > 0 ? left.toFixed(1).replace(/\.0$/, "") : String(Math.round(left));
  return `${rounded}%`;
}

export function formatPercentLeft(usedPercent: number): string {
  const left = computeRemainingPercent(usedPercent);
  const rounded =
    left < 10 && left > 0 ? left.toFixed(1).replace(/\.0$/, "") : String(Math.round(left));
  return tr("{percent}% left", { percent: rounded });
}

export function formatPercentUsed(usedPercent: number): string {
  const clamped = Math.max(0, Math.round(usedPercent * 10) / 10);
  const text =
    clamped < 10 && clamped > 0
      ? clamped.toFixed(1).replace(/\.0$/, "")
      : String(Math.round(clamped));
  return tr("{percent}% used", { percent: text });
}

export function formatResetTimestamp(resetsAt: number | null, nowMs: number): string | null {
  if (resetsAt === null || !Number.isFinite(resetsAt)) {
    return null;
  }
  if (resetsAt <= nowMs) {
    return tr("Reset elapsed");
  }
  const diffMs = resetsAt - nowMs;
  const target = new Date(resetsAt);
  const nowDate = new Date(nowMs);
  const timeStr = target.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const sameDay =
    target.getFullYear() === nowDate.getFullYear() &&
    target.getMonth() === nowDate.getMonth() &&
    target.getDate() === nowDate.getDate();
  if (sameDay) {
    return tr("Resets {date}", { date: `${timeStr}` });
  }
  if (diffMs < 7 * 24 * 60 * 60 * 1_000) {
    const weekday = target.toLocaleDateString([], { weekday: "short" });
    return tr("Resets {date}", { date: `${weekday} ${timeStr}` });
  }
  const dateStr = target.toLocaleDateString([], { month: "short", day: "numeric" });
  return tr("Resets {date}", { date: `${dateStr}` });
}

export function formatUpdatedTime(fetchedAt: number | null): string {
  if (fetchedAt === null || !Number.isFinite(fetchedAt) || fetchedAt <= 0) {
    return tr("Not synced");
  }
  return new Date(fetchedAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatCurrencyAmount(amount: number, unit: string): string {
  if (unit === "USD") {
    return `$${amount.toFixed(2)}`;
  }
  if (unit === "credits") {
    return tr("{amount} credits", { amount: Math.round(amount).toLocaleString() });
  }
  return `${amount.toLocaleString()} ${unit}`;
}

/**
 * Picks the most constrained active percentage meter for an engine (shared pools first,
 * falling back to model-specific pools if no shared pool reports a percentage).
 */
export function findMostConstrainedMeter(
  entry: EngineUsageEntry | undefined,
  nowMs: number,
  options?: { readonly includeModelSpecific?: boolean },
): HighlightedMeter | null {
  if (!entry) {
    return null;
  }
  const includeModelSpecific = options?.includeModelSpecific ?? false;
  let best: HighlightedMeter | null = null;
  for (const pool of entry.pools) {
    if (pool.state === "unavailable") continue;
    if (!includeModelSpecific && pool.modelHint !== null) continue;
    if (pool.poolId === "pay_as_you_go" || pool.poolId === "extra_usage") continue;
    for (const meter of pool.meters) {
      if (meter.usedPercent === null) continue;
      const expired = isMeterResetExpired(meter, nowMs);
      const candidate: HighlightedMeter = {
        pool,
        meter,
        remainingPercent: computeRemainingPercent(meter.usedPercent),
        expired,
      };
      if (
        !best ||
        (best.expired && !candidate.expired) ||
        (best.expired === candidate.expired && candidate.remainingPercent < best.remainingPercent)
      ) {
        best = candidate;
      }
    }
  }
  if (!best && !includeModelSpecific) {
    return findMostConstrainedMeter(entry, nowMs, { includeModelSpecific: true });
  }
  return best;
}

/**
 * Finds a model-specific quota meter (e.g. Claude `Fable weekly` / `Opus weekly`) matching a model row.
 */
export function findModelSpecificMeter(
  entry: EngineUsageEntry | undefined,
  modelId: string | null | undefined,
  modelLabel: string | null | undefined,
  nowMs: number,
): HighlightedMeter | null {
  if (!entry) {
    return null;
  }
  for (const pool of entry.pools) {
    if (!pool.modelHint || pool.state === "unavailable") continue;
    if (!doesQuotaPoolMatchModel(pool, modelId) && !doesQuotaPoolMatchModel(pool, modelLabel)) {
      continue;
    }
    const meter = pool.meters.find((m) => m.usedPercent !== null);
    if (!meter || meter.usedPercent === null) continue;
    return {
      pool,
      meter,
      remainingPercent: computeRemainingPercent(meter.usedPercent),
      expired: isMeterResetExpired(meter, nowMs),
    };
  }
  return null;
}

export function resolveEngineTone(
  entry: EngineUsageEntry | undefined,
  circuit: EngineCircuitStatus | undefined,
  nowMs: number,
): {
  readonly tone: EngineIndicatorTone;
  readonly shortReason: string | null;
  readonly compactReason: string | null;
  readonly severity: number;
} {
  const effectiveCircuit = resolveEffectiveCircuitState(circuit, nowMs);
  if (effectiveCircuit === "open") {
    const label = circuit?.limitKind === "overloaded" ? tr("Overloaded") : tr("Limited");
    return { tone: "limited", shortReason: label, compactReason: label, severity: 3 };
  }
  if (effectiveCircuit === "half_open") {
    const retry = tr("Retry");
    return { tone: "warning", shortReason: retry, compactReason: retry, severity: 2 };
  }
  const constrained = findMostConstrainedMeter(entry, nowMs);
  if (constrained && !constrained.expired) {
    if (
      constrained.pool.state === "exhausted" ||
      constrained.meter.status === "exceeded" ||
      constrained.remainingPercent <= 0
    ) {
      return {
        tone: "limited",
        shortReason: tr("{percent}% left", { percent: 0 }),
        compactReason: "0%",
        severity: 3,
      };
    }
    if (
      constrained.meter.status === "warning" ||
      (constrained.meter.usedPercent ?? 0) >= ENGINE_QUOTA_WARNING_USED_PERCENT
    ) {
      const usedPercent = constrained.meter.usedPercent ?? 100;
      return {
        tone: "warning",
        shortReason: formatPercentLeft(usedPercent),
        compactReason: formatCompactRemainingPercent(usedPercent),
        severity: 2,
      };
    }
  }
  return { tone: "neutral", shortReason: null, compactReason: null, severity: 0 };
}

/**
 * Computes the quiet footer summary for the 4 fixed-order engines.
 * Normal state renders neutral dots with NO headline text.
 */
export function buildEngineUsageFooterSummary(
  usage: EngineUsageSnapshot | null,
  circuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>,
  nowMs: number,
): EngineUsageFooterSummary {
  const indicators: EngineIndicatorItem[] = [];
  let topAlert: {
    engine: EngineId;
    tone: EngineIndicatorTone;
    reason: string;
    compactReason: string;
    severity: number;
  } | null = null;

  for (const engine of ALL_ENGINE_IDS) {
    const entry = usage?.engines[engine];
    const circuit = circuits[engine];
    const resolved = resolveEngineTone(entry, circuit, nowMs);
    const metaLabel = ENGINE_META[engine].label;
    indicators.push({
      engine,
      tone: resolved.tone,
      label: resolved.shortReason
        ? `${metaLabel}: ${resolved.shortReason}`
        : `${metaLabel}: ${tr("Available")}`,
    });
    if (resolved.shortReason && (!topAlert || resolved.severity > topAlert.severity)) {
      topAlert = {
        engine,
        tone: resolved.tone,
        reason: resolved.shortReason,
        compactReason: resolved.compactReason ?? resolved.shortReason,
        severity: resolved.severity,
      };
    }
  }

  return {
    indicators,
    alertHeadline: topAlert ? `${SHORT_NAMES[topAlert.engine]} ${topAlert.reason}` : null,
    compactAlertHeadline: topAlert
      ? `${SHORT_NAMES[topAlert.engine]} ${topAlert.compactReason}`
      : null,
    alertTone: topAlert?.tone ?? "neutral",
    hasAttention: topAlert !== null,
  };
}

/**
 * Formats the single-line summary shown right below the engine tabs inside `ModelPicker`.
 */
export function formatModelPickerEngineSummary(
  entry: EngineUsageEntry | undefined,
  circuit: EngineCircuitStatus | undefined,
  nowMs: number,
): { readonly text: string; readonly tone: EngineIndicatorTone } {
  const effectiveCircuit = resolveEffectiveCircuitState(circuit, nowMs);
  if (effectiveCircuit === "open") {
    const limitKind = circuit?.limitKind ?? "quota";
    const kindLabel =
      limitKind === "overloaded"
        ? tr("Temporarily overloaded")
        : limitKind === "rate_limit"
          ? tr("Rate limited")
          : tr("Usage limit reached");
    const reset = formatResetTimestamp(circuit?.providerResetsAt ?? null, nowMs);
    const fallbackNote =
      limitKind === "quota" ? tr("Reset time unavailable") : tr("Retry in a few minutes");
    return {
      tone: "limited",
      text: `${kindLabel} · ${reset ?? fallbackNote}`,
    };
  }
  if (effectiveCircuit === "half_open") {
    return { tone: "warning", text: tr("Ready to retry") };
  }

  if (entry) {
    const sharedMeters: string[] = [];
    let worstTone: EngineIndicatorTone = "neutral";
    for (const pool of entry.pools) {
      if (pool.state === "unavailable" || pool.modelHint !== null) continue;
      if (pool.poolId === "pay_as_you_go" || pool.poolId === "extra_usage") continue;
      for (const meter of pool.meters) {
        if (meter.usedPercent === null) continue;
        const expired = isMeterResetExpired(meter, nowMs);
        const win = formatWindowShortLabel(meter);
        if (expired) {
          sharedMeters.push(tr("{window} unconfirmed", { window: win }));
        } else {
          sharedMeters.push(`${win} ${formatPercentLeft(meter.usedPercent)}`);
          if (meter.usedPercent >= 100 || meter.status === "exceeded") {
            worstTone = "limited";
          } else if (
            meter.usedPercent >= ENGINE_QUOTA_WARNING_USED_PERCENT ||
            meter.status === "warning"
          ) {
            if (worstTone === "neutral") worstTone = "warning";
          }
        }
      }
    }
    if (sharedMeters.length > 0) {
      const constrained = findMostConstrainedMeter(entry, nowMs);
      const reset =
        constrained && !constrained.expired
          ? formatResetTimestamp(constrained.meter.resetsAt, nowMs)
          : null;
      return {
        tone: worstTone,
        text: reset
          ? `${sharedMeters.slice(0, 2).join(" · ")} · ${reset}`
          : sharedMeters.slice(0, 2).join(" · "),
      };
    }

    const parts: string[] = [];
    if (entry.planLabel) {
      parts.push(entry.planLabel);
    }
    if (entry.consumption.turnsLast24h > 0) {
      const tok = formatCompactTokens(entry.consumption.totalTokensLast24h);
      parts.push(
        tok
          ? tr("{count} turns · {tokens} tok today", {
              count: entry.consumption.turnsLast24h,
              tokens: tok,
            })
          : tr("{count} turns today", { count: entry.consumption.turnsLast24h }),
      );
    } else if (entry.quotaSource === "unavailable") {
      parts.push(tr("Quota not reported by CLI"));
    }
    if (parts.length > 0) {
      return { tone: "neutral", text: parts.join(" · ") };
    }
  }

  return { tone: "neutral", text: tr("Available") };
}
