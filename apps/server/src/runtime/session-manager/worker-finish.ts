import { findLatestTurnForThread } from "../../orchestrator/evidence.js";
import {
  folderWriterBusy,
  hasActiveBackgroundChild,
  OrchestratorError,
} from "../../orchestrator/state-machine.js";
import type { TurnTriggerKind } from "./contracts.js";
import type { SessionRuntime } from "./runtime.js";
import { refreshIdleSessions } from "./session-pool.js";

const WORKER_FINISH_NUDGE_PROMPT =
  "You ended your turn without calling the required `finish` MCP tool. Please call `finish({ status: 'done' | 'blocked' | 'needs_input', summary, nextSteps? })` now to report your outcome to the Coordinator.";

export function resumeDeferredWorkerNudges(runtime: SessionRuntime, projectId?: string): void {
  if (runtime.deferredWorkerNudges.size === 0) return;
  const state = runtime.commandQueue.getState();
  for (const nudge of [...runtime.deferredWorkerNudges.values()]) {
    if (projectId && projectId !== nudge.projectId) continue;
    const thread = state.threads[nudge.threadId];
    if (thread && folderWriterBusy(state, thread)) continue;
    runtime.deferredWorkerNudges.delete(nudge.threadId);
    if (
      thread?.role !== "worker" ||
      thread.status === "archived" ||
      runtime.commandQueue.hasActiveTurnForThread(thread.id) ||
      findLatestTurnForThread(state, thread.id)?.id !== nudge.turnId
    ) {
      runtime.workerFinishCalledTurns.delete(nudge.turnId);
      if (!runtime.activeTurns.has(nudge.threadId)) {
        runtime.workerFinishCalledThreads.delete(nudge.threadId);
      }
      continue;
    }
    void handleWorkerEndTurnFinishCheck(
      runtime,
      nudge.projectId,
      thread.id,
      nudge.turnId,
      nudge.triggerKind,
      nudge.trustLevel,
    );
  }
  refreshIdleSessions(runtime);
}

export async function handleWorkerEndTurnFinishCheck(
  runtime: SessionRuntime,
  projectId: string,
  threadId: string,
  turnId: string,
  triggerKind: TurnTriggerKind,
  trustLevel: "trusted" | "untrusted",
): Promise<void> {
  const latestThread = runtime.commandQueue.getState().threads[threadId];
  const finishCalled =
    runtime.workerFinishCalledTurns.has(turnId) ||
    latestThread?.queuedPrompt?.phase === "ready" ||
    runtime.commandQueue.hasActiveTurnForThread(threadId) ||
    runtime.workerFinishCalledThreads.has(threadId) ||
    latestThread?.status === "completed" ||
    latestThread?.status === "blocked" ||
    latestThread?.status === "needs_input";

  if (finishCalled) {
    runtime.workerFinishCalledTurns.delete(turnId);
    runtime.workerFinishCalledThreads.delete(threadId);
    return;
  }

  if (triggerKind !== "finish_nudge") {
    const nudge = { projectId, threadId, turnId, triggerKind, trustLevel };
    const blocked = () =>
      latestThread &&
      (folderWriterBusy(runtime.commandQueue.getState(), latestThread) ||
        (runtime.commandQueue.getState().turns[turnId]?.backgroundParentId &&
          hasActiveBackgroundChild(runtime.commandQueue.getState(), projectId)));
    if (!runtime.isDaemonAcceptingNewTurns() || blocked()) {
      runtime.deferredWorkerNudges.set(threadId, nudge);
      return;
    }
    try {
      await runtime.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "SendPrompt",
          projectId,
          threadId,
          turnId: runtime.nextId(),
          userMessageId: runtime.nextId(),
          text: WORKER_FINISH_NUDGE_PROMPT,
          triggerKind: "finish_nudge",
          trustLevel,
        },
      });
    } catch (error) {
      // 順番待ちの別 Worker が SendPrompt の直前に昇格した場合も、終了後に再通知する。
      if (error instanceof OrchestratorError && error.code === "THREAD_BUSY" && blocked()) {
        runtime.deferredWorkerNudges.set(threadId, nudge);
      }
    }
    return;
  }

  // Second miss (nudge turn also ended without calling `finish`) -> escalate as needs_input + worker_question
  const latestStateForExcerpt = runtime.commandQueue.getState();
  let lastAssistantExcerpt = "";
  let lastAssistantOrd = -1;
  for (const msg of Object.values(latestStateForExcerpt.messages)) {
    if (msg.threadId !== threadId || msg.role !== "assistant") {
      continue;
    }
    const trimmed = msg.text.replace(/\s+/g, " ").trim();
    const ord = msg.ordinal ?? 0;
    if (trimmed.length > 0 && ord >= lastAssistantOrd) {
      lastAssistantOrd = ord;
      lastAssistantExcerpt = trimmed.length > 160 ? `${trimmed.slice(0, 160)}…` : trimmed;
    }
  }
  const escalationSummary = lastAssistantExcerpt
    ? `Worker ended without calling finish after automatic nudge. Last output: "${lastAssistantExcerpt}"`
    : "Worker ended turn without calling finish after automatic nudge; escalated for Coordinator review.";
  const escalationNextSteps = lastAssistantExcerpt
    ? `Worker ended without calling finish: "${lastAssistantExcerpt}". Reply with instructions or mark as completed.`
    : "Worker ended without calling finish. Reply with instructions or mark as completed.";
  try {
    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorkerFinished",
        projectId,
        workerThreadId: threadId,
        turnId,
        status: "needs_input",
        summary: escalationSummary,
        nextSteps: escalationNextSteps,
      },
    });
  } catch {
    // Ignore if thread concurrently updated
  }
}
