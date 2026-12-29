import type { CircuitBreakerState, EngineCircuitStatus } from "./domain.js";
import { ALL_ENGINE_IDS, type EngineId, type ModelCatalog } from "./engines.js";

export type ModelFamily = "anthropic" | "openai" | "google" | "xai";

/** `chore` は `gh` の照会、ログの確認、掃除などの軽い作業。コマンドを実行できるため読み取り専用にしない。 */
export type WorkerIntentRole = "implement" | "review" | "explore" | "chore";

export type WorkerWorkClass = "standard" | "high_repair_cost" | "visual" | "perf";

export type RoutingSlot =
  | "implement"
  | "implement_hard"
  | "visual"
  | "perf"
  | "review"
  | "explore"
  | "chore";

export type RoutingPreset = "balanced" | "speed" | "quality";

export type RouteSkipReason =
  | "not_installed"
  | "unauthenticated"
  | "breaker_open"
  | "model_not_advertised"
  | "separation_conflict";

export type ReviewIndependence = "independent" | "degraded";

export interface ExecutionProfile {
  readonly id: string;
  readonly engine: EngineId;
  readonly model: string | null;
  readonly effort: string | null;
  readonly family: ModelFamily;
}

/** スロット固定の由来。`user` は手動設定、残りは人間が承認した提案。 */
export type SlotOverrideSource = "user" | "recommendation" | "research";

/** 固定したモデルを使えないとき、プリセットへ切り替えるか（`fallback`）、起動を止めるか（`strict`）。 */
export type SlotOverrideUnavailablePolicy = "fallback" | "strict";

export interface SlotRouteOverride {
  /** 組み込みプロファイルと `(engine, model, effort)` が一致するときだけ保持する。 */
  readonly profileId?: string | null;
  readonly engine: EngineId;
  readonly model: string | null;
  readonly effort: string | null;
  readonly source: SlotOverrideSource;
  /** 省略時は `"fallback"`。 */
  readonly onUnavailable?: SlotOverrideUnavailablePolicy;
  readonly note?: string | null;
  readonly updatedAt: number;
}

export interface SlotRouteOverrideInput
  extends Omit<SlotRouteOverride, "source" | "updatedAt" | "model" | "effort"> {
  readonly model?: string | null;
  readonly effort?: string | null;
  /** 省略時は `"user"`。 */
  readonly source?: SlotOverrideSource;
  readonly updatedAt?: number;
}

export type SlotRouteOverrides = Readonly<Partial<Record<RoutingSlot, SlotRouteOverride>>>;
export type SlotProfileOverrides = Readonly<Partial<Record<RoutingSlot, string>>>;
export type SlotRouteOverridesPatch = Readonly<
  Partial<Record<RoutingSlot, SlotRouteOverrideInput | null>>
>;

/** Coordinator が Routing の変更を起票した Decision の `reason`。 */
export const ROUTING_UPDATE_PROPOSAL_DECISION_REASON = "routing_update_proposal";

/** 提案のきっかけ。`user_request` はユーザーの指示、`research` は Coordinator の調査。 */
export type RoutingUpdateProposalSource = "user_request" | "research";

export interface RoutingUpdatePatchEntry {
  readonly slot: RoutingSlot;
  /** `null` は固定を外してプリセットへ戻す。 */
  readonly target: SlotRouteOverrideInput | null;
}

/** 人間が 1 回の承認でまとめて適用する、複数スロットの変更案。 */
export interface RoutingUpdatePatch {
  readonly source: RoutingUpdateProposalSource;
  readonly summary: string;
  readonly updates: readonly RoutingUpdatePatchEntry[];
}

/** エンジンが提示したモデル ID。未取得・取得失敗のエンジンは含めない。 */
export type AdvertisedModels = Readonly<Partial<Record<EngineId, readonly string[]>>>;

/** 純粋関数へ渡す、実行環境の時点情報。 */
export interface RoutingAvailability {
  readonly installedEngines?: Readonly<Partial<Record<EngineId, boolean>>>;
  readonly advertisedModels?: AdvertisedModels;
}

export interface RoutingPolicy {
  readonly version: 1;
  readonly preset: RoutingPreset;
  readonly defaultWorkerEngine: EngineId;
  readonly profiles: Readonly<Record<string, ExecutionProfile>>;
  readonly slots: Readonly<Record<RoutingSlot, readonly string[]>>;
  readonly requireIndependentReview: boolean;
  readonly highRiskGlobs: readonly string[];
}

export interface SkippedRouteCandidate {
  readonly profileId: string;
  readonly engine: EngineId;
  readonly family: ModelFamily;
  readonly model?: string;
  readonly reason: RouteSkipReason;
  readonly retryAt?: number | null;
}

export interface WorkerRoutingMetadata {
  readonly slot: RoutingSlot;
  readonly slotReason: string;
  readonly preset: RoutingPreset;
  readonly policyHash: string;
  readonly profileId: string;
  readonly engine: EngineId;
  readonly model: string | null;
  readonly effort: string | null;
  readonly family: ModelFamily;
  readonly requestedProfileId?: string | null;
  readonly workClass?: WorkerWorkClass | null;
  readonly workClassReason?: string | null;
  readonly reviewTargetSha?: string;
  readonly reviewTargetTreeHash?: string;
  readonly reviewTargetTurnId?: string | null;
  readonly reviewOfThreadId?: string | null;
  readonly reviewAuthorFamilies?: readonly ModelFamily[];
  readonly retryOfThreadId?: string | null;
  readonly independence: ReviewIndependence | null;
  readonly skipped: readonly SkippedRouteCandidate[];
}

export interface RoutingSlotPreview {
  readonly slot: RoutingSlot;
  readonly resolved: ExecutionProfile | null;
  readonly fallbacks: readonly ExecutionProfile[];
  readonly selectionReason: string;
  readonly prioritizedDefaultWorker: boolean;
  readonly skipped: readonly SkippedRouteCandidate[];
  /** このスロットに有効な固定設定。プリセット任せのときは `null`。 */
  readonly pinned: RoutingSlotPin | null;
}

export interface RoutingSlotPin {
  readonly profile: ExecutionProfile;
  readonly source: SlotOverrideSource;
  readonly onUnavailable: SlotOverrideUnavailablePolicy;
}

export interface RetryLineageInfo {
  readonly threadId: string;
  readonly heldSlot?: RoutingSlot | null;
  readonly failureKind: "quality" | "availability" | "none";
}

export interface ResolveWorkerRouteInput {
  readonly role: WorkerIntentRole;
  readonly workClass?: WorkerWorkClass;
  readonly workClassReason?: string | null;
  readonly targetPaths?: readonly string[];
  readonly profileId?: string | null;
  readonly reviewOfThreadId?: string | null;
  readonly retryOf?: RetryLineageInfo | null;
  readonly authorFamilies?: readonly ModelFamily[];
  readonly preset?: RoutingPreset;
  readonly defaultWorkerEngine: EngineId;
  readonly requireIndependentReview?: boolean;
  /** 旧形式。同じスロットの `slotRouteOverrides` があればそちらを優先する。 */
  readonly slotProfileOverrides?: SlotProfileOverrides;
  readonly slotRouteOverrides?: SlotRouteOverrides;
  readonly advertisedModels?: AdvertisedModels;
  readonly highRiskGlobs?: readonly string[];
  readonly engineCircuits?: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly installedEngines?: Readonly<Partial<Record<EngineId, boolean>>>;
  readonly nowMs?: number;
}

export type RouteResolutionFailureCode =
  | "INVALID_PROFILE"
  | "NO_ROUTE"
  | "NO_INDEPENDENT_REVIEWER"
  | "ESCALATION_EXHAUSTED";

