import type { DomainEvent, Thread, ThreadStatus, VerificationRun } from "@anyprojects/contracts";
import {
  buildBlockingScope,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  findLatestTurnForThread,
  findPendingDecisionBySourceRef,
  hasInflightVerificationForThread,
} from "../evidence.js";
import {
  findAssignedTask,
  hasOtherActiveTurnForThread,
  makeThreadStatusEvent,
} from "./state-helpers.js";
import { getStateIndex } from "./state-index.js";
import type { DecisionContext, OrchestratorState } from "./types.js";

export function maybeReopenReadyArenaForThread(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  threadId: string,
  events: DomainEvent[],
): void {
  const thread = state.threads[threadId];
  if (!thread?.arenaGroupId) {
    return;
  }
  const arena = state.arenas[thread.arenaGroupId];
  if (arena?.status !== "ready") {
    return;
  }
  const existingAdopt = findPendingDecisionBySourceRef(state, "adopt", arena.id);
  if (existingAdopt) {
    emitInvalidateDecision(ctx, existingAdopt, "superseded", "arena_reopened", events);
  }
  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId: arena.repoId ?? null,
    aggregateKind: "arena",
    aggregateId: arena.id,
    eventType: "ArenaUpdated",
    eventVersion: 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      arena: {
        ...arena,
        status: "running",
        updatedAt: ctx.now,
      },
    },
  });
}

export function maybeEmitArenaReadyEvent(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  updatedThreadId: string,
  updatedStatus: ThreadStatus,
  events: DomainEvent[],
  endingTurnId?: string,
  excludeVerificationRunId?: string,
): void {
  const thread = state.threads[updatedThreadId];
  if (!thread?.arenaGroupId) {
    return;
  }
  const arena = state.arenas[thread.arenaGroupId];
  if (arena?.status !== "running") {
    return;
  }
  const isSettled = (status: ThreadStatus): boolean =>
    status === "completed" ||
    status === "failed" ||
    status === "blocked" ||
    status === "needs_input" ||
    status === "reminded" ||
    status === "idle" ||
    status === "archived";

  const allSettled = arena.workerThreadIds.every((tid) => {
    const t = state.threads[tid];
    const st = tid === updatedThreadId ? updatedStatus : t?.status;
    return (
      st !== undefined &&
      isSettled(st) &&
      !hasOtherActiveTurnForThread(state, tid, endingTurnId) &&
      (t?.pendingVerificationTurnId ?? null) === null &&
      !hasInflightVerificationForThread(state, tid, excludeVerificationRunId)
    );
  });
  if (allSettled) {
    events.push({
      eventId: ctx.nextId(),
      projectId,
      repoId: arena.repoId ?? null,
      aggregateKind: "arena",
      aggregateId: arena.id,
      eventType: "ArenaUpdated",
      eventVersion: 2,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        arena: {
          ...arena,
          status: "ready",
          updatedAt: ctx.now,
        },
      },
    });
    if (!findPendingDecisionBySourceRef(state, "adopt", arena.id)) {
      emitUpsertDecisionEvent(
        ctx,
        {
          id: ctx.nextId(),
          projectId,
          threadId: null,
          kind: "adopt",
          status: "pending",
          trustLevel: "trusted",
          sourceRefId: arena.id,
          riskLevel: "low",
          reason: "arena_ready",
          question: `Arena "${arena.title}" is ready. Select winner to adopt?`,
          options: [
            ...arena.workerThreadIds.map((wid) => ({
              id: `adopt:${wid}`,
              label: `Adopt ${state.threads[wid]?.title ?? wid}`,
              riskLevel: "low" as const,
              action: "adopt",
            })),
            {
              id: "discard",
              label: "Discard arena",
              riskLevel: "medium",
              action: "discard",
            },
          ],
          recommendedOptionId: null,
          evidence: { summary: `${arena.workerThreadIds.length} arena candidates ready` },
          blockingScope: buildBlockingScope(state, projectId, [...arena.workerThreadIds]),
          defaultOnIdle: "hold_blocked_continue_others",
          chosenOptionId: null,
          responseNote: null,
          createdAt: ctx.now,
          resolvedAt: null,
        },
        events,
      );
    }
  }
}

export function isUnsettledArenaParticipant(state: OrchestratorState, thread: Thread): boolean {
  if (!thread.arenaGroupId) {
    return false;
  }
  const arena = state.arenas[thread.arenaGroupId];
  return arena !== undefined && arena.status !== "adopted" && arena.status !== "discarded";
}

