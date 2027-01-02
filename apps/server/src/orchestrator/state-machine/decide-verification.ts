import {
  type Command,
  computeVerificationSpecHash,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type DomainEvent,
  MAX_VERIFICATION_COMMAND_TIMEOUT_MS,
  type OutboxEffect,
  type RepositoryVerificationSpec,
  type TrustLevel,
  type VerificationRequestedScope,
  type VerificationRun,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildBlockingScope,
  buildIntegrationTrainRepairDecision,
  buildQueuedVerificationRun,
  buildRepairExhaustedDecision,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  getRepoVerificationSpec,
  hasInflightVerificationForThread,
  isAutoIntegrationTrain,
  isIntegrationTrainRun,
  isLocalBaseRef,
  isVerificationRunInflight,
  resolveThreadTrustLevel,
} from "../evidence.js";
import {
  isThreadAdopted,
  maybeEmitArenaReadyEvent,
  maybeReopenReadyArenaForThread,
} from "./adoption.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import { landingCandidates } from "./intake-reservations.js";
import { launchReadyPlanNodes } from "./plan-execution.js";
import { auditChangeRequest, resumePlanNode, retainAuditSteer } from "./plan-recovery.js";
import { generatedAudit, reviewNodeUpdate } from "./review-baton.js";
import { findActiveTurnForThread, selectGitRepository } from "./state-helpers.js";
import { autoTrainNode, settleAutoTrain } from "./swarm-train.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";
import {
  cancelIntegrationTrain,
  emitVerificationInterrupted,
  hasNewerVerificationRunForThread,
  invalidateAutoIntegrationForMember,
  invalidatePendingVerificationApprovals,
  queueBaseReverification,
  requeueOrSettleSpecChangedVerification,
  resolvePlanVerificationPayloadExtras,
} from "./verification.js";