export type ResolveWorkerRouteResult =
  | {
      readonly ok: true;
      readonly routing: WorkerRoutingMetadata;
      readonly readOnly: boolean;
    }
  | {
      readonly ok: false;
      readonly code: RouteResolutionFailureCode;
      readonly message: string;
      readonly skipped: readonly SkippedRouteCandidate[];
      readonly validProfiles?: readonly string[];
    };

export interface RoutingRecommendation {
  readonly id: string;
  readonly projectId: string;
  readonly repoId: string | null;
  readonly slot: RoutingSlot;
  readonly currentProfileId: string;
  readonly recommendedProfileId: string;
  /** 根拠にした実績の世代（各プロファイルで最後に動いたモデル）。記録がなければ `null`。 */
  readonly currentActualModel?: string | null;
  readonly recommendedActualModel?: string | null;
  readonly recommendedEngine: EngineId;
  readonly recommendedFamily: ModelFamily;
  readonly sampleSize: number;
  readonly slotSampleSize: number;
  readonly pairedArenaCount: number;
  readonly rawPassRate: number;
  readonly currentAdjustedScore: number;
  readonly recommendedAdjustedScore: number;
  readonly advantageScore: number;
  readonly summary: string;
  readonly computedAt: number;
}

/** 実績の集計値。検証 1 回を 1 件と数えるため、修復後の再検証も別の 1 件になる。 */
export interface RoutingOutcomeMetrics {
  readonly sampleSize: number;
  /** 検証結果が確定した件数。率の分母に使う。 */
  readonly verdictCount: number;
  readonly verifiedCount: number;
  /** 確定した結果がなければ `null`。ほかの率も同じ。 */
  readonly passRate: number | null;
  /** その Worker の初回の検証で合格した件数。 */
  readonly firstPassVerifiedCount: number;
  readonly firstPassRate: number | null;
  readonly adoptedCount: number;
  /** 結果が確定し、レビューの差し戻しが記録されていない件数。レビューを受けたとは限らない。 */
  readonly cleanReviewCount: number;
  readonly cleanReviewRate: number | null;
  /** 小数第 2 位まで。実績がなければ 0。 */
  readonly avgRepairAttempts: number;
}

/** プロファイルと、実際に動いたエンジン、モデル、effort の組ごとの実績。 */
export interface RoutingGenerationSummary extends RoutingOutcomeMetrics {
  readonly profileId: string;
  readonly engine: EngineId;
  /** 記録がなければ `null`。 */
  readonly actualModel: string | null;
  readonly actualEffort: string | null;
  /** Routing の推薦で比較に使う、現行世代の実績か。 */
  readonly isCurrentGeneration: boolean;
  readonly adoptRate: number;
  readonly avgRepairs: number;
  readonly avgReviewRejects: number;
}

export interface SlotRoutingOutcomeSummary extends RoutingOutcomeMetrics {
  readonly slot: RoutingSlot;
  /** 直近に記録された順。件数には上限がある。 */
  readonly generations: readonly RoutingGenerationSummary[];
  /** 上限を超えて省いた組の数。 */
  readonly omittedGenerations: number;
}

export interface RecentRoutingOutcomesSummary {
  /** スロットごとに集計する直近の件数の上限。 */
  readonly maxSamplesPerSlot: number;
  readonly slots: readonly SlotRoutingOutcomeSummary[];
}

export const ALL_ROUTING_PRESETS: readonly RoutingPreset[] = [
  "balanced",
  "speed",
  "quality",
] as const;

export const ALL_WORKER_WORK_CLASSES: readonly WorkerWorkClass[] = [
  "standard",
  "high_repair_cost",
  "visual",
  "perf",
] as const;

export const ALL_ROUTING_SLOTS: readonly RoutingSlot[] = [
  "implement",
  "implement_hard",
  "visual",
  "perf",
  "review",
  "explore",
  "chore",
] as const;

export const ALL_SLOT_OVERRIDE_SOURCES: readonly SlotOverrideSource[] = [
  "user",
  "recommendation",
  "research",
] as const;

export const ALL_SLOT_OVERRIDE_UNAVAILABLE_POLICIES: readonly SlotOverrideUnavailablePolicy[] = [
  "fallback",
  "strict",
] as const;

export const MAX_SLOT_OVERRIDE_MODEL_LENGTH = 128;
export const MAX_SLOT_OVERRIDE_EFFORT_LENGTH = 32;
export const MAX_SLOT_OVERRIDE_NOTE_LENGTH = 200;

export const ALL_ROUTING_UPDATE_PROPOSAL_SOURCES: readonly RoutingUpdateProposalSource[] = [
  "user_request",
  "research",
] as const;
export const MAX_ROUTING_UPDATE_SUMMARY_LENGTH = 500;

export const DEFAULT_HIGH_RISK_GLOBS: readonly string[] = Object.freeze([
  "**/migrations/**",
  "**/*migration*",
  "**/auth/**",
  "**/security/**",
  "**/schema.*",
] as const);

export const BUILTIN_EXECUTION_PROFILES: Readonly<Record<string, ExecutionProfile>> = {
  "impl-claude-high": {
    id: "impl-claude-high",
    engine: "claude",
    model: null,
    effort: "high",
    family: "anthropic",
  },
  "impl-claude-max": {
    id: "impl-claude-max",
    engine: "claude",
    model: null,
    effort: "max",
    family: "anthropic",
  },
  "impl-claude-fable-high": {
    id: "impl-claude-fable-high",
    engine: "claude",
    model: "fable",
    effort: "high",
    family: "anthropic",
  },
  "impl-claude-fable-max": {
    id: "impl-claude-fable-max",
    engine: "claude",
    model: "fable",
    effort: "max",
    family: "anthropic",
  },
  "impl-codex-low": {
    id: "impl-codex-low",
    engine: "codex",
    model: null,
    effort: "low",
    family: "openai",
  },
  "impl-codex-high": {
    id: "impl-codex-high",
    engine: "codex",
    model: null,
    effort: "high",
    family: "openai",
  },
  "impl-codex-xhigh": {
    id: "impl-codex-xhigh",
    engine: "codex",
    model: null,
    effort: "xhigh",
    family: "openai",
  },
  "impl-agy-high": {
    id: "impl-agy-high",
    engine: "antigravity",
    model: null,
    effort: "high",
    family: "google",
  },
  "impl-grok-high": {
    id: "impl-grok-high",
    engine: "grok",
    model: null,
    effort: "high",
    family: "xai",
  },
  "visual-agy": {
    id: "visual-agy",
    engine: "antigravity",
    model: null,
    effort: "high",
    family: "google",
  },
  "visual-claude-high": {
    id: "visual-claude-high",
    engine: "claude",
    model: null,
    effort: "high",
    family: "anthropic",
  },
  "visual-codex-high": {
    id: "visual-codex-high",
    engine: "codex",
    model: null,
    effort: "high",
    family: "openai",
  },
  "visual-claude-max": {
    id: "visual-claude-max",
    engine: "claude",
    model: null,
    effort: "max",
    family: "anthropic",
  },
  "visual-claude-fable-high": {
    id: "visual-claude-fable-high",
    engine: "claude",
    model: "fable",
    effort: "high",
    family: "anthropic",
  },
  "visual-claude-fable-max": {
    id: "visual-claude-fable-max",
    engine: "claude",
    model: "fable",
    effort: "max",
    family: "anthropic",
  },
  "perf-agy-neon": {
    id: "perf-agy-neon",
    engine: "antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
    family: "google",
  },
  "perf-agy": {
    id: "perf-agy",
    engine: "antigravity",
    model: null,
    effort: "high",
    family: "google",
  },
  "review-claude-high": {
    id: "review-claude-high",
    engine: "claude",
    model: null,
    effort: "high",
    family: "anthropic",
  },
  "review-claude-fable-high": {
    id: "review-claude-fable-high",
    engine: "claude",
    model: "fable",
    effort: "high",
    family: "anthropic",
  },
  "review-codex-xhigh": {
    id: "review-codex-xhigh",
    engine: "codex",
    model: null,
    effort: "xhigh",
    family: "openai",
  },
  "review-agy": {
    id: "review-agy",
    engine: "antigravity",
    model: null,
    effort: "high",
    family: "google",
  },
  "review-grok-high": {
    id: "review-grok-high",
    engine: "grok",
    model: null,
    effort: "high",
    family: "xai",
  },
  "explore-grok-fast": {
    id: "explore-grok-fast",
    engine: "grok",
    model: null,
    effort: "low",
    family: "xai",
  },
  "explore-agy": {
    id: "explore-agy",
    engine: "antigravity",
    model: null,
    effort: "low",
    family: "google",
  },
  "explore-claude-low": {
    id: "explore-claude-low",
    engine: "claude",
    model: null,
    effort: "low",
    family: "anthropic",
  },
  "explore-codex-low": {
    id: "explore-codex-low",
    engine: "codex",
    model: null,
    effort: "low",
    family: "openai",
  },
  "chore-grok-fast": {
    id: "chore-grok-fast",
    engine: "grok",
    model: null,
    effort: "low",
    family: "xai",
  },
  "chore-codex-low": {
    id: "chore-codex-low",
    engine: "codex",
    model: null,
    effort: "low",
    family: "openai",
  },
  "chore-claude-low": {
    id: "chore-claude-low",
    engine: "claude",
    model: null,
    effort: "low",
    family: "anthropic",
  },
  "chore-agy": {
    id: "chore-agy",
    engine: "antigravity",
    model: null,
    effort: "low",
    family: "google",
  },
};

