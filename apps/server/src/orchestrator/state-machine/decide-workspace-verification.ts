import type {
  Command,
  DomainEvent,
  OutboxEffect,
  WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildWorkspaceVerificationApprovalDecision,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { finalizeDecision } from "./apply-events.js";
import { emitMediaArtifactsRecorded } from "./media-events.js";
import { findActiveTurnForThread } from "./state-helpers.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

export function decideRecordWorkspaceVerificationResult(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordWorkspaceVerificationResult" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const thread = state.threads[command.run.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.run.threadId} not found in project ${command.projectId}`,
    );
  }
  const recordedRun: WorkspaceVerificationRun =
    command.harvestWarnings !== undefined
      ? { ...command.run, harvestWarnings: [...command.harvestWarnings] }
      : command.run;
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "verification",
    aggregateId: recordedRun.id,
    eventType: "WorkspaceVerificationRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { run: recordedRun },
  });
  if (command.mediaArtifacts && command.mediaArtifacts.length > 0) {
    emitMediaArtifactsRecorded(
      ctx,
      command.projectId,
      null,
      thread.id,
      command.mediaArtifacts,
      recordedRun.endedAt ?? ctx.now,
      events,
    );
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRunWorkspaceVerification(
  state: OrchestratorState,
  command: Extract<Command, { type: "RunWorkspaceVerification" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  if (thread.status === "archived") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot run workspace verification on archived thread ${thread.id}`,
    );
  }
  if (findActiveTurnForThread(state, thread.id)) {
    throw new OrchestratorError(
      "THREAD_BUSY",
      `Cannot run workspace verification while thread ${thread.id} has an active turn`,
    );
  }
  if (command.commands.length === 0) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "RunWorkspaceVerification requires at least one verification command",
    );
  }
  const runId = command.runId ?? ctx.nextId();
  if (state.workspaceVerificationRuns[runId]) {
    throw new OrchestratorError(
      "ALREADY_EXISTS",
      `WorkspaceVerificationRun ${runId} already exists`,
    );
  }
  for (const existingRun of Object.values(state.workspaceVerificationRuns)) {
    if (
      existingRun.threadId === thread.id &&
      (existingRun.status === "queued" ||
        existingRun.status === "awaiting_approval" ||
        existingRun.status === "running")
    ) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        `Thread ${thread.id} already has an in-flight workspace verification run`,
      );
    }
  }

  const run: WorkspaceVerificationRun = {
    id: runId,
    projectId: command.projectId,
    threadId: thread.id,
    turnId: null,
    manifestSha256: "",
    fileCount: 0,
    totalBytes: 0,
    commands: command.commands,
    executedCommandIds: [],
    status: "queued",
    exitCode: null,
    failedCommandId: null,
    logBlobSha256: null,
    logDigest: null,
    sandboxMode: null,
    startedAt: ctx.now,
    endedAt: null,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "verification",
    aggregateId: runId,
    eventType: "WorkspaceVerificationRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { run },
  });
  outboxEffects.push({
    id: ctx.nextId(),
    projectId: command.projectId,
    effectType: "RUN_WORKSPACE_VERIFICATION",
    idempotencyClass: "at-most-once",
    payload: {
      runId,
      threadId: thread.id,
      turnId: null,
      commands: command.commands,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRequestWorkspaceVerificationApproval(
  state: OrchestratorState,
  command: Extract<Command, { type: "RequestWorkspaceVerificationApproval" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  const existing = state.workspaceVerificationRuns[command.runId];
  if (existing && existing.status !== "queued" && existing.status !== "running") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `WorkspaceVerificationRun ${existing.id} cannot request approval from status "${existing.status}"`,
    );
  }
  const awaitingRun: WorkspaceVerificationRun = {
    id: command.runId,
    projectId: command.projectId,
    threadId: command.threadId,
    turnId: command.turnId ?? existing?.turnId ?? null,
    manifestSha256: command.manifestSha256,
    fileCount: command.fileCount,
    totalBytes: command.totalBytes,
    commands: command.commands,
    executedCommandIds: existing?.executedCommandIds ?? [],
    status: "awaiting_approval",
    exitCode: null,
    failedCommandId: null,
    logBlobSha256: null,
    logDigest: null,
    sandboxMode: command.sandboxMode,
    startedAt: command.startedAt ?? existing?.startedAt ?? ctx.now,
    endedAt: null,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "verification",
    aggregateId: awaitingRun.id,
    eventType: "WorkspaceVerificationRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { run: awaitingRun },
  });
  const prevApproval = findPendingDecisionBySourceRef(state, "permission", awaitingRun.id);
  if (prevApproval) {
    emitInvalidateDecision(ctx, prevApproval, "superseded", "superseded_by_new_approval", events);
  }
  const decisionId = command.decisionId ?? ctx.nextId();
  const trustLevel = resolveThreadTrustLevel(state, command.threadId, awaitingRun.turnId);
  emitUpsertDecisionEvent(
    ctx,
    buildWorkspaceVerificationApprovalDecision({
      state,
      ctx,
      decisionId,
      run: awaitingRun,
      threadTitle: thread.title,
      commands: command.commands,
      sandboxMode: command.sandboxMode,
      reason: command.reason,
      trustLevel,
    }),
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}
