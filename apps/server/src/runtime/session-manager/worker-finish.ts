import { findLatestTurnForThread } from "../../orchestrator/evidence.js";
import { runningGeneratedAudit } from "../../orchestrator/state-machine/review-baton.js";
import {
  countRunningWorkers,
  folderWriterBusy,
  hasActiveBackgroundChild,
  OrchestratorError,
} from "../../orchestrator/state-machine.js";
import type { TurnTriggerKind } from "./contracts.js";
import type { SessionRuntime } from "./runtime.js";
import { refreshIdleSessions } from "./session-pool.js";

const WORKER_FINISH_NUDGE_PROMPT =
  "You ended your turn without calling the required `finish` MCP tool. Please call `finish({ status: 'done' | 'blocked' | 'needs_input', summary, nextSteps? })` now to report your outcome to the Coordinator.";

const AUDIT_VERDICT_NUDGE_PROMPT =
  "This plan audit is still missing a verdict. Call submit_review with the original targetThreadId and targetTreeHash, a summary, and verdict 'approve' or 'request_changes'. Then call finish with status 'done' and a summary. If you cannot review, call finish with status 'blocked' or 'needs_input' and explain why.";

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
  const state = runtime.commandQueue.getState();
  const latestThread = state.threads[threadId];
  const audit = runningGeneratedAudit(state, threadId);
  // 枠待ちなどで遅れて実行された場合も、判定済みの監査や別のターンを催促しない。
  const finishCalled =
    !audit &&
    (latestThread?.readOnly === true ||
      runtime.workerFinishCalledTurns.has(turnId) ||
      runtime.workerFinishCalledThreads.has(threadId) ||
      latestThread?.status === "completed" ||
      latestThread?.status === "blocked" ||
      latestThread?.status === "needs_input");

  if (
    finishCalled ||
    latestThread?.queuedPrompt?.phase === "ready" ||
    runtime.commandQueue.hasActiveTurnForThread(threadId)
  ) {
    runtime.workerFinishCalledTurns.delete(turnId);
    runtime.workerFinishCalledThreads.delete(threadId);
    return;
  }

  if (triggerKind !== "finish_nudge") {
    const nudge = { projectId, threadId, turnId, triggerKind, trustLevel };
    const blocked = () => {
      const current = runtime.commandQueue.getState();
      const project = current.projects[projectId];
      return (
        (latestThread && folderWriterBusy(current, latestThread)) ||
        (audit &&
          project &&
          countRunningWorkers(current, projectId, threadId) >= project.maxConcurrentWorkers) ||
        (current.turns[turnId]?.backgroundParentId && hasActiveBackgroundChild(current, projectId))
      );
    };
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
          text: audit ? AUDIT_VERDICT_NUDGE_PROMPT : WORKER_FINISH_NUDGE_PROMPT,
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

  // 合成監査は判定なしのまま二度終了すると、通常の質問ではなく親の停止判断に進む。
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
  const escalationSummary = audit
    ? "The audit ended without submit_review after the reminder." +
      (lastAssistantExcerpt ? ` Last output: "${lastAssistantExcerpt}"` : "")
    : lastAssistantExcerpt
      ? `Worker ended without calling finish after automatic nudge. Last output: "${lastAssistantExcerpt}"`
      : "Worker ended turn without calling finish after automatic nudge; escalated for Coordinator review.";
  const escalationNextSteps = audit
    ? "Resolve the review decision to resume the implementation worker."
    : lastAssistantExcerpt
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
