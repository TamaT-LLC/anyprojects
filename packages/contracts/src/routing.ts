import type { CircuitBreakerState, EngineCircuitStatus } from "./domain.js";
import type { EngineId } from "./engines.js";

export type ModelFamily = "anthropic" | "openai" | "google" | "xai";

export type WorkerIntentRole = "implement" | "review" | "explore";

export type WorkerWorkClass = "standard" | "high_repair_cost" | "visual";

export type RoutingSlot = "implement" | "implement_hard" | "visual" | "review" | "explore";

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
  readonly slotProfileOverrides?: Readonly<Partial<Record<RoutingSlot, string>>>;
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

export const ALL_ROUTING_PRESETS: readonly RoutingPreset[] = [
  "balanced",
  "speed",
  "quality",
] as const;

export const ALL_ROUTING_SLOTS: readonly RoutingSlot[] = [
  "implement",
  "implement_hard",
  "visual",
  "review",
  "explore",
] as const;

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
  "review-claude-high": {
    id: "review-claude-high",
    engine: "claude",
    model: null,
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
};

export function inferModelFamily(engine: EngineId, model?: string | null): ModelFamily {
  if (model) {
    const lower = model.toLowerCase();
    if (
      lower.includes("claude") ||
      lower.includes("opus") ||
      lower.includes("sonnet") ||
      lower.includes("haiku")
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
const VISUAL_BASE_SLOTS: readonly string[] = Object.freeze(["visual-agy", "visual-claude-high"]);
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

function createPresetPolicy(
  preset: RoutingPreset,
  defaultWorkerEngine: EngineId,
  requireIndependentReview: boolean,
  highRiskGlobs: readonly string[],
): RoutingPolicy {
  const profiles = BUILTIN_EXECUTION_PROFILES;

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
      visual: VISUAL_BASE_SLOTS,
      review: REVIEW_BASE_SLOTS,
      explore: EXPLORE_BALANCED_SLOTS,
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
      visual: VISUAL_BASE_SLOTS,
      review: REVIEW_BASE_SLOTS,
      explore: EXPLORE_QUALITY_SLOTS,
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
      visual: VISUAL_BASE_SLOTS,
      review: REVIEW_BASE_SLOTS,
      explore: EXPLORE_BALANCED_SLOTS,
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

export function computeRoutingPolicyHash(policy: RoutingPolicy): string {
  if (INTERNAL_FROZEN_POLICIES.has(policy)) {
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
  });
  const hash = dualFnv1a32Hex(canonical, 0x811c9dc5, 0x9e3779b9);
  if (INTERNAL_FROZEN_POLICIES.has(policy)) {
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

  let slot: RoutingSlot = "implement";
  let slotReason = "workClass:standard";

  if (input.workClass === "visual") {
    slot = "visual";
    slotReason = "workClass:visual";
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
    if (retry.heldSlot && implementSlotRank(retry.heldSlot) > implementSlotRank(slot)) {
      slot = retry.heldSlot;
      slotReason = `retry_held:${retry.heldSlot}`;
    }
    if (retry.failureKind === "quality" && !input.profileId) {
      if (retry.heldSlot === "implement_hard") {
        return {
          ok: false,
          message:
            "Previous implement_hard worker failed with a quality error; escalation exhausted. Use fork_arena or consult the user.",
        };
      }
      if (slot === "implement" || slot === "visual") {
        slot = "implement_hard";
        slotReason = "retry_quality_escalation";
      }
    }
  }

  return { ok: true, slot, slotReason };
}

function filterCandidates(params: {
  readonly candidateIds: readonly string[];
  readonly policy: RoutingPolicy;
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

  for (const profileId of params.candidateIds) {
    const profile = getOwnProfile(params.policy.profiles, profileId);
    if (!profile) {
      continue;
    }
    if (params.installedEngines[profile.engine] === false) {
      skipped.push({
        profileId: profile.id,
        engine: profile.engine,
        family: profile.family,
        reason: "not_installed",
      });
      continue;
    }

    const circuit = params.engineCircuits[profile.engine];
    const effectiveCircuit = resolveEffectiveCircuit(circuit, params.nowMs);
    if (effectiveCircuit === "open") {
      skipped.push({
        profileId: profile.id,
        engine: profile.engine,
        family: profile.family,
        reason: "breaker_open",
        retryAt: circuit?.cooldownUntil ?? null,
      });
      continue;
    }

    if (params.enforceSeparation && params.authorFamilies.has(profile.family)) {
      hadSeparationConflict = true;
      skipped.push({
        profileId: profile.id,
        engine: profile.engine,
        family: profile.family,
        reason: "separation_conflict",
      });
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

function promoteSlotOverrideCandidate(
  candidateIds: readonly string[],
  overrideProfileId: string | undefined,
  profiles: Readonly<Record<string, ExecutionProfile>>,
): readonly string[] {
  if (!overrideProfileId || !getOwnProfile(profiles, overrideProfileId)) {
    return candidateIds;
  }
  if (candidateIds[0] === overrideProfileId) {
    return candidateIds;
  }
  return [overrideProfileId, ...candidateIds.filter((id) => id !== overrideProfileId)];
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
  const policyHash = computeRoutingPolicyHash(policy);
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

  let candidateIds: readonly string[];
  if (input.profileId) {
    if (!getOwnProfile(policy.profiles, input.profileId)) {
      return {
        ok: false,
        code: "INVALID_PROFILE",
        message: `Unknown profile "${input.profileId}".`,
        skipped: [],
        validProfiles: Object.keys(policy.profiles),
      };
    }
    candidateIds = [input.profileId];
  } else {
    candidateIds = promoteSlotOverrideCandidate(
      policy.slots[slotResult.slot],
      input.slotProfileOverrides?.[slotResult.slot],
      policy.profiles,
    );
  }

  const enforceSeparation = input.role === "review" && authorFamilies.size > 0;
  const filtered = filterCandidates({
    candidateIds,
    policy,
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
      candidateIds,
      policy,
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
    visual: "antigravity",
    review: "claude",
    explore: "grok",
  },
  speed: {
    implement: "grok",
    implement_hard: "codex",
    visual: "antigravity",
    review: "claude",
    explore: "grok",
  },
  quality: {
    implement: "claude",
    implement_hard: "claude",
    visual: "antigravity",
    review: "claude",
    explore: "grok",
  },
};

export function previewProjectRoutingSlots(params: {
  readonly preset: RoutingPreset;
  readonly defaultWorkerEngine: EngineId;
  readonly requireIndependentReview: boolean;
  readonly slotProfileOverrides?: Readonly<Partial<Record<RoutingSlot, string>>>;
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
    const overrideProfileId = params.slotProfileOverrides?.[slot];
    const slotCandidates = promoteSlotOverrideCandidate(
      policy.slots[slot],
      overrideProfileId,
      policy.profiles,
    );
    const filtered = filterCandidates({
      candidateIds: slotCandidates,
      policy,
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
      (slot === "implement" || slot === "implement_hard") &&
      resolved !== null &&
      resolved.engine === params.defaultWorkerEngine &&
      baseFirstEngines[slot] !== resolved.engine &&
      overrideProfileId !== resolved.id;

    const resolvedIdx = resolved ? slotCandidates.indexOf(resolved.id) : -1;
    const priorSkipped =
      resolved === null
        ? filtered.skipped
        : filtered.skipped.filter((item) => {
            const skippedIdx = slotCandidates.indexOf(item.profileId);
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
    } else if (overrideProfileId && resolved.id === overrideProfileId) {
      selectionReason = "Approved slot override";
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
    };
  });
}
