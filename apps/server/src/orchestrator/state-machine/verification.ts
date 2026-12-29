import type {
  CoordinatorInboxItem,
  DomainEvent,
  ExecutionPlanNode,
  ExtraAllowedCommandRule,
  InboxItemKind,
  IntegrationTrain,
  OutboxEffect,
  ProofMode,
  RepositoryVerificationSpec,
  Thread,
  VerificationRequestedScope,
  VerificationRun,
} from "@anyprojects/contracts";
import {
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
  isVerificationRunInflight,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { isAutoIntegrationPlan } from "../execution-plan.js";
import { isThreadAdopted, maybeEmitArenaReadyEvent } from "./adoption.js";
import { generatedAudit, reviewNodeUpdate } from "./review-baton.js";
import { findPrimaryCoordinatorThread } from "./state-helpers.js";
import { countPendingInboxForThread, findCoalescableInboxIds } from "./subscriptions.js";
import type { DecisionContext, OrchestratorState } from "./types.js";

export function hasNewerVerificationRunForThread(
  state: OrchestratorState,
  target: VerificationRun,
): boolean {
  const runIds = Object.keys(state.verificationRuns);
  const targetOrder = runIds.indexOf(target.id);
  return runIds.some((id, idx) => {
    const other = state.verificationRuns[id];
    if (!other || other.threadId !== target.threadId || other.id === target.id) {
      return false;
    }
    if (other.startedAt !== target.startedAt) {
      return other.startedAt > target.startedAt;
    }
    return targetOrder >= 0 && idx > targetOrder;
  });
}

export function requeueOrSettleSpecChangedVerification(
  workingState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  thread: Thread,
  run: VerificationRun,
  currentRepoSpec: RepositoryVerificationSpec | undefined,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
  blockedPlans: Set<string>,
  excludeRunId?: string,
): "requeued" | "settled" {
  const planNode = findPlanNode(workingState, thread.planId, thread.planNodeId);
  const alreadyAdopted = isThreadAdopted(workingState, projectId, thread, run);
  const effectiveSpec =
    currentRepoSpec && currentRepoSpec.commands.length > 0 ? currentRepoSpec : undefined;
  if (
    effectiveSpec &&
    thread.status !== "archived" &&
    thread.latestCheckpointRef &&
    !alreadyAdopted &&
    !hasInflightVerificationForThread(workingState, thread.id)
  ) {
    const requeueRunId = ctx.nextId();
    const requestedScope: VerificationRequestedScope =
      planNode?.stage === "contract" ? "contract_partial" : run.requestedScope;
    const planVerificationExtras = resolvePlanVerificationPayloadExtras(
      workingState,
      thread,
      planNode,
    );
    const inheritedProof = resolveInheritedProofExtras(planVerificationExtras, run);
    const requeuedRun = buildQueuedVerificationRun({
      id: requeueRunId,
      projectId,
      repoId: effectiveSpec.repoId,
      threadId: thread.id,
      turnId: run.turnId,
      checkpointRef: thread.latestCheckpointRef,
      specHash: effectiveSpec.specHash,
      requestedScope,
      baseRef: run.baseRef,
      baseTarget: run.baseTarget ?? "local",
      ...(inheritedProof.proofMode !== undefined ? { proofMode: inheritedProof.proofMode } : {}),
      ...(inheritedProof.reproCommandIds !== undefined
        ? { reproCommandIds: inheritedProof.reproCommandIds }
        : {}),
      startedAt: ctx.now,
    });
    events.push({
      eventId: ctx.nextId(),
      projectId,
      repoId: effectiveSpec.repoId,
      aggregateKind: "verification",
      aggregateId: requeueRunId,
      eventType: "VerificationQueued",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { run: requeuedRun },
    });
    outboxEffects.push({
      id: ctx.nextId(),
      projectId,
      effectType: "RUN_VERIFICATION",
      idempotencyClass: "at-most-once",
      payload: {
        runId: requeueRunId,
        repoId: effectiveSpec.repoId,
        threadId: thread.id,
        turnId: run.turnId,
        checkpointRef: thread.latestCheckpointRef,
        specHash: effectiveSpec.specHash,
        requestedScope,
        baseTarget: run.baseTarget ?? "local",
        ...(run.baseRef ? { baseRef: run.baseRef } : {}),
        captureManualCheckpoint: false,
        ...planVerificationExtras,
        ...inheritedProof,
      },
    });
    return "requeued";
  }

  if (!effectiveSpec || (run.status === "interrupted" && !alreadyAdopted)) {
    const reason = effectiveSpec ? "verification_spec_changed" : "verification_spec_removed";
    if (
      thread.planId &&
      planNode &&
      (planNode.status === "running" || planNode.status === "verifying")
    ) {
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: planNode.repoId,
        aggregateKind: "plan",
        aggregateId: thread.planId,
        eventType: "ExecutionPlanNodeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          planId: thread.planId,
          node: { ...planNode, status: "blocked" },
          ...(blockedPlans.has(thread.planId) ? {} : { planStatus: "blocked" as const }),
        },
      });
      blockedPlans.add(thread.planId);
    }
    if (
      thread.status !== "archived" &&
      !alreadyAdopted &&
      findPendingDecisionsByThreadAndKind(workingState, thread.id, "repair_exhausted").length === 0
    ) {
      emitUpsertDecisionEvent(
        ctx,
        buildRepairExhaustedDecision(
          workingState,
          ctx,
          thread,
          run,
          reason,
          resolveThreadTrustLevel(workingState, thread.id, run.turnId),
        ),
        events,
      );
    }
    maybeEnqueueDeferredWorkerFinished(workingState, ctx, projectId, thread, run, events);
  }
  maybeEmitArenaReadyEvent(
    workingState,
    ctx,
    projectId,
    thread.id,
    thread.status,
    events,
    undefined,
    excludeRunId,
  );
  return "settled";
}

