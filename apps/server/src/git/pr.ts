import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { PullRequestInfo } from "@anyprojects/contracts";
import { RepoSemaphorePool, readWorktreeSetupArtifactsFromGitDir } from "./checkpoint.js";

const execFileAsync = promisify(execFile);

const PR_URL_RE = /https?:\/\/[^\s"'<>]+\/pull\/\d+(?:[/?#][^\s"'<>]*)?/i;
const GENERIC_URL_RE = /https?:\/\/[^\s"'<>]+/i;

export interface CommandRunnerResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type CommandRunner = (
  file: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv },
) => Promise<CommandRunnerResult>;

export interface GitHubPrServiceOptions {
  readonly runner?: CommandRunner;
  readonly semaphores?: RepoSemaphorePool;
  readonly now?: () => number;
}

export interface CreatePullRequestOptions {
  readonly threadId: string;
  readonly repoId: string;
  readonly worktreePath: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
  readonly branchName?: string;
  readonly draft?: boolean;
  readonly remote?: string;
  /**
   * When provided and the worktree has uncommitted tracked/untracked changes,
   * stages (`git add -A`) and commits them with this message before pushing.
   */
  readonly autoCommitMessage?: string;
  /**
   * When true and `autoCommitMessage` is not set, refuses to proceed if the worktree
   * has uncommitted changes. Defaults to false (auto-commits using `title`).
   */
  readonly requireClean?: boolean;
}

export interface CreatePullRequestResult extends PullRequestInfo {
  readonly baseBranch: string;
  readonly committed: boolean;
}

function assertNonEmptyFlagSafe(label: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${label} must not start with "-": ${JSON.stringify(value)}`);
  }
  return trimmed;
}

export function parseGitHubRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (trimmed.length === 0) {
    return null;
  }
  const sshMatch = /^[^@\s]+@[^:\s]+:([^/\s]+\/[^/\s]+)$/.exec(trimmed);
  if (sshMatch?.[1]) {
    return sshMatch[1].toLowerCase();
  }
  if (/^(?:https?|ssh):\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const segments = url.pathname.replace(/^\/+/, "").split("/").filter(Boolean);
      if (segments.length >= 2) {
        return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`.toLowerCase();
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function resolveGitDirFromWorktree(worktreePath: string): Promise<string | null> {
  const dotGitPath = join(worktreePath, ".git");
  try {
    const info = await stat(dotGitPath);
    if (info.isDirectory()) {
      return dotGitPath;
    }
    if (info.isFile()) {
      const content = await readFile(dotGitPath, "utf8");
      const line = content.split(/\r?\n/)[0]?.trim() ?? "";
      if (line.toLowerCase().startsWith("gitdir:")) {
        const target = line.slice("gitdir:".length).trim();
        if (target.length > 0) {
          return isAbsolute(target) ? target : resolve(worktreePath, target);
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function parsePullRequestUrl(stdout: string): string {
  const prMatch = PR_URL_RE.exec(stdout);
  if (prMatch?.[0]) {
    return prMatch[0];
  }
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line) {
      continue;
    }
    const urlMatch = GENERIC_URL_RE.exec(line);
    if (urlMatch?.[0]) {
      return urlMatch[0];
    }
  }
  throw new Error(`Failed to parse PR URL from gh output: ${JSON.stringify(stdout.trim())}`);
}

/**
 * Default process runner strictly using `execFile` (zero shell interpolation).
 */
export async function defaultExecFileRunner(
  file: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv },
): Promise<CommandRunnerResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      stdout: stdout.trimEnd(),
      stderr: stderr.trimEnd(),
      exitCode: 0,
    };
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
    return {
      stdout: (execErr.stdout ?? "").trimEnd(),
      stderr: (execErr.stderr ?? execErr.message).trimEnd(),
      exitCode,
    };
  }
}

export class GitHubPrService {
  private readonly runner: CommandRunner;
  private readonly semaphores: RepoSemaphorePool;
  private readonly now: () => number;

  constructor(options: GitHubPrServiceOptions = {}) {
    this.runner = options.runner ?? defaultExecFileRunner;
    this.semaphores = options.semaphores ?? new RepoSemaphorePool();
    this.now = options.now ?? (() => Date.now());
  }

  private async runChecked(
    file: string,
    args: readonly string[],
    cwd: string,
    env?: NodeJS.ProcessEnv,
  ): Promise<CommandRunnerResult> {
    const res = await this.runner(file, args, env ? { cwd, env } : { cwd });
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
      throw new Error(`${file} ${args.join(" ")} failed: ${detail}`);
    }
    return res;
  }

  /**
   * Validates the worker worktree and branch, optionally commits uncommitted changes,
   * pushes the branch via `git push -u <remote> <branchName>`, and opens a GitHub PR
   * via `gh pr create` using strictly `execFile` (zero shell interpolation).
   */
  async createPullRequest(options: CreatePullRequestOptions): Promise<CreatePullRequestResult> {
    const worktreePath = resolve(options.worktreePath);
    const baseBranch = assertNonEmptyFlagSafe("baseBranch", options.baseBranch);
    const remote = assertNonEmptyFlagSafe("remote", options.remote ?? "origin");
    const title = options.title.trim();
    if (title.length === 0) {
      throw new Error("Pull request title must not be empty");
    }

    return this.semaphores.runExclusive(options.repoId, async () => {
      // 1. Verify worktree is inside a git repository
      const insideRes = await this.runChecked(
        "git",
        ["rev-parse", "--is-inside-work-tree"],
        worktreePath,
      );
      if (insideRes.stdout.trim() !== "true") {
        throw new Error(`Not a valid git worktree: ${worktreePath}`);
      }

      // 2. Resolve and validate branch name
      const headBranchRes = await this.runChecked(
        "git",
        ["rev-parse", "--abbrev-ref", "HEAD"],
        worktreePath,
      );
      const checkedOutBranch = headBranchRes.stdout.trim();
      if (checkedOutBranch === "HEAD" || checkedOutBranch.length === 0) {
        throw new Error(`Cannot create PR from detached HEAD in ${worktreePath}`);
      }

      const branchName = options.branchName
        ? assertNonEmptyFlagSafe("branchName", options.branchName)
        : assertNonEmptyFlagSafe("branchName", checkedOutBranch);

      if (branchName !== checkedOutBranch) {
        throw new Error(
          `Worktree ${worktreePath} is on branch ${JSON.stringify(checkedOutBranch)}, expected ${JSON.stringify(branchName)}`,
        );
      }

      if (branchName === baseBranch) {
        throw new Error(
          `Head branch (${JSON.stringify(branchName)}) must differ from base branch (${JSON.stringify(baseBranch)})`,
        );
      }

      // 3. Check working tree cleanliness and auto-commit if configured/permitted
      const statusRes = await this.runChecked("git", ["status", "--porcelain"], worktreePath);
      const isDirty = statusRes.stdout.trim().length > 0;
      let committed = false;

      if (isDirty) {
        if (options.requireClean && !options.autoCommitMessage) {
          throw new Error(
            `Worktree ${worktreePath} has uncommitted changes; commit them or supply autoCommitMessage before creating a PR`,
          );
        }
        const commitMessage = (options.autoCommitMessage ?? title).trim();
        await this.runChecked("git", ["add", "-A"], worktreePath);
        const worktreeGitDir = await resolveGitDirFromWorktree(worktreePath);
        const setupArtifacts = worktreeGitDir
          ? await readWorktreeSetupArtifactsFromGitDir(worktreeGitDir)
          : [];
        if (setupArtifacts.length > 0) {
          const pathspecs = setupArtifacts.map((p) => `:(literal)${p}`);
          const resetRes = await this.runner("git", ["reset", "-q", "HEAD", "--", ...pathspecs], {
            cwd: worktreePath,
          });
          if (resetRes.exitCode !== 0) {
            await this.runChecked(
              "git",
              ["rm", "--cached", "-q", "--ignore-unmatch", "--", ...pathspecs],
              worktreePath,
            );
          }
          const diffCachedRes = await this.runner("git", ["diff", "--cached", "--quiet"], {
            cwd: worktreePath,
          });
          if (diffCachedRes.exitCode === 1) {
            await this.runChecked("git", ["commit", "-m", commitMessage], worktreePath);
            committed = true;
          } else if (diffCachedRes.exitCode !== 0) {
            const detail =
              diffCachedRes.stderr.trim() ||
              diffCachedRes.stdout.trim() ||
              `exit code ${diffCachedRes.exitCode}`;
            throw new Error(`git diff --cached --quiet failed: ${detail}`);
          }
        } else {
          await this.runChecked("git", ["commit", "-m", commitMessage], worktreePath);
          committed = true;
        }
      }

      // 4. Push branch safely via execFile
      await this.runChecked("git", ["push", "-u", remote, branchName], worktreePath);

      // 5. Create PR via gh CLI using strictly argv array (zero shell interpolation)
      const ghArgs = [
        "pr",
        "create",
        "--base",
        baseBranch,
        "--head",
        branchName,
        "--title",
        title,
        "--body",
        options.body,
        ...(options.draft ? ["--draft"] : []),
      ];

      const ghRes = await this.runChecked("gh", ghArgs, worktreePath);
      const prUrl = parsePullRequestUrl(ghRes.stdout);

      return {
        threadId: options.threadId,
        repoId: options.repoId,
        prUrl,
        branchName,
        baseBranch,
        title,
        committed,
        createdAt: this.now(),
      };
    });
  }

  /**
   * Looks up an existing open pull request matching `(baseBranch, branchName)` and the push
   * target repository so retrying PR adoption recovers the PR URL without picking a fork PR
   * or masking lookup failures.
   */
  async findOpenPullRequest(options: {
    readonly repoId: string;
    readonly worktreePath: string;
    readonly baseBranch: string;
    readonly branchName: string;
    readonly remote?: string;
  }): Promise<string | null> {
    const worktreePath = resolve(options.worktreePath);
    const baseBranch = assertNonEmptyFlagSafe("baseBranch", options.baseBranch);
    const branchName = assertNonEmptyFlagSafe("branchName", options.branchName);
    const remote = assertNonEmptyFlagSafe("remote", options.remote ?? "origin");

    return this.semaphores.runExclusive(options.repoId, async () => {
      const remoteUrlRes = await this.runner("git", ["remote", "get-url", remote], {
        cwd: worktreePath,
      });
      const expectedRepoSlug =
        remoteUrlRes.exitCode === 0 ? parseGitHubRepoSlug(remoteUrlRes.stdout) : null;

      const res = await this.runner(
        "gh",
        [
          "pr",
          "list",
          "--base",
          baseBranch,
          "--head",
          branchName,
          "--state",
          "open",
          "--json",
          "url,headRepository,headRepositoryOwner",
          "--limit",
          "20",
        ],
        { cwd: worktreePath },
      );
      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
        throw new Error(`gh pr list failed: ${detail}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to parse gh pr list JSON output: ${msg}`);
      }
      if (!Array.isArray(parsed)) {
        throw new Error("Unexpected non-array JSON output from gh pr list");
      }
      for (const entry of parsed as Array<{
        url?: unknown;
        headRepository?: { name?: unknown } | null;
        headRepositoryOwner?: { login?: unknown } | null;
      }>) {
        if (typeof entry?.url !== "string" || entry.url.trim().length === 0) {
          continue;
        }
        if (expectedRepoSlug !== null) {
          const ownerLogin =
            typeof entry.headRepositoryOwner?.login === "string"
              ? entry.headRepositoryOwner.login.trim()
              : "";
          const repoName =
            typeof entry.headRepository?.name === "string" ? entry.headRepository.name.trim() : "";
          if (!ownerLogin || !repoName) {
            continue;
          }
          if (`${ownerLogin}/${repoName}`.toLowerCase() !== expectedRepoSlug) {
            continue;
          }
        }
        return entry.url.trim();
      }
      return null;
    });
  }
}