export function isWorkerThreadAdopted(
  state: OrchestratorState,
  projectId: string,
  thread: Thread,
): boolean {
  const latestTurn = findLatestTurnForThread(state, thread.id);
  const lastWorkAt = latestTurn ? Math.max(latestTurn.startedAt, latestTurn.endedAt ?? 0) : 0;
  const currentCheckpointRef = thread.latestCheckpointRef ?? latestTurn?.endCheckpointRef ?? null;
  const task = findAssignedTask(state, projectId, thread.id);
  if (task?.status === "merged" && task.updatedAt >= lastWorkAt) {
    return true;
  }
  if (thread.arenaGroupId) {
    const arena = state.arenas[thread.arenaGroupId];
    if (
      arena?.status === "adopted" &&
      arena.winnerThreadId === thread.id &&
      (!task || task.status === "merged") &&
      (state.prs[thread.id]?.length ?? 0) === 0 &&
      arena.updatedAt >= lastWorkAt
    ) {
      return true;
    }
  }
  for (const decId in state.decisions) {
    const dec = state.decisions[decId];
    if (
      dec &&
      dec.kind === "adopt" &&
      dec.status === "resolved" &&
      dec.threadId === thread.id &&
      (dec.chosenOptionId === "merge" || dec.chosenOptionId === "merge_local") &&
      (dec.resolvedAt ?? dec.createdAt) >= lastWorkAt
    ) {
      const runId = dec.evidence?.verificationRunId ?? dec.sourceRefId;
      const run = runId ? state.verificationRuns[runId] : undefined;
      if (run && currentCheckpointRef !== null && run.checkpointRef !== currentCheckpointRef) {
        continue;
      }
      return true;
    }
  }
  for (const trainId in state.integrationTrains) {
    const train = state.integrationTrains[trainId];
    if (
      train &&
      train.projectId === projectId &&
      train.status === "adopted" &&
      train.adoptedCommit !== null &&
      train.prUrl === null &&
      train.updatedAt >= lastWorkAt
    ) {
      const member = train.members.find((m) => m.threadId === thread.id);
      if (
        member &&
        (currentCheckpointRef === null || member.checkpointRef === currentCheckpointRef)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isThreadAdopted(
  state: OrchestratorState,
  projectId: string,
  thread: Thread,
  run: VerificationRun,
): boolean {
  const task = findAssignedTask(state, projectId, thread.id);
  if (task?.status === "merged") {
    return true;
  }
  if (thread.arenaGroupId) {
    const arena = state.arenas[thread.arenaGroupId];
    if (arena?.status === "adopted" && arena.winnerThreadId === thread.id) {
      return true;
    }
  }
  for (const decId in state.decisions) {
    const dec = state.decisions[decId];
    if (
      dec &&
      dec.kind === "adopt" &&
      dec.status === "resolved" &&
      dec.threadId === thread.id &&
      (dec.chosenOptionId === "merge" || dec.chosenOptionId === "merge_local") &&
      (dec.sourceRefId === run.id || dec.evidence?.verificationRunId === run.id)
    ) {
      return true;
    }
  }
  for (const trainId in state.integrationTrains) {
    const train = state.integrationTrains[trainId];
    if (
      train &&
      train.projectId === projectId &&
      train.status === "adopted" &&
      train.adoptedCommit !== null &&
      train.members.some((m) => m.threadId === thread.id)
    ) {
      return true;
    }
  }
  return false;
}

export function emitThreadsAndTasksMerged(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  threadIds: readonly string[],
  events: DomainEvent[],
): void {
  const seenThreads = new Set<string>();
  const seenTasks = new Set<string>();
  for (const threadId of threadIds) {
    if (seenThreads.has(threadId)) {
      continue;
    }
    seenThreads.add(threadId);
    const thread = state.threads[threadId];
    if (thread && thread.status !== "archived" && thread.status !== "completed") {
      events.push(makeThreadStatusEvent(ctx, projectId, thread.id, "completed"));
    }
    const assignedTaskIds = getStateIndex(state).taskIdsByAssignedThread.get(threadId);
    if (assignedTaskIds) {
      for (const taskId of assignedTaskIds) {
        const task = state.tasks[taskId];
        if (
          task &&
          task.projectId === projectId &&
          task.assignedThreadId === threadId &&
          !seenTasks.has(task.id) &&
          task.status !== "merged" &&
          task.status !== "cancelled"
        ) {
          seenTasks.add(task.id);
          events.push({
            eventId: ctx.nextId(),
            projectId,
            repoId: null,
            aggregateKind: "task",
            aggregateId: task.id,
            eventType: "TaskUpserted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              task: { ...task, status: "merged", updatedAt: ctx.now },
            },
          });
        }
      }
    }
  }
}
