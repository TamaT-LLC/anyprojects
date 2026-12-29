import type {
  Command,
  CoordinatorInboxItem,
  DomainEvent,
  InboxItemKind,
  MessageItem,
  ModelFamily,
  OutboxEffect,
  Permission,
  TaskItem,
  Thread,
  ThreadStatus,
  TrustLevel,
  Turn,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildPermissionDecisionFromAcp,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  getRepoVerificationSpec,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { maybeEmitArenaReadyEvent, maybeReopenReadyArenaForThread } from "./adoption.js";
import { finalizeDecision } from "./apply-events.js";
import { generatedAudit, stopReview } from "./review-baton.js";
import { collectThreadFamilyHistory } from "./routing.js";
import {
  assertFolderWriterAvailable,
  buildSpawnDedupKey,
  countRunningWorkers,
  executionRouteOf,
  findActiveTurnForThread,
  findAssignedTask,
  findPrimaryCoordinatorThread,
  getNextOrdinal,
  getNextTurnOrdinal,
  hasActiveWriterOnFolder,
  makeThreadStatusEvent,
  recordSpawnDedupKeyBounded,
  selectRepository,
} from "./state-helpers.js";
import { getOrchestratorStateIndex, stateIndexCache } from "./state-index.js";
import {
  countPendingInboxForThread,
  findCoalescableInboxIds,
  findTurnSubscriptionId,
} from "./subscriptions.js";
import { emitWorkerQuestion, hasActiveBackgroundChild } from "./turn-attention.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";
import {
  invalidateAffectedIntegrationTrainsForThread,
  invalidatePendingVerificationApprovals,
} from "./verification.js";

export function decideUpsertTask(
  state: OrchestratorState,
  command: Extract<Command, { type: "UpsertTask" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "task",
    aggregateId: command.task.id,
    eventType: "TaskUpserted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { task: command.task },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideUpdateTaskStatus(
  state: OrchestratorState,
  command: Extract<Command, { type: "UpdateTaskStatus" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const existing = state.tasks[command.taskId];
  if (!existing || existing.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Task ${command.taskId} not found in project ${command.projectId}`,
    );
  }
  const updatedTask: TaskItem = {
    ...existing,
    status: command.status,
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "task",
    aggregateId: updatedTask.id,
    eventType: "TaskUpserted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { task: updatedTask },
  });
  if (command.status === "cancelled" && existing.assignedThreadId !== null) {
    const assignedThread = state.threads[existing.assignedThreadId];
    if (
      assignedThread &&
      (assignedThread.status === "queued" ||
        (assignedThread.status === "awaiting_permission" &&
          findActiveTurnForThread(state, assignedThread.id) === undefined))
    ) {
      const nextThreadStatus: ThreadStatus = "failed";
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: assignedThread.id,
        eventType: "ThreadStatusChanged",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { threadId: assignedThread.id, status: nextThreadStatus },
      });
      maybeEmitArenaReadyEvent(
        state,
        ctx,
        command.projectId,
        assignedThread.id,
        nextThreadStatus,
        events,
      );
    }
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideSpawnWorkerFromMcp(
  state: OrchestratorState,
  command: Extract<Command, { type: "SpawnWorkerFromMcp" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const callerThread = state.threads[command.coordinatorThreadId];
  if (!callerThread || callerThread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Caller thread ${command.coordinatorThreadId} not found in project ${command.projectId}`,
    );
  }
  // Invariant: forbid spawn depth > 1 (only root Coordinator may spawn Workers)
  if (
    command.callerRole !== "coordinator" ||
    callerThread.role !== "coordinator" ||
    callerThread.parentThreadId !== null
  ) {
    throw new OrchestratorError(
      "FORBIDDEN",
      "Workers cannot spawn sub-workers (spawn depth > 1 is forbidden)",
    );
  }

  // Invariant: idempotency dedup by (turnId, taskTitle, promptHash, normalized intent)
  const dedupKey = buildSpawnDedupKey(
    command.projectId,
    command.coordinatorTurnId,
    command.taskTitle,
    command.promptHash,
    command.dedupIntentKey,
  );
  if (state.spawnDedupKeys[dedupKey]) {
    return { events: [], outboxEffects: [], nextState: state };
  }

  if (state.threads[command.workerThreadId]) {
    throw new OrchestratorError(
      "ALREADY_EXISTS",
      `Worker thread ${command.workerThreadId} already exists`,
    );
  }

  let effectiveRouting = command.routing ?? null;
  if (effectiveRouting?.slot === "review" && effectiveRouting.reviewOfThreadId) {
    const targetThread = state.threads[effectiveRouting.reviewOfThreadId];
    if (
      effectiveRouting.reviewTargetSha &&
      (!targetThread ||
        ["running", "queued", "awaiting_permission"].includes(targetThread.status) ||
        getOrchestratorStateIndex(state).activeTurnIdsByThread.get(targetThread.id)?.size)
    )
      throw new OrchestratorError("INVALID_STATE", "Review target is no longer idle");
    if (targetThread) {
      const committedFamilies = new Set<ModelFamily>(effectiveRouting.reviewAuthorFamilies ?? []);
      for (const family of collectThreadFamilyHistory(targetThread)) {
        committedFamilies.add(family);
      }
      if (
        committedFamilies.has(effectiveRouting.family) &&
        (effectiveRouting.independence !== "degraded" || (project.requireIndependentReview ?? true))
      ) {
        throw new OrchestratorError(
          "STALE_REVIEW_AUTHOR_HISTORY",
          "Author model family history or review independence policy changed before review worker commit; re-resolve route.",
        );
      }
      effectiveRouting = {
        ...effectiveRouting,
        reviewAuthorFamilies: Array.from(committedFamilies),
      };
    }
  }

  const coordTurn = state.turns[command.coordinatorTurnId];
  const backgroundParentId = coordTurn?.triggerKind === "subscription" ? coordTurn.id : undefined;
  if (backgroundParentId && hasActiveBackgroundChild(state, command.projectId))
    throw new OrchestratorError("INVALID_STATE", "Only one background Worker can run at a time");
  const effectiveTrustLevel =
    command.trustLevel === "untrusted" || coordTurn?.trustLevel === "untrusted"
      ? "untrusted"
      : "trusted";

  const runningCount = countRunningWorkers(state, command.projectId);
  const repo = selectRepository(state, command.projectId, command.repoId);
  const readOnly =
    command.readOnly === true ||
    effectiveRouting?.slot === "review" ||
    effectiveRouting?.slot === "explore";
  const ids = command.additionalWriteRepoIds ?? [];
  if (
    !Array.isArray(ids) ||
    (readOnly && ids.length > 0) ||
    ids.some(
      (id) =>
        typeof id !== "string" ||
        state.repositories[id]?.projectId !== command.projectId ||
        state.repositories[id]?.kind !== "folder",
    )
  )
    throw new OrchestratorError(
      "INVALID_INPUT",
      "Additional write targets must be attached local folders for a writable Worker",
    );
  const additionalWriteRepoIds = [...new Set(ids)].filter((id) => id !== repo?.id).sort();
  const folderBusy = !readOnly && !!repo && hasActiveWriterOnFolder(state, repo.id);
  const isAtCapacity = runningCount >= project.maxConcurrentWorkers || folderBusy;
  if (backgroundParentId && isAtCapacity)
    throw new OrchestratorError("INVALID_STATE", "Background Worker capacity exhausted");
  // 承認待ち同士で相互に待ち続けないよう、信頼されていない重複要求には明示的に応答する。
  if (effectiveTrustLevel === "untrusted" && folderBusy)
    throw new OrchestratorError(
      "THREAD_BUSY",
      "Another worker is currently editing this local folder. Wait for it to finish before starting another edit turn.",
    );
  const workerStatus: ThreadStatus =
    effectiveTrustLevel === "untrusted"
      ? "awaiting_permission"
      : isAtCapacity
        ? "queued"
        : "running";

  const workerThread: Thread = {
    id: command.workerThreadId,
    ...(additionalWriteRepoIds.length ? { additionalWriteRepoIds } : {}),
    repoId: repo?.id ?? null,
    projectId: command.projectId,
    role: "worker",
    origin: command.origin ?? "spawned",
    arenaGroupId: command.arenaGroupId ?? null,
    parentThreadId: command.coordinatorThreadId,
    forkFromSeq: null,
    title: command.taskTitle,
    preferredEngine: command.engine ?? project.defaultWorkerEngine,
    preferredModel: command.model ?? null,
    preferredEffort: command.effort ?? null,
    status: workerStatus,
    ...(repo && repo.kind !== "folder" ? { requiresWorktree: true } : {}),
    ...(readOnly ? { readOnly: true } : {}),
    ...(repo?.kind !== "folder" && command.requiresDetachedWorktree
      ? { requiresDetachedWorktree: true }
      : {}),
    ...(effectiveRouting ? { routing: effectiveRouting } : {}),
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    repairAttemptsSinceUser: 0,
    pendingVerificationTurnId: null,
    planId: null,
    planNodeId: null,
    revision: 0,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  const task: TaskItem = {
    id: command.taskId,
    projectId: command.projectId,
    title: command.taskTitle,
    assignedThreadId: workerThread.id,
    arenaGroupId: command.arenaGroupId ?? null,
    status: workerStatus === "running" ? "in_progress" : "queued",
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  events.push(
    {
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: repo?.id ?? null,
      aggregateKind: "thread",
      aggregateId: workerThread.id,
      eventType: "ThreadCreated",
      eventVersion: 2,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { thread: workerThread },
    },
    {
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "task",
      aggregateId: task.id,
      eventType: "TaskUpserted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { task },
    },
    ...(effectiveRouting
      ? [
          {
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "thread" as const,
            aggregateId: workerThread.id,
            eventType: "WorkerRouted" as const,
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              threadId: workerThread.id,
              routing: effectiveRouting,
            },
          },
        ]
      : []),
  );

  let permissionId: string | null = null;
  if (effectiveTrustLevel === "untrusted") {
    // Untrusted turn approval gate: require human approval before creating worktree or starting turn
    permissionId = command.permissionId ?? ctx.nextId();
    const spawnSubscriptionId = findTurnSubscriptionId(state, command.coordinatorTurnId);
    const promptExcerpt = command.prompt.replace(/\s+/g, " ").trim().slice(0, 240);
    const permission: Permission = {
      id: permissionId,
      threadId: command.coordinatorThreadId,
      turnId: command.coordinatorTurnId,
      engineGeneration: 0,
      acpRequestId: `mcp:spawn_worker:${workerThread.id}`,
      toolName: "spawn_worker",
      toolKind: "mcp_spawn_worker",
      inputSummary: `Approve untrusted worker spawn "${command.taskTitle}" (${workerThread.preferredEngine}, ${repo?.rootPath ?? "Workspace"}): ${promptExcerpt}`,
      status: "pending",
      createdAt: ctx.now,
      resolvedAt: null,
      trustLevel: "untrusted",
      origin: "mcp_spawn_worker",
      ...(spawnSubscriptionId ? { subscriptionId: spawnSubscriptionId } : {}),
      escalationReason: { code: "untrusted_turn" },
    };
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: repo?.id ?? null,
      aggregateKind: "turn",
      aggregateId: command.coordinatorTurnId,
      eventType: "PermissionRequested",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { permission },
    });
    emitUpsertDecisionEvent(
      ctx,
      buildPermissionDecisionFromAcp(state, ctx, command.projectId, permission),
      events,
    );
  } else {
    if (repo && repo.kind !== "folder") {
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "CREATE_WORKTREE",
        idempotencyClass: "idempotent",
        payload: {
          threadId: workerThread.id,
          repoId: repo.id,
          baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
          ...(command.requiresDetachedWorktree ? { detached: true } : {}),
          ...(effectiveRouting?.reviewTargetSha
            ? { fromCommit: effectiveRouting.reviewTargetSha }
            : {}),
        },
      });
    }

    if (!isAtCapacity) {
      const initialTurn: Turn = {
        id: command.initialTurnId,
        ...(backgroundParentId ? { backgroundParentId } : {}),
        threadId: workerThread.id,
        engineSessionId: null,
        triggerKind: "user",
        trustLevel: effectiveTrustLevel,
        status: "requested",
        ordinal: getNextTurnOrdinal(state, workerThread.id),
        preambleBlobSha256: null,
        startCheckpointRef: null,
        endCheckpointRef: null,
        errorKind: null,
        errorDetail: null,
        ...executionRouteOf(workerThread),
        startedAt: ctx.now,
        endedAt: null,
      };
      const userMessage: MessageItem = {
        kind: "message",
        id: command.initialUserMessageId,
        threadId: workerThread.id,
        turnId: initialTurn.id,
        role: "user",
        status: "complete",
        text: command.prompt,
        ordinal: 0,
        createdAt: ctx.now,
      };
      events.push(
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: initialTurn.id,
          eventType: "TurnRequested",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { turn: initialTurn, userMessage },
        },
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: initialTurn.id,
          eventType: "MessageStarted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { item: userMessage, ordinal: 0 },
        },
      );
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "START_TURN",
        idempotencyClass: "at-most-once",
        payload: {
          threadId: workerThread.id,
          turnId: initialTurn.id,
          userMessageId: userMessage.id,
          text: command.prompt,
        },
      });
    }
  }

  const decided = finalizeDecision(state, events, outboxEffects);
  const nextState: OrchestratorState = {
    ...decided.nextState,
    spawnDedupKeys: recordSpawnDedupKeyBounded(decided.nextState, dedupKey, {
      workerThreadId: workerThread.id,
      taskId: task.id,
      status: workerStatus,
      permissionId,
    }),
  };
  const decidedIdx = stateIndexCache.get(decided.nextState);
  if (decidedIdx) {
    stateIndexCache.set(nextState, decidedIdx);
  }
  return {
    ...decided,
    nextState,
  };
}

