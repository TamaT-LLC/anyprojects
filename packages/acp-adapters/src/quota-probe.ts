import { spawn } from "node:child_process";
import {
  type EngineId,
  type EngineQuotaMeter,
  type EngineQuotaMeterStatus,
  type EngineQuotaPool,
  type EngineQuotaPoolState,
  type EngineQuotaSource,
  inferQuotaPoolModelHint,
} from "@anyprojects/contracts";
import {
  type EngineSpawnSpec,
  getDefaultEngineSpawnSpec,
  resolveEngineSpawnSpec,
  resolveWindowsCommand,
} from "./specs.js";
import {
  attachNdjsonLineSplitter,
  classifyAcpStdoutLine,
  DEFAULT_MAX_NDJSON_LINE_LENGTH,
} from "./transport-filter.js";

const DEFAULT_CLI_USAGE_TIMEOUT_MS = 15_000;
const DEFAULT_CLI_SIGKILL_GRACE_MS = 1_500;
const MAX_CLI_STDERR_BYTES = 16 * 1024;

export interface ExecCliUsageCommandOptions {
  readonly envOverrides?: NodeJS.ProcessEnv;
  readonly assertCurrent?: (() => void) | undefined;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
  readonly sigkillGraceMs?: number;
  readonly cwd?: string;
}

export async function execCliUsageCommand(
  command: string,
  args: readonly string[],
  options: ExecCliUsageCommandOptions,
): Promise<{ readonly stdout: string }> {
  const { stdout } = await execProbeCommand(command, args, options);
  return { stdout };
}

