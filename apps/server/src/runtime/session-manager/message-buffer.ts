import { resolvedModel } from "../model-catalog.js";
import type { SessionRuntime } from "./runtime.js";
import type { ActiveMessageBuffer, ActiveTurnContext } from "./types.js";

export function getActiveMessageText(buf: ActiveMessageBuffer): string {
  if (buf.joinedText !== null) {
    return buf.joinedText;
  }
  const text =
    buf.chunks.length === 0
      ? ""
      : buf.chunks.length === 1
        ? (buf.chunks[0] ?? "")
        : buf.chunks.join("");
  if (buf.chunks.length > 1) {
    buf.chunks.length = 1;
    buf.chunks[0] = text;
  }
  buf.joinedText = text;
  return text;
}

export async function flushActiveMessage(
  runtime: SessionRuntime,
  turnCtx: ActiveTurnContext,
): Promise<void> {
  if (!turnCtx.activeMessage) {
    return;
  }
  const prev = turnCtx.activeMessage;
  const session = turnCtx.sessionHandle;
  const model =
    prev.role === "assistant"
      ? (turnCtx.usageModel ??
        resolvedModel(session?.client.getModelOptions().currentModel) ??
        resolvedModel(session?.model))
      : null;
  turnCtx.activeMessage = null;
  await runtime.commandQueue.enqueue({
    source: "runtime",
    command: {
      type: "CompleteMessage",
      projectId: turnCtx.projectId,
      threadId: turnCtx.threadId,
      turnId: turnCtx.turnId,
      messageId: prev.messageId,
      text: getActiveMessageText(prev),
      ...(model ? { model } : {}),
    },
  });
  if (prev.role === "assistant") turnCtx.completedReplies.push({ id: prev.messageId, model });
  runtime.journalDb.deleteMessage(prev.messageId);
}
