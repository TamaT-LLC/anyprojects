import { existsSync } from "node:fs";
import { isGitOid, type ProjectRepository } from "@anyprojects/contracts";
import { ulid } from "ulid";
import { GitCheckpointService } from "../git/checkpoint.js";
import type { GitWorktreeService } from "../git/worktree.js";
import { OrchestratorError } from "../orchestrator/state-machine.js";
import type { CommandQueue } from "./command-queue.js";

export class ActiveReviewTargetError extends OrchestratorError {}
export async function resolveReviewTarget(
  queue: CommandQueue,
  git: GitWorktreeService,
  repo: ProjectRepository,
  id: string,
) {
  const settled = () => {
    const state = queue.getState();
    const target = state.threads[id];
    if (
      !target ||
      target.projectId !== repo.projectId ||
      queue.getRepositoryForThread(target, state)?.id !== repo.id
    )
      throw new OrchestratorError("INVALID_STATE", "Invalid review target");
    if (
      ["running", "queued", "awaiting_permission"].includes(target.status) ||
      queue.hasActiveTurnForThread(id)
    )
      throw new ActiveReviewTargetError(
        "INVALID_STATE",
        "Review requires an idle target in the same repository",
      );
    return target;
  };
  const target = settled();
  const reviewTargetTurnId = queue.getLatestTurnForThread(id)?.id ?? null;
  const wt = queue.getState().worktrees[id];
  const ref = target.latestCheckpointRef;
  const checkpoint = ref ? await git.resolveCommit(repo.rootPath, ref) : null;
  let sha = checkpoint;
  if (wt?.repoId === repo.id && existsSync(wt.worktreePath)) {
    const head = await git.resolveCommit(wt.worktreePath, "HEAD");
    if (!head) throw new OrchestratorError("INVALID_STATE", "Missing target HEAD");
    const snapshot = await new GitCheckpointService(git.semaphores).captureManualCheckpoint({
      repoId: repo.id,
      threadId: id,
      worktreePath: wt.worktreePath,
      runId: ulid(),
      latestCheckpointRef: checkpoint ?? head,
    });
    if (!snapshot.ok) throw new OrchestratorError("INVALID_STATE", "Unresolved target merge");
    sha =
      (await git.resolveTreeHash(repo.rootPath, head)) === snapshot.treeSha
        ? head
        : snapshot.commitSha;
  }
  const tree = sha ? await git.resolveTreeHash(repo.rootPath, sha) : null;
  if (
    settled().latestCheckpointRef !== ref ||
    (queue.getLatestTurnForThread(id)?.id ?? null) !== reviewTargetTurnId
  )
    throw new ActiveReviewTargetError("INVALID_STATE", "Review target changed during snapshot");
  if (!isGitOid(sha) || !isGitOid(tree))
    throw new OrchestratorError("INVALID_STATE", "Missing or changed review snapshot");
  return { reviewTargetSha: sha, reviewTargetTreeHash: tree, reviewTargetTurnId };
}