export function inferModelFamily(engine: EngineId, model?: string | null): ModelFamily {
  if (model) {
    const lower = model.toLowerCase();
    if (
      lower.includes("claude") ||
      lower.includes("opus") ||
      lower.includes("sonnet") ||
      lower.includes("haiku") ||
      lower.includes("fable")
    ) {
      return "anthropic";
    }
    if (
      lower.includes("gpt") ||
      lower.includes("codex") ||
      lower.includes("o3") ||
      lower.includes("o4")
    ) {
      return "openai";
    }
    if (lower.includes("gemini") || lower.includes("agy") || lower.includes("antigravity")) {
      return "google";
    }
    if (lower.includes("grok")) {
      return "xai";
    }
  }
  switch (engine) {
    case "claude":
      return "anthropic";
    case "codex":
      return "openai";
    case "antigravity":
      return "google";
    case "grok":
      return "xai";
  }
}

export function retryFailureKind(
  errorKind: string | null | undefined,
): RetryLineageInfo["failureKind"] {
  // フォルダの復旧はモデルの品質やエンジンの稼働状態とは無関係。
  if (errorKind === "LocalFolderUnavailableError") return "none";
  return isAvailabilityErrorKind(errorKind) ? "availability" : "quality";
}

export function isAvailabilityErrorKind(errorKind: string | null | undefined): boolean {
  switch (errorKind) {
    case "QuotaExceededError":
    case "AuthExpiredError":
    case "ProcessCrashedError":
    case "TimeoutError":
    case "quota_exceeded":
    case "rate_limited":
    case "auth_required":
    case "process_crashed":
    case "timeout":
      return true;
    default:
      return false;
  }
}

