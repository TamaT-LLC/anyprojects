import {
  type ArenaGroup,
  type Command,
  type DomainEvent,
  type EngineId,
  isPermissionMode,
  type MessageItem,
  type OutboxEffect,
  type Permission,
  type TaskItem,
  type Thread,
  type ThreadStatus,
  type Turn,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildPermissionDecisionFromAcp,
  emitResolveDecisionEvent,
  emitUpsertDecisionEvent,
  findPendingDecisionBySourceRef,
} from "../evidence.js";
import { isTurnActive } from "../turn-status.js";
import { finalizeDecision } from "./apply-events.js";
import { emitAdoptedRoutingOutcomes } from "./routing.js";
import {
  countRunningWorkers,
  executionRouteOf,
  findActiveTurnForThread,
  findAssignedTask,
  getNextTurnOrdinal,
  hasThreadStartedExecution,
  makeThreadStatusEvent,
  selectArenaRepository,
} from "./state-helpers.js";
import { getStateIndex } from "./state-index.js";
import { findTurnSubscriptionId } from "./subscriptions.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

export function decideStartArena(
  state: OrchestratorState,
  command: Extract<Command, { type: "StartArena" }>,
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
  if (sourceThread.role === "chat")
    throw new OrchestratorError(
      "INVALID_STATE",
      "Open a comparison from the coordinator or a worker",
    );
  if (command.dedupKey) {
    if (
      getStateIndex(state).arenaIdByProjectDedupKey.get(command.projectId)?.has(command.dedupKey)
    ) {
      return { events: [], outboxEffects: [], nextState: state };
    }
  }
  if (state.arenas[command.arenaGroupId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Arena ${command.arenaGroupId} already exists`);
  }
  if (command.engines.length === 0) {
    throw new OrchestratorError("INVALID_STATE", "StartArena requires at least one engine");
  }
  if (
    command.workerThreadIds.length !== command.engines.length ||
    command.initialTurnIds.length !== command.engines.length ||
    command.initialUserMessageIds.length !== command.engines.length
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "StartArena workerThreadIds, initialTurnIds, and initialUserMessageIds must match engines length",
    );
  }
  for (const workerId of command.workerThreadIds) {
    if (state.threads[workerId]) {
      throw new OrchestratorError("ALREADY_EXISTS", `Worker thread ${workerId} already exists`);
    }
  }

  const sourceTurnId =
    command.sourceTurnId ?? findActiveTurnForThread(state, command.sourceThreadId)?.id;
  const sourceTurn = sourceTurnId ? state.turns[sourceTurnId] : undefined;
  const isUntrusted = command.trustLevel === "untrusted" || sourceTurn?.trustLevel === "untrusted";
  if (isUntrusted) {
    if (
      !sourceTurn ||
      sourceTurn.threadId !== command.sourceThreadId ||
      !isTurnActive(sourceTurn.status)
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        "Cannot gate untrusted StartArena without an active source turn on the source thread",
      );
    }
  }

  const repo = selectArenaRepository(state, command.projectId, command.repoId, sourceThread.repoId);
  if (repo && !command.baseCommit.trim() && !command.baseBranch?.trim())
    throw new OrchestratorError("INVALID_STATE", "Git Compare requires a base commit or branch");
  if (!repo && (command.baseCommit !== "" || command.baseRemoteRef || command.baseBranch))
    throw new OrchestratorError("INVALID_STATE", "Workspace Compare cannot use a Git checkpoint");
  const arena: ArenaGroup = {
    id: command.arenaGroupId,
    repoId: repo?.id ?? null,
    projectId: command.projectId,
    title: command.title,
    prompt: command.prompt,
    baseCommit: command.baseCommit,
    contextVersion: command.contextVersion,
    ...(command.contextSnapshotSha256
      ? { contextSnapshotSha256: command.contextSnapshotSha256 }
      : {}),
    sourceThreadId: command.sourceThreadId,
    sourceSeq: command.sourceSeq,
    engines: [...command.engines],
    workerThreadIds: [...command.workerThreadIds],
    status: "running",
    winnerThreadId: null,
    ...(command.dedupKey ? { dedupKey: command.dedupKey } : {}),
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: arena.repoId ?? null,
    aggregateKind: "arena",
    aggregateId: arena.id,
    eventType: "ArenaStarted",
    eventVersion: 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { arena },
  });

  let availableSlots = isUntrusted
    ? 0
    : Math.max(0, project.maxConcurrentWorkers - countRunningWorkers(state, command.projectId));

  for (let idx = 0; idx < command.engines.length; idx += 1) {
    const engine = command.engines[idx] as EngineId;
    const workerThreadId = command.workerThreadIds[idx] as string;
    const initialTurnId = command.initialTurnIds[idx] as string;
    const initialUserMessageId = command.initialUserMessageIds[idx] as string;
    const taskId = command.taskIds?.[idx] ?? ctx.nextId();
    const workerTitle = `${command.title} [${engine}]`;
    const canRunImmediately = !isUntrusted && availableSlots > 0;
    const workerStatus: ThreadStatus = isUntrusted
      ? "awaiting_permission"
      : canRunImmediately
        ? "running"
        : "queued";
    if (canRunImmediately) {
      availableSlots -= 1;
    }

    const workerThread: Thread = {
      id: workerThreadId,
      repoId: repo?.id ?? null,
      requiresWorktree: !!repo,
      projectId: command.projectId,
      role: "worker",
      origin: "arena",
      permissionMode:
        !isUntrusted && isPermissionMode(command.permissionMode) ? command.permissionMode : null,
      arenaGroupId: arena.id,
      parentThreadId: command.sourceThreadId,
      forkFromSeq: command.sourceSeq,
      title: workerTitle,
      preferredEngine: engine,
      preferredModel: null,
      preferredEffort: null,
      status: workerStatus,
      remindAt: null,
      remindNote: null,
      finishSummary: null,
      finishNextSteps: null,
      latestCheckpointSummary: null,
      latestCheckpointRef: command.baseCommit || null,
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
      id: taskId,
      projectId: command.projectId,
      title: workerTitle,
      assignedThreadId: workerThread.id,
      arenaGroupId: arena.id,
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
    );

    if (!isUntrusted && repo) {
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "CREATE_WORKTREE",
        idempotencyClass: "idempotent",
        payload: {
          threadId: workerThread.id,
          repoId: repo.id,
          baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
          ...(command.baseRemoteRef ? { baseRemoteRef: command.baseRemoteRef } : {}),
          ...(command.baseCommit ? { fromCommit: command.baseCommit } : {}),
          ...(project.worktreeSetupScript !== null
            ? { setupScript: project.worktreeSetupScript }
            : {}),
        },
      });
    }

    if (canRunImmediately) {
      const initialTurn: Turn = {
        id: initialTurnId,
        threadId: workerThread.id,
        engineSessionId: null,
        triggerKind: "user",
        trustLevel: "trusted",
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
        id: initialUserMessageId,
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

  if (isUntrusted && sourceTurnId) {
    const permId = command.permissionId ?? ctx.nextId();
    const arenaSubscriptionId = findTurnSubscriptionId(state, sourceTurnId);
    const arenaPromptExcerpt = command.prompt.replace(/\s+/g, " ").trim().slice(0, 240);
    const permission: Permission = {
      id: permId,
      threadId: command.sourceThreadId,
      turnId: sourceTurnId,
      engineGeneration: 0,
      acpRequestId: `mcp:fork_arena:${arena.id}`,
      toolName: "fork_arena",
      toolKind: "mcp_fork_arena",
      inputSummary: `Approve untrusted Arena "${command.title}" (${command.engines.join(", ")}, ${repo?.rootPath ?? "isolated workspace"}): ${arenaPromptExcerpt}`,
      status: "pending",
      createdAt: ctx.now,
      resolvedAt: null,
      trustLevel: "untrusted",
      origin: "mcp_fork_arena",
      ...(arenaSubscriptionId ? { subscriptionId: arenaSubscriptionId } : {}),
      escalationReason: { code: "untrusted_turn" },
    };
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: repo?.id ?? null,
      aggregateKind: "turn",
      aggregateId: sourceTurnId,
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
  }

  return finalizeDecision(state, events, outboxEffects);
}

export function decideArenaAdoption(
  state: OrchestratorState,
  command: Extract<Command, { type: "AdoptArenaWinner" | "FinalizeArenaAdoption" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const arena = state.arenas[command.arenaGroupId];
  if (!arena || arena.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Arena ${command.arenaGroupId} not found in project ${command.projectId}`,
    );
  }
  // Invariant: unique winner & irreversible adoption — reject double adoption!
  if (arena.status === "adopted" || arena.winnerThreadId !== null) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Arena ${arena.id} has already been adopted (winner=${arena.winnerThreadId})`,
    );
  }
  if (arena.status === "discarded") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Arena ${arena.id} was discarded and cannot be adopted`,
    );
  }
  if (!arena.workerThreadIds.includes(command.winnerThreadId)) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${command.winnerThreadId} is not a participant of arena ${arena.id}`,
    );
  }
  const winnerActiveTurn = findActiveTurnForThread(state, command.winnerThreadId);
  if (winnerActiveTurn) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot adopt Arena winner ${command.winnerThreadId} while turn ${winnerActiveTurn.id} is still active (${winnerActiveTurn.status})`,
    );
  }
  const winnerThread = state.threads[command.winnerThreadId];
  if (!hasThreadStartedExecution(state, command.winnerThreadId)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot adopt Arena winner ${command.winnerThreadId} before execution starts (status=${winnerThread?.status ?? "missing"})`,
    );
  }

  if (
    arena.repoId === null &&
    (arena.baseCommit !== "" ||
      winnerThread?.repoId !== null ||
      winnerThread.status !== "completed" ||
      winnerThread.origin !== "arena" ||
      winnerThread.projectId !== arena.projectId ||
      winnerThread.arenaGroupId !== arena.id ||
      winnerThread.requiresWorktree ||
      state.worktrees[winnerThread.id] ||
      command.strategy === "pr" ||
      (command.type === "FinalizeArenaAdoption" &&
        (command.adoptedCommit !== undefined ||
          command.mergedIntoBranch !== undefined ||
          command.prUrl !== undefined)))
  )
    throw new OrchestratorError("INVALID_STATE", "Select a completed isolated workspace result");
  const loserThreadIds = arena.workerThreadIds.filter((tid) => tid !== command.winnerThreadId);
  const updatedArena: ArenaGroup = {
    ...arena,
    status: "adopted",
    winnerThreadId: command.winnerThreadId,
    updatedAt: ctx.now,
  };
  const strategy: "merge" | "pr" =
    command.type === "AdoptArenaWinner"
      ? (command.strategy ?? "merge")
      : (command.strategy ?? (command.prUrl ? "pr" : "merge"));

  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: arena.repoId ?? null,
    aggregateKind: "arena",
    aggregateId: arena.id,
    eventType: "ArenaWinnerAdopted",
    eventVersion: 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      arena: updatedArena,
      winnerThreadId: command.winnerThreadId,
      loserThreadIds,
      strategy: arena.repoId === null ? "workspace" : strategy,
      ...(command.type === "FinalizeArenaAdoption" && command.adoptedCommit !== undefined
        ? { adoptedCommit: command.adoptedCommit }
        : {}),
      ...(command.type === "FinalizeArenaAdoption" && command.mergedIntoBranch !== undefined
        ? { mergedIntoBranch: command.mergedIntoBranch }
        : {}),
      ...(command.type === "FinalizeArenaAdoption" && command.prUrl !== undefined
        ? { prUrl: command.prUrl }
        : {}),
    },
  });
  const pendingArenaAdopt = findPendingDecisionBySourceRef(state, "adopt", arena.id);
  if (pendingArenaAdopt) {
    emitResolveDecisionEvent(
      ctx,
      pendingArenaAdopt,
      `adopt:${command.winnerThreadId}`,
      null,
      false,
      events,
    );
  }

  // Mark winner thread completed and update its task
  if (winnerThread && winnerThread.status !== "completed") {
    events.push(makeThreadStatusEvent(ctx, command.projectId, winnerThread.id, "completed"));
  }
  const winnerTask = findAssignedTask(state, command.projectId, command.winnerThreadId);
  if (winnerTask) {
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: null,
      aggregateKind: "task",
      aggregateId: winnerTask.id,
      eventType: "TaskUpserted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        task: {
          ...winnerTask,
          status: strategy === "merge" ? "merged" : "review",
          updatedAt: ctx.now,
        },
      },
    });
  }

  // Archive all losing Arena workers and schedule REMOVE_WORKTREE cleanup
  for (const loserId of loserThreadIds) {
    const loserThread = state.threads[loserId];
    if (loserThread && loserThread.status !== "archived") {
      events.push(makeThreadStatusEvent(ctx, command.projectId, loserId, "archived"));
    }
    const loserTask = findAssignedTask(state, command.projectId, loserId);
    if (loserTask && loserTask.status !== "cancelled") {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "task",
        aggregateId: loserTask.id,
        eventType: "TaskUpserted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          task: {
            ...loserTask,
            status: "cancelled",
            updatedAt: ctx.now,
          },
        },
      });
    }
    const loserWt = state.worktrees[loserId];
    const repoId = loserWt?.repoId ?? loserThread?.repoId;
    if (repoId) {
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "REMOVE_WORKTREE",
        idempotencyClass: "idempotent",
        payload: {
          threadId: loserId,
          repoId,
          force: true,
          ...(loserWt?.branchName ? { branchName: loserWt.branchName } : {}),
          ...(loserWt?.worktreePath ? { worktreePath: loserWt.worktreePath } : {}),
        },
      });
    }
  }

  emitAdoptedRoutingOutcomes(state, ctx, command.projectId, [command.winnerThreadId], events);
  return finalizeDecision(state, events, outboxEffects);
}

export function decideDiscardArena(
  state: OrchestratorState,
  command: Extract<Command, { type: "DiscardArena" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const arena = state.arenas[command.arenaGroupId];
  if (!arena || arena.projectId !== command.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Arena ${command.arenaGroupId} not found in project ${command.projectId}`,
    );
  }
  if (arena.status === "adopted") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Arena ${arena.id} has already been adopted and cannot be discarded`,
    );
  }
  if (arena.status === "discarded") {
    throw new OrchestratorError("INVALID_STATE", `Arena ${arena.id} is already discarded`);
  }

  const updatedArena: ArenaGroup = {
    ...arena,
    status: "discarded",
    winnerThreadId: null,
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: arena.repoId ?? null,
    aggregateKind: "arena",
    aggregateId: arena.id,
    eventType: "ArenaDiscarded",
    eventVersion: 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      arena: updatedArena,
      archivedThreadIds: [...arena.workerThreadIds],
    },
  });
  const pendingArenaAdopt = findPendingDecisionBySourceRef(state, "adopt", arena.id);
  if (pendingArenaAdopt) {
    emitResolveDecisionEvent(ctx, pendingArenaAdopt, "discard", null, false, events);
  }

  for (const workerId of arena.workerThreadIds) {
    const workerThread = state.threads[workerId];
    if (workerThread && workerThread.status !== "archived") {
      events.push(makeThreadStatusEvent(ctx, command.projectId, workerId, "archived"));
    }
    const task = findAssignedTask(state, command.projectId, workerId);
    if (task && task.status !== "cancelled") {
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
            status: "cancelled",
            updatedAt: ctx.now,
          },
        },
      });
    }
    const workerWt = state.worktrees[workerId];
    const repoId = workerWt?.repoId ?? workerThread?.repoId;
    if (repoId) {
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "REMOVE_WORKTREE",
        idempotencyClass: "idempotent",
        payload: {
          threadId: workerId,
          repoId,
          force: true,
          ...(workerWt?.branchName ? { branchName: workerWt.branchName } : {}),
          ...(workerWt?.worktreePath ? { worktreePath: workerWt.worktreePath } : {}),
        },
      });
    }
  }

  return finalizeDecision(state, events, outboxEffects);
}
