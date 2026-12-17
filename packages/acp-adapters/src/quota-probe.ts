import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  type EngineId,
  type EngineQuotaMeter,
  type EngineQuotaMeterStatus,
  type EngineQuotaPool,
  type EngineQuotaPoolState,
  type EngineQuotaSource,
  inferQuotaPoolModelHint,
} from "@anyprojects/contracts";
import { type EngineSpawnSpec, getDefaultEngineSpawnSpec } from "./specs.js";
import {
  attachNdjsonLineSplitter,
  classifyAcpStdoutLine,
  DEFAULT_MAX_NDJSON_LINE_LENGTH,
} from "./transport-filter.js";

const execFileAsync = promisify(execFile);

export interface AcpTurnModelUsage {
  readonly model: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly totalTokens: number;
}

export interface EngineQuotaProbeResult {
  readonly engine: EngineId;
  readonly ok: boolean;
  readonly quotaSource: EngineQuotaSource;
  readonly planLabel: string | null;
  readonly pools: readonly EngineQuotaPool[];
  readonly fetchedAt: number;
  readonly error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Heuristic: values below 1e11 are Unix seconds; otherwise epoch ms.
    return value > 0 && value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizePoolState(value: unknown): EngineQuotaPoolState {
  if (value === "available" || value === "exhausted" || value === "unavailable") {
    return value;
  }
  return "unavailable";
}

function normalizeMeterStatus(value: unknown): EngineQuotaMeterStatus | null {
  if (value === "ok" || value === "warning" || value === "exceeded") {
    return value;
  }
  return null;
}

/**
 * Parses an ACP `quota/status` response or `quota/status_update` notification payload
 * into normalized `EngineQuotaPool[]`. Never fabricates percentages or reset times.
 */
export function parseAcpQuotaPools(raw: unknown): readonly EngineQuotaPool[] {
  if (!isRecord(raw) || !Array.isArray(raw["pools"])) {
    return [];
  }
  const pools: EngineQuotaPool[] = [];
  for (const rawPool of raw["pools"]) {
    if (!isRecord(rawPool)) {
      continue;
    }
    const poolId = asNonEmptyString(rawPool["poolId"]);
    if (!poolId) {
      continue;
    }
    const label = asNonEmptyString(rawPool["label"]);
    const description = asNonEmptyString(rawPool["description"]);
    const state =
      rawPool["state"] === undefined || rawPool["state"] === null
        ? "available"
        : normalizePoolState(rawPool["state"]);

    const rawMeters = Array.isArray(rawPool["meters"]) ? rawPool["meters"] : [];
    const meters: EngineQuotaMeter[] = [];
    for (const rawMeter of rawMeters) {
      if (!isRecord(rawMeter)) {
        continue;
      }
      const meterId = asNonEmptyString(rawMeter["meterId"]);
      if (!meterId) {
        continue;
      }
      meters.push({
        meterId,
        label: asNonEmptyString(rawMeter["label"]),
        usedPercent: asFiniteNumber(rawMeter["usedPercent"]),
        used: asFiniteNumber(rawMeter["used"]),
        limit: asFiniteNumber(rawMeter["limit"]),
        remaining: asFiniteNumber(rawMeter["remaining"]),
        unit: asNonEmptyString(rawMeter["unit"]),
        window: asNonEmptyString(rawMeter["window"]),
        resetsAt: parseTimestampMs(rawMeter["resetsAt"]),
        status: normalizeMeterStatus(rawMeter["status"]),
      });
    }

    const metaObj = isRecord(rawPool["_meta"]) ? rawPool["_meta"] : null;
    const explicitModelSlug = metaObj ? asNonEmptyString(metaObj["normalModelSlug"]) : null;
    const modelHint = explicitModelSlug ?? inferQuotaPoolModelHint(poolId, label);

    pools.push({
      poolId,
      label,
      description,
      state,
      modelHint,
      meters,
    });
  }
  return pools;
}

function periodToIsoWindow(period: string | null): string | null {
  switch (period?.toLowerCase()) {
    case "monthly":
    case "month":
      return "P1M";
    case "weekly":
    case "week":
      return "P7D";
    case "daily":
    case "day":
      return "P1D";
    case "hourly":
    case "hour":
      return "PT1H";
    default:
      return null;
  }
}

/**
 * Parses `grok usage --json` output into normalized `EngineQuotaPool[]` and plan label.
 */
export function parseGrokUsageJson(rawJson: string): {
  readonly planLabel: string | null;
  readonly pools: readonly EngineQuotaPool[];
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const planLabel = asNonEmptyString(parsed["plan"]);
  const period = asNonEmptyString(parsed["period"]);
  const usedPercent = asFiniteNumber(parsed["usedPercent"]);
  const resetsAt = parseTimestampMs(parsed["resetsAt"]);
  const statusStr = asNonEmptyString(parsed["status"]);

  const pools: EngineQuotaPool[] = [];
  if (usedPercent !== null || resetsAt !== null) {
    const windowIso = periodToIsoWindow(period);
    const label =
      period && period.toLowerCase() === "monthly"
        ? "Monthly limit"
        : period
          ? `${period.charAt(0).toUpperCase()}${period.slice(1)} limit`
          : "Plan limit";
    const meterStatus: EngineQuotaMeterStatus | null =
      usedPercent === null
        ? null
        : usedPercent >= 100
          ? "exceeded"
          : usedPercent >= 80
            ? "warning"
            : "ok";
    pools.push({
      poolId: "plan",
      label: planLabel ? `${planLabel} plan` : "Plan usage",
      description: null,
      state:
        statusStr === "exhausted" || (usedPercent !== null && usedPercent >= 100)
          ? "exhausted"
          : "available",
      modelHint: null,
      meters: [
        {
          meterId: period?.toLowerCase() ?? "plan",
          label,
          usedPercent: usedPercent !== null ? Math.round(usedPercent * 10) / 10 : null,
          used: null,
          limit: null,
          remaining: null,
          unit: null,
          window: windowIso,
          resetsAt,
          status: meterStatus,
        },
      ],
    });
  }

  const payg = isRecord(parsed["payAsYouGo"]) ? parsed["payAsYouGo"] : null;
  if (payg) {
    const mode = asNonEmptyString(payg["mode"]);
    const usedCents = asFiniteNumber(payg["usedCents"]);
    const limitCents = asFiniteNumber(payg["limitCents"]);
    if (mode !== "disabled" && (usedCents !== null || limitCents !== null)) {
      const usedUsd = usedCents !== null ? Math.round(usedCents) / 100 : null;
      const limitUsd = limitCents !== null ? Math.round(limitCents) / 100 : null;
      const remainingUsd =
        usedUsd !== null && limitUsd !== null
          ? Math.max(0, Math.round((limitUsd - usedUsd) * 100) / 100)
          : null;
      const paygPercent =
        usedUsd !== null && limitUsd !== null && limitUsd > 0
          ? Math.round((usedUsd / limitUsd) * 1000) / 10
          : null;
      pools.push({
        poolId: "pay_as_you_go",
        label: "Pay-as-you-go",
        description: null,
        state:
          usedUsd !== null && limitUsd !== null && usedUsd >= limitUsd ? "exhausted" : "available",
        modelHint: null,
        meters: [
          {
            meterId: "spend",
            label: "Spend limit",
            usedPercent: paygPercent,
            used: usedUsd,
            limit: limitUsd,
            remaining: remainingUsd,
            unit: "USD",
            window: "P1M",
            resetsAt,
            status:
              paygPercent === null
                ? null
                : paygPercent >= 100
                  ? "exceeded"
                  : paygPercent >= 80
                    ? "warning"
                    : "ok",
          },
        ],
      });
    }
  }

  return { planLabel, pools };
}

/**
 * Extracts the Google Antigravity plan tier name from a `session/new` response `_meta`.
 */
export function extractAntigravityTierLabel(rawResult: Record<string, unknown>): string | null {
  const meta = isRecord(rawResult["_meta"]) ? rawResult["_meta"] : null;
  if (!meta) return null;
  const agy = isRecord(meta["antigravity"]) ? meta["antigravity"] : null;
  if (!agy) return null;
  const tier = isRecord(agy["tier"]) ? agy["tier"] : null;
  if (!tier) return null;
  return asNonEmptyString(tier["name"]);
}

function parseTokenCountObject(raw: unknown): Omit<AcpTurnModelUsage, "model"> | null {
  if (!isRecord(raw)) {
    return null;
  }
  const input =
    asFiniteNumber(raw["inputTokens"]) ??
    asFiniteNumber(raw["input_tokens"]) ??
    asFiniteNumber(raw["promptTokens"]) ??
    0;
  const output =
    asFiniteNumber(raw["outputTokens"]) ??
    asFiniteNumber(raw["output_tokens"]) ??
    asFiniteNumber(raw["candidatesTokens"]) ??
    0;
  const cachedRead =
    asFiniteNumber(raw["cachedInputTokens"]) ??
    asFiniteNumber(raw["cachedReadTokens"]) ??
    asFiniteNumber(raw["cache_read_input_tokens"]) ??
    asFiniteNumber(raw["cachedTokens"]) ??
    0;
  const cachedWrite =
    asFiniteNumber(raw["cachedWriteTokens"]) ??
    asFiniteNumber(raw["cache_creation_input_tokens"]) ??
    0;
  const cached = Math.max(0, cachedRead) + Math.max(0, cachedWrite);
  const explicitTotal = asFiniteNumber(raw["totalTokens"]) ?? asFiniteNumber(raw["total_tokens"]);
  const total = explicitTotal ?? Math.max(0, input) + Math.max(0, output) + cached;
  if (total <= 0 && input <= 0 && output <= 0 && cached <= 0) {
    return null;
  }
  return {
    inputTokens: Math.max(0, Math.round(input)),
    outputTokens: Math.max(0, Math.round(output)),
    cachedTokens: Math.max(0, Math.round(cached)),
    totalTokens: Math.max(0, Math.round(total)),
  };
}

/**
 * Extracts per-model (or flat turn-level) token usage from `session/prompt` response `_meta`.
 * Supports Claude `_meta.quota.model_usage` / `_meta.quota.token_count` and Antigravity `_meta.antigravity.turnUsage`.
 */
export function extractTurnUsageMeta(
  rawResult: Record<string, unknown>,
  fallbackModel?: string | null,
): readonly AcpTurnModelUsage[] {
  const meta = isRecord(rawResult["_meta"]) ? rawResult["_meta"] : null;
  if (!meta) {
    return [];
  }

  const quota = isRecord(meta["quota"]) ? meta["quota"] : null;
  if (quota) {
    if (Array.isArray(quota["model_usage"])) {
      const rows: AcpTurnModelUsage[] = [];
      for (const entry of quota["model_usage"]) {
        if (!isRecord(entry)) continue;
        const model = asNonEmptyString(entry["model"]);
        const counts = parseTokenCountObject(entry["token_count"] ?? entry);
        if (counts) {
          rows.push({ model: model ?? fallbackModel ?? null, ...counts });
        }
      }
      if (rows.length > 0) {
        return rows;
      }
    }
    const flatCounts = parseTokenCountObject(quota["token_count"]);
    if (flatCounts) {
      return [{ model: fallbackModel ?? null, ...flatCounts }];
    }
  }

  const agy = isRecord(meta["antigravity"]) ? meta["antigravity"] : null;
  if (agy) {
    const agyCounts = parseTokenCountObject(agy["turnUsage"] ?? agy["usage"]);
    if (agyCounts) {
      return [{ model: fallbackModel ?? null, ...agyCounts }];
    }
  }

  return [];
}

async function probeGrokCliQuota(timeoutMs: number): Promise<EngineQuotaProbeResult> {
  const fetchedAt = Date.now();
  try {
    const { stdout } = await execFileAsync("grok", ["usage", "--json"], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      env: { ...process.env },
    });
    const parsed = parseGrokUsageJson(stdout);
    if (!parsed) {
      return {
        engine: "grok",
        ok: false,
        quotaSource: "unavailable",
        planLabel: null,
        pools: [],
        fetchedAt: Date.now(),
        error: "Could not parse `grok usage --json` output",
      };
    }
    return {
      engine: "grok",
      ok: true,
      quotaSource: parsed.pools.length > 0 ? "cli_usage" : "unavailable",
      planLabel: parsed.planLabel,
      pools: parsed.pools,
      fetchedAt: Date.now(),
    };
  } catch (err) {
    return {
      engine: "grok",
      ok: false,
      quotaSource: "unavailable",
      planLabel: null,
      pools: [],
      fetchedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function probeAcpEngineQuota(
  engine: Exclude<EngineId, "grok">,
  options?: {
    readonly spec?: EngineSpawnSpec;
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly maxStdoutLineLength?: number;
  },
): Promise<EngineQuotaProbeResult> {
  const spec = options?.spec ?? getDefaultEngineSpawnSpec(engine);
  const timeoutMs = options?.timeoutMs ?? 8_000;
  const cwd = options?.cwd ?? process.cwd();
  const maxStdoutLineLength = options?.maxStdoutLineLength ?? DEFAULT_MAX_NDJSON_LINE_LENGTH;

  return new Promise<EngineQuotaProbeResult>((resolveProbe) => {
    let settled = false;
    let detachStdout: (() => void) | undefined;
    let latestNotifiedPools: readonly EngineQuotaPool[] = [];
    let detectedPlanLabel: string | null = null;

    const child = spawn(spec.command, [...spec.args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    const stderrChunks: string[] = [];
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrChunks.length < 8) {
        stderrChunks.push(chunk);
      }
    });

    const safeWrite = (payload: unknown): void => {
      if (settled || child.killed || child.stdin.destroyed || child.stdin.writableEnded) {
        return;
      }
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // Error event handler on child.stdin or exit handler will settle the probe.
      }
    };

    const finish = (result: EngineQuotaProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detachStdout?.();
      detachStdout = undefined;
      if (child.exitCode === null && child.signalCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Process already exited.
        }
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Process already exited.
            }
          }
        }, 1_500);
        killTimer.unref();
        child.once("exit", () => clearTimeout(killTimer));
      }
      resolveProbe(result);
    };

    child.stdin.on("error", (err) => {
      finish({
        engine,
        ok: latestNotifiedPools.length > 0 || detectedPlanLabel !== null,
        quotaSource:
          latestNotifiedPools.length > 0
            ? "acp_quota"
            : detectedPlanLabel !== null
              ? "tier_only"
              : "unavailable",
        planLabel: detectedPlanLabel,
        pools: latestNotifiedPools,
        fetchedAt: Date.now(),
        ...(latestNotifiedPools.length === 0 && detectedPlanLabel === null
          ? { error: `stdin error: ${err.message}` }
          : {}),
      });
    });

    const timer = setTimeout(() => {
      finish({
        engine,
        ok: latestNotifiedPools.length > 0 || detectedPlanLabel !== null,
        quotaSource:
          latestNotifiedPools.length > 0
            ? "acp_quota"
            : detectedPlanLabel !== null
              ? "tier_only"
              : "unavailable",
        planLabel: detectedPlanLabel,
        pools: latestNotifiedPools,
        fetchedAt: Date.now(),
        ...(latestNotifiedPools.length === 0 && detectedPlanLabel === null
          ? { error: `Quota probe timed out after ${timeoutMs}ms` }
          : {}),
      });
    }, timeoutMs);

    child.on("error", (err) => {
      finish({
        engine,
        ok: false,
        quotaSource: "unavailable",
        planLabel: null,
        pools: [],
        fetchedAt: Date.now(),
        error: `Spawn error: ${err.message}`,
      });
    });

    detachStdout = attachNdjsonLineSplitter(
      child.stdout,
      (line) => {
        const classified = classifyAcpStdoutLine(engine, line);
        if (classified.kind === "ext_request") {
          safeWrite(classified.reply);
          return;
        }
        if (classified.kind !== "acp_message") {
          return;
        }
        const msg = classified.message;
        if (msg["id"] === undefined && msg["method"] === "quota/status_update") {
          const pools = parseAcpQuotaPools(msg["params"]);
          if (pools.length > 0) {
            latestNotifiedPools = pools;
          }
          return;
        }

        if (msg["id"] === 1) {
          if (isRecord(msg["error"])) {
            finish({
              engine,
              ok: false,
              quotaSource: "unavailable",
              planLabel: null,
              pools: [],
              fetchedAt: Date.now(),
              error: `Initialize failed: ${JSON.stringify(msg["error"])}`,
            });
            return;
          }
          const resultObj = isRecord(msg["result"]) ? msg["result"] : {};
          const agentCaps = isRecord(resultObj["agentCapabilities"])
            ? resultObj["agentCapabilities"]
            : {};
          const supportsQuota =
            agentCaps["quota"] !== undefined &&
            agentCaps["quota"] !== false &&
            Object.hasOwn(agentCaps, "quota");

          if (engine === "codex" && supportsQuota) {
            safeWrite({ jsonrpc: "2.0", id: 2, method: "quota/status", params: {} });
            return;
          }
          if (engine === "claude" && supportsQuota) {
            // Claude ACP reads `/usage` through a live session query (0 LLM tokens).
            safeWrite({
              jsonrpc: "2.0",
              id: 3,
              method: "session/new",
              params: { cwd, mcpServers: [] },
            });
            return;
          }
          if (engine === "antigravity") {
            safeWrite({
              jsonrpc: "2.0",
              id: 3,
              method: "session/new",
              params: { cwd, mcpServers: [] },
            });
            return;
          }
          finish({
            engine,
            ok: true,
            quotaSource: "unavailable",
            planLabel: null,
            pools: [],
            fetchedAt: Date.now(),
          });
          return;
        }

        if (msg["id"] === 3) {
          if (isRecord(msg["error"])) {
            finish({
              engine,
              ok: false,
              quotaSource: "unavailable",
              planLabel: null,
              pools: [],
              fetchedAt: Date.now(),
              error: `session/new failed: ${JSON.stringify(msg["error"])}`,
            });
            return;
          }
          const resultObj = isRecord(msg["result"]) ? msg["result"] : {};
          if (engine === "antigravity") {
            detectedPlanLabel = extractAntigravityTierLabel(resultObj);
            finish({
              engine,
              ok: true,
              quotaSource: detectedPlanLabel ? "tier_only" : "unavailable",
              planLabel: detectedPlanLabel,
              pools: [],
              fetchedAt: Date.now(),
            });
            return;
          }
          // Claude: now query quota/status over the newly opened 0-token session.
          safeWrite({ jsonrpc: "2.0", id: 2, method: "quota/status", params: {} });
          return;
        }

        if (msg["id"] === 2) {
          if (isRecord(msg["error"])) {
            finish({
              engine,
              ok: latestNotifiedPools.length > 0,
              quotaSource: latestNotifiedPools.length > 0 ? "acp_quota" : "unavailable",
              planLabel: detectedPlanLabel,
              pools: latestNotifiedPools,
              fetchedAt: Date.now(),
              ...(latestNotifiedPools.length === 0
                ? { error: `quota/status failed: ${JSON.stringify(msg["error"])}` }
                : {}),
            });
            return;
          }
          const pools = parseAcpQuotaPools(msg["result"]);
          const resolvedPools = pools.length > 0 ? pools : latestNotifiedPools;
          finish({
            engine,
            ok: true,
            quotaSource: resolvedPools.length > 0 ? "acp_quota" : "unavailable",
            planLabel: detectedPlanLabel,
            pools: resolvedPools,
            fetchedAt: Date.now(),
          });
        }
      },
      { maxLineLength: maxStdoutLineLength },
    );

    child.on("exit", (code, signal) => {
      if (!settled) {
        finish({
          engine,
          ok: latestNotifiedPools.length > 0 || detectedPlanLabel !== null,
          quotaSource:
            latestNotifiedPools.length > 0
              ? "acp_quota"
              : detectedPlanLabel !== null
                ? "tier_only"
                : "unavailable",
          planLabel: detectedPlanLabel,
          pools: latestNotifiedPools,
          fetchedAt: Date.now(),
          ...(latestNotifiedPools.length === 0 && detectedPlanLabel === null
            ? {
                error: `Process exited before quota response (code=${String(code)}, signal=${String(signal)}). ${stderrChunks.join("").slice(0, 200)}`,
              }
            : {}),
        });
      }
    });

    safeWrite({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "anyprojects-quota-probe", version: "0.1.0" },
      },
    });
  });
}

/**
 * Runs a 0-token quota/tier probe for the requested engine when no live ACP session is active.
 */
export async function probeEngineQuota(
  engine: EngineId,
  options?: {
    readonly spec?: EngineSpawnSpec;
    readonly cwd?: string;
    readonly timeoutMs?: number;
  },
): Promise<EngineQuotaProbeResult> {
  if (engine === "grok") {
    return probeGrokCliQuota(options?.timeoutMs ?? 5_000);
  }
  return probeAcpEngineQuota(engine, options);
}