function getOwnProfile(
  profiles: Readonly<Record<string, ExecutionProfile>>,
  profileId: string,
): ExecutionProfile | undefined {
  return Object.hasOwn(profiles, profileId) ? profiles[profileId] : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const PROTOTYPE_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

function findPrototypeKey(record: Readonly<Record<string, unknown>>): string | undefined {
  return PROTOTYPE_KEYS.find((key) => Object.hasOwn(record, key));
}

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

export type SlotRouteOverrideParseResult =
  | { readonly ok: true; readonly value: SlotRouteOverrideInput }
  | { readonly ok: false; readonly error: string };

/** 外部入力を検証し、既知のフィールドだけを前後の空白を除いて返す。 */
export function parseSlotRouteOverrideInput(raw: unknown): SlotRouteOverrideParseResult {
  if (!isPlainRecord(raw)) return { ok: false, error: "expected a plain object" };
  const forbidden = findPrototypeKey(raw);
  if (forbidden) return { ok: false, error: `forbidden key "${forbidden}"` };

  const engine = raw["engine"];
  if (typeof engine !== "string" || !(ALL_ENGINE_IDS as readonly string[]).includes(engine)) {
    return { ok: false, error: "invalid engine" };
  }
  const texts: Partial<Record<"model" | "effort" | "note" | "profileId", string | null>> = {};
  for (const [field, max] of [
    ["model", MAX_SLOT_OVERRIDE_MODEL_LENGTH],
    ["effort", MAX_SLOT_OVERRIDE_EFFORT_LENGTH],
    ["note", MAX_SLOT_OVERRIDE_NOTE_LENGTH],
    ["profileId", MAX_SLOT_OVERRIDE_MODEL_LENGTH],
  ] as const) {
    const value = raw[field];
    if (value === undefined || value === null) {
      texts[field] = null;
      continue;
    }
    if (typeof value !== "string" || value.length > max || hasControlCharacter(value)) {
      return { ok: false, error: `invalid ${field}` };
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 && field !== "note") return { ok: false, error: `invalid ${field}` };
    texts[field] = trimmed || null;
  }
  // CLI 引数へ渡る値がオプションとして解釈されないようにする。
  if (texts.model?.startsWith("-") || texts.effort?.startsWith("-")) {
    return { ok: false, error: "model and effort must not start with a hyphen" };
  }
  if (texts.profileId && !getOwnProfile(BUILTIN_EXECUTION_PROFILES, texts.profileId)) {
    return { ok: false, error: "unknown profileId" };
  }
  const source = raw["source"];
  if (source !== undefined && !(ALL_SLOT_OVERRIDE_SOURCES as readonly unknown[]).includes(source)) {
    return { ok: false, error: "invalid source" };
  }
  const onUnavailable = raw["onUnavailable"];
  if (
    onUnavailable !== undefined &&
    !(ALL_SLOT_OVERRIDE_UNAVAILABLE_POLICIES as readonly unknown[]).includes(onUnavailable)
  ) {
    return { ok: false, error: "invalid onUnavailable" };
  }
  const updatedAt = raw["updatedAt"];
  if (
    updatedAt !== undefined &&
    (typeof updatedAt !== "number" || !Number.isSafeInteger(updatedAt) || updatedAt < 0)
  ) {
    return { ok: false, error: "invalid updatedAt" };
  }
  return {
    ok: true,
    value: {
      ...(texts.profileId ? { profileId: texts.profileId } : {}),
      engine: engine as EngineId,
      model: texts.model ?? null,
      effort: texts.effort ?? null,
      ...(source !== undefined ? { source: source as SlotOverrideSource } : {}),
      ...(onUnavailable !== undefined
        ? { onUnavailable: onUnavailable as SlotOverrideUnavailablePolicy }
        : {}),
      ...(texts.note ? { note: texts.note } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    },
  };
}

function matchingBuiltinProfile(
  override: SlotRouteOverrideInput,
  slot?: RoutingSlot,
): ExecutionProfile | undefined {
  if (override.profileId) {
    const profile = getOwnProfile(BUILTIN_EXECUTION_PROFILES, override.profileId);
    if (profile && isSameRoute(profile, override)) return profile;
  }
  // Fable の同じ経路に複数の ID があるため、スロットが分かる場合だけ補う。
  if (!slot || override.model !== "fable" || !override.effort) return undefined;
  const prefix = slot === "implement" || slot === "implement_hard" ? "impl" : slot;
  const id = `${prefix}-claude-fable-${override.effort}`;
  const profile = getOwnProfile(BUILTIN_EXECUTION_PROFILES, id);
  return profile && isSameRoute(profile, override) ? profile : undefined;
}

/** 検証済みの入力を保存形へ揃える。内容と合わない `profileId` は残さない。 */
export function toSlotRouteOverride(
  input: SlotRouteOverrideInput,
  now: number,
  slot?: RoutingSlot,
): SlotRouteOverride {
  const profile = matchingBuiltinProfile(input, slot);
  return {
    ...(profile ? { profileId: profile.id } : {}),
    engine: input.engine,
    model: input.model ?? null,
    effort: input.effort ?? null,
    source: input.source ?? "user",
    onUnavailable: input.onUnavailable ?? "fallback",
    ...(input.note ? { note: input.note } : {}),
    updatedAt: input.updatedAt ?? now,
  };
}

/** 保存済みデータを読む。不正なスロットや項目は捨て、残りを使う。 */
export function parseSlotRouteOverrides(raw: unknown): SlotRouteOverrides | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Partial<Record<RoutingSlot, SlotRouteOverride>> = {};
  for (const slot of ALL_ROUTING_SLOTS) {
    if (!Object.hasOwn(raw, slot)) continue;
    const parsed = parseSlotRouteOverrideInput(raw[slot]);
    if (parsed.ok) out[slot] = toSlotRouteOverride(parsed.value, 0, slot);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 旧形式の `profileId` 指定を新形式へ変換する。未知のプロファイルは対象外。 */
export function slotRouteOverridesFromProfiles(
  overrides: Readonly<Partial<Record<RoutingSlot, string>>> | null | undefined,
  source: SlotOverrideSource,
  updatedAt: number,
): SlotRouteOverrides | undefined {
  if (!overrides) return undefined;
  const out: Partial<Record<RoutingSlot, SlotRouteOverride>> = {};
  for (const slot of ALL_ROUTING_SLOTS) {
    const profileId = Object.hasOwn(overrides, slot) ? overrides[slot] : undefined;
    const profile = profileId ? getOwnProfile(BUILTIN_EXECUTION_PROFILES, profileId) : undefined;
    if (!profile) continue;
    out[slot] = {
      profileId: profile.id,
      engine: profile.engine,
      model: profile.model,
      effort: profile.effort,
      source,
      onUnavailable: "fallback",
      updatedAt,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 旧クライアント向けの `slotProfileOverrides`。組み込みと一致する固定だけを写す。 */
export function mirroredSlotProfileId(override: SlotRouteOverride): string | null {
  return matchingBuiltinProfile(override)?.id ?? null;
}

/** 固定設定から実行プロファイルを作る。family は入力を信用せず必ず導出する。 */
export function slotOverrideProfile(
  override: SlotRouteOverride,
  slot?: RoutingSlot,
): ExecutionProfile {
  return (
    matchingBuiltinProfile(override, slot) ?? {
      id: `custom:${override.engine}:${override.model ?? "default"}:${override.effort ?? "default"}`,
      engine: override.engine,
      model: override.model,
      effort: override.effort,
      family: inferModelFamily(override.engine, override.model),
    }
  );
}

interface SlotOverrideInputs {
  readonly slotRouteOverrides?: SlotRouteOverrides | undefined;
  readonly slotProfileOverrides?: SlotProfileOverrides | undefined;
}

/** スロットに有効な固定を返す。新形式を優先し、なければ旧形式を使う。 */
export function resolveSlotPin(
  slot: RoutingSlot,
  overrides: SlotOverrideInputs,
): RoutingSlotPin | null {
  const routes = overrides.slotRouteOverrides;
  const route = routes && Object.hasOwn(routes, slot) ? routes[slot] : undefined;
  if (route && ALL_ENGINE_IDS.includes(route.engine)) {
    return {
      profile: slotOverrideProfile(route, slot),
      source: route.source,
      onUnavailable: route.onUnavailable ?? "fallback",
    };
  }
  const profiles = overrides.slotProfileOverrides;
  const profileId = profiles && Object.hasOwn(profiles, slot) ? profiles[slot] : undefined;
  const profile = profileId ? getOwnProfile(BUILTIN_EXECUTION_PROFILES, profileId) : undefined;
  return profile ? { profile, source: "recommendation", onUnavailable: "fallback" } : null;
}

export type RoutingUpdatePatchParseResult =
  | { readonly ok: true; readonly value: RoutingUpdatePatch }
  | { readonly ok: false; readonly error: string };

const ROUTING_UPDATE_PATCH_FIELDS = ["source", "summary", "updates"];
const ROUTING_UPDATE_ENTRY_FIELDS = ["slot", "target"];
const SLOT_ROUTE_OVERRIDE_FIELDS = [
  "profileId",
  "engine",
  "model",
  "effort",
  "source",
  "onUnavailable",
  "note",
  "updatedAt",
];

function findUnexpectedKey(
  record: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): string | undefined {
  return Object.getOwnPropertyNames(record).find((key) => !allowed.includes(key));
}

/**
 * Routing の変更案を検証する。1 件でも不正なら全体を拒否し、一部だけの適用を防ぐ。
 * 各 `target` の `source` と `updatedAt` は適用時に決まるため、提案者の値は残さない。
 */
export function parseRoutingUpdatePatch(raw: unknown): RoutingUpdatePatchParseResult {
  const fail = (error: string): RoutingUpdatePatchParseResult => ({ ok: false, error });
  if (!isPlainRecord(raw)) return fail("expected a plain object");
  const unexpected = findUnexpectedKey(raw, ROUTING_UPDATE_PATCH_FIELDS);
  if (unexpected !== undefined) return fail(`unexpected field "${unexpected}"`);

  const source = ALL_ROUTING_UPDATE_PROPOSAL_SOURCES.find((value) => value === raw["source"]);
  if (!source) return fail('source must be "user_request" or "research"');

  const rawSummary = raw["summary"];
  if (typeof rawSummary !== "string" || rawSummary.trim().length === 0) {
    return fail("summary must be a non-empty string");
  }
  if (rawSummary.length > MAX_ROUTING_UPDATE_SUMMARY_LENGTH) {
    return fail(`summary must be at most ${MAX_ROUTING_UPDATE_SUMMARY_LENGTH} characters`);
  }
  if (hasControlCharacter(rawSummary)) {
    return fail("summary must be a single line without control characters");
  }

  const rawUpdates = raw["updates"];
  if (
    !Array.isArray(rawUpdates) ||
    rawUpdates.length === 0 ||
    rawUpdates.length > ALL_ROUTING_SLOTS.length
  ) {
    return fail(`updates must contain 1 to ${ALL_ROUTING_SLOTS.length} entries`);
  }
  const updates: RoutingUpdatePatchEntry[] = [];
  for (const [index, entry] of (rawUpdates as readonly unknown[]).entries()) {
    const at = `updates[${index}]`;
    if (!isPlainRecord(entry)) return fail(`${at}: expected a plain object`);
    const extra = findUnexpectedKey(entry, ROUTING_UPDATE_ENTRY_FIELDS);
    if (extra !== undefined) return fail(`${at}: unexpected field "${extra}"`);
    const slot = ALL_ROUTING_SLOTS.find((value) => value === entry["slot"]);
    if (!slot) return fail(`${at}: invalid slot`);
    if (updates.some((update) => update.slot === slot)) {
      return fail(`${at}: duplicate slot "${slot}"`);
    }
    const target = entry["target"];
    if (target === null) {
      updates.push({ slot, target: null });
      continue;
    }
    const parsed = parseSlotRouteOverrideInput(target);
    if (!parsed.ok) return fail(`${at} (${slot}): ${parsed.error}`);
    const unknownField = findUnexpectedKey(
      target as Readonly<Record<string, unknown>>,
      SLOT_ROUTE_OVERRIDE_FIELDS,
    );
    if (unknownField !== undefined) {
      return fail(`${at} (${slot}): unexpected field "${unknownField}"`);
    }
    const { source: _source, updatedAt: _updatedAt, ...route } = parsed.value;
    updates.push({ slot, target: route });
  }
  return { ok: true, value: { source, summary: rawSummary.trim(), updates } };
}

/** 承認された変更案が残す固定の由来。 */
export function routingUpdateOverrideSource(
  source: RoutingUpdateProposalSource,
): Extract<SlotOverrideSource, "user" | "research"> {
  return source === "research" ? "research" : "user";
}

function isSameRoute(profile: ExecutionProfile, target: SlotRouteOverrideInput): boolean {
  return (
    profile.engine === target.engine &&
    profile.model === (target.model ?? null) &&
    profile.effort === (target.effort ?? null)
  );
}

function isRoutingUpdateEntryNoop(
  { slot, target }: RoutingUpdatePatchEntry,
  source: SlotOverrideSource,
  current: SlotOverrideInputs,
): boolean {
  const pin = resolveSlotPin(slot, current);
  if (!target || !pin) return !target && !pin;
  const routes = current.slotRouteOverrides;
  const note = routes && Object.hasOwn(routes, slot) ? routes[slot]?.note : null;
  return (
    isSameRoute(pin.profile, target) &&
    pin.onUnavailable === (target.onUnavailable ?? "fallback") &&
    pin.source === source &&
    (note ?? null) === (target.note ?? null)
  );
}

/**
 * 変更案を `UpdateProjectSettings` と同じ形式へ変換する。現在の固定と同じ行は含めない。
 * 提案者は `profileId` を指定しないため、経路が同じなら現在の組み込み ID を引き継ぐ。
 */
export function routingUpdateToOverridesPatch(
  patch: RoutingUpdatePatch,
  current: SlotOverrideInputs,
): SlotRouteOverridesPatch {
  const source = routingUpdateOverrideSource(patch.source);
  const out: Partial<Record<RoutingSlot, SlotRouteOverrideInput | null>> = {};
  for (const entry of patch.updates) {
    if (isRoutingUpdateEntryNoop(entry, source, current)) continue;
    const { slot, target } = entry;
    const profile = target && resolveSlotPin(slot, current)?.profile;
    const profileId =
      target?.profileId ??
      (target && profile && isSameRoute(profile, target)
        ? getOwnProfile(BUILTIN_EXECUTION_PROFILES, profile.id)?.id
        : undefined);
    out[slot] = target && { ...target, ...(profileId ? { profileId } : {}), source };
  }
  return out;
}

/** すべての更新が現在の固定と同じで、承認しても何も変わらないか。 */
export function isRoutingUpdateNoop(
  patch: RoutingUpdatePatch,
  current: SlotOverrideInputs,
): boolean {
  const source = routingUpdateOverrideSource(patch.source);
  return patch.updates.every((entry) => isRoutingUpdateEntryNoop(entry, source, current));
}

function stablePrioritizeEngine(
  profileIds: readonly string[],
  preferredEngine: EngineId,
  profiles: Readonly<Record<string, ExecutionProfile>>,
): readonly string[] {
  const preferred: string[] = [];
  const rest: string[] = [];
  for (const id of profileIds) {
    const profile = getOwnProfile(profiles, id);
    if (profile?.engine === preferredEngine) {
      preferred.push(id);
    } else {
      rest.push(id);
    }
  }
  return [...preferred, ...rest];
}

const DEFAULT_POLICY_CACHE = new Map<string, RoutingPolicy>();
const INTERNAL_FROZEN_POLICIES = new WeakSet<RoutingPolicy>();
const POLICY_HASH_CACHE = new WeakMap<RoutingPolicy, string>();

const REVIEW_BASE_SLOTS: readonly string[] = Object.freeze([
  "review-claude-high",
  "review-codex-xhigh",
  "review-agy",
  "review-grok-high",
]);
const PERF_BASE_SLOTS: readonly string[] = Object.freeze([
  "perf-agy-neon",
  "perf-agy",
  "impl-codex-xhigh",
  "impl-claude-high",
]);
const EXPLORE_BALANCED_SLOTS: readonly string[] = Object.freeze([
  "explore-grok-fast",
  "explore-agy",
  "explore-claude-low",
  "explore-codex-low",
]);
const EXPLORE_QUALITY_SLOTS: readonly string[] = Object.freeze([
  "explore-grok-fast",
  "explore-claude-low",
  "explore-agy",
  "explore-codex-low",
]);
const CHORE_BASE_SLOTS: readonly string[] = Object.freeze([
  "chore-grok-fast",
  "chore-codex-low",
  "chore-claude-low",
  "chore-agy",
]);

function visualCandidates(preset: RoutingPreset, defaultWorkerEngine: EngineId): readonly string[] {
  if (preset === "quality") {
    return defaultWorkerEngine === "codex"
      ? ["visual-codex-high", "visual-claude-max", "visual-claude-high", "visual-agy"]
      : ["visual-claude-max", "visual-claude-high", "visual-codex-high", "visual-agy"];
  }
  return defaultWorkerEngine === "claude"
    ? ["visual-claude-high", "visual-codex-high", "visual-claude-max", "visual-agy"]
    : ["visual-codex-high", "visual-claude-high", "visual-claude-max", "visual-agy"];
}

function createPresetPolicy(
  preset: RoutingPreset,
  defaultWorkerEngine: EngineId,
  requireIndependentReview: boolean,
  highRiskGlobs: readonly string[],
): RoutingPolicy {
  const profiles = BUILTIN_EXECUTION_PROFILES;

  const visual = visualCandidates(preset, defaultWorkerEngine);
  let rawSlots: Record<RoutingSlot, readonly string[]>;
  if (preset === "speed") {
    rawSlots = {
      implement: stablePrioritizeEngine(
        ["impl-grok-high", "impl-codex-high", "impl-agy-high", "impl-claude-high"],
        defaultWorkerEngine,
        profiles,
      ),
      implement_hard: stablePrioritizeEngine(
        ["impl-codex-xhigh", "impl-claude-max", "impl-claude-high", "impl-grok-high"],
        defaultWorkerEngine,
        profiles,
      ),
      visual,
      perf: PERF_BASE_SLOTS,
      review: REVIEW_BASE_SLOTS,
      explore: EXPLORE_BALANCED_SLOTS,
      chore: CHORE_BASE_SLOTS,
    };
  } else if (preset === "quality") {
    rawSlots = {
      implement: stablePrioritizeEngine(
        ["impl-claude-max", "impl-codex-xhigh", "impl-claude-high", "impl-codex-high"],
        defaultWorkerEngine,
        profiles,
      ),
      implement_hard: stablePrioritizeEngine(
        ["impl-claude-max", "impl-codex-xhigh"],
        defaultWorkerEngine,
        profiles,
      ),
      visual,
      perf: PERF_BASE_SLOTS,
      review: REVIEW_BASE_SLOTS,
      explore: EXPLORE_QUALITY_SLOTS,
      chore: CHORE_BASE_SLOTS,
    };
  } else {
    rawSlots = {
      implement: stablePrioritizeEngine(
        ["impl-codex-high", "impl-claude-high", "impl-grok-high", "impl-agy-high"],
        defaultWorkerEngine,
        profiles,
      ),
      implement_hard: stablePrioritizeEngine(
        ["impl-claude-max", "impl-codex-xhigh", "impl-claude-high", "impl-codex-high"],
        defaultWorkerEngine,
        profiles,
      ),
      visual,
      perf: PERF_BASE_SLOTS,
      review: REVIEW_BASE_SLOTS,
      explore: EXPLORE_BALANCED_SLOTS,
      chore: CHORE_BASE_SLOTS,
    };
  }

  return {
    version: 1,
    preset,
    defaultWorkerEngine,
    profiles,
    slots: rawSlots,
    requireIndependentReview,
    highRiskGlobs,
  };
}

export function buildPresetPolicy(
  preset: RoutingPreset,
  defaultWorkerEngine: EngineId,
  requireIndependentReview = true,
  highRiskGlobs: readonly string[] = DEFAULT_HIGH_RISK_GLOBS,
): RoutingPolicy {
  if (highRiskGlobs === DEFAULT_HIGH_RISK_GLOBS) {
    const cacheKey = `${preset}:${defaultWorkerEngine}:${requireIndependentReview ? "1" : "0"}`;
    const cached = DEFAULT_POLICY_CACHE.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const raw = createPresetPolicy(
      preset,
      defaultWorkerEngine,
      requireIndependentReview,
      highRiskGlobs,
    );
    Object.freeze(raw.slots.implement);
    Object.freeze(raw.slots.implement_hard);
    Object.freeze(raw.slots.visual);
    Object.freeze(raw.slots.perf);
    Object.freeze(raw.slots);
    const built = Object.freeze(raw);
    INTERNAL_FROZEN_POLICIES.add(built);
    DEFAULT_POLICY_CACHE.set(cacheKey, built);
    return built;
  }
  return createPresetPolicy(preset, defaultWorkerEngine, requireIndependentReview, highRiskGlobs);
}

function dualFnv1a32Hex(input: string, seedA: number, seedB: number): string {
  let hashA = seedA >>> 0;
  let hashB = seedB >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    hashA = Math.imul(hashA ^ code, 0x01000193) >>> 0;
    hashB = Math.imul(hashB ^ code, 0x01000193) >>> 0;
  }
  return `${hashA.toString(16).padStart(8, "0")}${hashB.toString(16).padStart(8, "0")}`;
}

/**
 * 上書きがなければ従来と同じ値を返す。上書きは経路に効く項目だけを対象にし、
 * メモや更新時刻だけの違いでは値を変えない。
 */
export function computeRoutingPolicyHash(
  policy: RoutingPolicy,
  overrides?: SlotOverrideInputs,
): string {
  const pins = overrides
    ? [...ALL_ROUTING_SLOTS].sort().flatMap((slot) => {
        const pin = resolveSlotPin(slot, overrides);
        return pin
          ? [
              [
                slot,
                pin.profile.id,
                pin.profile.engine,
                pin.profile.model,
                pin.profile.effort,
                pin.onUnavailable,
              ],
            ]
          : [];
      })
    : [];
  const cacheable = pins.length === 0 && INTERNAL_FROZEN_POLICIES.has(policy);
  if (cacheable) {
    const cached = POLICY_HASH_CACHE.get(policy);
    if (cached !== undefined) {
      return cached;
    }
  }
  const canonical = JSON.stringify({
    version: policy.version,
    preset: policy.preset,
    defaultWorkerEngine: policy.defaultWorkerEngine,
    slots: policy.slots,
    requireIndependentReview: policy.requireIndependentReview,
    highRiskGlobs: policy.highRiskGlobs,
    ...(pins.length > 0 ? { slotOverrides: pins } : {}),
  });
  const hash = dualFnv1a32Hex(canonical, 0x811c9dc5, 0x9e3779b9);
  if (cacheable) {
    POLICY_HASH_CACHE.set(policy, hash);
  }
  return hash;
}

interface CompiledGlobEntry {
  readonly pattern: string;
  readonly requiredLiteral: string;
  readonly re: RegExp;
}

const MAX_GLOB_REGEXP_CACHE_SIZE = 256;
const GLOB_REGEXP_CACHE = new Map<string, CompiledGlobEntry>();
const LEADING_DOT_SLASH_RE = /^(?:\.\/)+/;

function isRegexMetaChar(code: number): boolean {
  // . + ^ $ { } ( ) | [ ] \
  return (
    code === 46 ||
    code === 43 ||
    code === 94 ||
    code === 36 ||
    code === 123 ||
    code === 125 ||
    code === 40 ||
    code === 41 ||
    code === 124 ||
    code === 91 ||
    code === 93 ||
    code === 92
  );
}

/**
 * Extracts the longest mandatory literal substring from a normalized glob (between `*`/`?`,
 * stripping leading/trailing `/` that may become optional next to `**`). Used as a fast
 * `String.prototype.includes` pre-filter before running the compiled `RegExp`.
 */
function extractRequiredLiteral(normalized: string): string {
  let best = "";
  let segStart = 0;
  const len = normalized.length;
  for (let i = 0; i <= len; i += 1) {
    const code = i < len ? normalized.charCodeAt(i) : -1;
    if (i === len || code === 42 || code === 63) {
      let s = segStart;
      let e = i;
      while (s < e && normalized.charCodeAt(s) === 47) {
        s += 1;
      }
      while (e > s && normalized.charCodeAt(e - 1) === 47) {
        e -= 1;
      }
      if (e - s > best.length) {
        best = normalized.slice(s, e);
      }
      segStart = i + 1;
    }
  }
  return best;
}

function compileGlobEntry(glob: string): CompiledGlobEntry {
  const normalized = (glob.includes("\\") ? glob.replaceAll("\\", "/") : glob).trim();
  let regexStr = "^";
  let i = 0;
  const len = normalized.length;
  while (i < len) {
    const code = normalized.charCodeAt(i);
    if (
      code === 47 && // '/'
      i + 3 === len &&
      normalized.charCodeAt(i + 1) === 42 && // '*'
      normalized.charCodeAt(i + 2) === 42 // '*'
    ) {
      regexStr += "(?:/.*)?";
      i += 3;
      continue;
    }
    if (code === 42) {
      // '*'
      const next = i + 1 < len ? normalized.charCodeAt(i + 1) : -1;
      const afterNext = i + 2 < len ? normalized.charCodeAt(i + 2) : -1;
      if (next === 42 && afterNext === 47) {
        regexStr += "(?:.*/)?";
        i += 3;
        continue;
      }
      if (next === 42) {
        regexStr += ".*";
        i += 2;
        continue;
      }
      regexStr += "[^/]*";
      i += 1;
      continue;
    }
    if (code === 63) {
      // '?'
      regexStr += "[^/]";
      i += 1;
      continue;
    }
    const ch = normalized.charAt(i);
    regexStr += isRegexMetaChar(code) ? `\\${ch}` : ch;
    i += 1;
  }
  regexStr += "$";
  return {
    pattern: glob,
    requiredLiteral: extractRequiredLiteral(normalized),
    re: new RegExp(regexStr),
  };
}

function getCompiledGlobEntry(glob: string): CompiledGlobEntry {
  const cached = GLOB_REGEXP_CACHE.get(glob);
  if (cached !== undefined) {
    return cached;
  }
  const compiled = compileGlobEntry(glob);
  if (GLOB_REGEXP_CACHE.size >= MAX_GLOB_REGEXP_CACHE_SIZE) {
    const oldest = GLOB_REGEXP_CACHE.keys().next();
    if (!oldest.done) {
      GLOB_REGEXP_CACHE.delete(oldest.value);
    }
  }
  GLOB_REGEXP_CACHE.set(glob, compiled);
  return compiled;
}

const DEFAULT_COMPILED_HIGH_RISK_GLOBS: readonly CompiledGlobEntry[] = DEFAULT_HIGH_RISK_GLOBS.map(
  (pattern) => getCompiledGlobEntry(pattern),
);

export function findMatchingHighRiskGlob(
  targetPaths: readonly string[] | undefined,
  highRiskGlobs: readonly string[],
): string | null {
  if (!targetPaths || targetPaths.length === 0 || highRiskGlobs.length === 0) {
    return null;
  }
  const isDefault = highRiskGlobs === DEFAULT_HIGH_RISK_GLOBS;
  for (const rawPath of targetPaths) {
    let normalizedPath = rawPath;
    if (normalizedPath.includes("\\")) {
      normalizedPath = normalizedPath.replaceAll("\\", "/");
    }
    if (normalizedPath.startsWith("./")) {
      normalizedPath = normalizedPath.replace(LEADING_DOT_SLASH_RE, "");
    }
    if (isDefault) {
      for (const entry of DEFAULT_COMPILED_HIGH_RISK_GLOBS) {
        if (
          (entry.requiredLiteral.length === 0 || normalizedPath.includes(entry.requiredLiteral)) &&
          entry.re.test(normalizedPath)
        ) {
          return entry.pattern;
        }
      }
    } else {
      for (const pattern of highRiskGlobs) {
        const entry = getCompiledGlobEntry(pattern);
        if (
          (entry.requiredLiteral.length === 0 || normalizedPath.includes(entry.requiredLiteral)) &&
          entry.re.test(normalizedPath)
        ) {
          return pattern;
        }
      }
    }
  }
  return null;
}

function resolveEffectiveCircuit(
  circuit: EngineCircuitStatus | undefined,
  nowMs: number,
): CircuitBreakerState {
  if (!circuit) {
    return "closed";
  }
  if (circuit.state === "open") {
    if (circuit.cooldownUntil !== null && nowMs >= circuit.cooldownUntil) {
      return "half_open";
    }
    return "open";
  }
  return circuit.state;
}

function implementSlotRank(slot: RoutingSlot): number {
  switch (slot) {
    case "implement_hard":
      return 2;
    case "visual":
    case "perf":
      return 1;
    default:
      return 0;
  }
}

function determineSlot(
  input: ResolveWorkerRouteInput,
  highRiskGlobs: readonly string[],
):
  | { readonly ok: true; readonly slot: RoutingSlot; readonly slotReason: string }
  | { readonly ok: false; readonly message: string } {
  if (input.role === "explore") {
    return { ok: true, slot: "explore", slotReason: "role:explore" };
  }
  if (input.role === "review") {
    return { ok: true, slot: "review", slotReason: "role:review" };
  }
  // 軽作業の結果が implement 系の実績に混ざらないよう、パスや再試行による昇格より先に確定する。
  if (input.role === "chore") {
    return { ok: true, slot: "chore", slotReason: "role:chore" };
  }

  let slot: RoutingSlot = "implement";
  let slotReason = "workClass:standard";

  if (input.workClass === "visual" || input.workClass === "perf") {
    slot = input.workClass;
    slotReason = `workClass:${slot}`;
  } else if (input.workClass === "high_repair_cost") {
    slot = "implement_hard";
    slotReason = "workClass:high_repair_cost";
  }

  const matchedGlob = findMatchingHighRiskGlob(input.targetPaths, highRiskGlobs);
  if (matchedGlob && implementSlotRank(slot) < implementSlotRank("implement_hard")) {
    slot = "implement_hard";
    slotReason = `path_rule:${matchedGlob}`;
  }

  const retry = input.retryOf;
  if (retry) {
    const held = retry.heldSlot;
    // 可用性エラーでは同順位の visual と perf を入れ替えない。高リスクパスの昇格は維持する。
    const availabilityTie =
      retry.failureKind === "availability" &&
      ((held === "perf" && slot === "visual") || (held === "visual" && slot === "perf"));
    if (held && (implementSlotRank(held) > implementSlotRank(slot) || availabilityTie)) {
      slot = held;
      slotReason = `retry_held:${held}`;
    }
    if (retry.failureKind === "quality" && !input.profileId) {
      if (retry.heldSlot === "implement_hard") {
        return {
          ok: false,
          message:
            "Previous implement_hard worker failed with a quality error; escalation exhausted. Use fork_arena or consult the user.",
        };
      }
      if (slot === "implement" || slot === "visual" || slot === "perf") {
        slot = "implement_hard";
        slotReason = "retry_quality_escalation";
      }
    }
  }

  return { ok: true, slot, slotReason };
}

/** 経路判定に使うモデル一覧を取り出す。サーバーの判定と画面のプレビューで共用する。 */
export function advertisedModelsFromCatalog(catalog: ModelCatalog): AdvertisedModels {
  const out: Partial<Record<EngineId, readonly string[]>> = {};
  for (const engine of ALL_ENGINE_IDS) {
    const group = catalog[engine];
    if (group?.routingAuthoritative === true && !group.fetchFailed && group.models.length > 0)
      out[engine] = group.models.map(({ id }) => id);
  }
  return out;
}

/** 一覧が未取得または空なら判定せず通す。起動直後の誤ったブロックを避けるため。 */
export function isModelAdvertised(
  profile: Pick<ExecutionProfile, "engine" | "model">,
  advertisedModels: AdvertisedModels | undefined,
): boolean {
  if (profile.model === null) return true;
  const models = advertisedModels?.[profile.engine];
  if (!models || models.length === 0) return true;
  const wanted = profile.model.toLowerCase();
  return models.some((id) => id.toLowerCase() === wanted);
}

function filterCandidates(params: {
  readonly candidates: readonly ExecutionProfile[];
  readonly advertisedModels: AdvertisedModels | undefined;
  readonly installedEngines: Readonly<Partial<Record<EngineId, boolean>>>;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly enforceSeparation: boolean;
  readonly authorFamilies: ReadonlySet<ModelFamily>;
  readonly nowMs: number;
}): {
  readonly closed: ExecutionProfile[];
  readonly halfOpen: ExecutionProfile[];
  readonly skipped: SkippedRouteCandidate[];
  readonly hadSeparationConflict: boolean;
} {
  const closed: ExecutionProfile[] = [];
  const halfOpen: ExecutionProfile[] = [];
  const skipped: SkippedRouteCandidate[] = [];
  let hadSeparationConflict = false;

  for (const profile of params.candidates) {
    const identity = {
      profileId: profile.id,
      engine: profile.engine,
      family: profile.family,
      ...(profile.model !== null ? { model: profile.model } : {}),
    };
    if (params.installedEngines[profile.engine] === false) {
      skipped.push({ ...identity, reason: "not_installed" });
      continue;
    }

    const circuit = params.engineCircuits[profile.engine];
    const effectiveCircuit = resolveEffectiveCircuit(circuit, params.nowMs);
    if (effectiveCircuit === "open") {
      skipped.push({
        ...identity,
        reason: "breaker_open",
        retryAt: circuit?.cooldownUntil ?? null,
      });
      continue;
    }

    if (!isModelAdvertised(profile, params.advertisedModels)) {
      skipped.push({ ...identity, reason: "model_not_advertised" });
      continue;
    }

    if (params.enforceSeparation && params.authorFamilies.has(profile.family)) {
      hadSeparationConflict = true;
      skipped.push({ ...identity, reason: "separation_conflict" });
      continue;
    }

    if (effectiveCircuit === "half_open") {
      halfOpen.push(profile);
    } else {
      closed.push(profile);
    }
  }

  return { closed, halfOpen, skipped, hadSeparationConflict };
}

function slotCandidates(
  policy: RoutingPolicy,
  slot: RoutingSlot,
  pin: RoutingSlotPin | null,
): readonly ExecutionProfile[] {
  if (pin?.onUnavailable === "strict") return [pin.profile];
  const preset = policy.slots[slot].flatMap((id) => getOwnProfile(policy.profiles, id) ?? []);
  return pin ? [pin.profile, ...preset.filter(({ id }) => id !== pin.profile.id)] : preset;
}

export function resolveWorkerRoute(input: ResolveWorkerRouteInput): ResolveWorkerRouteResult {
  const preset = input.preset ?? "balanced";
  const requireIndependentReview = input.requireIndependentReview ?? true;
  const highRiskGlobs = input.highRiskGlobs ?? DEFAULT_HIGH_RISK_GLOBS;
  const policy = buildPresetPolicy(
    preset,
    input.defaultWorkerEngine,
    requireIndependentReview,
    highRiskGlobs,
  );
  const policyHash = computeRoutingPolicyHash(policy, input);
  const readOnly = input.role === "review" || input.role === "explore";
  const installedEngines = input.installedEngines ?? {};
  const engineCircuits = input.engineCircuits ?? {};
  const nowMs = input.nowMs ?? Date.now();
  const authorFamilies = new Set<ModelFamily>(input.authorFamilies ?? []);

  const slotResult = determineSlot(input, highRiskGlobs);
  if (!slotResult.ok) {
    return {
      ok: false,
      code: "ESCALATION_EXHAUSTED",
      message: slotResult.message,
      skipped: [],
    };
  }

  let candidates: readonly ExecutionProfile[];
  if (input.profileId) {
    const explicitProfile = getOwnProfile(policy.profiles, input.profileId);
    if (!explicitProfile) {
      return {
        ok: false,
        code: "INVALID_PROFILE",
        message: `Unknown profile "${input.profileId}".`,
        skipped: [],
        validProfiles: Object.keys(policy.profiles),
      };
    }
    candidates = [explicitProfile];
  } else {
    candidates = slotCandidates(policy, slotResult.slot, resolveSlotPin(slotResult.slot, input));
  }

  const enforceSeparation = input.role === "review" && authorFamilies.size > 0;
  const filtered = filterCandidates({
    candidates,
    advertisedModels: input.advertisedModels,
    installedEngines,
    engineCircuits,
    enforceSeparation,
    authorFamilies,
    nowMs,
  });

  const ordered = [...filtered.closed, ...filtered.halfOpen];
  let chosen = ordered[0] ?? null;
  let independence: ReviewIndependence | null = enforceSeparation ? "independent" : null;
  let finalSkipped: readonly SkippedRouteCandidate[] = filtered.skipped;

  if (!chosen && enforceSeparation && !requireIndependentReview) {
    const degradedFiltered = filterCandidates({
      candidates,
      advertisedModels: input.advertisedModels,
      installedEngines,
      engineCircuits,
      enforceSeparation: false,
      authorFamilies,
      nowMs,
    });
    const degradedOrdered = [...degradedFiltered.closed, ...degradedFiltered.halfOpen];
    chosen = degradedOrdered[0] ?? null;
    if (chosen) {
      independence = "degraded";
      finalSkipped = degradedFiltered.skipped;
    }
  }

  if (!chosen) {
    const code: RouteResolutionFailureCode = filtered.hadSeparationConflict
      ? "NO_INDEPENDENT_REVIEWER"
      : "NO_ROUTE";
    return {
      ok: false,
      code,
      message:
        code === "NO_INDEPENDENT_REVIEWER"
          ? "No available reviewer with an independent model family satisfies the separation requirement."
          : `No available profile for slot "${slotResult.slot}".`,
      skipped: finalSkipped,
    };
  }

  return {
    ok: true,
    readOnly,
    routing: {
      slot: slotResult.slot,
      slotReason: slotResult.slotReason,
      preset,
      policyHash,
      profileId: chosen.id,
      engine: chosen.engine,
      model: chosen.model,
      effort: chosen.effort,
      family: chosen.family,
      ...(input.profileId ? { requestedProfileId: input.profileId } : {}),
      ...(input.workClass ? { workClass: input.workClass } : {}),
      ...(input.workClassReason ? { workClassReason: input.workClassReason } : {}),
      ...(input.reviewOfThreadId ? { reviewOfThreadId: input.reviewOfThreadId } : {}),
      ...(input.role === "review" && authorFamilies.size > 0
        ? { reviewAuthorFamilies: Array.from(authorFamilies) }
        : {}),
      ...(input.retryOf ? { retryOfThreadId: input.retryOf.threadId } : {}),
      independence,
      skipped: finalSkipped,
    },
  };
}

const EMPTY_MODEL_FAMILIES: ReadonlySet<ModelFamily> = new Set();

const PRESET_BASE_FIRST_ENGINE: Readonly<
  Record<RoutingPreset, Readonly<Record<RoutingSlot, EngineId>>>
> = {
  balanced: {
    implement: "codex",
    implement_hard: "claude",
    visual: "codex",
    perf: "antigravity",
    review: "claude",
    explore: "grok",
    chore: "grok",
  },
  speed: {
    implement: "grok",
    implement_hard: "codex",
    visual: "codex",
    perf: "antigravity",
    review: "claude",
    explore: "grok",
    chore: "grok",
  },
  quality: {
    implement: "claude",
    implement_hard: "claude",
    visual: "claude",
    perf: "antigravity",
    review: "claude",
    explore: "grok",
    chore: "grok",
  },
};

export function previewProjectRoutingSlots(params: {
  readonly preset: RoutingPreset;
  readonly defaultWorkerEngine: EngineId;
  readonly requireIndependentReview: boolean;
  readonly slotProfileOverrides?: SlotProfileOverrides;
  readonly slotRouteOverrides?: SlotRouteOverrides;
  readonly advertisedModels?: AdvertisedModels;
  readonly engineCircuits?: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly installedEngines?: Readonly<Partial<Record<EngineId, boolean>>>;
  readonly nowMs?: number;
}): readonly RoutingSlotPreview[] {
  const policy = buildPresetPolicy(
    params.preset,
    params.defaultWorkerEngine,
    params.requireIndependentReview,
  );
  const installedEngines = params.installedEngines ?? {};
  const engineCircuits = params.engineCircuits ?? {};
  const nowMs = params.nowMs ?? Date.now();
  const baseFirstEngines = PRESET_BASE_FIRST_ENGINE[params.preset];

  return ALL_ROUTING_SLOTS.map((slot) => {
    const pinned = resolveSlotPin(slot, params);
    const candidates = slotCandidates(policy, slot, pinned);
    const filtered = filterCandidates({
      candidates,
      advertisedModels: params.advertisedModels,
      installedEngines,
      engineCircuits,
      enforceSeparation: false,
      authorFamilies: EMPTY_MODEL_FAMILIES,
      nowMs,
    });
    const ordered = [...filtered.closed, ...filtered.halfOpen];
    const resolved = ordered[0] ?? null;
    const fallbacks = ordered.slice(1);
    const prioritizedDefaultWorker =
      (slot === "implement" || slot === "implement_hard" || slot === "visual") &&
      resolved !== null &&
      resolved.engine === params.defaultWorkerEngine &&
      baseFirstEngines[slot] !== resolved.engine &&
      pinned?.profile.id !== resolved.id;

    const candidateIds = candidates.map(({ id }) => id);
    const resolvedIdx = resolved ? candidateIds.indexOf(resolved.id) : -1;
    const priorSkipped =
      resolved === null
        ? filtered.skipped
        : filtered.skipped.filter((item) => {
            const skippedIdx = candidateIds.indexOf(item.profileId);
            return skippedIdx >= 0 && skippedIdx < resolvedIdx;
          });

    let selectionReason: string;
    if (resolved === null) {
      selectionReason = "No eligible candidate available";
    } else if (priorSkipped.length > 0) {
      const firstSkipped = priorSkipped[0];
      selectionReason = firstSkipped
        ? `Fallback (${firstSkipped.engine}: ${firstSkipped.reason})`
        : "Fallback candidate";
    } else if (pinned && resolved.id === pinned.profile.id) {
      selectionReason = pinned.source === "user" ? "Pinned slot route" : "Approved slot override";
    } else if (prioritizedDefaultWorker) {
      selectionReason = "Default worker preference";
    } else if (slot === "review") {
      selectionReason = params.requireIndependentReview
        ? "Preset default · independent family enforced at spawn"
        : "Preset default · independent review optional";
    } else {
      selectionReason = "Preset default";
    }

    return {
      slot,
      resolved,
      fallbacks,
      selectionReason,
      prioritizedDefaultWorker,
      skipped: filtered.skipped,
      pinned,
    };
  });
}
