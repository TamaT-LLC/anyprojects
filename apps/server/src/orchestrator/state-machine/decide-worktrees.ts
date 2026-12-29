import type { Command, DomainEvent, OutboxEffect } from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import { emitResolveDecisionEvent, findPendingDecisionsByThreadAndKind } from "../evidence.js";
import { finalizeDecision } from "./apply-events.js";
import { emitAdoptedRoutingOutcomes } from "./routing.js";
import { findAssignedTask } from "./state-helpers.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

export function decideRecordWorktreeCreated(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordWorktreeCreated" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.worktree.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.worktree.threadId} not found in project ${command.projectId}`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: command.worktree.repoId,
    aggregateKind: "thread",
    aggregateId: command.worktree.threadId,
    eventType: "WorktreeCreated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { worktree: command.worktree },
  });
  if (
    command.reviewTargetTreeHash &&
    thread.routing?.slot === "review" &&
    thread.routing.reviewOfThreadId
  ) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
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
          reviewTargetSha: command.worktree.baseCommit,
          reviewTargetTreeHash: command.reviewTargetTreeHash,
          reviewTargetTurnId: command.reviewTargetTurnId ?? null,
        },
      },
    });
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordWorktreeRemoved(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordWorktreeRemoved" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: command.repoId,
    aggregateKind: "thread",
    aggregateId: command.threadId,
    eventType: "WorktreeRemoved",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { threadId: command.threadId, repoId: command.repoId },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideUpdateConflicts(
  state: OrchestratorState,
  command: Extract<Command, { type: "UpdateConflicts" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: command.threadId,
    eventType: "ConflictsUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: command.threadId,
      conflicts: command.conflicts,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordPullRequestCreated(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordPullRequestCreated" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.pr.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.pr.threadId} not found in project ${command.projectId}`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: command.pr.repoId,
    aggregateKind: "thread",
    aggregateId: command.pr.threadId,
    eventType: "PullRequestCreated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { pr: command.pr },
  });
  const decResolution = command.decisionResolution;
  for (const pendingAdopt of findPendingDecisionsByThreadAndKind(
    state,
    command.pr.threadId,
    "adopt",
  )) {
    if (decResolution && pendingAdopt.id === decResolution.decisionId) {
      emitResolveDecisionEvent(
        ctx,
        pendingAdopt,
        decResolution.optionId,
        decResolution.responseNote?.trim() || null,
        decResolution.recordToDecisionsDoc === true,
        events,
      );
      continue;
    }
    const prOption = pendingAdopt.options.find(
      (opt) =>
        opt.action === "pr" ||
        opt.action === "create_pr" ||
        opt.id === "pr" ||
        opt.id === "create_pr",
    );
    emitResolveDecisionEvent(ctx, pendingAdopt, prOption?.id ?? "pr", null, false, events);
  }
  const assignedTask = findAssignedTask(state, command.projectId, command.pr.threadId);
  if (assignedTask && assignedTask.status !== "merged" && assignedTask.status !== "cancelled") {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "task",
      aggregateId: assignedTask.id,
      eventType: "TaskUpserted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        task: { ...assignedTask, status: "review", updatedAt: ctx.now },
      },
    });
  }
  emitAdoptedRoutingOutcomes(state, ctx, command.projectId, [command.pr.threadId], events);
  return finalizeDecision(state, events, outboxEffects);
}
