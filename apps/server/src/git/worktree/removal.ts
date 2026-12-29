import { resolveLockKey, type WorktreeContext } from "./context.js";
import { basename, dirname, join, lstat, realpath, resolve, rm, sep } from "./platform.js";
import { assertSafeGitRefArg, pathExists } from "./refs-and-paths.js";
import {
  type RemoveWorktreeOptions,
  type RemoveWorktreeResult,
  WorktreeBranchDeleteError,
} from "./types.js";

async function pruneMergedApBranchLocked(
  ctx: WorktreeContext,
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  if (!branchName.startsWith("ap/")) return false;
  assertSafeGitRefArg("pruneMergedBranchName", branchName);
  const merged = await ctx.runGit(
    repoPath,
    ["merge-base", "--is-ancestor", `refs/heads/${branchName}`, "HEAD"],
    true,
  );
  if (merged.exitCode !== 0) return false;
  return (await ctx.runGit(repoPath, ["branch", "-d", branchName], true)).exitCode === 0;
}

async function assertManagedResidual(
  repoPath: string,
  target: string,
  guard: NonNullable<RemoveWorktreeOptions["cleanup"]>,
) {
  const root = await realpath(guard.root);
  const path = await realpath(target);
  const repo = await realpath(repoPath);
  if (
    !(await lstat(target)).isDirectory() ||
    !(await lstat(dirname(target))).isDirectory() ||
    dirname(dirname(path)) !== root ||
    basename(dirname(path)) !== guard.projectId ||
    path === repo ||
    path.startsWith(repo + sep) ||
    repo.startsWith(path + sep)
  ) {
    throw new Error("Unsafe worktree cleanup path");
  }
  const marker = await lstat(join(path, ".git")).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
  // 通常ファイルも別リポジトリの linked worktree を指し得る。
  if (marker) throw new Error("Protected Git metadata");
  if (!guard.isIdle()) throw new Error("Worktree still active");
}

async function assertUnregistered(ctx: WorktreeContext, repoPath: string, target: string) {
  const { stdout } = await ctx.runGit(repoPath, ["worktree", "list", "--porcelain", "-z"]);
  const paths = stdout
    .split("\0")
    .filter((token) => token.startsWith("worktree "))
    .map((token) => resolve(token.slice(9)));
  if (!paths.length || !stdout.endsWith("\0") || stdout.includes("\uFFFD"))
    throw new Error("Invalid worktree list");
  const canonical = await realpath(target);
  for (const raw of paths) {
    const registered = await realpath(raw).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return raw;
    });
    if (
      [raw, registered].some(
        (p) => p === target || p === canonical || p.startsWith(canonical + sep),
      )
    )
      throw new Error("Worktree still registered");
  }
}

export async function removeWorktree(
  ctx: WorktreeContext,
  options: RemoveWorktreeOptions,
): Promise<RemoveWorktreeResult> {
  const repoPath = resolve(options.repoPath);
  const lockKey = await resolveLockKey(repoPath, options.repoId);
  const worktreePath = resolve(options.worktreePath);

  return ctx.semaphores.runExclusive(lockKey, async () => {
    let removed = false;
    const guard = options.cleanup;
    if (guard && !guard.isIdle()) throw new Error("Worktree still active");
    let failure: Error | undefined;
    if (await pathExists(worktreePath)) {
      if (guard && (!guard.checkpointSafe || !(await lstat(worktreePath)).isDirectory()))
        throw new Error("Unsafe worktree removal");
      const removeArgs = ["worktree", "remove"];
      if (options.force) {
        removeArgs.push("--force");
      }
      removeArgs.push(worktreePath);
      const removeRes = await ctx.runGit(repoPath, removeArgs, true);
      if (removeRes.exitCode === 0) {
        removed = true;
      } else {
        failure = new Error(
          `Failed to remove worktree ${worktreePath}: ${removeRes.stderr || removeRes.stdout}`,
        );
      }
    }

    await ctx.runGit(repoPath, ["worktree", "prune"]);

    if (guard && (await pathExists(worktreePath))) {
      if (!guard.checkpointSafe) throw new Error("Missing safety checkpoint");
      await assertUnregistered(ctx, repoPath, worktreePath);
      await assertManagedResidual(repoPath, worktreePath, guard);
      await rm(worktreePath, { recursive: true });
      removed = true;
    } else if (failure) throw failure;

    let deletedBranch = false;
    if (options.branchName?.startsWith("ap/")) {
      assertSafeGitRefArg("branchName", options.branchName);
      const existsRes = await ctx.runGit(
        repoPath,
        ["show-ref", "--verify", "--quiet", `refs/heads/${options.branchName}`],
        true,
      );
      if (existsRes.exitCode === 0) {
        const deleteFlag = options.force ? "-D" : "-d";
        const deleteRes = await ctx.runGit(
          repoPath,
          ["branch", deleteFlag, options.branchName],
          true,
        );
        if (deleteRes.exitCode !== 0) {
          const worktreeStillExists = await pathExists(worktreePath);
          throw new WorktreeBranchDeleteError(
            options.branchName,
            removed || !worktreeStillExists,
            `Failed to delete worktree branch ${JSON.stringify(options.branchName)}: ${deleteRes.stderr || deleteRes.stdout}`,
          );
        }
        deletedBranch = true;
      }
    } else if (options.branchName == null && options.pruneMergedBranchName) {
      deletedBranch = await pruneMergedApBranchLocked(ctx, repoPath, options.pruneMergedBranchName);
    }

    return {
      removed,
      pruned: true,
      deletedBranch,
    };
  });
}
