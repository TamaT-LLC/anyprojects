import {
  type Command,
  type DomainEvent,
  isHidden,
  type QueuedThreadPrompt,
  type Thread,
  type ThreadStartupState,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import { findLatestTurnForThread } from "../evidence.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import { findActiveTurnForThread } from "./state-helpers.js";
import type { DecisionContext, DecisionResult, OrchestratorState } from "./types.js";

function base(ctx: DecisionContext, thread: Thread) {
  return {
    eventId: ctx.nextId(),
    projectId: thread.projectId,
    repoId: null,
    aggregateKind: "thread" as const,
    aggregateId: thread.id,
    eventVersion: 1 as const,
    commandId: ctx.commandId,
    createdAt: ctx.now,
  };
}
export function promptChanged(
  ctx: DecisionContext,
  thread: Thread,
  queuedPrompt: QueuedThreadPrompt | null,
): DomainEvent {
  return {
    ...base(ctx, thread),
    eventType: "ThreadNextPromptChanged",
    payload: { threadId: thread.id, queuedPrompt },
  };
}
function startupChanged(
  ctx: DecisionContext,
  thread: Thread,
  startup: ThreadStartupState | null,
): DomainEvent {
  return {
    ...base(ctx, thread),
    eventType: "ThreadStartupChanged",
    payload: { threadId: thread.id, startup },
  };
}
export function decideThreadDelivery(
  state: OrchestratorState,
  command: Extract<
    Command,
    { type: "RecordThreadStartup" | "ClearQueuedThreadPrompt" | "HoldQueuedThreadPrompt" }
  >,
  ctx: DecisionContext,
) {
  const thread = state.threads[command.threadId];
  if (!thread || thread.projectId !== command.projectId || thread.status === "archived")
    throw new OrchestratorError("NOT_FOUND", "Thread unavailable");
  if (command.type === "HoldQueuedThreadPrompt") {
    // 自動送信と取消、手動送信が競合した場合は新しい予約に触れない。
    const queued = thread.queuedPrompt;
    if (queued?.id !== command.queuedPromptId || queued.phase !== "ready")
      return finalizeDecision(state, [], []);
    return finalizeDecision(
      state,
      [promptChanged(ctx, thread, { ...queued, phase: "held", updatedAt: ctx.now })],
      [],
    );
  }
  if (command.type === "ClearQueuedThreadPrompt") {
    if (!thread.queuedPrompt || thread.queuedPrompt.id !== command.queuedPromptId)
      throw new OrchestratorError("INVALID_STATE", "予約が変更されました");
    return finalizeDecision(state, [promptChanged(ctx, thread, null)], []);
  }
  if (
    thread.role !== "worker" ||
    (thread.startup?.phase === command.startup?.phase && command.startup?.phase !== "launch_failed")
  )
    return finalizeDecision(state, [], []);
  return finalizeDecision(state, [startupChanged(ctx, thread, command.startup)], []);
}

// 正常完了だけが自動送信を解禁する。中断後の予約を別ターンの完了で復活させない。
export function settleThreadDelivery(
  state: OrchestratorState,
  result: DecisionResult,
  ctx: DecisionContext,
): DecisionResult {
  const extra: DomainEvent[] = [];
  const hidden = new Set<string>();
  for (const event of result.events) {
    if (event.eventType === "ThreadStatusChanged" && event.payload.status === "archived")
      hidden.add(event.payload.threadId);
    if (event.eventType === "LibraryItemChanged" && event.payload.library.status !== "active") {
      const target = event.payload.target;
      if ("threadId" in target) hidden.add(target.threadId);
      else
        for (const thread of Object.values(result.nextState.threads)) {
          if (
            thread.projectId === event.projectId &&
            (target.kind === "project" || thread.arenaGroupId === target.arenaGroupId)
          )
            hidden.add(thread.id);
        }
    }
    // 同時実行枠待ちでの起動失敗・取消には TurnFailed が存在しない。
    if (event.eventType === "ThreadStatusChanged" && event.payload.status === "failed") {
      const thread = state.threads[event.payload.threadId];
      if (thread?.status === "queued" && thread.queuedPrompt?.phase === "waiting")
        extra.push(
          promptChanged(ctx, thread, { ...thread.queuedPrompt, phase: "held", updatedAt: ctx.now }),
        );
    }
    if (event.eventType === "ChatMoved") {
      const thread = result.nextState.threads[event.payload.threadId];
      if (thread?.queuedPrompt)
        extra.push(
          promptChanged(ctx, thread, {
            ...thread.queuedPrompt,
            projectId: thread.projectId,
            updatedAt: ctx.now,
          }),
        );
    }
    if (event.eventType === "TurnRequested") {
      // 枠待ち中に完了したセットアップの終了コードは初回起動でも残す。
      const thread = state.threads[event.payload.turn.threadId];
      if (
        thread?.startup?.phase === "launch_failed" &&
        (thread.startup.reason !== "setup" || findLatestTurnForThread(state, thread.id))
      )
        extra.push(startupChanged(ctx, thread, null));
    }
    if (
      event.eventType !== "TurnCompleted" &&
      event.eventType !== "TurnInterrupted" &&
      event.eventType !== "TurnFailed" &&
      event.eventType !== "TurnDispatched"
    )
      continue;
    const thread = result.nextState.threads[event.payload.threadId];
    if (!thread || thread.status === "archived" || isHidden(thread)) continue;
    const queued = thread.queuedPrompt;
    if (queued?.phase === "waiting" && event.eventType !== "TurnDispatched") {
      extra.push(
        promptChanged(ctx, thread, {
          ...queued,
          phase: event.eventType === "TurnCompleted" ? "ready" : "held",
          updatedAt: ctx.now,
        }),
      );
    }
    if (thread.role !== "worker") continue;
    if (
      event.eventType === "TurnFailed" &&
      state.turns[event.payload.turnId]?.status === "requested"
    ) {
      if (thread.startup?.phase !== "launch_failed" || thread.startup.reason === "setup")
        extra.push(startupChanged(ctx, thread, { phase: "launch_failed", reason: "engine" }));
    } else if (
      thread.startup &&
      thread.startup.phase !== "launch_failed" &&
      findActiveTurnForThread(result.nextState, thread.id)?.status !== "requested"
    )
      extra.push(startupChanged(ctx, thread, null));
  }
  for (const id of hidden) {
    const thread = result.nextState.threads[id];
    if (thread?.queuedPrompt) extra.push(promptChanged(ctx, thread, null));
    if (thread?.startup) extra.push(startupChanged(ctx, thread, null));
  }
  return extra.length
    ? {
        ...result,
        events: [...result.events, ...extra],
        nextState: applyEventsToState(result.nextState, extra),
      }
    : result;
}
