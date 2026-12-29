import type { Thread } from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";

export function startupStatus(thread?: Thread) {
  if (thread?.role !== "worker") return;
  const state = thread.startup;
  if (state?.phase === "launch_failed") {
    const detail =
      state.exitCode !== undefined
        ? tr("Setup exited with code {p0}", { p0: state.exitCode })
        : state.reason === "worktree"
          ? tr("Could not prepare the worktree")
          : tr("Could not start the engine");
    return {
      phase: state.phase,
      label: state.reason === "setup" ? tr("Setup failed") : tr("Launch failed"),
      detail,
    };
  }
  if (state?.phase === "running_setup") return { phase: state.phase, label: tr("Running setup") };
  if (
    state?.phase === "waiting_on_lock" ||
    thread.status === "queued" ||
    thread.queuedPrompt?.phase === "ready"
  )
    return { phase: "waiting_on_lock", label: tr("Waiting on lock") };
}