export function emitVerificationInterrupted(
  ctx: DecisionContext,
  run: VerificationRun,
  reason: string,
  events: DomainEvent[],
  endedAt = ctx.now,
): void {
  events.push({
    eventId: ctx.nextId(),
    projectId: run.projectId,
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
      reason,
      endedAt,
    },
  });
}

export function invalidatePendingVerificationApprovals(
  state: OrchestratorState,
  ctx: DecisionContext,
  threadId: string,
  reason: string,
  events: DomainEvent[],
): void {
  const interruptedRunIds = new Set<string>();
  for (const dec of findPendingDecisionsByThreadAndKind(state, threadId, "permission")) {
    const linkedRun = state.verificationRuns[dec.sourceRefId];
    if (
      linkedRun &&
      !isIntegrationTrainRun(linkedRun) &&
      linkedRun.status === "awaiting_approval"
    ) {
      emitInvalidateDecision(ctx, dec, "superseded", reason, events);
      if (!interruptedRunIds.has(linkedRun.id)) {
        interruptedRunIds.add(linkedRun.id);
        emitVerificationInterrupted(ctx, linkedRun, reason, events);
      }
    }
  }
  for (const runId in state.verificationRuns) {
    const run = state.verificationRuns[runId];
    if (
      run &&
      run.threadId === threadId &&
      !isIntegrationTrainRun(run) &&
      run.status === "awaiting_approval"
    ) {
      if (!interruptedRunIds.has(run.id)) {
        interruptedRunIds.add(run.id);
        emitVerificationInterrupted(ctx, run, reason, events);
      }
    }
  }
}

export function cancelIntegrationTrain(
  state: OrchestratorState,
  ctx: DecisionContext,
  train: IntegrationTrain,
  reason: string,
  events: DomainEvent[],
) {
  const permDec = findPendingDecisionBySourceRef(state, "permission", train.id);
  if (permDec) {
    emitInvalidateDecision(ctx, permDec, "superseded", reason, events);
  }
  if (train.verificationRunId) {
    const linkedRun = state.verificationRuns[train.verificationRunId];
    if (linkedRun && isVerificationRunInflight(linkedRun.status)) {
      emitVerificationInterrupted(ctx, linkedRun, reason, events);
    }
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: train.projectId,
    repoId: train.repoId,
    aggregateKind: "verification",
    aggregateId: train.id,
    eventType: "IntegrationTrainUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      train: {
        ...train,
        status: "cancelled",
        adoptable: false,
        updatedAt: ctx.now,
      },
    },
  });
}

