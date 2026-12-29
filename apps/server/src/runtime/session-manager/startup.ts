import type { ThreadStartupState } from "@anyprojects/contracts";
import type { SessionRuntime } from "./runtime.js";

export async function recordStartup(
  runtime: SessionRuntime,
  threadId: string,
  startup: ThreadStartupState | null,
) {
  const thread = runtime.commandQueue.getState().threads[threadId];
  if (runtime.shuttingDown || thread?.role !== "worker" || thread.status === "archived") return;
  try {
    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: { type: "RecordThreadStartup", projectId: thread.projectId, threadId, startup },
    });
  } catch (error) {
    if (
      !runtime.shuttingDown &&
      runtime.commandQueue.getState().threads[threadId]?.status !== "archived"
    )
      console.warn("Worker 起動状態の記録に失敗しました", error);
  }
}
export function startupReporter(runtime: SessionRuntime, threadId: string) {
  return (phase: "waiting_on_lock" | "running_setup" | null) =>
    recordStartup(runtime, threadId, phase ? { phase } : null);
}
