import {
  type BtwChipItem,
  type Command,
  type CoordinatorInboxItem,
  DEFAULT_MAX_AUTONOMOUS_TURNS,
  type DomainEvent,
  formatSurfaceSubmissionPrompt,
  isAutonomousTurnLimitEnabled,
  isPermissionMode,
  isSurfaceSubmission,
  type MessageItem,
  type OutboxEffect,
  type TaskItem,
  type Thread,
  type ThreadStatus,
  type Turn,
  type TurnExecutionRoute,
  validateElicitationResponse,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  emitInvalidateDecision,
  findLatestTurnForThread,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { maybeReopenReadyArenaForThread } from "./adoption.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import { launchReadyPlanNodes } from "./plan-execution.js";
import { isAuditFixTarget, resumePlanNode, retainAuditSteer } from "./plan-recovery.js";
import { emitRoutingUpdatesForEngineSwitch } from "./routing.js";
import {
  assertFolderWriterAvailable,
  assertTurnTransition,
  countRunningWorkers,
  executionRouteOf,
  findActiveTurnForThread,
  getNextOrdinal,
  getNextTurnOrdinal,
  hasActiveWriterOnFolder,
  isAutonomousTrigger,
  makeThreadStatusEvent,
  orderedCandidateIds,
  selectRepository,
  threadRepository,
  turnRepositoryId,
} from "./state-helpers.js";
import { getOrchestratorStateIndex, getStateIndex } from "./state-index.js";
import { countPendingInboxForThread, findCoalescableInboxIds } from "./subscriptions.js";
import { promptChanged } from "./thread-delivery.js";
import { backgroundDelay, hasActiveBackgroundChild, progressSnapshot } from "./turn-attention.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";
import {
  invalidateAffectedIntegrationTrainsForThread,
  invalidatePendingVerificationApprovals,
} from "./verification.js";

export function decideCreateThread(
  state: OrchestratorState,
  command: Extract<Command, { type: "CreateThread" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (command.role === "chat")
    throw new OrchestratorError("INVALID_STATE", "Use StartChat to create a conversation");
  if (!state.projects[command.projectId]) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  if (state.threads[command.threadId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Thread ${command.threadId} already exists`);
  }
  if (command.role === "coordinator" && command.repoId !== undefined) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "Coordinator threads always use the primary repository",
    );
  }
  const repo = selectRepository(state, command.projectId, command.repoId);
  const thread: Thread = {
    id: command.threadId,
    ...(command.role === "worker" ? { repoId: repo?.id ?? null } : {}),
    ...(repo && repo.kind !== "folder" && command.createWorktree ? { requiresWorktree: true } : {}),
    projectId: command.projectId,
    role: command.role,
    origin: command.origin,
    arenaGroupId: command.arenaGroupId ?? null,
    parentThreadId: command.parentThreadId ?? null,
    forkFromSeq: null,
    title: command.title,
    preferredEngine: command.preferredEngine,
    preferredModel: command.preferredModel ?? null,
    preferredEffort: command.preferredEffort ?? null,
    status: "idle",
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
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: repo?.id ?? null,
    aggregateKind: "thread",
    aggregateId: command.threadId,
    eventType: "ThreadCreated",
    eventVersion: 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { thread },
  });
  if (command.createWorktree && repo && repo.kind !== "folder") {
    outboxEffects.push({
      id: ctx.nextId(),
      projectId: command.projectId,
      effectType: "CREATE_WORKTREE",
      idempotencyClass: "idempotent",
      payload: {
        threadId: command.threadId,
        repoId: repo.id,
        baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
      },
    });
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideUpdateThreadPermissionMode(
  state: OrchestratorState,
  command: Extract<Command, { type: "UpdateThreadPermissionMode" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError("NOT_FOUND", "Thread not found in project");
  }
  if (thread.role === "coordinator" || thread.readOnly) {
    throw new OrchestratorError("INVALID_STATE", "Thread cannot override permissions");
  }
  if (command.permissionMode !== null && !isPermissionMode(command.permissionMode)) {
    throw new OrchestratorError("INVALID_INPUT", "Invalid permissionMode");
  }
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: thread.id,
    eventType: "ThreadPermissionModeUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { threadId: thread.id, permissionMode: command.permissionMode },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideSwitchEngine(
  state: OrchestratorState,
  command: Extract<Command, { type: "SwitchEngine" }>,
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
    eventType: "ThreadEngineSwitched",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      threadId: command.threadId,
      engine: command.engine,
      model: command.model ?? null,
      effort: command.effort ?? null,
    },
  });
  emitRoutingUpdatesForEngineSwitch(
    state,
    ctx,
    thread,
    command.engine,
    command.model ?? null,
    command.effort ?? null,
    events,
  );
  if (command.engine !== thread.preferredEngine) {
    const pendingFailoverIds = getStateIndex(state).pendingFailoversByThread.get(thread.id);
    if (pendingFailoverIds) {
      for (const suggestionId of orderedCandidateIds(
        state.failoverSuggestions,
        pendingFailoverIds,
      )) {
        const suggestion = state.failoverSuggestions[suggestionId];
        if (
          suggestion &&
          suggestion.projectId === command.projectId &&
          suggestion.threadId === thread.id &&
          suggestion.status === "pending"
        ) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "failover",
            aggregateId: suggestion.id,
            eventType: "FailoverResolved",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              suggestion: {
                ...suggestion,
                status: "dismissed",
                resolvedAt: ctx.now,
              },
            },
          });
        }
      }
    }
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideSendPrompt(
  state: OrchestratorState,
  command: Extract<Command, { type: "SendPrompt" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const submission = command.surfaceSubmission;
  let prompt = command.text;
  if (
    !submission &&
    (typeof command.text !== "string" || (!command.text.trim() && !command.attachments?.length))
  )
    throw new OrchestratorError("INVALID_STATE", "Empty prompt");
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.threadId} not found in project ${command.projectId}`,
    );
  }
  threadRepository(state, thread);
  if (thread.status === "archived") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot send prompt to archived thread ${thread.id}`,
    );
  }
  const activeTurn = findActiveTurnForThread(state, command.threadId);
  const learning = thread.role === "chat" && command.learnMode === true ? { learnMode: true } : {};
  const waitingWorker =
    thread.role === "worker" &&
    thread.status === "queued" &&
    !command.promoteQueued &&
    !command.promoteTaskId;
  const queued = thread.queuedPrompt;
  if (command.consumeQueuedPromptId !== undefined) {
    if (
      !queued ||
      queued.id !== command.consumeQueuedPromptId ||
      (command.autoConsume && queued.phase !== "ready") ||
      submission
    )
      throw new OrchestratorError("INVALID_STATE", "予約が変更されました");
    if (activeTurn || waitingWorker) throw new OrchestratorError("THREAD_BUSY", "実行中です");
    events.push(promptChanged(ctx, thread, null));
  } else if (command.queueIfBusy && !submission) {
    if (queued)
      throw new OrchestratorError(
        "ALREADY_EXISTS",
        "予約済みのメッセージを編集または取消してください",
      );
    if (thread.status === "awaiting_permission")
      throw new OrchestratorError(activeTurn ? "THREAD_BUSY" : "INVALID_STATE", "承認待ちです");
    if (
      command.deferAfterInterrupt ||
      waitingWorker ||
      (activeTurn && (thread.role !== "coordinator" || activeTurn.triggerKind === "user"))
    ) {
      if (/^\s*\/(?:compare|arena|btw|fork|ask)(?:\s|$)/i.test(command.text))
        throw new OrchestratorError("THREAD_BUSY", "操作は予約できません");
      if (state.turns[command.turnId] || state.messages[command.userMessageId])
        throw new OrchestratorError("ALREADY_EXISTS", "Duplicate prompt");
      if (
        command.targetWorkRequestId &&
        (thread.role !== "coordinator" ||
          state.workRequests[command.targetWorkRequestId]?.projectId !== thread.projectId)
      )
        throw new OrchestratorError("INVALID_INPUT", "Unknown work request");
      return finalizeDecision(
        state,
        [
          promptChanged(ctx, thread, {
            id: ctx.nextId(),
            threadId: thread.id,
            projectId: thread.projectId,
            ...learning,
            text: command.text,
            turnId: command.turnId,
            userMessageId: command.userMessageId,
            ...(command.attachments?.length ? { attachments: command.attachments } : {}),
            ...(command.targetWorkRequestId !== undefined
              ? { targetWorkRequestId: command.targetWorkRequestId }
              : {}),
            phase: command.deferAfterInterrupt && !activeTurn ? "ready" : "waiting",
            ...(command.deferAfterInterrupt ? { respondFirst: true } : {}),
            createdAt: ctx.now,
            updatedAt: ctx.now,
          }),
        ],
        [],
      );
    }
  }
  assertFolderWriterAvailable(state, thread);
  if (waitingWorker && submission) throw new OrchestratorError("THREAD_BUSY", "起動待ちです");
  if (activeTurn) {
    throw new OrchestratorError(
      "THREAD_BUSY",
      `Thread ${command.threadId} already has active turn ${activeTurn.id} (${activeTurn.status})`,
    );
  }
  if (submission) {
    if (thread.status === "awaiting_permission" || thread.status === "running")
      throw new OrchestratorError("THREAD_BUSY", "この会話は実行中です");
    const surface = ctx.surface;
    if (
      !isSurfaceSubmission(submission) ||
      !surface ||
      surface.latestRevision !== submission.revision ||
      command.attachments !== undefined
    )
      throw new OrchestratorError("INVALID_STATE", "最新の操作画面を開いてください");
    if (
      surface.untrusted ||
      findLatestTurnForThread(state, thread.id)?.trustLevel === "untrusted" ||
      Object.values(surface.schema.properties).some((field) => field.isSecret)
    )
      throw new OrchestratorError("FORBIDDEN", "未信頼の操作画面は送信できません");
    if (surface.submittedRevision === submission.revision && submission.resubmit !== true)
      throw new OrchestratorError("INVALID_STATE", "この版は送信済みです");
    const valid = validateElicitationResponse(surface.schema, "accept", submission.values);
    if (!valid.ok || !valid.content)
      throw new OrchestratorError("INVALID_STATE", "操作画面の入力値が不正です");
    prompt = formatSurfaceSubmissionPrompt({
      ...submission,
      schema: surface.schema,
      title: surface.title,
      values: valid.content,
    });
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

  if (command.promoteTaskId || command.promoteQueued) {
    const reviewId = thread.routing?.slot === "review" ? thread.routing.reviewOfThreadId : null;
    if (reviewId && thread.requiresDetachedWorktree) {
      const target = state.threads[reviewId];
      const generation = command.reviewGeneration;
      if (
        !target ||
        !generation ||
        ["running", "queued", "awaiting_permission"].includes(target.status) ||
        getOrchestratorStateIndex(state).activeTurnIdsByThread.get(reviewId)?.size ||
        generation.turnId !== (findLatestTurnForThread(state, reviewId)?.id ?? null) ||
        generation.checkpoint !== (target.latestCheckpointRef ?? null)
      )
        throw new OrchestratorError("THREAD_BUSY", "Review target changed before promotion");
    }
    if (
      thread.status !== "queued" &&
      thread.status !== "awaiting_permission" &&
      thread.status !== "idle"
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot promote worker ${thread.id} from status "${thread.status}"`,
      );
    }
    if (command.promoteTaskId) {
      const promotedTask = state.tasks[command.promoteTaskId];
      if (
        !promotedTask ||
        promotedTask.projectId !== command.projectId ||
        (promotedTask.status !== "queued" && promotedTask.status !== "in_progress")
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot promote cancelled or invalid task ${command.promoteTaskId}`,
        );
      }
    }
    const hostProject = state.projects[command.projectId];
    if (
      hostProject &&
      countRunningWorkers(state, command.projectId) >= hostProject.maxConcurrentWorkers
    ) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        `Project ${command.projectId} is already at maxConcurrentWorkers=${hostProject.maxConcurrentWorkers}`,
      );
    }
  } else {
    if (thread.status === "awaiting_permission") {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot send prompt to thread ${thread.id} while awaiting permission approval`,
      );
    }
    if (thread.role === "worker") {
      const hostProject = state.projects[command.projectId];
      if (
        hostProject &&
        countRunningWorkers(state, command.projectId, thread.id) >= hostProject.maxConcurrentWorkers
      ) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          `Project ${command.projectId} is already at maxConcurrentWorkers=${hostProject.maxConcurrentWorkers}`,
        );
      }
    }
  }

  const triggerKind = command.triggerKind ?? "user";
  const nudgeParent =
    triggerKind === "finish_nudge"
      ? findLatestTurnForThread(state, thread.id)?.backgroundParentId
      : undefined;
  if (nudgeParent && hasActiveBackgroundChild(state, command.projectId))
    throw new OrchestratorError("THREAD_BUSY", "Another background Worker is active");
  if (
    triggerKind === "subscription" &&
    (command.backgroundSources?.length ? command.backgroundSources : [{ causeKey: "" }]).some(
      (source) => backgroundDelay(state, command.projectId, source.causeKey, ctx.now) > 0,
    )
  )
    throw new OrchestratorError("INVALID_STATE", "Background wake budget exhausted");
  const project = state.projects[command.projectId];
  if (thread.role === "coordinator") {
    if (isAutonomousTrigger(triggerKind)) {
      const consecutive = state.autonomousTurnsSinceUserByProject[command.projectId] ?? 0;
      const limit = project?.maxAutonomousTurns ?? DEFAULT_MAX_AUTONOMOUS_TURNS;
      if (
        isAutonomousTurnLimitEnabled(limit) &&
        (state.autonomousPausedByProject[command.projectId] || consecutive >= limit)
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Autonomous loop is paused for project ${command.projectId} (${consecutive}/${limit} consecutive autonomous turns)`,
        );
      }
    } else if (triggerKind === "user" && state.autonomousPausedByProject[command.projectId]) {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "project",
        aggregateId: command.projectId,
        eventType: "AutonomousLoopResumed",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: command.threadId,
          consecutiveTurns: 0,
        },
      });
    }
  }

  const ordinal = getNextOrdinal(state, command.threadId);
  const turn: Turn = {
    ...learning,
    id: command.turnId,
    threadId: command.threadId,
    engineSessionId: null,
    triggerKind,
    ...(nudgeParent ? { backgroundParentId: nudgeParent } : {}),
    ...(command.backgroundSources
      ? {
          backgroundSources: command.backgroundSources,
          progressBaseline: progressSnapshot(state, command.projectId),
        }
      : {}),
    // 常設の Coordinator は起動元ごとに判定し、Worker の信頼履歴は維持する。
    trustLevel:
      thread.role === "coordinator"
        ? (command.trustLevel ?? "trusted")
        : command.trustLevel === "untrusted"
          ? "untrusted"
          : resolveThreadTrustLevel(state, command.threadId),
    status: "requested",
    ordinal: getNextTurnOrdinal(state, command.threadId),
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    ...executionRouteOf(thread),
    startedAt: ctx.now,
    endedAt: null,
  };
  const userMessage: MessageItem = {
    ...(command.attachments?.length ? { attachments: command.attachments } : {}),
    kind: "message",
    id: command.userMessageId,
    threadId: command.threadId,
    turnId: command.turnId,
    role: "user",
    status: "complete",
    text: prompt,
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
      payload: {
        turn,
        ...(submission
          ? {
              surfaceSubmission: {
                surfaceId: submission.surfaceId,
                revision: submission.revision,
              },
            }
          : { userMessage }),
      },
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
    makeThreadStatusEvent(ctx, command.projectId, command.threadId, "running"),
  );
  invalidatePendingVerificationApprovals(state, ctx, command.threadId, "new_turn_started", events);
  invalidateAffectedIntegrationTrainsForThread(
    state,
    ctx,
    command.threadId,
    "new_turn_started",
    events,
  );
  if (triggerKind === "user") {
    for (const kind of ["repair_exhausted", "question", "adopt"] as const) {
      for (const dec of findPendingDecisionsByThreadAndKind(state, command.threadId, kind)) {
        if (kind === "adopt" && retainAuditSteer(state, ctx, dec, events)) continue;
        emitInvalidateDecision(ctx, dec, "superseded", "human_prompt_sent", events);
      }
    }
  }
  maybeReopenReadyArenaForThread(state, ctx, command.projectId, command.threadId, events);

  if (command.promoteTaskId) {
    const task = state.tasks[command.promoteTaskId];
    if (task && task.projectId === command.projectId && task.status === "queued") {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "task",
        aggregateId: task.id,
        eventType: "TaskUpserted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          task: {
            ...task,
            status: "in_progress",
            updatedAt: ctx.now,
          },
        },
      });
    }
  }

  // Architecture Invariant 1: START_TURN is strictly at-most-once, NEVER idempotent.
  outboxEffects.push({
    id: ctx.nextId(),
    projectId: command.projectId,
    effectType: "START_TURN",
    idempotencyClass: "at-most-once",
    payload: {
      threadId: command.threadId,
      turnId: command.turnId,
      userMessageId: command.userMessageId,
      text: prompt,
    },
  });

  if (triggerKind === "user") {
    const node = findPlanNode(state, thread.planId, thread.planNodeId);
    if (
      node?.assignedThreadId === thread.id &&
      (node.status === "blocked" || isAuditFixTarget(state, node))
    ) {
      const planReopened = resumePlanNode(state, ctx, node, "running", events);
      if (!planReopened) return finalizeDecision(state, events, outboxEffects);
      const nextState = launchReadyPlanNodes(
        applyEventsToState(state, events),
        ctx,
        command.projectId,
        node.planId,
        events,
        outboxEffects,
      );
      return { events, outboxEffects, nextState };
    }
  }
  return finalizeDecision(state, events, outboxEffects);
}

export function decideDispatchTurn(
  state: OrchestratorState,
  command: Extract<Command, { type: "DispatchTurn" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const turn = state.turns[command.turnId];
  if (!turn || turn.threadId !== command.threadId) {
    throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
  }
  assertTurnTransition(turn, "dispatched");
  const dispatchThread = state.threads[turn.threadId];
  const route: TurnExecutionRoute = command.executionEngine
    ? {
        executionEngine: command.executionEngine,
        executionModel: command.executionModel ?? null,
        executionEffort: command.executionEffort ?? null,
      }
    : dispatchThread
      ? executionRouteOf(dispatchThread)
      : {};
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: turnRepositoryId(state, command),
    aggregateKind: "turn",
    aggregateId: turn.id,
    eventType: "TurnDispatched",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      turnId: turn.id,
      threadId: turn.threadId,
      engineSessionId: command.engineSessionId,
      startCheckpointRef: command.startCheckpointRef ?? null,
      preambleBlobSha256: command.preambleBlobSha256 ?? null,
      ...route,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideStartTurnStreaming(
  state: OrchestratorState,
  command: Extract<Command, { type: "StartTurnStreaming" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const turn = state.turns[command.turnId];
  if (!turn || turn.threadId !== command.threadId) {
    throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
  }
  assertTurnTransition(turn, "streaming");
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: turn.id,
    eventType: "TurnStreaming",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { turnId: turn.id, threadId: turn.threadId },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideBtwRequested(
  state: OrchestratorState,
  command: Extract<Command, { type: "BtwRequested" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const coordThread = state.threads[command.coordinatorThreadId];
  if (coordThread?.role !== "coordinator" || coordThread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Coordinator thread ${command.coordinatorThreadId} not found in project ${command.projectId}`,
    );
  }
  if (state.threads[command.workerThreadId]) {
    throw new OrchestratorError(
      "ALREADY_EXISTS",
      `Worker thread ${command.workerThreadId} already exists`,
    );
  }

  const readOnly = command.readOnly === true;
  const engine = command.engine ?? project.defaultWorkerEngine;
  const trimmedText = command.text.trim();
  const title =
    command.title?.trim() ||
    (trimmedText.length > 0 ? trimmedText.slice(0, 60) : readOnly ? "Quick Answer" : "Side Task");

  const runningCount = countRunningWorkers(state, command.projectId);

  const fromThread = command.fromThreadId ? state.threads[command.fromThreadId] : undefined;
  if (command.fromThreadId && (!fromThread || fromThread.projectId !== command.projectId)) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Source thread ${command.fromThreadId} not found in project ${command.projectId}`,
    );
  }
  const fromCommit =
    command.fromCommit ??
    fromThread?.latestCheckpointRef ??
    (command.fromThreadId ? state.worktrees[command.fromThreadId]?.baseCommit : undefined) ??
    undefined;
  if (readOnly && command.fromThreadId && !fromCommit) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot launch read-only /btw forked from thread ${command.fromThreadId}: source thread has no checkpoint or base commit`,
    );
  }

  const repo = fromThread
    ? threadRepository(state, fromThread)
    : selectRepository(state, command.projectId, command.repoId);
  if (fromThread && command.repoId !== undefined && command.repoId !== (repo?.id ?? null)) {
    throw new OrchestratorError("INVALID_STATE", "A stacked worker must use the source repository");
  }
  const isAtCapacity =
    runningCount >= project.maxConcurrentWorkers ||
    (!readOnly && !!repo && hasActiveWriterOnFolder(state, repo.id));
  const workerStatus: ThreadStatus = isAtCapacity ? "queued" : "running";
  if (fromThread && (!repo || repo.kind === "folder"))
    throw new OrchestratorError("INVALID_STATE", "Stacking requires a Git checkpoint");
  const workerThread: Thread = {
    id: command.workerThreadId,
    repoId: repo?.id ?? null,
    projectId: command.projectId,
    role: "worker",
    origin: "btw",
    arenaGroupId: null,
    parentThreadId: command.coordinatorThreadId,
    forkFromSeq: null,
    title,
    preferredEngine: engine,
    preferredModel: command.model ?? null,
    preferredEffort: command.effort ?? null,
    status: workerStatus,
    readOnly,
    ...(repo && repo.kind !== "folder" && (!readOnly || fromCommit !== undefined)
      ? { requiresWorktree: true }
      : {}),
    ...(repo?.kind !== "folder" && readOnly && fromCommit !== undefined && command.fromThreadId
      ? { requiresDetachedWorktree: true }
      : {}),
    remindAt: null,
    remindNote: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: fromCommit ?? null,
    conflictThreadIds: [],
    repairAttemptsSinceUser: 0,
    pendingVerificationTurnId: null,
    planId: null,
    planNodeId: null,
    revision: 0,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  events.push({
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
  });

  if (!readOnly) {
    const task: TaskItem = {
      id: command.taskId ?? ctx.nextId(),
      projectId: command.projectId,
      title,
      assignedThreadId: workerThread.id,
      arenaGroupId: null,
      status: workerStatus === "running" ? "in_progress" : "queued",
      createdAt: ctx.now,
      updatedAt: ctx.now,
    };
    events.push({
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
    });
  }

  const chipOrdinal = getNextOrdinal(state, coordThread.id);
  const chip: BtwChipItem = {
    kind: "btwChip",
    id: command.chipId,
    threadId: coordThread.id,
    workerThreadId: workerThread.id,
    title,
    readOnly,
    engine,
    status: workerStatus,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: coordThread.id,
    eventType: "BtwSpawned",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { chip, ordinal: chipOrdinal },
  });

  // Invariant (docs/01 §2.2): `/btw` NEVER invokes a Coordinator turn and enqueues wakes=false
  const supersededItemIds = findCoalescableInboxIds(
    state,
    coordThread.id,
    "btw_spawned",
    workerThread.id,
  );
  const supersededSet = new Set(supersededItemIds);
  const pendingCount = countPendingInboxForThread(state, coordThread.id, supersededSet) + 1;
  const inboxItem: CoordinatorInboxItem = {
    id: command.inboxItemId ?? ctx.nextId(),
    projectId: command.projectId,
    threadId: coordThread.id,
    kind: "btw_spawned",
    refId: workerThread.id,
    refRev: 0,
    wakes: false,
    trustLevel: "trusted",
    status: "pending",
    deliveredTurnId: null,
    createdSeq: 0,
    summary: readOnly
      ? `Spawned read-only /btw "${title}" (${engine})`
      : `Spawned /btw worker "${title}" (${engine})`,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: coordThread.id,
    eventType: "InboxItemEnqueued",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { item: inboxItem, supersededItemIds, pendingCount },
  });

  if (!readOnly && repo && repo.kind !== "folder") {
    outboxEffects.push({
      id: ctx.nextId(),
      projectId: command.projectId,
      effectType: "CREATE_WORKTREE",
      idempotencyClass: "idempotent",
      payload: {
        threadId: workerThread.id,
        repoId: repo.id,
        baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
        ...(fromCommit !== undefined ? { fromCommit } : {}),
        ...(project.worktreeSetupScript !== null
          ? { setupScript: project.worktreeSetupScript }
          : {}),
      },
    });
  } else if (readOnly && fromCommit !== undefined && repo && repo.kind !== "folder") {
    outboxEffects.push({
      id: ctx.nextId(),
      projectId: command.projectId,
      effectType: "CREATE_WORKTREE",
      idempotencyClass: "idempotent",
      payload: {
        threadId: workerThread.id,
        repoId: repo.id,
        baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
        detached: true,
        fromCommit,
      },
    });
  }

  if (!isAtCapacity) {
    const initialTurn: Turn = {
      id: command.initialTurnId,
      threadId: workerThread.id,
      engineSessionId: null,
      triggerKind: "user",
      trustLevel: "trusted",
      status: "requested",
      ordinal: getNextTurnOrdinal(state, command.workerThreadId),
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
      text: command.text,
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
        text: command.text,
      },
    });
  }

  return finalizeDecision(state, events, outboxEffects);
}