// 採用判断の threadId は先頭の Worker だけを指す。全メンバーから失効できるようにする。
export function invalidateAutoIntegrationForMember(
  state: OrchestratorState,
  ctx: DecisionContext,
  threadId: string,
  reason: string,
  events: DomainEvent[],
) {
  const thread = state.threads[threadId];
  const node = findPlanNode(state, thread?.planId, thread?.planNodeId);
  if (
    node?.stage !== "implement" ||
    node.assignedThreadId !== threadId ||
    !isAutoIntegrationPlan(state.executionPlanNodes[node.planId] ?? [])
  )
    return;
  const plan = state.executionPlans[node.planId];
  if (!plan || plan.status === "cancelled") return;
  let reopen = false;
  for (const train of Object.values(state.integrationTrains)) {
    if (
      train.planId !== plan.id ||
      train.targetNodeId != null ||
      !train.members.some((m) => m.threadId === threadId)
    )
      continue;
    if (train.status === "queued" || train.status === "running") {
      cancelIntegrationTrain(state, ctx, train, reason, events);
    } else if (train.status === "passed") {
      const pending = findPendingDecisionBySourceRef(state, "adopt", train.id);
      if (!pending) continue;
      emitInvalidateDecision(ctx, pending, "superseded", reason, events);
    } else continue;
    reopen = plan.status === "completed";
  }
  // 新ターン中に兄弟が承認されても旧チェックポイントを統合しない。
  const updating =
    (reason === "new_turn_started" || reason === "worker_steered") &&
    node.status === "verified" &&
    (plan.status === "running" || reopen);
  if (reopen || updating)
    events.push(
      reviewNodeUpdate(
        ctx,
        plan.projectId,
        updating ? { ...node, status: "running" } : node,
        reopen ? "running" : undefined,
      ),
    );
}

export function invalidateAffectedIntegrationTrainsForThread(
  state: OrchestratorState,
  ctx: DecisionContext,
  threadId: string,
  reason: string,
  events: DomainEvent[],
): void {
  invalidateAutoIntegrationForMember(state, ctx, threadId, reason, events);
  for (const train of Object.values(state.integrationTrains)) {
    if (
      isAutoIntegrationTrain(state, train) ||
      (train.status !== "queued" && train.status !== "running")
    ) {
      continue;
    }
    if (!train.members.some((m) => m.threadId === threadId)) {
      continue;
    }
    cancelIntegrationTrain(state, ctx, train, reason, events);
    if (train.planId && train.targetNodeId) {
      const targetNode = findPlanNode(state, train.planId, train.targetNodeId);
      if (targetNode && targetNode.status === "verifying" && targetNode.assignedThreadId === null) {
        events.push({
          eventId: ctx.nextId(),
          projectId: train.projectId,
          repoId: targetNode.repoId,
          aggregateKind: "plan",
          aggregateId: train.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: train.planId,
            node: { ...targetNode, status: "pending" },
          },
        });
      }
    }
  }
}

// Base 観測、監査承認、検証完了のどこで進行に気付いても同じ検証条件と証拠を引き継ぐ。
export function queueBaseReverification(
  state: OrchestratorState,
  ctx: DecisionContext,
  thread: Thread,
  run: VerificationRun,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
  baseRef = run.baseRef,
): boolean {
  const { projectId, repoId, checkpointRef } = run;
  const spec = getRepoVerificationSpec(state, repoId);
  if (
    !spec ||
    resolveThreadTrustLevel(state, thread.id, run.turnId) !== "trusted" ||
    run.testDelta.verificationSurfaceTouched ||
    run.sandboxMode !== "os_sandbox" ||
    hasInflightVerificationForThread(state, thread.id, run.id)
  )
    return false;
  const planNode = findPlanNode(state, thread.planId, thread.planNodeId);
  const extras = resolvePlanVerificationPayloadExtras(state, thread, planNode);
  const proof = resolveInheritedProofExtras(extras, run);
  const runId = ctx.nextId();
  const input = {
    repoId,
    threadId: thread.id,
    turnId: null,
    checkpointRef,
    specHash: spec.specHash,
    requestedScope: "full_adoptable" as const,
    baseRef,
    baseTarget: "local" as const,
  };
  const queued = buildQueuedVerificationRun({
    id: runId,
    projectId,
    ...input,
    ...proof,
    startedAt: ctx.now,
  });
  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId,
    aggregateKind: "verification",
    aggregateId: runId,
    eventType: "VerificationQueued",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { run: queued },
  });
  outboxEffects.push({
    id: ctx.nextId(),
    projectId,
    effectType: "RUN_VERIFICATION",
    idempotencyClass: "at-most-once",
    payload: { runId, ...input, captureManualCheckpoint: false, ...extras, ...proof },
  });
  return true;
}

