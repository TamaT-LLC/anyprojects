import { normalizeBranchName } from "../../git/worktree.js";
import type { RepositoryVerificationSpec, VerificationRun } from "./contracts.js";
import type { SessionRuntime } from "./runtime.js";

export function resolveVerificationGateContext(
  runtime: SessionRuntime,
  threadId: string,
  repoId: string,
  preferredRunId?: string | null,
): {
  readonly verificationSpec: RepositoryVerificationSpec | null;
  readonly verificationRun: VerificationRun | null;
} {
  const state = runtime.commandQueue.getState();
  const verificationSpec =
    runtime.mainDb.getRepositoryVerificationSpec(repoId) ?? state.verificationSpecs[repoId] ?? null;
  const threadRuns = runtime.mainDb
    .listVerificationRuns({ threadId, repoId })
    .filter((run) => !run.checkpointRef.startsWith("refs/anyprojects/trains/"));
  const latestRun = threadRuns.at(-1) ?? null;
  const preferredRun = preferredRunId
    ? (runtime.mainDb.getVerificationRun(preferredRunId) ??
      state.verificationRuns[preferredRunId] ??
      null)
    : null;
  const verificationRun =
    preferredRun &&
    !preferredRun.checkpointRef.startsWith("refs/anyprojects/trains/") &&
    (!latestRun || preferredRun.startedAt >= latestRun.startedAt)
      ? preferredRun
      : (latestRun ?? preferredRun);
  return { verificationSpec, verificationRun };
}

export async function observeRepositoryLocalBase(
  runtime: SessionRuntime,
  projectId: string,
  repoId: string,
  baseBranch: string,
  baseSha: string,
): Promise<void> {
  if (!baseSha.trim()) {
    return;
  }
  const cleanBaseBranch = normalizeBranchName(baseBranch);
  await runtime.commandQueue
    .enqueue({
      source: "runtime",
      command: {
        type: "ObserveRepositoryBase",
        projectId,
        repoId,
        baseBranch: cleanBaseBranch,
        baseRef: `refs/heads/${cleanBaseBranch}`,
        currentBaseSha: baseSha,
      },
    })
    .catch(() => undefined);
}