export function decideUpdateRepositoryVerificationSpec(
  state: OrchestratorState,
  command: Extract<Command, { type: "UpdateRepositoryVerificationSpec" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const repo = selectGitRepository(state, command.projectId, command.repoId);
  if (!repo) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Repository not found in project ${command.projectId}`,
    );
  }
  for (const cmd of command.commands) {
    if (!cmd.id.trim() || !cmd.label.trim() || !cmd.executable.trim()) {
      throw new OrchestratorError(
        "INVALID_STATE",
        "Verification command id, label, and executable must be non-empty",
      );
    }
    if (
      cmd.timeoutMs !== undefined &&
      (!Number.isFinite(cmd.timeoutMs) ||
        cmd.timeoutMs <= 0 ||
        cmd.timeoutMs > MAX_VERIFICATION_COMMAND_TIMEOUT_MS)
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Verification command ${cmd.id} timeoutMs out of range: ${cmd.timeoutMs}`,
      );
    }
  }
  const surfaceGlobs =
    command.surfaceGlobs !== undefined
      ? [...command.surfaceGlobs]
      : [...DEFAULT_VERIFICATION_SURFACE_GLOBS];
  const testGlobs =
    command.testGlobs !== undefined ? [...command.testGlobs] : [...DEFAULT_TEST_FILE_GLOBS];
  const artifactGlobs =
    command.artifactGlobs !== undefined ? [...command.artifactGlobs] : undefined;
  const specHash = computeVerificationSpecHash({
    commands: command.commands,
    surfaceGlobs,
    testGlobs,
    ...(artifactGlobs !== undefined ? { artifactGlobs } : {}),
  });
  const spec: RepositoryVerificationSpec = {
    repoId: repo.id,
    projectId: command.projectId,
    commands: command.commands,
    surfaceGlobs,
    testGlobs,
    ...(artifactGlobs !== undefined ? { artifactGlobs } : {}),
    specHash,
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: repo.id,
    aggregateKind: "verification",
    aggregateId: repo.id,
    eventType: "RepositoryVerificationSpecUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { spec },
  });
  const interruptedRunIds = new Set<string>();
  const interruptedRuns: VerificationRun[] = [];
  for (const decId in state.decisions) {
    const dec = state.decisions[decId];
    if (dec?.status !== "pending" || !dec.threadId) {
      continue;
    }
    const decThread = state.threads[dec.threadId];
    const run = state.verificationRuns[dec.sourceRefId];
    if (!decThread || decThread.repoId !== repo.id || !run || run.specHash === specHash) {
      continue;
    }
    if (dec.kind === "adopt") {
      emitInvalidateDecision(ctx, dec, "superseded", "verification_spec_changed", events);
    } else if (dec.kind === "permission" && run.status === "awaiting_approval") {
      emitInvalidateDecision(ctx, dec, "superseded", "verification_spec_changed", events);
      if (!interruptedRunIds.has(run.id)) {
        interruptedRunIds.add(run.id);
        interruptedRuns.push(run);
        emitVerificationInterrupted(ctx, run, "verification_spec_changed", events);
      }
    }
  }
  for (const runId in state.verificationRuns) {
    const run = state.verificationRuns[runId];
    if (
      run &&
      run.repoId === repo.id &&
      run.status === "awaiting_approval" &&
      run.specHash !== specHash &&
      !interruptedRunIds.has(run.id)
    ) {
      interruptedRunIds.add(run.id);
      interruptedRuns.push(run);
      emitVerificationInterrupted(ctx, run, "verification_spec_changed", events);
    }
  }
  if (interruptedRuns.length > 0) {
    // Order newest runs first so the latest run wins if multiple awaiting_approval runs existed.
    interruptedRuns.sort((a, b) => b.startedAt - a.startedAt);
    let postState = applyEventsToState(state, events);
    const nextRepoSpec = getRepoVerificationSpec(postState, repo.id);
    const blockedPlans = new Set<string>();
    const handledThreads = new Set<string>();
    for (const origRun of interruptedRuns) {
      if (handledThreads.has(origRun.threadId)) {
        continue;
      }
      handledThreads.add(origRun.threadId);
      const targetThread = postState.threads[origRun.threadId];
      const updatedRun = postState.verificationRuns[origRun.id] ?? {
        ...origRun,
        status: "interrupted" as const,
        errorKind: "verification_spec_changed",
        endedAt: ctx.now,
      };
      if (!targetThread) {
        continue;
      }
      const followUpEvents: DomainEvent[] = [];
      const isCurrent =
        updatedRun.checkpointRef === targetThread.latestCheckpointRef &&
        !findActiveTurnForThread(postState, targetThread.id) &&
        !hasNewerVerificationRunForThread(postState, updatedRun);
      if (isCurrent) {
        requeueOrSettleSpecChangedVerification(
          postState,
          ctx,
          command.projectId,
          targetThread,
          updatedRun,
          nextRepoSpec,
          followUpEvents,
          outboxEffects,
          blockedPlans,
        );
      } else {
        maybeEmitArenaReadyEvent(
          postState,
          ctx,
          command.projectId,
          targetThread.id,
          targetThread.status,
          followUpEvents,
        );
      }
      if (followUpEvents.length > 0) {
        events.push(...followUpEvents);
        postState = applyEventsToState(postState, followUpEvents);
      }
    }
    return { events, outboxEffects, nextState: postState };
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRunVerification(
  state: OrchestratorState,
  command: Extract<Command, { type: "RunVerification" }>,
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
  if (thread.status === "archived") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot run verification on archived thread ${thread.id}`,
    );
  }
  const activeTurn = findActiveTurnForThread(state, thread.id);
  if (activeTurn) {
    throw new OrchestratorError(
      "THREAD_BUSY",
      `Cannot run verification while turn ${activeTurn.id} is active on thread ${thread.id}`,
    );
  }
  const effectiveRepoId = command.repoId !== undefined ? command.repoId : thread.repoId;
  if (!effectiveRepoId) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Thread ${thread.id} has no Git repository (unverifiable)`,
    );
  }
  const repo = selectGitRepository(state, command.projectId, effectiveRepoId);
  const repoSpec = repo ? getRepoVerificationSpec(state, repo.id) : undefined;
  if (!repo || !repoSpec) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Repository ${effectiveRepoId} has no configured verification commands`,
    );
  }

  const runId = command.runId ?? ctx.nextId();
  if (state.verificationRuns[runId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `VerificationRun ${runId} already exists`);
  }

  const ext = command as {
    readonly checkpointRef?: string;
    readonly headTreeHash?: string;
  };
  const checkpointRef =
    ext.checkpointRef ??
    thread.latestCheckpointRef ??
    `refs/anyprojects/checkpoints/${thread.id}/manual-${runId}`;
  if (ext.checkpointRef && ext.headTreeHash && ext.checkpointRef !== thread.latestCheckpointRef) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: repo.id,
      aggregateKind: "thread",
      aggregateId: thread.id,
      eventType: "ManualCheckpointCaptured",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        threadId: thread.id,
        repoId: repo.id,
        checkpointRef: ext.checkpointRef,
        headTreeHash: ext.headTreeHash,
        capturedAt: ctx.now,
      },
    });
  }

  const planNode = findPlanNode(state, thread.planId, thread.planNodeId);
  const generated = generatedAudit(state, planNode);
  if (
    generated &&
    (planNode?.status === "ready" ||
      generated.status === "blocked" ||
      generated.status === "running")
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "Cannot replace a queued repair, running audit or stopped audit through verification.",
    );
  }
  if (
    planNode?.stage === "audit" &&
    (planNode.assignedThreadId !== thread.id || auditChangeRequest(state, planNode))
  ) {
    throw new OrchestratorError("INVALID_STATE", "Cannot reverify a superseded or rejected audit.");
  }
  const requestedScope: VerificationRequestedScope =
    planNode?.stage === "contract" ? "contract_partial" : "full_adoptable";
  const baseTarget = command.baseTarget ?? "local";
  const baseRef = baseTarget === "local" ? `refs/heads/${repo.defaultBaseBranch}` : null;
  const planVerificationExtras = resolvePlanVerificationPayloadExtras(state, thread, planNode);
  if (planVerificationExtras.proofMode === "red_green" && command.proofMode === "standard") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot downgrade plan node ${planNode?.nodeId ?? thread.id} from required proofMode "red_green" to "standard".`,
    );
  }
  if (
    planVerificationExtras.proofMode === "red_green" &&
    planVerificationExtras.reproCommandIds &&
    planVerificationExtras.reproCommandIds.length > 0 &&
    command.reproCommandIds !== undefined
  ) {
    const planIds = new Set(planVerificationExtras.reproCommandIds);
    const providedIds = new Set(command.reproCommandIds);
    const missingRequired = planVerificationExtras.reproCommandIds.filter(
      (id) => !providedIds.has(id),
    );
    const extraIds = command.reproCommandIds.filter((id) => !planIds.has(id));
    if (missingRequired.length > 0 || extraIds.length > 0) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Manual verification must match required plan reproCommandIds [${planVerificationExtras.reproCommandIds.join(", ")}] (missing=[${missingRequired.join(", ")}], extra=[${extraIds.join(", ")}]).`,
      );
    }
  }
  const effectiveProofMode =
    planVerificationExtras.proofMode === "red_green"
      ? "red_green"
      : (command.proofMode ?? planVerificationExtras.proofMode);
  const effectiveReproCommandIds =
    command.reproCommandIds ?? planVerificationExtras.reproCommandIds;
  const run = buildQueuedVerificationRun({
    id: runId,
    projectId: command.projectId,
    repoId: repo.id,
    threadId: thread.id,
    turnId: null,
    checkpointRef,
    specHash: repoSpec.specHash,
    requestedScope,
    baseRef,
    baseTarget,
    ...(effectiveProofMode !== undefined ? { proofMode: effectiveProofMode } : {}),
    ...(effectiveReproCommandIds !== undefined
      ? { reproCommandIds: effectiveReproCommandIds }
      : {}),
    startedAt: ctx.now,
  });
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: repo.id,
    aggregateKind: "verification",
    aggregateId: runId,
    eventType: "VerificationQueued",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { run },
  });
  invalidateAutoIntegrationForMember(
    state,
    ctx,
    thread.id,
    "manual_verification_requested",
    events,
  );
  invalidatePendingVerificationApprovals(
    state,
    ctx,
    thread.id,
    "manual_verification_requested",
    events,
  );
  maybeReopenReadyArenaForThread(state, ctx, command.projectId, thread.id, events);
  outboxEffects.push({
    id: ctx.nextId(),
    projectId: command.projectId,
    effectType: "RUN_VERIFICATION",
    idempotencyClass: "at-most-once",
    payload: {
      runId,
      repoId: repo.id,
      threadId: thread.id,
      turnId: null,
      checkpointRef,
      specHash: repoSpec.specHash,
      requestedScope,
      baseTarget,
      baseRef,
      captureManualCheckpoint: !ext.checkpointRef,
      ...(planVerificationExtras.lockUpstreamTests ? { lockUpstreamTests: true } : {}),
      ...(planVerificationExtras.lockedTestPaths
        ? { lockedTestPaths: planVerificationExtras.lockedTestPaths }
        : {}),
      ...(planVerificationExtras.contractCheckpointRef !== undefined
        ? { contractCheckpointRef: planVerificationExtras.contractCheckpointRef }
        : {}),
      ...(effectiveProofMode !== undefined ? { proofMode: effectiveProofMode } : {}),
      ...(effectiveReproCommandIds !== undefined
        ? { reproCommandIds: effectiveReproCommandIds }
        : {}),
    },
  });
  if (planNode && thread.planId) {
    const planReopened = resumePlanNode(state, ctx, planNode, "verifying", events);
    if (planReopened) {
      let workingState = applyEventsToState(state, events);
      workingState = launchReadyPlanNodes(
        workingState,
        ctx,
        command.projectId,
        thread.planId,
        events,
        outboxEffects,
      );
      return { events, outboxEffects, nextState: workingState };
    }
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideObserveRepositoryBase(
  state: OrchestratorState,
  command: Extract<Command, { type: "ObserveRepositoryBase" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const repo = selectGitRepository(state, command.projectId, command.repoId);
  if (!repo) {
    throw new OrchestratorError("NOT_FOUND", `Repository ${command.repoId} not found`);
  }
  const previousBaseSha = state.repoBaseShaByRepoId[repo.id] ?? null;
  const candidates = landingCandidates(state, command);
  const landedCheckpoints = [...candidates]
    .filter(
      ([key, commits]) =>
        commits.has(command.currentBaseSha) || ctx.landedCheckpoints?.includes(key),
    )
    .map(([key]) => key);
  if (previousBaseSha === command.currentBaseSha && !landedCheckpoints.length) {
    return finalizeDecision(state, events, outboxEffects);
  }
  const observedAt = command.observedAt ?? ctx.now;
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: repo.id,
    aggregateKind: "project",
    aggregateId: repo.id,
    eventType: "RepositoryBaseAdvanced",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: observedAt,
    payload: {
      repoId: repo.id,
      baseBranch: command.baseBranch,
      baseRef: command.baseRef,
      previousBaseSha,
      ...(landedCheckpoints.length ? { landedCheckpoints } : {}),
      currentBaseSha: command.currentBaseSha,
      observedAt,
    },
  });

  // 同一 SHA の追加証拠だけを記録した場合は既存の検証を再起動しない。
  if (previousBaseSha === command.currentBaseSha)
    return finalizeDecision(state, events, outboxEffects);

  const invalidated = new Set<string>();
  for (const train of Object.values(state.integrationTrains)) {
    if (
      train.repoId !== repo.id ||
      !isAutoIntegrationTrain(state, train) ||
      train.baseSha === command.currentBaseSha ||
      !isLocalBaseRef(train.baseRef, train.baseTarget)
    )
      continue;
    if (train.status === "queued" || train.status === "running") {
      cancelIntegrationTrain(state, ctx, train, "base_advanced", events);
      continue;
    }
    const node = autoTrainNode(state, train);
    const adopt = findPendingDecisionBySourceRef(state, "adopt", train.id);
    if (node && adopt && state.executionPlans[train.planId]?.status === "completed") {
      emitInvalidateDecision(ctx, adopt, "superseded", "base_advanced", events);
      invalidated.add(adopt.id);
      events.push(reviewNodeUpdate(ctx, command.projectId, node, "running"));
    }
  }
  const threadIds = Object.keys(state.threads).sort();
  for (const tid of threadIds) {
    const thread = state.threads[tid];
    if (
      !thread ||
      thread.projectId !== command.projectId ||
      thread.repoId !== repo.id ||
      thread.status === "archived" ||
      !thread.latestCheckpointRef
    ) {
      continue;
    }

    const pendingAdopt = findPendingDecisionsByThreadAndKind(state, tid, "adopt");
    const planNode = findPlanNode(state, thread.planId, thread.planNodeId);
    // 差し戻しの予約・中断を Base 追従で上書きしない。
    const audit = generatedAudit(state, planNode);
    if (
      planNode?.stage === "contract" ||
      (audit && (planNode?.status !== "verified" || audit.status !== "verified"))
    ) {
      continue;
    }
    if (findActiveTurnForThread(state, tid) || hasInflightVerificationForThread(state, tid)) {
      continue;
    }

    let latestMatchingRun: VerificationRun | undefined;
    for (const runId in state.verificationRuns) {
      const run = state.verificationRuns[runId];
      if (
        !run ||
        run.threadId !== tid ||
        isIntegrationTrainRun(run) ||
        run.checkpointRef !== thread.latestCheckpointRef
      ) {
        continue;
      }
      if (!latestMatchingRun || run.startedAt >= latestMatchingRun.startedAt) {
        latestMatchingRun = run;
      }
    }

    if (
      latestMatchingRun?.status !== "passed" ||
      !latestMatchingRun.adoptable ||
      latestMatchingRun.baseSha === command.currentBaseSha
    ) {
      continue;
    }
    // §2.4: Only re-verify waiting, unadopted candidate threads.
    if (isThreadAdopted(state, command.projectId, thread, latestMatchingRun)) {
      continue;
    }

    for (const dec of pendingAdopt) {
      if (invalidated.has(dec.id)) continue;
      if (retainAuditSteer(state, ctx, dec, events)) continue;
      emitInvalidateDecision(ctx, dec, "superseded", "base_advanced", events);
    }

    queueBaseReverification(
      state,
      ctx,
      thread,
      latestMatchingRun,
      events,
      outboxEffects,
      command.baseRef,
    );
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordVerificationStarted(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordVerificationStarted" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const existing = state.verificationRuns[command.runId];
  if (!existing || existing.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `VerificationRun ${command.runId} not found in project ${command.projectId}`,
    );
  }
  if (!isVerificationRunInflight(existing.status)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `VerificationRun ${existing.id} cannot start from status "${existing.status}"`,
    );
  }
  const startedAt = command.startedAt ?? ctx.now;
  if (!isIntegrationTrainRun(existing))
    invalidateAutoIntegrationForMember(
      state,
      ctx,
      existing.threadId,
      "verification_started",
      events,
    );
  if (command.manualCheckpointCaptured && command.checkpointRef) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: command.repoId,
      aggregateKind: "thread",
      aggregateId: command.threadId,
      eventType: "ManualCheckpointCaptured",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: startedAt,
      payload: {
        threadId: command.threadId,
        repoId: command.repoId,
        checkpointRef: command.checkpointRef,
        headTreeHash: command.headTreeHash,
        capturedAt: startedAt,
      },
    });
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: command.repoId,
    aggregateKind: "verification",
    aggregateId: existing.id,
    eventType: "VerificationStarted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: startedAt,
    payload: {
      runId: existing.id,
      threadId: command.threadId,
      repoId: command.repoId,
      baseRef: command.baseRef,
      baseSha: command.baseSha,
      headTreeHash: command.headTreeHash,
      ...(command.checkpointRef ? { checkpointRef: command.checkpointRef } : {}),
      startedAt,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRequestVerificationApproval(
  state: OrchestratorState,
  command: Extract<Command, { type: "RequestVerificationApproval" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const existing = state.verificationRuns[command.runId];
  if (!existing || existing.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `VerificationRun ${command.runId} not found in project ${command.projectId}`,
    );
  }
  if (existing.status !== "queued" && existing.status !== "running") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `VerificationRun ${existing.id} cannot request approval from status "${existing.status}"`,
    );
  }
  const thread = state.threads[command.threadId];
  const trustLevel = resolveThreadTrustLevel(state, command.threadId, existing.turnId);
  const isUnsandboxed = command.sandboxMode === "human_approved_unsandboxed";
  const riskLevel = isUnsandboxed
    ? "critical"
    : trustLevel === "untrusted" || command.testDelta.verificationSurfaceTouched
      ? "high"
      : "medium";
  const recommendedOptionId =
    trustLevel === "untrusted" || isUnsandboxed || command.testDelta.verificationSurfaceTouched
      ? null
      : "approve";
  const decisionId = command.decisionId ?? ctx.nextId();

  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: command.repoId,
    aggregateKind: "verification",
    aggregateId: existing.id,
    eventType: "VerificationApprovalRequested",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      runId: existing.id,
      threadId: command.threadId,
      repoId: command.repoId,
      mergedTreeHash: command.mergedTreeHash,
      verifiedCommitSha: command.verifiedCommitSha,
      testDelta: command.testDelta,
      sandboxMode: command.sandboxMode,
      reason: command.reason,
      decisionId,
    },
  });
  emitUpsertDecisionEvent(
    ctx,
    {
      id: decisionId,
      projectId: command.projectId,
      threadId: command.threadId,
      kind: "permission",
      status: "pending",
      trustLevel,
      sourceRefId: existing.id,
      riskLevel,
      reason: command.reason,
      question: isUnsandboxed
        ? `Approve UNSANDBOXED verification run for "${thread?.title ?? command.threadId}"?`
        : `Approve verification execution for "${thread?.title ?? command.threadId}" (${command.reason})?`,
      options: [
        {
          id: "approve",
          label: isUnsandboxed ? "Approve unsandboxed execution" : "Approve verification",
          consequenceSummary: command.reason,
          riskLevel,
          action: "approve",
        },
        {
          id: "deny",
          label: "Deny verification",
          consequenceSummary: "Reject verification and halt adoption",
          riskLevel: "low",
          action: "deny",
        },
      ],
      recommendedOptionId,
      evidence: {
        verificationRunId: existing.id,
        baseSha: command.baseSha,
        headTreeHash: command.headTreeHash,
        mergedTreeHash: command.mergedTreeHash,
        summary: command.reason,
      },
      blockingScope: buildBlockingScope(
        state,
        command.projectId,
        [command.threadId],
        thread?.planNodeId ? [thread.planNodeId] : [],
      ),
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: ctx.now,
      resolvedAt: null,
    },
    events,
  );
  return finalizeDecision(state, events, outboxEffects);
}

export function decideInterruptInflightVerifications(
  state: OrchestratorState,
  command: Extract<Command, { type: "InterruptInflightVerifications" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const endedAt = command.endedAt ?? ctx.now;
  const blockedPlans = new Set<string>();
  const interruptedThreadIds = new Set<string>();
  for (const runId of command.runIds) {
    const run = state.verificationRuns[runId];
    if (!run || run.projectId !== command.projectId || !isVerificationRunInflight(run.status)) {
      continue;
    }
    interruptedThreadIds.add(run.threadId);
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: run.repoId,
      aggregateKind: "verification",
      aggregateId: run.id,
      eventType: "VerificationInterrupted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: endedAt,
      payload: {
        runId: run.id,
        threadId: run.threadId,
        repoId: run.repoId,
        reason: command.reason,
        endedAt,
      },
    });
    if (command.reason !== "daemon_restarted") {
      const pendingApproval = findPendingDecisionBySourceRef(state, "permission", run.id);
      if (pendingApproval) {
        emitInvalidateDecision(ctx, pendingApproval, "expired", command.reason, events);
      }
    }
    const targetThread = state.threads[run.threadId];
    const planNode = findPlanNode(state, targetThread?.planId, targetThread?.planNodeId);
    if (
      targetThread?.planId &&
      planNode &&
      (planNode.status === "running" || planNode.status === "verifying")
    ) {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: planNode.repoId,
        aggregateKind: "plan",
        aggregateId: targetThread.planId,
        eventType: "ExecutionPlanNodeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: endedAt,
        payload: {
          planId: targetThread.planId,
          node: { ...planNode, status: "blocked" },
          ...(blockedPlans.has(targetThread.planId) ? {} : { planStatus: "blocked" as const }),
        },
      });
      blockedPlans.add(targetThread.planId);
      if (
        findPendingDecisionsByThreadAndKind(state, targetThread.id, "repair_exhausted").length === 0
      ) {
        emitUpsertDecisionEvent(
          ctx,
          buildRepairExhaustedDecision(
            state,
            ctx,
            targetThread,
            run,
            command.reason,
            resolveThreadTrustLevel(state, targetThread.id, run.turnId),
          ),
          events,
        );
      }
    }
  }
  if (interruptedThreadIds.size > 0) {
    let postState = applyEventsToState(state, events);
    for (const tid of interruptedThreadIds) {
      const t = postState.threads[tid];
      if (!t) continue;
      const arenaEvents: DomainEvent[] = [];
      maybeEmitArenaReadyEvent(postState, ctx, command.projectId, tid, t.status, arenaEvents);
      if (arenaEvents.length > 0) {
        events.push(...arenaEvents);
        postState = applyEventsToState(postState, arenaEvents);
      }
    }
  }
  for (const trainId of command.trainIds ?? []) {
    const train = state.integrationTrains[trainId];
    if (
      !train ||
      train.projectId !== command.projectId ||
      (train.status !== "queued" && train.status !== "running")
    ) {
      continue;
    }
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: train.repoId,
      aggregateKind: "verification",
      aggregateId: train.id,
      eventType: "IntegrationTrainUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: endedAt,
      payload: {
        train: {
          ...train,
          status: "interrupted",
          updatedAt: endedAt,
        },
      },
    });
    if (train.planId && (train.targetNodeId || isAutoIntegrationTrain(state, train))) {
      if (!train.targetNodeId)
        settleAutoTrain(state, ctx, { ...train, status: "interrupted" }, events, command.reason);
      const plan = state.executionPlans[train.planId];
      const planNode = findPlanNode(state, train.planId, train.targetNodeId);
      if (planNode && (planNode.status === "running" || planNode.status === "verifying")) {
        const shouldBlockPlan = plan?.status === "running" && !blockedPlans.has(train.planId);
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: planNode.repoId,
          aggregateKind: "plan",
          aggregateId: train.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: endedAt,
          payload: {
            planId: train.planId,
            node: { ...planNode, status: "blocked" },
            ...(shouldBlockPlan ? { planStatus: "blocked" as const } : {}),
          },
        });
        blockedPlans.add(train.planId);
      }
      if (!findPendingDecisionBySourceRef(state, "repair_exhausted", train.id)) {
        let trustLevel: TrustLevel = "trusted";
        for (const member of train.members) {
          if (resolveThreadTrustLevel(state, member.threadId) === "untrusted") {
            trustLevel = "untrusted";
            break;
          }
        }
        emitUpsertDecisionEvent(
          ctx,
          buildIntegrationTrainRepairDecision({
            state,
            ctx,
            train: { ...train, status: "interrupted", updatedAt: endedAt },
            reason: command.reason,
            trustLevel,
          }),
          events,
        );
      }
    }
  }
  for (const workspaceRunId of command.workspaceRunIds ?? []) {
    const run = state.workspaceVerificationRuns[workspaceRunId];
    if (
      !run ||
      run.projectId !== command.projectId ||
      (run.status !== "queued" && run.status !== "awaiting_approval" && run.status !== "running")
    ) {
      continue;
    }
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "verification",
      aggregateId: run.id,
      eventType: "WorkspaceVerificationRecorded",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: endedAt,
      payload: {
        run: {
          ...run,
          status: "interrupted",
          endedAt,
        },
      },
    });
  }
  return finalizeDecision(state, events, outboxEffects);
}