export function decideRecordWorkerFinished(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordWorkerFinished" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const worker = state.threads[command.workerThreadId];
  if (!worker || worker.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Worker thread ${command.workerThreadId} not found in project ${command.projectId}`,
    );
  }
  if (worker.status === "archived") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Worker thread ${command.workerThreadId} is archived and cannot record a finish`,
    );
  }
  const nextThreadStatus: ThreadStatus =
    command.status === "done"
      ? "completed"
      : command.status === "blocked"
        ? "blocked"
        : "needs_input";
  const nextRevision = worker.revision + 1;
  const activeTurn = findActiveTurnForThread(state, worker.id);
  const effectiveTurnId = command.turnId ?? activeTurn?.id ?? null;
  const repoSpec = getRepoVerificationSpec(state, worker.repoId);
  const deferForVerification =
    command.status === "done" && !worker.readOnly && repoSpec !== undefined;

  events.push(
    {
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: worker.repoId ?? null,
      aggregateKind: "thread",
      aggregateId: worker.id,
      eventType: "WorkerFinished",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        threadId: worker.id,
        turnId: effectiveTurnId,
        status: command.status,
        summary: command.summary,
        nextSteps: command.nextSteps ?? null,
        revision: nextRevision,
      },
    },
    makeThreadStatusEvent(ctx, command.projectId, worker.id, nextThreadStatus),
  );

  const planNode = findPlanNode(state, worker.planId, worker.planNodeId);
  if (
    planNode?.synthesizedForNodeId != null &&
    planNode.assignedThreadId === worker.id &&
    planNode.status === "running"
  ) {
    if (command.status === "done")
      throw new OrchestratorError(
        "INVALID_STATE",
        "Submit your review verdict with submit_review ('approve' or 'request_changes') before calling finish.",
      );
    const parent = findPlanNode(state, planNode.planId, planNode.synthesizedForNodeId);
    const run = parent?.verifiedRunId && state.verificationRuns[parent.verifiedRunId];
    if (!parent || !run)
      throw new OrchestratorError("INVALID_STATE", "Generated audit requires a verified parent.");
    // finish_nudge のエスカレーションも単一の停止判断と通知にまとめる。
    stopReview(state, ctx, parent, planNode, run, "review_missing_verdict", events);
    return finalizeDecision(state, events, outboxEffects);
  }

  // Transition assigned task to "review" when worker reports done (unless VerificationSpec defers adoption)
  const assignedTask = findAssignedTask(state, command.projectId, worker.id);
  if (
    !deferForVerification &&
    assignedTask &&
    command.status === "done" &&
    (assignedTask.status === "in_progress" || assignedTask.status === "queued")
  ) {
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
        task: {
          ...assignedTask,
          status: "review",
          updatedAt: ctx.now,
        },
      },
    });
  }

  if (command.status === "needs_input") {
    const questionText = (command.nextSteps?.trim() || command.summary).slice(0, 240);
    emitWorkerQuestion(
      state,
      ctx,
      events,
      worker,
      resolveThreadTrustLevel(state, worker.id, effectiveTurnId),
      command.summary,
      questionText,
    );
  }

  // Enqueue pointer notification into Coordinator's durable inbox (defer when VerificationSpec active)
  const coord = findPrimaryCoordinatorThread(state, command.projectId);
  const silentFinish =
    command.status === "done" &&
    (planNode?.synthesizedForNodeId != null || generatedAudit(state, planNode) != null);
  if (coord && !deferForVerification && !silentFinish) {
    const isBtw = worker.origin === "btw";
    const inboxKind: InboxItemKind =
      command.status === "done" ? (isBtw ? "btw_finished" : "worker_finished") : "worker_question";
    const supersededItemIds = findCoalescableInboxIds(state, coord.id, inboxKind, worker.id);
    const supersededSet = new Set(supersededItemIds);
    const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
    const scopeLabel = worker.repoId ?? "unverifiable: non-git workspace";
    const inboxItem: CoordinatorInboxItem = {
      id: command.inboxItemId ?? ctx.nextId(),
      projectId: command.projectId,
      threadId: coord.id,
      kind: inboxKind,
      refId: worker.id,
      refRev: nextRevision,
      wakes: !isBtw,
      trustLevel: resolveThreadTrustLevel(state, worker.id, effectiveTurnId),
      status: "pending",
      deliveredTurnId: null,
      createdSeq: 0,
      summary: `[${command.status}] ${worker.title} (${scopeLabel}): ${command.summary}`,
    };
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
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
  if (!deferForVerification) {
    maybeEmitArenaReadyEvent(state, ctx, command.projectId, worker.id, nextThreadStatus, events);
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideRecordWorkerCheckpoint(
  state: OrchestratorState,
  command: Extract<Command, { type: "RecordWorkerCheckpoint" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const worker = state.threads[command.workerThreadId];
  if (!worker || worker.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Worker thread ${command.workerThreadId} not found in project ${command.projectId}`,
    );
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: worker.id,
    eventType: "WorkerCheckpointRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: worker.id,
      turnId: command.turnId ?? null,
      summary: command.summary,
      nextSteps: command.nextSteps,
      revision: worker.revision + 1,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideSteerWorker(
  state: OrchestratorState,
  command: Extract<Command, { type: "SteerWorker" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const worker = state.threads[command.workerThreadId];
  if (!worker || worker.projectId !== command.projectId || worker.role !== "worker") {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Worker thread ${command.workerThreadId} not found in project ${command.projectId}`,
    );
  }
  assertFolderWriterAvailable(state, worker);
  const node = findPlanNode(state, worker.planId, worker.planNodeId);
  if (
    node?.stage === "implement" &&
    node.status === "ready" &&
    node.assignedThreadId === worker.id
  ) {
    throw new OrchestratorError("INVALID_STATE", "This worker has a reserved plan turn.");
  }
  if (worker.status === "archived" || worker.status === "awaiting_permission") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot steer worker ${worker.id} from status "${worker.status}"`,
    );
  }
  if (findPendingDecisionsByThreadAndKind(state, worker.id, "repair_exhausted").length > 0) {
    throw new OrchestratorError(
      "FORBIDDEN",
      `Cannot steer worker ${worker.id} while a pending repair_exhausted decision exists; human resolution is required`,
      { reason: "REPAIR_DECISION_PENDING" },
    );
  }
  const activeTurn = findActiveTurnForThread(state, worker.id);
  if (activeTurn) {
    throw new OrchestratorError(
      "THREAD_BUSY",
      `Worker thread ${worker.id} already has active turn ${activeTurn.id} (${activeTurn.status})`,
    );
  }
  if (state.turns[command.turnId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Turn ${command.turnId} already exists`);
  }
  if (state.messages[command.userMessageId]) {
    throw new OrchestratorError(
      "ALREADY_EXISTS",
      `Message ${command.userMessageId} already exists`,
    );
  }
  if (countRunningWorkers(state, command.projectId, worker.id) >= project.maxConcurrentWorkers) {
    throw new OrchestratorError(
      "THREAD_BUSY",
      `Project ${command.projectId} is already at maxConcurrentWorkers=${project.maxConcurrentWorkers}`,
    );
  }

  const coordTurn = command.coordinatorThreadId
    ? findActiveTurnForThread(state, command.coordinatorThreadId)
    : undefined;
  const backgroundParentId = coordTurn?.triggerKind === "subscription" ? coordTurn.id : undefined;
  if (backgroundParentId && hasActiveBackgroundChild(state, command.projectId))
    throw new OrchestratorError("INVALID_STATE", "Only one background Worker can run at a time");
  const workerTrust = resolveThreadTrustLevel(state, worker.id);
  const coordTrust: TrustLevel = coordTurn?.trustLevel ?? "trusted";
  const trustLevel: TrustLevel =
    workerTrust === "untrusted" || coordTrust === "untrusted" ? "untrusted" : "trusted";
  const ordinal = getNextOrdinal(state, worker.id);
  const turn: Turn = {
    id: command.turnId,
    threadId: worker.id,
    engineSessionId: null,
    triggerKind: "coordinator_steer",
    ...(backgroundParentId ? { backgroundParentId } : {}),
    trustLevel,
    status: "requested",
    ordinal: getNextTurnOrdinal(state, worker.id),
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    ...executionRouteOf(worker),
    startedAt: ctx.now,
    endedAt: null,
  };
  const userMessage: MessageItem = {
    kind: "message",
    id: command.userMessageId,
    threadId: worker.id,
    turnId: turn.id,
    role: "user",
    status: "complete",
    text: command.feedbackPrompt,
    ordinal,
    createdAt: ctx.now,
  };

  events.push(
    {
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "TurnRequested",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { turn, userMessage },
    },
    {
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "MessageStarted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { item: userMessage, ordinal },
    },
    makeThreadStatusEvent(ctx, command.projectId, worker.id, "running"),
  );
  invalidatePendingVerificationApprovals(state, ctx, worker.id, "worker_steered", events);
  invalidateAffectedIntegrationTrainsForThread(state, ctx, worker.id, "worker_steered", events);
  for (const kind of ["adopt", "question"] as const) {
    for (const dec of findPendingDecisionsByThreadAndKind(state, worker.id, kind)) {
      emitInvalidateDecision(ctx, dec, "superseded", "worker_steered", events);
    }
  }
  maybeReopenReadyArenaForThread(state, ctx, command.projectId, worker.id, events);
  outboxEffects.push({
    id: ctx.nextId(),
    projectId: command.projectId,
    effectType: "START_TURN",
    idempotencyClass: "at-most-once",
    payload: {
      threadId: worker.id,
      turnId: turn.id,
      userMessageId: userMessage.id,
      text: command.feedbackPrompt,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}
