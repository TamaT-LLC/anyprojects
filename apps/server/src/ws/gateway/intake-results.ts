import {
  GITHUB_PR_NUMBER_MAX,
  isGitOid,
  type Project,
  type ProjectIntakeCard,
  type WorkRequest,
} from "@anyprojects/contracts";
import { safeTitle } from "../../orchestrator/state-machine/decide-repo-groups.js";
import type { OrchestratorState } from "../../orchestrator/state-machine.js";
import { requestThreads } from "../../orchestrator/work-request-view.js";

// 検証を通っただけの worktree や、無関係なベース前進は着地の証拠にしない。
// 全件投影時も採用履歴の走査は一度だけ。履歴本文、PR タイトル、URL は返さない。
export function indexLandings(state: OrchestratorState) {
  const byThread = new Map<string, Set<string>>();
  function add(projectId: string, threadId: string, sha: string) {
    if (state.threads[threadId]?.projectId !== projectId) return;
    const list = byThread.get(threadId) ?? new Set<string>();
    list.add(sha);
    byThread.set(threadId, list);
  }
  for (const decision of Object.values(state.decisions)) {
    const adoption = decision.evidence?.verifiedAdoption;
    if (decision.kind !== "adopt" || decision.status !== "resolved" || !adoption) continue;
    const run = state.verificationRuns[adoption.verificationRunId];
    if (
      run?.status === "passed" &&
      run.adoptable &&
      run.requestedScope === "full_adoptable" &&
      run.projectId === decision.projectId &&
      run.threadId === decision.threadId &&
      run.repoId === adoption.repoId &&
      isGitOid(adoption.adoptedCommit) &&
      run.baseSha !== adoption.adoptedCommit
    )
      add(run.projectId, run.threadId, adoption.adoptedCommit);
  }
  for (const train of Object.values(state.integrationTrains)) {
    if (
      train.status !== "adopted" ||
      train.prUrl ||
      !train.adoptable ||
      !isGitOid(train.adoptedCommit) ||
      !isGitOid(train.verifiedCommitSha)
    )
      continue;
    for (const member of train.members) add(train.projectId, member.threadId, train.adoptedCommit);
  }
  return byThread;
}

export function intakeResult(
  state: OrchestratorState,
  project: Project,
  linked: readonly WorkRequest[],
  landings: () => ReturnType<typeof indexLandings>,
): NonNullable<ProjectIntakeCard["result"]> {
  const title = safeTitle(state, project);
  const numbers = new Set<number>();
  const shas = new Set<string>();
  for (const request of linked) {
    for (const id of requestThreads(state, request)) {
      if (state.threads[id]?.projectId !== project.id) continue;
      for (const pr of state.prs[id] ?? []) {
        if (pr.threadId !== id || !Number.isFinite(pr.mergedAt)) continue;
        const match = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*)\/?$/i.exec(
          pr.prUrl,
        );
        if (match && Number(match[1]) <= GITHUB_PR_NUMBER_MAX) numbers.add(Number(match[1]));
      }
      for (const sha of landings().get(id) ?? []) shas.add(sha);
    }
  }
  return {
    projectName: title === "untrusted" ? null : title,
    mergedPrNumbers: [...numbers].sort((a, b) => a - b),
    landedShas: [...shas].sort(),
  };
}
