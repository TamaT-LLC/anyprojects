import {
  type Command,
  type DomainEvent,
  isRoutingUpdateNoop,
  type OutboxEffect,
  parseRoutingUpdatePatch,
  ROUTING_UPDATE_PROPOSAL_DECISION_REASON,
  resolveSlotPin,
  type SubscriptionConfig,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildEscalateQuestionDecision,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
} from "../evidence.js";
import {
  buildRoutingRecommendationDecision,
  buildRoutingUpdateProposalDecision,
  isRecommendationGenerationCurrent,
  isRecommendationSuppressedByDecisions,
} from "../routing-recommendations.js";
import { finalizeDecision } from "./apply-events.js";
import { findActiveTurnForThread, getSharedContext } from "./state-helpers.js";
import { SUBSCRIPTION_NAME_MAX_CHARS, subscriptionSnapshot } from "./subscriptions.js";
import type { Decide, DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

export function decideCoordinatorRequest(
  state: OrchestratorState,
  command: Extract<Command, { type: "CoordinatorRequest" }>,
  ctx: DecisionContext,
  decideCommand: Decide,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { projectId, threadId, tool, args: a, decisionId } = command;
  const caller = state.threads[threadId];
  if (
    caller?.role !== "coordinator" ||
    caller.projectId !== projectId ||
    findActiveTurnForThread(state, threadId)?.trustLevel === "untrusted"
  )
    throw new OrchestratorError("FORBIDDEN", "Trusted Coordinator required");
  function check(ok: unknown): asserts ok {
    if (!ok) throw new OrchestratorError("INVALID_STATE", `Invalid ${tool} arguments`);
  }
  function field(value: unknown, max: number) {
    check(typeof value === "string" && value.trim() && value.length <= max);
    return value.trim();
  }
  if (tool === "schedule_followup") {
    const target = a["targetThreadId"] === undefined ? threadId : field(a["targetThreadId"], 128);
    const targetThread = state.threads[target];
    check(
      targetThread?.projectId === projectId &&
        (target === threadId ||
          (targetThread.role === "worker" &&
            (a["action"] === "cancel" ||
              ["idle", "reminded", "completed", "blocked", "needs_input"].includes(
                targetThread.status,
              )))),
    );
    if (a["action"] === "cancel")
      return decideCommand(state, { type: "CancelReminder", projectId, threadId: target }, ctx);
    const delay = a["delayMinutes"];
    check(a["action"] === "schedule" && (delay === undefined) !== (a["remindAt"] === undefined));
    check(
      delay === undefined ||
        (typeof delay === "number" && Number.isInteger(delay) && delay >= 1 && delay <= 10080),
    );
    const remindAt = delay === undefined ? a["remindAt"] : ctx.now + delay * 60000;
    check(
      typeof remindAt === "number" &&
        Number.isSafeInteger(remindAt) &&
        remindAt > ctx.now &&
        remindAt <= ctx.now + 604800000,
    );
    return decideCommand(
      state,
      {
        type: "ScheduleReminder",
        scheduledBy: "coordinator",
        projectId,
        threadId: target,
        remindAt,
        ...(a["note"] !== undefined ? { note: field(a["note"], 240) } : {}),
      },
      ctx,
    );
  }
  let expectedSubscription: string | undefined;
  let change: import("@anyprojects/contracts").ProposedChange;
  let recommendedOptionId: string | null = null;
  let preview: string;
  if (tool === "propose_goal") {
    const sections = a["sections"],
      version = a["expectedVersion"];
    check(Array.isArray(sections) && sections.length > 0 && sections.length <= 12);
    check(
      version === undefined ||
        (typeof version === "number" && Number.isSafeInteger(version) && version >= 0),
    );
    const parsed = sections.map((s: unknown) => {
      check(s && typeof s === "object" && "heading" in s && "body" in s);
      return {
        sectionId: "sectionId" in s ? field(s.sectionId, 128) : ctx.nextId(),
        heading: field(s.heading, 160),
        body: field(s.body, 4000),
      };
    });
    check(new Set(parsed.map((s) => s.sectionId)).size === parsed.length);
    change = {
      type: "UpdateGoalDocument",
      projectId,
      sections: parsed,
      expectedVersion: version ?? getSharedContext(state, projectId).docs.goal?.version ?? 0,
    };
    preview = parsed.map((s) => `${s.heading}\n${s.body}`).join("\n\n");
  } else {
    const action = a["action"];
    check(
      action === "create" || action === "update" || action === "disable" || action === "delete",
    );
    const subscriptionId = action === "create" ? ctx.nextId() : field(a["subscriptionId"], 128);
    const old = state.subscriptions[subscriptionId];
    if (old) expectedSubscription = subscriptionSnapshot(old);
    check(action === "create" || old?.projectId === projectId);
    const raw = a["config"];
    check(raw === undefined || (raw !== null && typeof raw === "object" && !Array.isArray(raw)));
    const source = a["kind"] ?? (raw && "source" in raw ? raw.source : old?.source);
    check(
      source === "cron" || source === "github_pr" || source === "github_ci" || source === "slack",
    );
    check(!old || source === old.source);
    if (raw !== undefined) {
      const keys = {
        cron: ["schedule", "timezone", "trustLevel", "onlyWhenChanged", "prompt"],
        github_pr: ["repo", "events", "baseBranch", "pollIntervalSeconds"],
        github_ci: ["repo", "branch", "prNumber", "workflowNames", "pollIntervalSeconds"],
        slack: ["channelId", "keywords", "mentionOnly"],
      };
      check(
        Object.keys(raw).every((k) => k === "source" || keys[source].includes(k)) &&
          (!("source" in raw) || raw.source === source),
      );
    }
    if (action === "disable" || action === "delete")
      check(
        raw === undefined &&
          a["name"] === undefined &&
          a["promptTemplate"] === undefined &&
          a["cooldownMs"] === undefined,
      );
    if (action === "update")
      check(
        raw !== undefined ||
          a["name"] !== undefined ||
          a["promptTemplate"] !== undefined ||
          a["cooldownMs"] !== undefined,
      );
    const cooldown = a["cooldownMs"];
    check(
      cooldown === undefined ||
        (typeof cooldown === "number" &&
          Number.isSafeInteger(cooldown) &&
          cooldown >= 0 &&
          cooldown <= 86400000),
    );
    const config = {
      ...old?.config,
      ...raw,
      source,
      ...(cooldown === undefined ? {} : { cooldownMs: cooldown }),
      ...(a["promptTemplate"] === undefined
        ? {}
        : {
            [source === "cron" ? "prompt" : "promptTemplate"]: field(a["promptTemplate"], 4000),
          }),
    } as SubscriptionConfig;
    if (config.source === "cron") {
      check(
        typeof config.schedule === "string" &&
          (config.trustLevel === undefined ||
            config.trustLevel === "trusted" ||
            config.trustLevel === "untrusted"),
      );
      if (action === "create" && config.onlyWhenChanged === undefined)
        Object.assign(config, { onlyWhenChanged: true });
    }
    if (config.source === "cron")
      check(config.timezone == null || typeof config.timezone === "string");
    if (config.source === "github_pr")
      check(
        Array.isArray(config.events) &&
          config.events.every((e) => ["opened", "review_comment", "issue_comment"].includes(e)) &&
          (config.baseBranch == null || typeof config.baseBranch === "string"),
      );
    if (config.source === "github_ci")
      check(
        (config.branch == null || typeof config.branch === "string") &&
          (config.prNumber == null ||
            (Number.isSafeInteger(config.prNumber) && config.prNumber > 0)) &&
          (config.workflowNames === undefined ||
            (Array.isArray(config.workflowNames) &&
              config.workflowNames.every((n) => typeof n === "string"))),
      );
    if (config.source === "slack")
      check(
        typeof config.mentionOnly === "boolean" &&
          (config.keywords === undefined ||
            (Array.isArray(config.keywords) &&
              config.keywords.every((k) => typeof k === "string"))),
      );
    if (config.source === "github_ci" || config.source === "github_pr")
      check(typeof config.repo === "string");
    if (action === "delete") change = { type: "DeleteSubscription", projectId, subscriptionId };
    else if (action === "disable")
      change = { type: "UpdateSubscription", projectId, subscriptionId, enabled: false };
    else {
      const name = field(a["name"] ?? old?.name, SUBSCRIPTION_NAME_MAX_CHARS);
      change =
        action === "create"
          ? {
              type: "CreateSubscription",
              projectId,
              subscriptionId,
              name,
              config,
              enabled: true,
            }
          : { type: "UpdateSubscription", projectId, subscriptionId, name, config };
    }
    if (action === "disable" || action === "delete") recommendedOptionId = "approve";
    preview = JSON.stringify({ action, subscription: old?.name, ...change });
  }
  decideCommand(state, change, ctx);
  const summary = a["summary"] === undefined ? "" : `${field(a["summary"], 240)}\n`;
  const decision = buildEscalateQuestionDecision({
    state,
    ctx,
    projectId,
    decisionId,
    sourceRefId: decisionId,
    question:
      tool === "propose_goal" ? "Replace the project goal?" : "Apply this subscription change?",
    reason: tool === "propose_goal" ? "goal_proposal" : "subscription_proposal",
    trustLevel: "trusted",
    options: [
      { id: "approve", label: "Approve", riskLevel: "low" },
      { id: "dismiss", label: "Dismiss", riskLevel: "low", action: "dismiss" },
    ],
    recommendedOptionId,
    blockedThreadIds: [],
    blockedNodeIds: [],
  });
  emitUpsertDecisionEvent(
    ctx,
    {
      ...decision,
      evidence: {
        summary: summary + preview,
        proposedChange: change,
        ...(expectedSubscription ? { expectedSubscription } : {}),
      },
    },
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideProposeRoutingUpdateFromMcp(
  state: OrchestratorState,
  command: Extract<Command, { type: "ProposeRoutingUpdateFromMcp" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const caller = state.threads[command.coordinatorThreadId];
  if (
    command.callerRole !== "coordinator" ||
    caller?.role !== "coordinator" ||
    caller.projectId !== project.id
  ) {
    throw new OrchestratorError(
      "FORBIDDEN",
      "Only the project coordinator can propose routing updates",
    );
  }
  if (
    command.trustLevel !== "trusted" ||
    findActiveTurnForThread(state, caller.id)?.trustLevel === "untrusted"
  ) {
    throw new OrchestratorError(
      "FORBIDDEN",
      "Routing updates cannot be proposed on untrusted turns",
    );
  }
  const parsed = parseRoutingUpdatePatch(command.patch);
  if (!parsed.ok) {
    throw new OrchestratorError("INVALID_STATE", `Invalid routing update: ${parsed.error}`);
  }
  const patch = parsed.value;
  if (isRoutingUpdateNoop(patch, project)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "Every proposed route already matches the current configuration",
    );
  }
  if (state.decisions[command.decisionId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Decision ${command.decisionId} already exists`);
  }
  // 同じスロットの古い提案を残すと、後から承認した側が新しい設定を戻してしまう。
  const slots = new Set(patch.updates.map(({ slot }) => slot));
  for (const pending of Object.values(state.decisions)) {
    if (
      pending.projectId === project.id &&
      pending.status === "pending" &&
      pending.reason === ROUTING_UPDATE_PROPOSAL_DECISION_REASON &&
      pending.evidence?.routingPatch?.updates.some(({ slot }) => slots.has(slot))
    ) {
      emitInvalidateDecision(ctx, pending, "superseded", "superseded_by_new_proposal", events);
    }
  }
  emitUpsertDecisionEvent(
    ctx,
    buildRoutingUpdateProposalDecision(state, ctx.now, {
      decisionId: command.decisionId,
      projectId: project.id,
      coordinatorThreadId: caller.id,
      patch,
    }),
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordRoutingRecommendationDecision(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordRoutingRecommendationDecision" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const rec = command.recommendation;
  if (rec.projectId !== command.projectId) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Recommendation projectId ${rec.projectId} does not match ${command.projectId}`,
    );
  }
  // 推薦の計算後にユーザーが固定した場合も、承認カードを出さない。
  if (resolveSlotPin(rec.slot, project)?.source === "user") {
    return finalizeDecision(state, events, outboxEffects);
  }
  // 推薦の計算後に世代が変わった場合も同じ。次の計算で新しい世代の推薦を出す。
  if (
    !isRecommendationGenerationCurrent(Object.values(state.routingOutcomes), command.projectId, rec)
  ) {
    return finalizeDecision(state, events, outboxEffects);
  }
  if (
    isRecommendationSuppressedByDecisions({
      existingDecisions: Object.values(state.decisions),
      projectId: command.projectId,
      slot: rec.slot,
      recommendedProfileId: rec.recommendedProfileId,
      recommendationId: rec.id,
      dismissCooldownMs: command.dismissCooldownMs,
      now: ctx.now,
    })
  ) {
    return finalizeDecision(state, events, outboxEffects);
  }
  const decision = buildRoutingRecommendationDecision(
    state,
    {
      now: ctx.now,
      commandId: ctx.commandId,
      nextId: command.decisionId ? () => command.decisionId as string : ctx.nextId,
    },
    rec,
  );
  emitUpsertDecisionEvent(ctx, decision, events);
  return finalizeDecision(state, events, outboxEffects);
}
