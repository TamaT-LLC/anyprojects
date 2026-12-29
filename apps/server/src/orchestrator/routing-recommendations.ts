import {
  ALL_ROUTING_SLOTS,
  BUILTIN_EXECUTION_PROFILES,
  CHAT_SCOPE,
  type Decision,
  type EngineId,
  type ExecutionProfile,
  MAX_SLOT_OVERRIDE_EFFORT_LENGTH,
  MAX_SLOT_OVERRIDE_MODEL_LENGTH,
  type ModelFamily,
  type RecentRoutingOutcomesSummary,
  ROUTING_UPDATE_PROPOSAL_DECISION_REASON,
  type RoutingGenerationSummary,
  type RoutingOutcome,
  type RoutingOutcomeMetrics,
  type RoutingPolicy,
  type RoutingRecommendation,
  type RoutingSlot,
  type RoutingUpdatePatch,
  resolveSlotPin,
  type SlotRouteOverrides,
} from "@anyprojects/contracts";
import {
  buildBlockingScope,
  type EvidenceDecisionContext,
  type EvidenceStateView,
} from "./evidence.js";

export const DEFAULT_MIN_SLOT_SAMPLES = 6;
export const DEFAULT_MIN_PROFILE_SAMPLES = 3;
export const DEFAULT_MIN_ADVANTAGE = 0.12;
export const DEFAULT_MIN_PAIRED_ARENA_ADVANTAGE = 0.1;

export const EMPIRICAL_BAYES_PRIOR_WEIGHT = 2.5;
export const PAIRED_ARENA_WEIGHT = 2.0;
export const SOLO_STRATUM_WEIGHT = 1.0;
export const REVIEW_REJECT_PENALTY = 0.08;
export const WORKSPACE_STRATUM_KEY = "__workspace__";
export const ROUTING_RECOMMENDATION_DECISION_REASON = "routing_recommendation";

export interface ComputeSlotRoutingRecommendationsInput {
  readonly projectId: string;
  readonly repoId?: string | null;
  readonly currentPolicy: RoutingPolicy;
  readonly slotProfileOverrides?: Readonly<Partial<Record<RoutingSlot, string>>>;
  readonly slotRouteOverrides?: SlotRouteOverrides;
  readonly outcomes: readonly RoutingOutcome[];
  readonly existingDecisions?: readonly Decision[];
  readonly minSlotSamples?: number;
  readonly minProfileSamples?: number;
  readonly minAdvantage?: number;
  readonly minPairedArenaAdvantage?: number;
  readonly dismissCooldownMs?: number;
  readonly installedEngines?: Readonly<Partial<Record<EngineId, boolean>>>;
  readonly now?: number;
}

export interface RoutingRecommendationDecisionMetadata {
  readonly slot: RoutingSlot;
  readonly recommendedProfileId: string;
  readonly currentProfileId?: string;
  readonly currentActualModel?: string | null;
  readonly recommendedActualModel?: string | null;
  readonly advantageScore?: number;
  readonly sampleSize?: number;
}

interface MutableProfileStats {
  residualSum: number;
  weightSum: number;
  matchedCount: number;
  pairedArenaOutcomeCount: number;
  readonly pairedArenaGroupIds: Set<string>;
  verifiedCount: number;
  verdictCount: number;
  matchingFamilyCount: number;
}

function getOwnProfile(
  profiles: Readonly<Record<string, ExecutionProfile>>,
  profileId: string,
): ExecutionProfile | undefined {
  return Object.hasOwn(profiles, profileId) ? profiles[profileId] : undefined;
}

function isRoutingSlot(value: unknown): value is RoutingSlot {
  return typeof value === "string" && (ALL_ROUTING_SLOTS as readonly string[]).includes(value);
}