export function maybeEnqueueDeferredWorkerFinished(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  thread: Thread,
  run: VerificationRun,
  events: DomainEvent[],
  approved = false,
): void {
  if (
    run.status === "passed" &&
    thread.planId &&
    isAutoIntegrationPlan(state.executionPlanNodes[thread.planId] ?? [])
  )
    return;
  if (
    !approved &&
    run.status === "passed" &&
    generatedAudit(state, findPlanNode(state, thread.planId, thread.planNodeId)) != null
  )
    return;
  if (thread.role !== "worker" || thread.readOnly) {
    return;
  }
  const coord = findPrimaryCoordinatorThread(state, projectId);
  if (!coord) {
    return;
  }
  const isBtw = thread.origin === "btw";
  const inboxKind: InboxItemKind =
    run.status === "passed" ? (isBtw ? "btw_finished" : "worker_finished") : "worker_failed";
  // Avoid duplicating an already-delivered/pending verification inbox item for this run,
  // and avoid re-waking the Coordinator when auto-reverification passes again on the same
  // (checkpointRef, specHash) with no intervening failure notification.
  const refRev = thread.revision;
  const runTag = `[run:${run.id}]`;
  const cpTag = `[cp:${run.checkpointRef}]`;
  const specTag = `[spec:${run.specHash}]`;
  let latestVerificationItem: CoordinatorInboxItem | null = null;
  for (const id in state.inboxItems) {
    const item = state.inboxItems[id];
    if (!item || item.threadId !== coord.id || item.refId !== thread.id) {
      continue;
    }
    if (item.kind === inboxKind && item.summary?.includes(runTag)) {
      return;
    }
    if (
      item.kind === "worker_finished" ||
      item.kind === "btw_finished" ||
      item.kind === "worker_failed"
    ) {
      if (!latestVerificationItem || item.createdSeq >= latestVerificationItem.createdSeq) {
        latestVerificationItem = item;
      }
    }
  }
  for (const ev of events) {
    if (ev.eventType !== "InboxItemEnqueued") {
      continue;
    }
    const item = ev.payload.item;
    if (item.threadId !== coord.id || item.refId !== thread.id) {
      continue;
    }
    if (item.kind === inboxKind && item.summary?.includes(runTag)) {
      return;
    }
    if (
      item.kind === "worker_finished" ||
      item.kind === "btw_finished" ||
      item.kind === "worker_failed"
    ) {
      latestVerificationItem = item;
    }
  }
  if (
    run.status === "passed" &&
    latestVerificationItem &&
    latestVerificationItem.kind === inboxKind &&
    latestVerificationItem.summary?.includes(cpTag) &&
    latestVerificationItem.summary?.includes(specTag)
  ) {
    return;
  }
  const supersededItemIds = findCoalescableInboxIds(state, coord.id, inboxKind, thread.id);
  const supersededSet = new Set(supersededItemIds);
  const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
  const scopeLabel = thread.repoId ?? "unverifiable: non-git workspace";
  const summaryDetail =
    run.status === "passed"
      ? `verification passed (adoptable=${run.adoptable})`
      : `verification ${run.status}${run.errorKind ? `: ${run.errorKind}` : run.failedCommandId ? `: ${run.failedCommandId}` : ""}`;
  const inboxItem: CoordinatorInboxItem = {
    id: ctx.nextId(),
    projectId,
    threadId: coord.id,
    kind: inboxKind,
    refId: thread.id,
    refRev,
    wakes: !isBtw,
    trustLevel: resolveThreadTrustLevel(state, thread.id, run.turnId),
    status: "pending",
    deliveredTurnId: null,
    createdSeq: 0,
    summary: `[${run.status}] ${thread.title} (${scopeLabel}) ${runTag} ${cpTag} ${specTag}: ${summaryDetail}`,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: coord.id,
    eventType: "InboxItemEnqueued",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { item: inboxItem, supersededItemIds, pendingCount },
  });
}

