import { execFile } from "node:child_process";
import { access, copyFile, mkdtemp, readFile, realpath, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SAFE_REF_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const CHECKPOINT_REF_PREFIX = "refs/anyprojects/checkpoints";
export const BASE_COMMIT_MARKER = "anyprojects-base-commit";
export const SETUP_ARTIFACTS_MARKER = "anyprojects-setup-artifacts.json";
export const SETUP_STATUS_MARKER = "anyprojects-setup-status.json";

export async function readWorktreeSetupArtifactsFromGitDir(
  gitDir: string,
): Promise<readonly string[]> {
  try {
    const raw = await readFile(join(gitDir, SETUP_ARTIFACTS_MARKER), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

export function buildCheckpointRefName(threadId: string, turnId: string): string {
  assertSafeRefSegment("threadId", threadId);
  assertSafeRefSegment("turnId", turnId);
  return `${CHECKPOINT_REF_PREFIX}/${threadId}/${turnId}`;
}

function assertSafeRefSegment(label: string, value: string): void {
  if (
    !SAFE_REF_SEGMENT_RE.test(value) ||
    value.includes("..") ||
    value.endsWith(".lock") ||
    value.endsWith(".")
  ) {
    throw new Error(`Invalid Git ref segment for ${label}: ${JSON.stringify(value)}`);
  }
}

/**
 * FIFO async Semaphore(1) used to serialize shared .git mutations per repository.
 */
export class AsyncSemaphore {
  private permits: number;
  private readonly queue: Array<() => void> = [];

  constructor(permits = 1) {
    if (permits < 1) {
      throw new RangeError("Semaphore permits must be >= 1");
    }
    this.permits = permits;
  }

  async acquire(): Promise<() => void> {
    if (this.permits > 0) {
      this.permits -= 1;
      return this.createRelease();
    }
    await new Promise<void>((resolveWaiter) => {
      this.queue.push(resolveWaiter);
    });
    return this.createRelease();
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.permits += 1;
      }
    };
  }
}

export class RepoSemaphorePool {
  private readonly semaphores = new Map<string, AsyncSemaphore>();

  get(repoId: string): AsyncSemaphore {
    let sem = this.semaphores.get(repoId);
    if (!sem) {
      sem = new AsyncSemaphore(1);
      this.semaphores.set(repoId, sem);
    }
    return sem;
  }

  runExclusive<T>(repoId: string, fn: () => Promise<T>): Promise<T> {
    return this.get(repoId).runExclusive(fn);
  }
}

export interface GitExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  allowNonZero = false,
): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      env: env ?? process.env,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout: stdout.trimEnd(), stderr: stderr.trimEnd(), exitCode: 0 };
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
    if (allowNonZero) {
      return {
        stdout: (execErr.stdout ?? "").trimEnd(),
        stderr: (execErr.stderr ?? "").trimEnd(),
        exitCode,
      };
    }
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd} (exit ${exitCode}): ${(execErr.stderr ?? execErr.message).trim()}`,
    );
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export interface CreateCheckpointOptions {
  readonly repoId: string;
  readonly worktreePath: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly message?: string;
}

export interface CheckpointResult {
  readonly refName: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly parentSha: string | null;
}

export interface CleanupStaleLocksOptions {
  readonly repoId: string;
  readonly repoPath: string;
  readonly managedWorktreePaths: readonly string[];
}

export interface CleanupStaleLocksResult {
  readonly pruned: boolean;
  readonly removedLockPaths: readonly string[];
}

export interface ConflictDetectionResult {
  readonly hasConflict: boolean;
  readonly skippedMergeTree: boolean;
  readonly intersectingFiles: readonly string[];
  readonly conflictingFiles: readonly string[];
}

export class GitCheckpointService {
  readonly semaphores: RepoSemaphorePool;

  constructor(semaphores = new RepoSemaphorePool()) {
    this.semaphores = semaphores;
  }

  /**
   * Captures the full filesystem state (including tracked edits, deletions, and untracked files)
   * into an invisible ref `refs/anyprojects/checkpoints/<threadId>/<turnId>` using a temporary
   * GIT_INDEX_FILE, leaving the real `.git/index` and working tree completely untouched.
   */
  async createCheckpoint(options: CreateCheckpointOptions): Promise<CheckpointResult> {
    const refName = buildCheckpointRefName(options.threadId, options.turnId);

    return this.semaphores.runExclusive(options.repoId, async () => {
      const worktreePath = options.worktreePath;
      const indexPathRes = await runGit(worktreePath, ["rev-parse", "--git-path", "index"]);
      const realIndexPath = isAbsolute(indexPathRes.stdout)
        ? indexPathRes.stdout
        : resolve(worktreePath, indexPathRes.stdout);

      const tmpDir = await mkdtemp(join(tmpdir(), "anyprojects-idx-"));
      const tmpIndexPath = join(tmpDir, "index");

      try {
        if (await pathExists(realIndexPath)) {
          await copyFile(realIndexPath, tmpIndexPath);
        }

        const tempEnv: NodeJS.ProcessEnv = {
          ...process.env,
          GIT_INDEX_FILE: tmpIndexPath,
        };

        const headRes = await runGit(
          worktreePath,
          ["rev-parse", "--verify", "HEAD"],
          process.env,
          true,
        );
        const parentSha = headRes.exitCode === 0 ? headRes.stdout.trim() : null;

        await runGit(worktreePath, ["add", "-A"], tempEnv);

        const setupArtifacts = await readWorktreeSetupArtifactsFromGitDir(dirname(realIndexPath));
        if (setupArtifacts.length > 0) {
          for (let i = 0; i < setupArtifacts.length; i += 100) {
            const chunk = setupArtifacts.slice(i, i + 100);
            const cachedRes = await runGit(
              worktreePath,
              ["--literal-pathspecs", "ls-files", "--cached", "-z", "--", ...chunk],
              tempEnv,
            );
            const stagedPaths = cachedRes.stdout.split("\0").filter((entry) => entry.length > 0);
            if (stagedPaths.length === 0) {
              continue;
            }
            if (parentSha) {
              await runGit(
                worktreePath,
                ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...stagedPaths],
                tempEnv,
              );
            } else {
              await runGit(
                worktreePath,
                [
                  "--literal-pathspecs",
                  "rm",
                  "--cached",
                  "--ignore-unmatch",
                  "-q",
                  "--",
                  ...stagedPaths,
                ],
                tempEnv,
              );
            }
          }
        }

        const treeRes = await runGit(worktreePath, ["write-tree"], tempEnv);
        const treeSha = treeRes.stdout.trim();

        const commitEnv = await this.buildCommitIdentityEnv(worktreePath);
        const commitArgs = ["commit-tree", treeSha];
        if (parentSha) {
          commitArgs.push("-p", parentSha);
        }
        commitArgs.push(
          "-m",
          options.message ??
            `anyprojects checkpoint thread=${options.threadId} turn=${options.turnId}`,
        );

        const commitRes = await runGit(worktreePath, commitArgs, commitEnv);
        const commitSha = commitRes.stdout.trim();

        await runGit(worktreePath, ["update-ref", refName, commitSha]);

        return {
          refName,
          commitSha,
          treeSha,
          parentSha,
        };
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  }

  /**
   * Disables git auto-gc on a managed repository so GC only runs during idle maintenance.
   */
  async disableAutoGc(repoId: string, repoPath: string): Promise<void> {
    await this.semaphores.runExclusive(repoId, async () => {
      await runGit(repoPath, ["config", "gc.auto", "0"]);
    });
  }

  /**
   * Startup recovery step 3: runs `git worktree prune` and removes stale `index.lock`
   * files ONLY inside managed worktree gitdirs (never touching unmanaged user checkouts).
   */
  async cleanupStaleLocks(options: CleanupStaleLocksOptions): Promise<CleanupStaleLocksResult> {
    return this.semaphores.runExclusive(options.repoId, async () => {
      if (!(await pathExists(options.repoPath))) {
        return { pruned: false, removedLockPaths: [] };
      }

      const commonDirRes = await runGit(
        options.repoPath,
        ["rev-parse", "--git-common-dir"],
        process.env,
        true,
      );
      if (commonDirRes.exitCode !== 0 || !commonDirRes.stdout) {
        return { pruned: false, removedLockPaths: [] };
      }

      await runGit(options.repoPath, ["worktree", "prune"]);
      const commonGitDir = await realpath(
        isAbsolute(commonDirRes.stdout)
          ? commonDirRes.stdout
          : resolve(options.repoPath, commonDirRes.stdout),
      );
      const managedWorktreesGitRoot = join(commonGitDir, "worktrees");

      const removedLockPaths: string[] = [];

      for (const wtPath of options.managedWorktreePaths) {
        if (!(await pathExists(wtPath))) {
          continue;
        }
        const wtGitDirRes = await runGit(wtPath, ["rev-parse", "--git-dir"], process.env, true);
        if (wtGitDirRes.exitCode !== 0 || !wtGitDirRes.stdout) {
          continue;
        }
        const resolvedGitDir = await realpath(
          isAbsolute(wtGitDirRes.stdout) ? wtGitDirRes.stdout : resolve(wtPath, wtGitDirRes.stdout),
        );

        // Enforce invariant: only clean index.lock inside managed linked worktrees under .git/worktrees/
        const rel = relative(managedWorktreesGitRoot, resolvedGitDir);
        const isManagedLinkedWorktree = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
        if (!isManagedLinkedWorktree) {
          continue;
        }

        const lockPath = join(resolvedGitDir, "index.lock");
        if (await pathExists(lockPath)) {
          await unlink(lockPath);
          removedLockPaths.push(lockPath);
        }
      }

      return { pruned: true, removedLockPaths };
    });
  }

  /**
   * Lists changed file paths between baseCommit and checkpointRef.
   */
  async listChangedFiles(
    repoPath: string,
    baseCommit: string,
    checkpointRef: string,
  ): Promise<string[]> {
    const res = await runGit(repoPath, ["diff", "--name-only", `${baseCommit}...${checkpointRef}`]);
    if (!res.stdout) {
      return [];
    }
    return res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  /**
   * Runs `git merge-tree --write-tree` ONLY when the changed file sets intersect (Invariant 3).
   */
  async detectConflict(
    repoId: string,
    repoPath: string,
    baseCommit: string,
    leftCheckpointRef: string,
    rightCheckpointRef: string,
  ): Promise<ConflictDetectionResult> {
    const [leftFiles, rightFiles] = await Promise.all([
      this.listChangedFiles(repoPath, baseCommit, leftCheckpointRef),
      this.listChangedFiles(repoPath, baseCommit, rightCheckpointRef),
    ]);
    const rightSet = new Set(rightFiles);
    const intersectingFiles = leftFiles.filter((file) => rightSet.has(file));

    if (intersectingFiles.length === 0) {
      return {
        hasConflict: false,
        skippedMergeTree: true,
        intersectingFiles: [],
        conflictingFiles: [],
      };
    }

    return this.semaphores.runExclusive(repoId, async () => {
      const mergeRes = await runGit(
        repoPath,
        ["merge-tree", "--write-tree", "--name-only", leftCheckpointRef, rightCheckpointRef],
        process.env,
        true,
      );
      if (mergeRes.exitCode === 0) {
        return {
          hasConflict: false,
          skippedMergeTree: false,
          intersectingFiles,
          conflictingFiles: [],
        };
      }
      // Lines after the tree OID up to the first blank line are conflicted filenames
      const lines = mergeRes.stdout.split(/\r?\n/);
      const conflictingFiles: string[] = [];
      for (let i = 1; i < lines.length; i += 1) {
        const line = lines[i]?.trim() ?? "";
        if (line === "") {
          break;
        }
        conflictingFiles.push(line);
      }
      return {
        hasConflict: true,
        skippedMergeTree: false,
        intersectingFiles,
        conflictingFiles: conflictingFiles.length > 0 ? conflictingFiles : intersectingFiles,
      };
    });
  }

  private async buildCommitIdentityEnv(worktreePath: string): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (!env.GIT_AUTHOR_NAME || !env.GIT_COMMITTER_NAME) {
      const nameRes = await runGit(
        worktreePath,
        ["config", "--get", "user.name"],
        process.env,
        true,
      );
      if (nameRes.exitCode !== 0 || !nameRes.stdout.trim()) {
        env.GIT_AUTHOR_NAME = env.GIT_AUTHOR_NAME ?? "AnyProjects";
        env.GIT_COMMITTER_NAME = env.GIT_COMMITTER_NAME ?? "AnyProjects";
      }
    }
    if (!env.GIT_AUTHOR_EMAIL || !env.GIT_COMMITTER_EMAIL) {
      const emailRes = await runGit(
        worktreePath,
        ["config", "--get", "user.email"],
        process.env,
        true,
      );
      if (emailRes.exitCode !== 0 || !emailRes.stdout.trim()) {
        env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL ?? "checkpoint@anyprojects.local";
        env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "checkpoint@anyprojects.local";
      }
    }
    return env;
  }
}