function isSlotCompatibleProfile(
  slot: RoutingSlot,
  profileId: string,
  policy: RoutingPolicy,
): boolean {
  if (policy.slots[slot].includes(profileId)) {
    return true;
  }
  if (!Object.hasOwn(BUILTIN_EXECUTION_PROFILES, profileId)) {
    return true;
  }
  switch (slot) {
    case "implement":
    case "implement_hard":
      return profileId.startsWith("impl-");
    case "visual":
      return profileId.startsWith("visual-");
    case "perf":
      return profileId.startsWith("perf-");
    case "review":
      return profileId.startsWith("review-");
    case "explore":
      return profileId.startsWith("explore-");
    case "chore":
      return profileId.startsWith("chore-");
  }
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** 新しい順。同時刻なら ID の降順とし、渡された順序に結果を左右させない。 */
function compareNewestFirst(a: RoutingOutcome, b: RoutingOutcome): number {
  return b.recordedAt - a.recordedAt || compareCodeUnits(b.id, a.id);
}

/** 欠損や不正な回数は 0 とみなす。 */
function safeCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/**
 * Computes the bounded utility score `[0, 1]` for a single `RoutingOutcome`.
 * Failed terminal verifications (`finalVerified === false`) always score `0`.
 */
export function computeRoutingOutcomeUtility(outcome: RoutingOutcome): number {
  if (outcome.finalVerified === false) {
    return 0;
  }
  const firstPassBonus = outcome.firstPassVerified === true ? 0.5 : 0;
  const finalVerifiedBonus = outcome.finalVerified === true ? 0.35 : 0;
  const adoptedBonus = outcome.adopted ? 0.25 : 0;
  const repairPenalty = Math.min(safeCount(outcome.repairAttempts), 3) * 0.1;
  const reviewRejectPenalty =
    Math.min(Math.floor(safeCount(outcome.reviewRejectCount)), 3) * REVIEW_REJECT_PENALTY;
  const raw =
    firstPassBonus + finalVerifiedBonus + adoptedBonus - repairPenalty - reviewRejectPenalty;
  return Math.max(0, Math.min(1, raw));
}

interface CurrentGenerationOutcomes {
  readonly outcomes: readonly RoutingOutcome[];
  /** 複数のモデルが記録され、古い世代を除いたプロファイル。 */
  readonly splitProfileIds: ReadonlySet<string>;
}

/**
 * モデルを指定しないプロファイルは、CLI の既定モデルが変わると中身も変わる。
 * 複数のモデルが記録されたプロファイルでは、いま選ぶと動く最新のモデルの実績だけを残す。
 * 記録されたモデルが 1 種類以下なら、これまでどおり全件をまとめて扱う。
 * 別エンジンへ引き継いだ Worker も元の profileId を持つため、世代の判定には使わない。
 *
 * @param outcomes `compareNewestFirst` で整列済みの実績
 */
function selectCurrentGenerationOutcomes(
  outcomes: readonly RoutingOutcome[],
  profiles: Readonly<Record<string, ExecutionProfile>>,
): CurrentGenerationOutcomes {
  const recordedByProfile = new Map<string, RoutingOutcome[]>();
  for (const outcome of outcomes) {
    if (!outcome.actualModel) continue;
    const list = recordedByProfile.get(outcome.profileId);
    if (list) list.push(outcome);
    else recordedByProfile.set(outcome.profileId, [outcome]);
  }
  const currentModels = new Map<string, string | null | undefined>();
  for (const [profileId, recorded] of recordedByProfile) {
    const native = recorded.filter((outcome) => ranOnProfileEngine(outcome, profiles));
    const models = new Set(native.map(({ actualModel }) => actualModel));
    if (models.size >= 2) currentModels.set(profileId, native[0]?.actualModel);
  }
  if (currentModels.size === 0) return { outcomes, splitProfileIds: new Set() };
  return {
    outcomes: outcomes.filter(
      (outcome) =>
        !currentModels.has(outcome.profileId) ||
        (currentModels.get(outcome.profileId) === outcome.actualModel &&
          ranOnProfileEngine(outcome, profiles)),
    ),
    splitProfileIds: new Set(currentModels.keys()),
  };
}

/** 別エンジンへ引き継がず、プロファイル本来のエンジンで動いたか。未知のプロファイルは区別しない。 */
function ranOnProfileEngine(
  outcome: RoutingOutcome,
  profiles: Readonly<Record<string, ExecutionProfile>>,
): boolean {
  const engine = getOwnProfile(profiles, outcome.profileId)?.engine;
  return engine === undefined || outcome.engine === engine;
}

/** プロファイル本来のエンジンで最後に動いたモデル。記録がなければ `null`。 */
function currentGenerationModel(
  outcomes: readonly RoutingOutcome[],
  projectId: string,
  slot: RoutingSlot,
  profileId: string,
): string | null {
  let latest: RoutingOutcome | null = null;
  for (const outcome of outcomes) {
    if (
      outcome.source !== "review" &&
      outcome.projectId === projectId &&
      outcome.slot === slot &&
      outcome.profileId === profileId &&
      outcome.actualModel &&
      ranOnProfileEngine(outcome, BUILTIN_EXECUTION_PROFILES) &&
      (!latest || compareNewestFirst(outcome, latest) < 0)
    ) {
      latest = outcome;
    }
  }
  return latest?.actualModel ?? null;
}

/**
 * 推薦の根拠にした世代が、いまも両方のプロファイルの最新の世代か。
 * 世代の記録がない旧形式の推薦は「モデル不明」とみなし、モデルが記録された後は古いと判定する。
 */
export function isRecommendationGenerationCurrent(
  outcomes: readonly RoutingOutcome[],
  projectId: string,
  recommendation: Pick<
    RoutingRecommendationDecisionMetadata,
    | "slot"
    | "currentProfileId"
    | "recommendedProfileId"
    | "currentActualModel"
    | "recommendedActualModel"
  >,
): boolean {
  const { slot, currentProfileId, recommendedProfileId } = recommendation;
  const model = (profileId: string) => currentGenerationModel(outcomes, projectId, slot, profileId);
  return (
    (recommendation.recommendedActualModel ?? null) === model(recommendedProfileId) &&
    (currentProfileId === undefined ||
      (recommendation.currentActualModel ?? null) === model(currentProfileId))
  );
}

function getOrCreateStats(
  statsByProfile: Map<string, MutableProfileStats>,
  profileId: string,
): MutableProfileStats {
  let stats = statsByProfile.get(profileId);
  if (!stats) {
    stats = {
      residualSum: 0,
      weightSum: 0,
      matchedCount: 0,
      pairedArenaOutcomeCount: 0,
      pairedArenaGroupIds: new Set<string>(),
      verifiedCount: 0,
      verdictCount: 0,
      matchingFamilyCount: 0,
    };
    statsByProfile.set(profileId, stats);
  }
  return stats;
}

function addCenteredResiduals(
  groupOutcomes: readonly RoutingOutcome[],
  weight: number,
  arenaGroupId: string | null,
  statsByProfile: Map<string, MutableProfileStats>,
): void {
  const distinctProfiles = new Set<string>();
  let totalUtility = 0;
  for (const outcome of groupOutcomes) {
    distinctProfiles.add(outcome.profileId);
    totalUtility += computeRoutingOutcomeUtility(outcome);
  }
  if (distinctProfiles.size < 2) {
    return;
  }
  const groupMean = totalUtility / groupOutcomes.length;
  for (const outcome of groupOutcomes) {
    const utility = computeRoutingOutcomeUtility(outcome);
    const residual = utility - groupMean;
    const stats = getOrCreateStats(statsByProfile, outcome.profileId);
    stats.residualSum += weight * residual;
    stats.weightSum += weight;
    stats.matchedCount += 1;
    if (arenaGroupId !== null) {
      stats.pairedArenaOutcomeCount += 1;
      stats.pairedArenaGroupIds.add(arenaGroupId);
    }
  }
}

export function isRecommendationSuppressedByDecisions(input: {
  readonly existingDecisions: readonly Decision[];
  readonly projectId: string;
  readonly slot: RoutingSlot;
  readonly recommendedProfileId: string;
  readonly recommendationId: string;
  readonly dismissCooldownMs: number | undefined;
  readonly now: number;
}): boolean {
  for (const decision of input.existingDecisions) {
    if (
      decision.projectId !== input.projectId ||
      decision.reason !== ROUTING_RECOMMENDATION_DECISION_REASON
    ) {
      continue;
    }
    const meta = parseRoutingRecommendationMetadata(decision);
    const matchesTarget =
      decision.sourceRefId === input.recommendationId ||
      (meta !== null &&
        meta.slot === input.slot &&
        meta.recommendedProfileId === input.recommendedProfileId);
    if (!matchesTarget) {
      continue;
    }
    if (decision.status === "pending") {
      return true;
    }
    if (
      input.dismissCooldownMs !== undefined &&
      input.dismissCooldownMs > 0 &&
      decision.status === "resolved" &&
      decision.chosenOptionId === "dismiss" &&
      decision.resolvedAt !== null &&
      input.now - decision.resolvedAt < input.dismissCooldownMs
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Computes confounder-separated, Empirical-Bayes-shrunk per-slot routing recommendations
 * from `routing_outcomes` (docs/05 `AC-803`).
 */
export function computeSlotRoutingRecommendations(
  input: ComputeSlotRoutingRecommendationsInput,
): RoutingRecommendation[] {
  const minSlotSamples = input.minSlotSamples ?? DEFAULT_MIN_SLOT_SAMPLES;
  const minProfileSamples = input.minProfileSamples ?? DEFAULT_MIN_PROFILE_SAMPLES;
  const minAdvantage = input.minAdvantage ?? DEFAULT_MIN_ADVANTAGE;
  const minPairedArenaAdvantage =
    input.minPairedArenaAdvantage ?? DEFAULT_MIN_PAIRED_ARENA_ADVANTAGE;
  const existingDecisions = input.existingDecisions ?? [];
  const installedEngines = input.installedEngines ?? {};
  const now = input.now ?? Date.now();
  const filterRepoId = input.repoId ?? null;

  const projectOutcomes = input.outcomes.filter((outcome) => {
    if (outcome.source === "review" || outcome.projectId !== input.projectId) {
      return false;
    }
    if (filterRepoId !== null && outcome.repoId !== filterRepoId) {
      return false;
    }
    return true;
  });
  // 浮動小数点の加算順も固定し、同じ実績からは常に同じ結果を返す。
  projectOutcomes.sort(compareNewestFirst);

  const recommendations: RoutingRecommendation[] = [];

  for (const slot of ALL_ROUTING_SLOTS) {
    const { outcomes: slotOutcomes, splitProfileIds } = selectCurrentGenerationOutcomes(
      projectOutcomes.filter((outcome) => outcome.slot === slot),
      input.currentPolicy.profiles,
    );
    if (slotOutcomes.length < minSlotSamples) {
      continue;
    }

    const pin = resolveSlotPin(slot, input);
    // ユーザーが明示した固定は、実績による推薦で置き換えを促さない。
    if (pin?.source === "user") {
      continue;
    }
    // 独自モデルの固定中は `custom:` の ID になり、組み込み同士の比較対象から外れる。
    const currentProfileId = pin?.profile.id ?? input.currentPolicy.slots[slot]?.[0];
    if (!currentProfileId || !getOwnProfile(input.currentPolicy.profiles, currentProfileId)) {
      continue;
    }

    const arenaGroups = new Map<string, RoutingOutcome[]>();
    const soloStrata = new Map<string, RoutingOutcome[]>();
    const statsByProfile = new Map<string, MutableProfileStats>();

    for (const outcome of slotOutcomes) {
      const stats = getOrCreateStats(statsByProfile, outcome.profileId);
      if (outcome.finalVerified !== null) {
        stats.verdictCount += 1;
        if (outcome.finalVerified === true) {
          stats.verifiedCount += 1;
        }
      }
      const declaredProfile = getOwnProfile(input.currentPolicy.profiles, outcome.profileId);
      if (declaredProfile && declaredProfile.family === outcome.family) {
        stats.matchingFamilyCount += 1;
      }

      if (outcome.arenaGroupId !== null && outcome.arenaGroupId.length > 0) {
        const list = arenaGroups.get(outcome.arenaGroupId);
        if (list) {
          list.push(outcome);
        } else {
          arenaGroups.set(outcome.arenaGroupId, [outcome]);
        }
      } else {
        const stratumKey = outcome.repoId ?? WORKSPACE_STRATUM_KEY;
        const list = soloStrata.get(stratumKey);
        if (list) {
          list.push(outcome);
        } else {
          soloStrata.set(stratumKey, [outcome]);
        }
      }
    }

    for (const [arenaGroupId, groupOutcomes] of arenaGroups) {
      addCenteredResiduals(groupOutcomes, PAIRED_ARENA_WEIGHT, arenaGroupId, statsByProfile);
    }
    for (const [, stratumOutcomes] of soloStrata) {
      addCenteredResiduals(stratumOutcomes, SOLO_STRATUM_WEIGHT, null, statsByProfile);
    }

    const currentStats = statsByProfile.get(currentProfileId);
    if (!currentStats || currentStats.matchedCount === 0) {
      continue;
    }
    // 切り替わったばかりのモデルを、わずかな実績だけで外すよう勧めない。
    if (splitProfileIds.has(currentProfileId) && currentStats.matchedCount < minProfileSamples) {
      continue;
    }
    const currentShrunkScore =
      currentStats.residualSum / (currentStats.weightSum + EMPIRICAL_BAYES_PRIOR_WEIGHT);

    let bestCandidate: {
      readonly profileId: string;
      readonly profile: ExecutionProfile;
      readonly stats: MutableProfileStats;
      readonly shrunkScore: number;
      readonly advantageScore: number;
    } | null = null;

    const sortedProfileIds = [...statsByProfile.keys()].sort(compareCodeUnits);
    for (const candidateId of sortedProfileIds) {
      if (candidateId === currentProfileId) {
        continue;
      }
      const profile = getOwnProfile(input.currentPolicy.profiles, candidateId);
      if (!profile) {
        continue;
      }
      if (installedEngines[profile.engine] === false) {
        continue;
      }
      if (!isSlotCompatibleProfile(slot, candidateId, input.currentPolicy)) {
        continue;
      }
      const stats = statsByProfile.get(candidateId);
      if (!stats || stats.matchedCount < minProfileSamples || stats.matchingFamilyCount === 0) {
        continue;
      }

      const candidateShrunkScore =
        stats.residualSum / (stats.weightSum + EMPIRICAL_BAYES_PRIOR_WEIGHT);
      const advantageScore = candidateShrunkScore - currentShrunkScore;
      const requiredAdvantage =
        stats.pairedArenaGroupIds.size >= minProfileSamples
          ? minPairedArenaAdvantage
          : minAdvantage;
      if (advantageScore < requiredAdvantage) {
        continue;
      }

      if (
        !bestCandidate ||
        advantageScore > bestCandidate.advantageScore ||
        (advantageScore === bestCandidate.advantageScore &&
          compareCodeUnits(candidateId, bestCandidate.profileId) < 0)
      ) {
        bestCandidate = {
          profileId: candidateId,
          profile,
          stats,
          shrunkScore: candidateShrunkScore,
          advantageScore,
        };
      }
    }

    if (!bestCandidate) {
      continue;
    }

    const recommendationId = `routing:${input.projectId}:${slot}:${bestCandidate.profileId}`;
    if (
      isRecommendationSuppressedByDecisions({
        existingDecisions,
        projectId: input.projectId,
        slot,
        recommendedProfileId: bestCandidate.profileId,
        recommendationId,
        dismissCooldownMs: input.dismissCooldownMs,
        now,
      })
    ) {
      continue;
    }

    const rawPassRate =
      bestCandidate.stats.verdictCount > 0
        ? bestCandidate.stats.verifiedCount / bestCandidate.stats.verdictCount
        : 0;
    const pairedArenaCount = bestCandidate.stats.pairedArenaGroupIds.size;
    const sampleSize = bestCandidate.stats.matchedCount;
    const pctDelta = (bestCandidate.advantageScore * 100).toFixed(1);

    recommendations.push({
      id: recommendationId,
      projectId: input.projectId,
      repoId: filterRepoId,
      slot,
      currentProfileId,
      recommendedProfileId: bestCandidate.profileId,
      currentActualModel: currentGenerationModel(
        input.outcomes,
        input.projectId,
        slot,
        currentProfileId,
      ),
      recommendedActualModel: currentGenerationModel(
        input.outcomes,
        input.projectId,
        slot,
        bestCandidate.profileId,
      ),
      recommendedEngine: bestCandidate.profile.engine,
      recommendedFamily: bestCandidate.profile.family,
      sampleSize,
      slotSampleSize: slotOutcomes.length,
      pairedArenaCount,
      rawPassRate,
      currentAdjustedScore: currentShrunkScore,
      recommendedAdjustedScore: bestCandidate.shrunkScore,
      advantageScore: bestCandidate.advantageScore,
      summary: `${bestCandidate.profileId} (${bestCandidate.profile.engine}) outperformed ${currentProfileId} on ${slot} (+${pctDelta}% confounder-adjusted across ${sampleSize} matched samples, ${pairedArenaCount} paired arenas).`,
      computedAt: now,
    });
  }

  return recommendations;
}

/**
 * Builds a human-gated `Decision` for a `RoutingRecommendation` (`AC-803`).
 * Requires `full` or `local` scope to resolve (blocked for `supervisor` by `authorizeDecisionResolution`).
 */
export function buildRoutingRecommendationDecision(
  state: Pick<EvidenceStateView, "threads">,
  ctx: EvidenceDecisionContext,
  recommendation: RoutingRecommendation,
): Decision {
  const projectId = recommendation.projectId === CHAT_SCOPE ? null : recommendation.projectId;
  const pctDelta = (recommendation.advantageScore * 100).toFixed(1);
  return {
    id: ctx.nextId(),
    projectId,
    threadId: null,
    kind: "question",
    status: "pending",
    trustLevel: "trusted",
    sourceRefId: recommendation.id,
    riskLevel: "low",
    reason: ROUTING_RECOMMENDATION_DECISION_REASON,
    question: `Switch "${recommendation.slot}" slot to ${recommendation.recommendedProfileId} (+${pctDelta}%)?`,
    options: [
      {
        id: "apply",
        label: "Apply slot recommendation",
        consequenceSummary: `Override slot "${recommendation.slot}" from ${recommendation.currentProfileId} to ${recommendation.recommendedProfileId} (${recommendation.recommendedEngine})`,
        riskLevel: "low",
        action: "apply",
      },
      {
        id: "dismiss",
        label: "Keep current profile",
        consequenceSummary: `Keep ${recommendation.currentProfileId} for slot "${recommendation.slot}"`,
        riskLevel: "low",
        action: "dismiss",
      },
    ],
    recommendedOptionId: "apply",
    evidence: {
      summary: JSON.stringify({
        slot: recommendation.slot,
        recommendedProfileId: recommendation.recommendedProfileId,
        currentProfileId: recommendation.currentProfileId,
        currentActualModel: recommendation.currentActualModel ?? null,
        recommendedActualModel: recommendation.recommendedActualModel ?? null,
        advantageScore: recommendation.advantageScore,
        sampleSize: recommendation.sampleSize,
        slotSampleSize: recommendation.slotSampleSize,
        pairedArenaCount: recommendation.pairedArenaCount,
        rawPassRate: recommendation.rawPassRate,
        recommendedEngine: recommendation.recommendedEngine,
        recommendedFamily: recommendation.recommendedFamily as ModelFamily,
      }),
    },
    blockingScope: buildBlockingScope(state, projectId, [], [], "No worker threads blocked"),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: ctx.now,
    resolvedAt: null,
  };
}

/**
 * Extracts structured routing recommendation metadata from a `Decision` without brittle string parsing.
 */
export function parseRoutingRecommendationMetadata(
  decision: Pick<Decision, "kind" | "reason" | "evidence">,
): RoutingRecommendationDecisionMetadata | null {
  if (
    decision.kind !== "question" ||
    decision.reason !== ROUTING_RECOMMENDATION_DECISION_REASON ||
    !decision.evidence?.summary
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decision.evidence.summary);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const slot = record["slot"];
  const recommendedProfileId = record["recommendedProfileId"];
  if (!isRoutingSlot(slot) || typeof recommendedProfileId !== "string" || !recommendedProfileId) {
    return null;
  }
  const currentProfileId = record["currentProfileId"];
  const currentActualModel = record["currentActualModel"];
  const recommendedActualModel = record["recommendedActualModel"];
  const advantageScore = record["advantageScore"];
  const sampleSize = record["sampleSize"];
  return {
    slot,
    recommendedProfileId,
    ...(typeof currentProfileId === "string" && currentProfileId.length > 0
      ? { currentProfileId }
      : {}),
    ...(typeof currentActualModel === "string" || currentActualModel === null
      ? { currentActualModel }
      : {}),
    ...(typeof recommendedActualModel === "string" || recommendedActualModel === null
      ? { recommendedActualModel }
      : {}),
    ...(typeof advantageScore === "number" && Number.isFinite(advantageScore)
      ? { advantageScore }
      : {}),
    ...(typeof sampleSize === "number" && Number.isFinite(sampleSize) ? { sampleSize } : {}),
  };
}

export const RECENT_ROUTING_OUTCOMES_PER_SLOT = 50;
export const MAX_ROUTING_GENERATIONS_PER_SLOT = 8;
/** `custom:<engine>:<model>:<effort>` の最大長が収まる値。 */
const MAX_SUMMARY_PROFILE_ID_LENGTH = 200;

function summarizeMetrics(outcomes: readonly RoutingOutcome[]): RoutingOutcomeMetrics {
  const judged = outcomes.filter(({ finalVerified }) => finalVerified !== null);
  const count = (list: readonly RoutingOutcome[], match: (outcome: RoutingOutcome) => boolean) =>
    list.filter(match).length;
  const rate = (value: number) => (judged.length > 0 ? value / judged.length : null);
  const verifiedCount = count(judged, ({ finalVerified }) => finalVerified === true);
  const firstPassVerifiedCount = count(
    judged,
    ({ firstPassVerified }) => firstPassVerified === true,
  );
  const cleanReviewCount = count(
    judged,
    ({ reviewRejectCount }) => safeCount(reviewRejectCount) === 0,
  );
  return {
    sampleSize: outcomes.length,
    verdictCount: judged.length,
    verifiedCount,
    passRate: rate(verifiedCount),
    firstPassVerifiedCount,
    firstPassRate: rate(firstPassVerifiedCount),
    adoptedCount: count(outcomes, ({ adopted }) => adopted),
    cleanReviewCount,
    cleanReviewRate: rate(cleanReviewCount),
    avgRepairAttempts:
      Math.round(average(outcomes, ({ repairAttempts }) => safeCount(repairAttempts)) * 100) / 100,
  };
}

function average(
  outcomes: readonly RoutingOutcome[],
  value: (outcome: RoutingOutcome) => number,
): number {
  if (outcomes.length === 0) return 0;
  return outcomes.reduce((sum, outcome) => sum + value(outcome), 0) / outcomes.length;
}

function summarizeGeneration(
  first: RoutingOutcome,
  outcomes: readonly RoutingOutcome[],
  isCurrentGeneration: boolean,
): RoutingGenerationSummary {
  return {
    ...summarizeMetrics(outcomes),
    profileId: first.profileId.slice(0, MAX_SUMMARY_PROFILE_ID_LENGTH),
    engine: first.engine,
    actualModel: first.actualModel?.slice(0, MAX_SLOT_OVERRIDE_MODEL_LENGTH) ?? null,
    actualEffort: first.actualEffort?.slice(0, MAX_SLOT_OVERRIDE_EFFORT_LENGTH) ?? null,
    isCurrentGeneration,
    adoptRate: average(outcomes, ({ adopted }) => (adopted ? 1 : 0)),
    avgRepairs: average(outcomes, ({ repairAttempts }) => safeCount(repairAttempts)),
    avgReviewRejects: average(outcomes, ({ reviewRejectCount }) => safeCount(reviewRejectCount)),
  };
}

/** スロットごとに直近の実績だけを数え、合格率と、実際に動いたモデルごとの内訳を返す。 */
export function summarizeRecentRoutingOutcomes(
  outcomes: readonly RoutingOutcome[],
  projectId: string,
): RecentRoutingOutcomesSummary {
  const bySlot = new Map<string, RoutingOutcome[]>();
  for (const outcome of outcomes) {
    if (outcome.projectId !== projectId || outcome.source === "review") continue;
    const list = bySlot.get(outcome.slot);
    if (list) list.push(outcome);
    else bySlot.set(outcome.slot, [outcome]);
  }
  const slots = ALL_ROUTING_SLOTS.map((slot) => {
    const all = (bySlot.get(slot) ?? []).sort(compareNewestFirst);
    const recent = all.slice(0, RECENT_ROUTING_OUTCOMES_PER_SLOT);
    // 推薦と同じく全件から判定し、集計の上限で世代の判定が変わらないようにする。
    const current = new Set(
      selectCurrentGenerationOutcomes(all, BUILTIN_EXECUTION_PROFILES).outcomes,
    );
    const byGeneration = new Map<string, [RoutingOutcome, ...RoutingOutcome[]]>();
    for (const outcome of recent) {
      const { profileId, engine, actualModel, actualEffort } = outcome;
      const key = JSON.stringify([profileId, engine, actualModel ?? null, actualEffort ?? null]);
      const list = byGeneration.get(key);
      if (list) list.push(outcome);
      else byGeneration.set(key, [outcome]);
    }
    const generations = [...byGeneration.values()]
      .slice(0, MAX_ROUTING_GENERATIONS_PER_SLOT)
      .map((list) => summarizeGeneration(list[0], list, current.has(list[0])));
    return {
      slot,
      ...summarizeMetrics(recent),
      generations,
      omittedGenerations: byGeneration.size - generations.length,
    };
  });
  return { maxSamplesPerSlot: RECENT_ROUTING_OUTCOMES_PER_SLOT, slots };
}

/** 検証済みの変更案から、全スロットをまとめて承認する Decision を作る。 */
export function buildRoutingUpdateProposalDecision(
  state: Pick<EvidenceStateView, "threads">,
  now: number,
  input: {
    readonly decisionId: string;
    readonly projectId: string;
    readonly coordinatorThreadId: string;
    readonly patch: RoutingUpdatePatch;
  },
): Decision {
  const { patch, projectId } = input;
  const slots = patch.updates.map(({ slot }) => slot).join(", ");
  const count = patch.updates.length;
  return {
    id: input.decisionId,
    projectId,
    threadId: null,
    kind: "question",
    status: "pending",
    trustLevel: "trusted",
    sourceRefId: input.coordinatorThreadId,
    riskLevel: "medium",
    reason: ROUTING_UPDATE_PROPOSAL_DECISION_REASON,
    question: `Change Worker routing for ${count} ${count === 1 ? "slot" : "slots"}?`,
    options: [
      {
        id: "apply",
        label: "Apply routing changes",
        consequenceSummary: `Update ${slots}. New Workers use the new routes.`,
        riskLevel: "medium",
        action: "apply",
      },
      {
        id: "dismiss",
        label: "Keep current routing",
        consequenceSummary: "Close this proposal without changing any slot.",
        riskLevel: "low",
        action: "dismiss",
      },
    ],
    recommendedOptionId: "apply",
    evidence: { summary: patch.summary, routingPatch: patch },
    blockingScope: buildBlockingScope(state, projectId, []),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: now,
    resolvedAt: null,
  };
}