export function resolvePlanVerificationPayloadExtras(
  state: OrchestratorState,
  thread: Thread,
  planNode: ExecutionPlanNode | undefined,
): {
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
  readonly lockUpstreamTests?: boolean;
  readonly lockedTestPaths?: readonly string[];
  readonly contractCheckpointRef?: string | null;
} {
  if (!planNode || !thread.planId) {
    return {};
  }
  const nodes = state.executionPlanNodes[thread.planId] ?? [];
  const sameRepoContractParent = nodes.find(
    (n) =>
      planNode.dependsOn.includes(n.nodeId) &&
      n.stage === "contract" &&
      n.repoId === planNode.repoId,
  );
  const contractCheckpointRef = sameRepoContractParent
    ? ((sameRepoContractParent.verifiedRunId
        ? state.verificationRuns[sameRepoContractParent.verifiedRunId]?.checkpointRef
        : null) ??
      (sameRepoContractParent.assignedThreadId
        ? state.threads[sameRepoContractParent.assignedThreadId]?.latestCheckpointRef
        : null) ??
      null)
    : null;
  const effectiveLockedPaths =
    planNode.lockedTestPaths.length > 0
      ? planNode.lockedTestPaths
      : planNode.lockUpstreamTests && sameRepoContractParent
        ? sameRepoContractParent.lockedTestPaths
        : [];
  return {
    ...(planNode.proofMode !== undefined ? { proofMode: planNode.proofMode } : {}),
    ...(planNode.reproCommandIds !== undefined
      ? { reproCommandIds: planNode.reproCommandIds }
      : {}),
    ...(planNode.lockUpstreamTests ? { lockUpstreamTests: true } : {}),
    ...(effectiveLockedPaths.length > 0 ? { lockedTestPaths: effectiveLockedPaths } : {}),
    ...(contractCheckpointRef !== null ? { contractCheckpointRef } : {}),
  };
}

export function resolveInheritedProofExtras(
  planVerificationExtras: ReturnType<typeof resolvePlanVerificationPayloadExtras>,
  sourceRun: VerificationRun | undefined,
): {
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
} {
  if (sourceRun?.redGreenProof?.required) {
    const sourceIds = sourceRun.redGreenProof.reproCommandIds;
    const planIds =
      planVerificationExtras.proofMode === "red_green"
        ? (planVerificationExtras.reproCommandIds ?? [])
        : [];
    let mergedReproIds: readonly string[] | undefined;
    if (sourceIds.length > 0 || planIds.length > 0) {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const id of [...sourceIds, ...planIds]) {
        if (!seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      mergedReproIds = out;
    }
    return {
      proofMode: "red_green",
      ...(mergedReproIds !== undefined ? { reproCommandIds: mergedReproIds } : {}),
    };
  }
  return {
    ...(planVerificationExtras.proofMode !== undefined
      ? { proofMode: planVerificationExtras.proofMode }
      : {}),
    ...(planVerificationExtras.reproCommandIds !== undefined
      ? { reproCommandIds: planVerificationExtras.reproCommandIds }
      : {}),
  };
}

export function mergeExtraAllowedCommands(
  existing: readonly ExtraAllowedCommandRule[],
  extra: readonly ExtraAllowedCommandRule[] | undefined,
): readonly ExtraAllowedCommandRule[] {
  if (!extra || extra.length === 0) {
    return existing;
  }
  const seen = new Set<string>(existing.map((r) => JSON.stringify([r.executable, r.argsPrefix])));
  const merged = [...existing];
  for (const rule of extra) {
    const exe = rule.executable.trim();
    if (exe.length === 0) {
      continue;
    }
    const normalized: ExtraAllowedCommandRule = {
      executable: exe,
      argsPrefix: rule.argsPrefix.map((a) => String(a)),
    };
    const key = JSON.stringify([normalized.executable, normalized.argsPrefix]);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(normalized);
    }
  }
  return merged;
}