interface ProbeOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export async function execProbeCommand(
  command: string,
  args: readonly string[],
  options: ExecCliUsageCommandOptions & { readonly statusOnly?: boolean },
): Promise<ProbeOutput> {
  const sigkillGraceMs = options.sigkillGraceMs ?? DEFAULT_CLI_SIGKILL_GRACE_MS;
  const useProcessGroup = process.platform !== "win32";
  return new Promise<ProbeOutput>((resolveExec, rejectExec) => {
    let settled = false;
    let terminating = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let postExitDrainTimer: ReturnType<typeof setTimeout> | undefined;
    let leaderExit: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    } | null = null;

    const bin =
      process.platform === "win32"
        ? resolveWindowsCommand(command)
        : { command, args: [], env: undefined };
    if (!bin) throw new Error(`Executable not found: ${command}`);
    options.assertCurrent?.();
    const child = spawn(bin.command, [...bin.args, ...args], {
      windowsHide: true,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...options.envOverrides, ...bin.env },
      ...(useProcessGroup ? { detached: true } : {}),
    });

    const isAlive = (): boolean => child.exitCode === null && child.signalCode === null;

    const isGroupAlive = (): boolean => {
      if (!useProcessGroup || child.pid === undefined) {
        return isAlive();
      }
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    const clearKillTimerIfDone = (): void => {
      if (killTimer !== undefined && !isGroupAlive()) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const sendSignal = (signal: "SIGTERM" | "SIGKILL"): void => {
      if (useProcessGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          if (!isAlive()) {
            return;
          }
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    };

    const clearPostExitDrainTimer = (): void => {
      if (postExitDrainTimer !== undefined) {
        clearTimeout(postExitDrainTimer);
        postExitDrainTimer = undefined;
      }
    };

    const terminate = (): void => {
      if (terminating || !isGroupAlive()) {
        return;
      }
      terminating = true;
      sendSignal("SIGTERM");
      if (isGroupAlive()) {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (isGroupAlive()) {
            sendSignal("SIGKILL");
          }
        }, sigkillGraceMs);
        killTimer.unref();
      }
    };

    const finishOk = (stdout: string, stderr: string, code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearPostExitDrainTimer();
      resolveExec({ stdout, stderr, code });
    };

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearPostExitDrainTimer();
      rejectExec(err);
    };

    const settleFromExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearPostExitDrainTimer();
      clearKillTimerIfDone();
      if (settled) return;
      if ((code === 0 || (options.statusOnly && code === 1)) && signal === null) {
        finishOk(
          Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
          options.statusOnly ? Buffer.concat(stderrChunks, stderrBytes).toString("utf8") : "",
          code,
        );
        return;
      }
      if (options.statusOnly) {
        finishErr(new Error("Status check failed"));
        return;
      }
      const stderrText = Buffer.concat(stderrChunks, stderrBytes).toString("utf8").trim();
      const reason =
        signal !== null ? `killed with signal ${signal}` : `exited with code ${String(code)}`;
      finishErr(
        new Error(
          `${command} ${args.join(" ")} ${reason}${stderrText.length > 0 ? `: ${stderrText.slice(0, 300)}` : ""}`,
        ),
      );
    };

    const timeoutTimer = setTimeout(() => {
      terminate();
      finishErr(new Error(`${command} ${args.join(" ")} timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > options.maxBuffer) {
        terminate();
        finishErr(
          new Error(
            `${command} ${args.join(" ")} stdout exceeded maxBuffer (${options.maxBuffer} bytes)`,
          ),
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_CLI_STDERR_BYTES) return;
      const remaining = MAX_CLI_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    });

    child.once("exit", (code, signal) => {
      leaderExit = { code, signal };
      clearKillTimerIfDone();
      if (settled) return;
      // Reap any leftover process-group descendants (e.g. `agy` background MCP servers)
      // that inherited stdout/stderr pipe descriptors so `close` is not held open until timeout.
      if (isGroupAlive()) {
        terminate();
      }
      if (postExitDrainTimer === undefined) {
        postExitDrainTimer = setTimeout(() => {
          postExitDrainTimer = undefined;
          child.stdout.destroy();
          child.stderr.destroy();
          settleFromExit(code, signal);
        }, sigkillGraceMs + 250);
        postExitDrainTimer.unref();
      }
    });

    child.once("error", (err) => {
      terminate();
      finishErr(err);
    });

    child.once("close", (code, signal) => {
      settleFromExit(leaderExit ? leaderExit.code : code, leaderExit ? leaderExit.signal : signal);
    });
  });
}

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
    case "5h":
    case "5_hour":
    case "five_hour":
      return "PT5H";
    case "1h":
    case "hourly":
    case "hour":
      return "PT1H";
    default:
      return null;
  }
}

function slugifyPoolId(value: string, fallback: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || fallback;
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
 * Parses `agy usage --json` output into normalized `EngineQuotaPool[]`.
 * Converts each bucket's `remaining_fraction` (0..1) into `usedPercent` (0..100).
 */
export function parseAgyUsageJson(rawJson: string): {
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
  const command = isRecord(parsed["command"]) ? parsed["command"] : null;
  const data = command && isRecord(command["data"]) ? command["data"] : null;
  const rawGroups = data && Array.isArray(data["groups"]) ? data["groups"] : null;
  if (!rawGroups) {
    return null;
  }

  const pools: EngineQuotaPool[] = [];
  for (let idx = 0; idx < rawGroups.length; idx += 1) {
    const rawGroup = rawGroups[idx];
    if (!isRecord(rawGroup)) {
      continue;
    }
    const groupName = asNonEmptyString(rawGroup["name"]);
    if (!groupName) {
      continue;
    }
    const rawBuckets = Array.isArray(rawGroup["buckets"]) ? rawGroup["buckets"] : [];
    const meters: EngineQuotaMeter[] = [];
    let anyExhausted = false;
    for (let bIdx = 0; bIdx < rawBuckets.length; bIdx += 1) {
      const rawBucket = rawBuckets[bIdx];
      if (!isRecord(rawBucket)) {
        continue;
      }
      const remainingFraction = asFiniteNumber(rawBucket["remaining_fraction"]);
      const windowRaw = asNonEmptyString(rawBucket["window"]);
      const windowIso = periodToIsoWindow(windowRaw);
      const resetsAt = parseTimestampMs(rawBucket["reset_time"]);
      if (remainingFraction === null && resetsAt === null) {
        continue;
      }
      const clampedRemaining =
        remainingFraction === null ? null : Math.min(1, Math.max(0, remainingFraction));
      const usedPercent =
        clampedRemaining === null ? null : Math.round((1 - clampedRemaining) * 1000) / 10;
      if (usedPercent !== null && usedPercent >= 100) {
        anyExhausted = true;
      }
      const meterId =
        asNonEmptyString(rawBucket["id"]) ??
        windowRaw?.toLowerCase() ??
        `bucket_${String(bIdx + 1)}`;
      const meterLabel =
        windowIso === "P7D"
          ? "Weekly limit"
          : windowIso === "PT5H"
            ? "5-hour limit"
            : asNonEmptyString(rawBucket["name"]);
      const status: EngineQuotaMeterStatus | null =
        usedPercent === null
          ? null
          : usedPercent >= 100
            ? "exceeded"
            : usedPercent >= 80
              ? "warning"
              : "ok";
      meters.push({
        meterId,
        label: meterLabel,
        usedPercent,
        used: null,
        limit: null,
        remaining: null,
        unit: null,
        window: windowIso,
        resetsAt,
        status,
      });
    }
    if (meters.length === 0) {
      continue;
    }
    pools.push({
      poolId: slugifyPoolId(groupName, `group_${String(idx + 1)}`),
      label: groupName,
      description: asNonEmptyString(rawGroup["description"]),
      state: anyExhausted ? "exhausted" : "available",
      modelHint: null,
      meters,
    });
  }

  return { pools };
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

interface QuotaLaunchOptions {
  readonly cli?: EngineSpawnSpec;
  readonly assertCurrent?: (() => void) | undefined;
  readonly cwd?: string;
}

function readCliUsage(
  command: string,
  timeoutMs: number,
  sigkillGraceMs: number,
  options?: QuotaLaunchOptions,
) {
  const cli = options?.cli;
  return execCliUsageCommand(cli?.command ?? command, [...(cli?.args ?? []), "usage", "--json"], {
    timeoutMs,
    maxBuffer: (command === "agy" ? 512 : 256) * 1024,
    sigkillGraceMs,
    assertCurrent: options?.assertCurrent,
    ...(cli?.env ? { envOverrides: cli.env } : {}),
    ...(options?.cwd ? { cwd: options.cwd } : {}),
  });
}

async function probeGrokCliQuota(
  timeoutMs: number,
  sigkillGraceMs = DEFAULT_CLI_SIGKILL_GRACE_MS,
  options?: QuotaLaunchOptions,
): Promise<EngineQuotaProbeResult> {
  const fetchedAt = Date.now();
  try {
    const { stdout } = await readCliUsage("grok", timeoutMs, sigkillGraceMs, options);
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
  options?: QuotaLaunchOptions & {
    readonly spec?: EngineSpawnSpec;
    readonly timeoutMs?: number;
    readonly maxStdoutLineLength?: number;
  },
): Promise<EngineQuotaProbeResult> {
  const baseSpec = options?.spec
    ? resolveEngineSpawnSpec(options.spec, options.spec.env)
    : getDefaultEngineSpawnSpec(engine);
  const spec: EngineSpawnSpec =
    options?.spec === undefined &&
    engine === "antigravity" &&
    !baseSpec.args.includes("--include-default-customizations=false")
      ? {
          ...baseSpec,
          args: [...baseSpec.args, "--include-default-customizations=false"],
        }
      : baseSpec;
  const timeoutMs = options?.timeoutMs ?? 8_000;
  const cwd = options?.cwd ?? process.cwd();
  const maxStdoutLineLength = options?.maxStdoutLineLength ?? DEFAULT_MAX_NDJSON_LINE_LENGTH;
  const useProcessGroup = process.platform !== "win32";

  return new Promise<EngineQuotaProbeResult>((resolveProbe) => {
    let settled = false;
    let detachStdout: (() => void) | undefined;
    let latestNotifiedPools: readonly EngineQuotaPool[] = [];
    let detectedPlanLabel: string | null = null;

    options?.assertCurrent?.();
    const child = spawn(spec.command, [...spec.args], {
      windowsHide: true,
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...spec.env },
      ...(useProcessGroup ? { detached: true } : {}),
    });

    const isLeaderAlive = (): boolean => child.exitCode === null && child.signalCode === null;

    const isGroupAlive = (): boolean => {
      if (!useProcessGroup || child.pid === undefined) {
        return isLeaderAlive();
      }
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    const sendProbeSignal = (signal: "SIGTERM" | "SIGKILL"): void => {
      if (useProcessGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          if (!isLeaderAlive()) {
            return;
          }
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    };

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
      if (isGroupAlive()) {
        sendProbeSignal("SIGTERM");
        if (isGroupAlive()) {
          const killTimer = setTimeout(() => {
            if (isGroupAlive()) {
              sendProbeSignal("SIGKILL");
            }
          }, 1_500);
          killTimer.unref();
          child.once("exit", () => {
            if (!isGroupAlive()) {
              clearTimeout(killTimer);
            }
          });
        }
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
        clientInfo: { name: "anyprojects-quota-probe", version: "0.2.1" },
      },
    });
  });
}

async function probeAntigravityCliQuota(
  timeoutMs: number,
  sigkillGraceMs = DEFAULT_CLI_SIGKILL_GRACE_MS,
  options?: QuotaLaunchOptions,
): Promise<EngineQuotaProbeResult> {
  const fetchedAt = Date.now();
  try {
    const { stdout } = await readCliUsage("agy", timeoutMs, sigkillGraceMs, options);
    const parsed = parseAgyUsageJson(stdout);
    if (!parsed) {
      return {
        engine: "antigravity",
        ok: false,
        quotaSource: "unavailable",
        planLabel: null,
        pools: [],
        fetchedAt: Date.now(),
        error: "Could not parse `agy usage --json` output",
      };
    }
    return {
      engine: "antigravity",
      ok: true,
      quotaSource: parsed.pools.length > 0 ? "cli_usage" : "unavailable",
      planLabel: null,
      pools: parsed.pools,
      fetchedAt: Date.now(),
    };
  } catch (err) {
    return {
      engine: "antigravity",
      ok: false,
      quotaSource: "unavailable",
      planLabel: null,
      pools: [],
      fetchedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Runs a 0-token quota/tier probe for the requested engine when no live ACP session is active.
 */
export async function probeEngineQuota(
  engine: EngineId,
  options?: QuotaLaunchOptions & {
    readonly spec?: EngineSpawnSpec;
    readonly timeoutMs?: number;
    readonly sigkillGraceMs?: number;
    readonly shouldAbortFallback?: () => boolean;
  },
): Promise<EngineQuotaProbeResult> {
  const sigkillGraceMs = options?.sigkillGraceMs ?? DEFAULT_CLI_SIGKILL_GRACE_MS;
  if (engine === "grok") {
    return probeGrokCliQuota(
      options?.timeoutMs ?? DEFAULT_CLI_USAGE_TIMEOUT_MS,
      sigkillGraceMs,
      options,
    );
  }
  if (engine === "antigravity") {
    const cliResult = await probeAntigravityCliQuota(
      options?.timeoutMs ?? DEFAULT_CLI_USAGE_TIMEOUT_MS,
      sigkillGraceMs,
      options,
    );
    if (cliResult.ok && cliResult.pools.length > 0) {
      return cliResult;
    }
    if (options?.shouldAbortFallback?.()) {
      return cliResult;
    }
    // Fall back to ACP tier detection when `agy usage --json` is unavailable or returns no groups.
    const acpResult = await probeAcpEngineQuota("antigravity", options);
    return acpResult.ok ? acpResult : cliResult;
  }
  return probeAcpEngineQuota(engine, options);
}