export function decideForkThread(
  state: OrchestratorState,
  command: Extract<Command, { type: "ForkThread" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  const sourceThread = state.threads[command.sourceThreadId];
  if (!sourceThread || sourceThread.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Source thread ${command.sourceThreadId} not found in project ${command.projectId}`,
    );
  }
  if (state.threads[command.newThreadId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Thread ${command.newThreadId} already exists`);
  }

  if (sourceThread.role === "chat")
    throw new OrchestratorError(
      "INVALID_STATE",
      "Fork workers from the project coordinator or a worker.",
    );

  const fromCommit =
    command.fromSeq !== undefined
      ? (command.fromCommit ?? undefined)
      : (command.fromCommit ?? sourceThread.latestCheckpointRef ?? undefined);
  const repo = threadRepository(state, sourceThread);
  if (command.fromSeq !== undefined && !fromCommit && repo && repo.kind !== "folder") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot fork thread ${command.sourceThreadId} from sequence ${command.fromSeq}: no checkpoint or base commit found at or before seq ${command.fromSeq}`,
    );
  }
  const engine = command.engine ?? sourceThread.preferredEngine;
  const title = command.title?.trim() || `Fork: ${sourceThread.title}`;

  const forkedThread: Thread = {
    ...(repo && repo.kind !== "folder" ? { requiresWorktree: true } : {}),
    repoId: repo?.id ?? null,
    id: command.newThreadId,
    projectId: command.projectId,
    role: "worker",
    origin: "fork",
    arenaGroupId: null,
    parentThreadId: sourceThread.id,
    forkFromSeq: command.fromSeq ?? null,
    title,
    preferredEngine: engine,
    preferredModel: command.model ?? sourceThread.preferredModel,
    preferredEffort: command.effort ?? sourceThread.preferredEffort,
    status: "idle",
    remindAt: null,
    remindNote: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary:
      command.fromSeq !== undefined ? null : sourceThread.latestCheckpointSummary,
    latestCheckpointRef: fromCommit ?? null,
    conflictThreadIds: [],
    repairAttemptsSinceUser: 0,
    pendingVerificationTurnId: null,
    planId: null,
    planNodeId: null,
    revision: 0,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: repo?.id ?? null,
    aggregateKind: "thread",
    aggregateId: forkedThread.id,
    eventType: "ThreadCreated",
    eventVersion: 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { thread: forkedThread },
  });

  const task: TaskItem = {
    id: command.taskId ?? ctx.nextId(),
    projectId: command.projectId,
    title,
    assignedThreadId: forkedThread.id,
    arenaGroupId: null,
    status: "queued",
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };
  events.push({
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
  });

  if (repo && repo.kind !== "folder") {
    outboxEffects.push({
      id: ctx.nextId(),
      projectId: command.projectId,
      effectType: "CREATE_WORKTREE",
      idempotencyClass: "idempotent",
      payload: {
        threadId: forkedThread.id,
        repoId: repo.id,
        baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
        ...(fromCommit !== undefined ? { fromCommit } : {}),
        ...(project.worktreeSetupScript !== null
          ? { setupScript: project.worktreeSetupScript }
          : {}),
      },
    });
  }

  return finalizeDecision(state, events, outboxEffects);
}
