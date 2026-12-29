import {
  type Decision,
  type DecisionOption,
  type DomainEvent,
  type EngineId,
  inferModelFamily,
  type ModelFamily,
  type ReviewIndependence,
  type RoutingOutcome,
  type Thread,
} from "@anyprojects/contracts";
import { extractRoutingRecommendationOverride, type RoutingOverrideTarget } from "../evidence.js";
import {
  isRecommendationGenerationCurrent,
  parseRoutingRecommendationMetadata,
} from "../routing-recommendations.js";
import { mergeModelFamilies, orderedCandidateIds } from "./state-helpers.js";
import { getStateIndex } from "./state-index.js";
import type { DecisionContext, OrchestratorState } from "./types.js";

export function isApplyRoutingOption(option: DecisionOption): boolean {
  return (
    option.id === "apply" ||
    option.action === "apply" ||
    (option.action?.startsWith("apply:") ?? false)
  );
}

/** 推薦の Decision を適用したときに変わるスロットとプロファイル。 */
export function findRoutingRecommendationTarget(decision: Decision): RoutingOverrideTarget | null {
  for (const option of decision.options) {
    const target =
      isApplyRoutingOption(option) && extractRoutingRecommendationOverride(decision, option);
    if (target) {
      return target;
    }
  }
  return null;
}

/** 推薦を出した後に、比較したどちらかのプロファイルで動くモデルが変わったか。 */
export function isStaleRoutingRecommendation(
  decision: Decision,
  target: RoutingOverrideTarget,
  projectId: string,
  outcomes: readonly RoutingOutcome[],
): boolean {
  const metadata = parseRoutingRecommendationMetadata(decision) ?? {
    slot: target.slot,
    recommendedProfileId: target.profileId,
  };
  return !isRecommendationGenerationCurrent(outcomes, projectId, metadata);
}

export function pendingRoutingRecommendations(
  state: OrchestratorState,
  projectId: string,
): Decision[] {
  return Object.values(state.decisions).filter(
    (decision) =>
      decision.projectId === projectId &&
      decision.status === "pending" &&
      decision.reason === "routing_recommendation",
  );
}

export function collectThreadFamilyHistory(thread: Thread): ModelFamily[] {
  return mergeModelFamilies(
    thread.usedFamilies,
    inferModelFamily(thread.preferredEngine, thread.preferredModel),
    thread.routing?.family,
  );
}

export function emitRoutingUpdatesForEngineSwitch(
  state: OrchestratorState,
  ctx: DecisionContext,
  thread: Thread,
  nextEngine: EngineId,
  nextModel: string | null,
  nextEffort: string | null,
  events: DomainEvent[],
): void {
  const newFamily = inferModelFamily(nextEngine, nextModel);

  if (thread.routing) {
    if (thread.routing.slot === "review" && thread.routing.reviewOfThreadId) {
      const targetThread = state.threads[thread.routing.reviewOfThreadId];
      const targetFamilies = new Set<ModelFamily>(thread.routing.reviewAuthorFamilies ?? []);
      if (targetThread) {
        for (const family of collectThreadFamilyHistory(targetThread)) {
          targetFamilies.add(family);
        }
      }
      const nextIndependence: ReviewIndependence = targetFamilies.has(newFamily)
        ? "degraded"
        : "independent";
      const nextReviewAuthorFamilies = Array.from(targetFamilies);
      events.push({
        eventId: ctx.nextId(),
        projectId: thread.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: thread.id,
        eventType: "WorkerRouted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
          routing: {
            ...thread.routing,
            engine: nextEngine,
            model: nextModel,
            effort: nextEffort,
            family: newFamily,
            independence: nextIndependence,
            reviewAuthorFamilies: nextReviewAuthorFamilies,
          },
        },
      });
    } else if (
      thread.routing.engine !== nextEngine ||
      thread.routing.model !== nextModel ||
      thread.routing.effort !== nextEffort ||
      thread.routing.family !== newFamily
    ) {
      events.push({
        eventId: ctx.nextId(),
        projectId: thread.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: thread.id,
        eventType: "WorkerRouted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
          routing: {
            ...thread.routing,
            engine: nextEngine,
            model: nextModel,
            effort: nextEffort,
            family: newFamily,
          },
        },
      });
    }
  }

  const reviewerIds = getStateIndex(state).reviewThreadsByTarget.get(thread.id);
  if (reviewerIds) {
    for (const candidateId of orderedCandidateIds(state.threads, reviewerIds)) {
      const candidate = state.threads[candidateId];
      if (
        !candidate ||
        candidate.id === thread.id ||
        candidate.projectId !== thread.projectId ||
        candidate.routing?.slot !== "review" ||
        candidate.routing.reviewOfThreadId !== thread.id
      ) {
        continue;
      }
      const existingFamilies = candidate.routing.reviewAuthorFamilies ?? [];
      const targetFamilies = new Set<ModelFamily>(existingFamilies);
      for (const family of collectThreadFamilyHistory(thread)) {
        targetFamilies.add(family);
      }
      targetFamilies.add(newFamily);
      const nextIndependence: ReviewIndependence = targetFamilies.has(candidate.routing.family)
        ? "degraded"
        : "independent";
      if (
        targetFamilies.size !== existingFamilies.length ||
        nextIndependence !== candidate.routing.independence
      ) {
        events.push({
          eventId: ctx.nextId(),
          projectId: candidate.projectId,
          repoId: null,
          aggregateKind: "thread",
          aggregateId: candidate.id,
          eventType: "WorkerRouted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            threadId: candidate.id,
            routing: {
              ...candidate.routing,
              reviewAuthorFamilies: Array.from(targetFamilies),
              independence: nextIndependence,
            },
          },
        });
      }
    }
  }
}

export function findLatestRoutingOutcome(
  state: OrchestratorState,
  projectId: string,
  threadId: string,
  verificationOnly = false,
): RoutingOutcome | null {
  let latest: RoutingOutcome | null = null;
  for (const outcome of Object.values(state.routingOutcomes)) {
    if (
      (verificationOnly && outcome.source === "review") ||
      outcome.projectId !== projectId ||
      outcome.threadId !== threadId
    ) {
      continue;
    }
    if (!latest || outcome.recordedAt >= latest.recordedAt) {
      latest = outcome;
    }
  }
  return latest;
}

/** 記録済みの実績を同じ ID で上書きする。 */
export function emitRoutingOutcomeUpdate(
  ctx: DecisionContext,
  outcome: RoutingOutcome,
  createdAt: number,
  events: DomainEvent[],
): void {
  events.push({
    eventId: ctx.nextId(),
    projectId: outcome.projectId,
    repoId: outcome.repoId,
    aggregateKind: "verification",
    aggregateId: outcome.id,
    eventType: "RoutingOutcomeRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt,
    payload: { outcome },
  });
}

export function emitAdoptedRoutingOutcomes(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  threadIds: readonly string[],
  events: DomainEvent[],
): void {
  const seenThreadIds = new Set<string>();
  for (const threadId of threadIds) {
    if (!threadId || seenThreadIds.has(threadId)) {
      continue;
    }
    seenThreadIds.add(threadId);
    const latest =
      findLatestRoutingOutcome(state, projectId, threadId, true) ??
      findLatestRoutingOutcome(state, projectId, threadId);
    if (!latest || latest.adopted) {
      continue;
    }
    emitRoutingOutcomeUpdate(ctx, { ...latest, adopted: true }, ctx.now, events);
  }
}
