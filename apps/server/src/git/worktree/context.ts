import {
  type GitExecResult,
  type RepoSemaphorePool,
  resolveGitPathsFast,
  resolvePhysicalRepoLockKey,
} from "../checkpoint.js";
import { isAbsolute, realpath, resolve } from "./platform.js";
import type { GitCommandObserver, GitExecOptions } from "./types.js";

export const MAX_CHANGED_FILES_CACHE_ENTRIES = 2_000;

/** 操作ごとにロックやキャッシュを作らず、サービスが所有する状態を共有する。 */
export interface WorktreeContext {
  readonly semaphores: RepoSemaphorePool;
  readonly onGitCommand: GitCommandObserver;
  runGit(
    cwd: string,
    args: readonly string[],
    allowNonZero?: boolean,
    trimOutput?: boolean,
    env?: NodeJS.ProcessEnv,
    execOpts?: GitExecOptions,
  ): Promise<GitExecResult>;
}

export function getLockKey(repoPath: string, repoId?: string): string {
  return repoId ?? resolve(repoPath);
}

export function resolveLockKey(repoPath: string, repoId?: string): Promise<string> {
  return resolvePhysicalRepoLockKey(repoPath, getLockKey(repoPath, repoId));
}

export async function resolveWorktreeGitDir(
  ctx: WorktreeContext,
  worktreePath: string,
): Promise<string> {
  const fast = await resolveGitPathsFast(worktreePath);
  if (fast) {
    return fast.gitDir;
  }
  const res = await ctx.runGit(worktreePath, ["rev-parse", "--git-dir"]);
  const raw = res.stdout.trim();
  return isAbsolute(raw) ? raw : resolve(worktreePath, raw);
}

export async function resolveGitCommonDirRealpath(
  ctx: WorktreeContext,
  cwd: string,
): Promise<string> {
  const fast = await resolveGitPathsFast(cwd);
  if (fast) {
    return fast.commonDirRealpath;
  }
  const res = await ctx.runGit(cwd, ["rev-parse", "--git-common-dir"]);
  const raw = res.stdout.trim();
  const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
  return realpath(abs);
}
