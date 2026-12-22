import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  PullRequestInfo,
  RepositoryVerificationSpec,
  VerificationRun,
} from "@anyprojects/contracts";
import { childEnv, resolveHostCommand } from "../runtime/windows-tools.js";
import {
  buildPrHeadRefName,
  chunkPathsByByteBudget,
  copyIndexPreservingRacyCheck,
  createIsolatedGitEnv,
  defaultRepoSemaphorePool,
  filterUnchangedStagedSetupArtifactPaths,
  findDivergentStagedWorktreePaths,
  parseGitUserIdentityConfig,
  parseStagedIndexEntries,
  type RepoSemaphorePool,
  readWorktreeSetupArtifactRecordsFromGitDir,
  resolvePhysicalRepoLockKey,
  stageCleanWorktreeTreeUnlocked,
  VerificationAdoptGateError,
} from "./checkpoint.js";
import { execGit } from "./git-command.js";

const execFileAsync = promisify(execFile);

const PR_URL_RE = /https?:\/\/[^\s"'<>]+\/pull\/\d+(?:[/?#][^\s"'<>]*)?/i;
const GENERIC_URL_RE = /https?:\/\/[^\s"'<>]+/i;

const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

export interface CommandRunnerResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly executionError?: boolean;
}

export interface CommandRunnerOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly baseRemoteRef?: string | null;
  readonly allowSameBranchName?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ExistingPullRequestMatch {
  readonly prUrl: string;
  readonly state: "open" | "merged";
  readonly isCrossRepo: boolean;
  readonly headRefOid: string | null;
  readonly pushUrl?: string;
}

export type CommandRunner = (
  file: string,
  args: readonly string[],
  options: CommandRunnerOptions,
) => Promise<CommandRunnerResult>;

export interface GitHubPrServiceOptions {
  readonly runner?: CommandRunner;
  readonly semaphores?: RepoSemaphorePool;
  readonly now?: () => number;
}

export interface SyncAndPushBranchOptions {
  readonly repoId: string;
  readonly worktreePath: string;
  readonly baseBranch: string;
  readonly branchName?: string;
  readonly remote?: string;
  readonly pushTargetUrl?: string;
  /**
   * When provided and the worktree has uncommitted tracked/untracked changes,
   * stages (`git add -A`) and commits them with this message before pushing.
   */
  readonly autoCommitMessage?: string;
  /**
   * When true and `autoCommitMessage` is not set, refuses to proceed if the worktree
   * has uncommitted changes. Defaults to false (auto-commits using `title` or a default message).
   */
  readonly requireClean?: boolean;
  readonly baseRemoteRef?: string | null;
  readonly allowSameBranchName?: boolean;
  readonly threadId?: string;
  readonly verificationSpec?: RepositoryVerificationSpec | null;
  readonly verificationRun?: VerificationRun | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface SyncAndPushBranchResult {
  readonly branchName: string;
  readonly baseBranch: string;
  readonly committed: boolean;
  readonly verifiedPrCommit?: string;
}

export interface CreatePullRequestOptions extends SyncAndPushBranchOptions {
  readonly threadId: string;
  readonly title: string;
  readonly body: string;
  readonly draft?: boolean;
  readonly baseRemoteRef?: string | null;
  readonly verificationSpec?: RepositoryVerificationSpec | null;
  readonly verificationRun?: VerificationRun | null;
  readonly hasExistingOpenPr?: boolean;
  readonly existingPrUrl?: string | null;
}

export interface CreatePullRequestResult extends PullRequestInfo {
  readonly baseBranch: string;
  readonly committed: boolean;
  readonly updated?: boolean;
  readonly verifiedPrCommit?: string;
}

export interface FetchRemoteBaseBranchOptions {
  readonly repoId: string;
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly remote?: string;
  readonly baseRemoteRef?: string | null;
  readonly runner?: CommandRunner;
  readonly semaphores?: RepoSemaphorePool;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface FetchRemoteBaseBranchResult {
  readonly remote: string;
  readonly baseBranch: string;
  readonly remoteRef: string;
  readonly baseSha: string;
}

export interface LinkedPullRequestItem extends CreatePullRequestOptions {}

export interface CreateLinkedPullRequestsOptions {
  readonly items: readonly LinkedPullRequestItem[];
  readonly semaphores?: RepoSemaphorePool;
  readonly runner?: CommandRunner;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

export interface CreateLinkedPullRequestsResult {
  readonly prUrlsByRepoId: Readonly<Record<string, string>>;
  readonly results: readonly CreatePullRequestResult[];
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

export interface GitHubRepoTarget {
  readonly host: string;
  readonly ownerRepo: string;
  readonly repoSpecifier: string;
  readonly pushUrl?: string;
}

function normalizeGitHubHost(rawHost: string): string {
  const normalized = rawHost.trim().toLowerCase();
  return normalized === "ssh.github.com" ? "github.com" : normalized;
}

export function parseGitHubRepoTarget(remoteUrl: string): GitHubRepoTarget | null {
  const trimmed = remoteUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (trimmed.length === 0) {
    return null;
  }
  if (!trimmed.includes("://")) {
    const sshMatch = /^(?:[^@\s:/]+@)?([^:\s/]{2,}):([^/\s]+\/[^/\s]+)$/.exec(trimmed);
    if (sshMatch?.[1] && sshMatch[2]) {
      const host = normalizeGitHubHost(sshMatch[1]);
      const ownerRepo = sshMatch[2].toLowerCase();
      return {
        host,
        ownerRepo,
        repoSpecifier: `${host}/${ownerRepo}`,
      };
    }
  }
  if (/^(?:https?|ssh):\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const host = normalizeGitHubHost(url.hostname);
      const segments = url.pathname.replace(/^\/+/, "").split("/").filter(Boolean);
      if (host.length > 0 && segments.length >= 2) {
        const ownerRepo =
          `${segments[segments.length - 2]}/${segments[segments.length - 1]}`.toLowerCase();
        return {
          host,
          ownerRepo,
          repoSpecifier: `${host}/${ownerRepo}`,
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function parseGitHubRepoSlug(remoteUrl: string): string | null {
  return parseGitHubRepoTarget(remoteUrl)?.ownerRepo ?? null;
}

async function resolveGitDirFromWorktree(worktreePath: string): Promise<string | null> {
  const dotGitPath = join(worktreePath, ".git");
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(dotGitPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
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
    throw new Error(`Invalid .git file (missing gitdir:) in worktree ${worktreePath}`);
  }
  throw new Error(`Unexpected .git entry type in worktree ${worktreePath}`);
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
  options: CommandRunnerOptions,
): Promise<CommandRunnerResult> {
  try {
    const opts = {
      cwd: options.cwd,
      env: options.env ?? createIsolatedGitEnv(),
      maxBuffer: 16 * 1024 * 1024,
      signal: options.signal,
      timeout: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      windowsHide: true,
    };
    const { stdout, stderr } =
      file === "git"
        ? await execGit(args, opts)
        : await execFileAsync(resolveHostCommand(file, opts.env), [...args], {
            ...opts,
            env: childEnv(opts.env),
          });
    return {
      stdout: stdout.trimEnd(),
      stderr: stderr.trimEnd(),
      exitCode: 0,
    };
  } catch (err) {
    if (options.signal?.aborted) {
      throw err;
    }
    const execErr = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
    };
    const exitCode = typeof execErr.code === "number" ? execErr.code : execErr.killed ? 124 : -1;
    const executionError = typeof execErr.code !== "number" ? true : undefined;
    const timeoutDetail = execErr.killed
      ? `${file} timed out after ${options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS}ms`
      : execErr.message;
    return {
      stdout: (execErr.stdout ?? "").trimEnd(),
      stderr: (execErr.stderr || timeoutDetail).trimEnd(),
      exitCode,
      ...(executionError ? { executionError: true } : {}),
    };
  }
}

export class GitHubPrService {
  readonly runner: CommandRunner;
  private readonly semaphores: RepoSemaphorePool;
  private readonly now: () => number;

  constructor(options: GitHubPrServiceOptions = {}) {
    this.runner = options.runner ?? defaultExecFileRunner;
    this.semaphores = options.semaphores ?? defaultRepoSemaphorePool;
    this.now = options.now ?? (() => Date.now());
  }

  private async buildCommitIdentityEnv(
    worktreePath: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = createIsolatedGitEnv();
    const needsName = !env.GIT_AUTHOR_NAME || !env.GIT_COMMITTER_NAME;
    const needsEmail = !env.GIT_AUTHOR_EMAIL || !env.GIT_COMMITTER_EMAIL;
    if (!needsName && !needsEmail) {
      return env;
    }
    const cfgRes = await this.runRunner(
      "git",
      ["config", "--null", "--get-regexp", "^user\\.(name|email)$"],
      worktreePath,
      { ...cmdOpts, env },
    );
    const { hasName, hasEmail } =
      cfgRes.exitCode === 0
        ? parseGitUserIdentityConfig(cfgRes.stdout)
        : { hasName: false, hasEmail: false };
    if (needsName && !hasName) {
      env.GIT_AUTHOR_NAME = env.GIT_AUTHOR_NAME ?? "AnyProjects";
      env.GIT_COMMITTER_NAME = env.GIT_COMMITTER_NAME ?? "AnyProjects";
    }
    if (needsEmail && !hasEmail) {
      env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL ?? "pr@anyprojects.local";
      env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "pr@anyprojects.local";
    }
    return env;
  }

  private async resolveRemoteNameForBase(
    cwd: string,
    baseBranch: string,
    fallbackRemote: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
    baseRemoteRef?: string | null,
  ): Promise<{ readonly remote: string; readonly remoteRef: string }> {
    const explicitBaseRemoteRef = baseRemoteRef?.trim() || null;
    if (explicitBaseRemoteRef) {
      const strippedRef = explicitBaseRemoteRef.startsWith("refs/remotes/")
        ? explicitBaseRemoteRef.slice("refs/remotes/".length)
        : explicitBaseRemoteRef;
      const remotesRes = await this.runRunner("git", ["remote"], cwd, cmdOpts);
      let resolvedRemote = "";
      if (remotesRes.exitCode === 0) {
        const remotes = remotesRes.stdout
          .split(/\r?\n/)
          .map((r) => r.trim())
          .filter(Boolean)
          .sort((a, b) => b.length - a.length);
        const matched = remotes.find((r) => strippedRef.startsWith(`${r}/`));
        if (matched) {
          resolvedRemote = matched;
        }
      }
      if (!resolvedRemote && strippedRef.includes("/")) {
        resolvedRemote = strippedRef.slice(0, strippedRef.indexOf("/"));
      }
      if (!resolvedRemote || resolvedRemote.startsWith("-")) {
        throw new Error(
          `Cannot resolve remote from explicit baseRemoteRef ${JSON.stringify(explicitBaseRemoteRef)}`,
        );
      }
      const fullRef = explicitBaseRemoteRef.startsWith("refs/remotes/")
        ? explicitBaseRemoteRef
        : `refs/remotes/${strippedRef}`;
      return { remote: resolvedRemote, remoteRef: fullRef };
    }

    const branchRemoteRes = await this.runRunner(
      "git",
      ["config", "--get", `branch.${baseBranch}.remote`],
      cwd,
      cmdOpts,
    );
    const branchRemote = branchRemoteRes.exitCode === 0 ? branchRemoteRes.stdout.trim() : "";
    const resolvedRemote =
      branchRemote.length > 0 && branchRemote !== "." && !branchRemote.startsWith("-")
        ? branchRemote
        : fallbackRemote;
    if (resolvedRemote === ".") {
      throw new Error(
        `Cannot fetch remote base branch "${baseBranch}" from local tracking remote "."`,
      );
    }
    return {
      remote: resolvedRemote,
      remoteRef: `refs/remotes/${resolvedRemote}/${baseBranch}`,
    };
  }

  /**
   * Fetches `<remote>/<baseBranch>` under per-repo `Semaphore(1)` and returns the updated
   * tracking ref and commit SHA for `RunVerification(baseTarget: "remote")`.
   */
  async fetchRemoteBaseBranch(
    options: Omit<FetchRemoteBaseBranchOptions, "runner" | "semaphores">,
  ): Promise<FetchRemoteBaseBranchResult> {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("fetchRemoteBaseBranch aborted");
    }
    const repoPath = resolve(options.repoPath);
    const baseBranch = assertNonEmptyFlagSafe("baseBranch", options.baseBranch).replace(
      /^refs\/heads\//,
      "",
    );
    const fallbackRemote = assertNonEmptyFlagSafe("remote", options.remote ?? "origin");
    const cmdOpts = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    const lockKey = await resolvePhysicalRepoLockKey(repoPath, options.repoId, {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    });

    return this.semaphores.runExclusive(
      lockKey,
      () =>
        this.fetchRemoteBaseBranchUnlocked({
          repoPath,
          baseBranch,
          fallbackRemote,
          ...(options.baseRemoteRef !== undefined ? { baseRemoteRef: options.baseRemoteRef } : {}),
          cmdOpts,
        }),
      options.signal,
    );
  }

  async fetchRemoteBaseBranchUnlocked(params: {
    readonly repoPath: string;
    readonly baseBranch: string;
    readonly fallbackRemote?: string;
    readonly baseRemoteRef?: string | null;
    readonly cmdOpts?: {
      readonly signal?: AbortSignal | undefined;
      readonly timeoutMs?: number | undefined;
    };
  }): Promise<FetchRemoteBaseBranchResult> {
    const cmdOpts = {
      ...(params.cmdOpts?.signal !== undefined ? { signal: params.cmdOpts.signal } : {}),
      ...(params.cmdOpts?.timeoutMs !== undefined ? { timeoutMs: params.cmdOpts.timeoutMs } : {}),
    };
    const { remote, remoteRef } = await this.resolveRemoteNameForBase(
      params.repoPath,
      params.baseBranch,
      params.fallbackRemote ?? "origin",
      cmdOpts,
      params.baseRemoteRef,
    );
    await this.runChecked(
      "git",
      ["fetch", "--no-tags", "--quiet", remote, `+refs/heads/${params.baseBranch}:${remoteRef}`],
      params.repoPath,
      cmdOpts,
    );
    const revRes = await this.runChecked(
      "git",
      ["rev-parse", "--verify", `${remoteRef}^{commit}`],
      params.repoPath,
      cmdOpts,
    );
    return {
      remote,
      baseBranch: params.baseBranch,
      remoteRef,
      baseSha: revRes.stdout.trim(),
    };
  }

  private runRunner(
    file: string,
    args: readonly string[],
    cwd: string,
    options?: {
      readonly env?: NodeJS.ProcessEnv;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    },
  ): Promise<CommandRunnerResult> {
    if (options?.signal?.aborted) {
      throw new Error(`${file} ${args.join(" ")} aborted`);
    }
    const runnerOpts: CommandRunnerOptions = {
      cwd,
      ...(options?.env ? { env: options.env } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    return this.runner(file, args, runnerOpts);
  }

  private async runChecked(
    file: string,
    args: readonly string[],
    cwd: string,
    options?: {
      readonly env?: NodeJS.ProcessEnv;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    },
  ): Promise<CommandRunnerResult> {
    const res = await this.runRunner(file, args, cwd, options);
    if (res.exitCode !== 0 || res.executionError) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
      throw new Error(`${file} ${args.join(" ")} failed: ${detail}`);
    }
    return res;
  }

  private async unstageSetupArtifactPathspecs(
    worktreePath: string,
    rawSetupPaths: readonly string[],
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
    hasHeadCommit = true,
  ): Promise<void> {
    if (rawSetupPaths.length === 0) {
      return;
    }
    const literalEnv: NodeJS.ProcessEnv = {
      ...createIsolatedGitEnv(),
      GIT_LITERAL_PATHSPECS: "1",
    };
    const envOpts = {
      ...cmdOpts,
      env: literalEnv,
    };
    for (const chunk of chunkPathsByByteBudget(rawSetupPaths)) {
      if (hasHeadCommit) {
        await this.runChecked(
          "git",
          ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...chunk],
          worktreePath,
          envOpts,
        );
      } else {
        await this.runChecked(
          "git",
          ["--literal-pathspecs", "rm", "--cached", "-q", "--ignore-unmatch", "--", ...chunk],
          worktreePath,
          envOpts,
        );
      }
    }
  }

  private async resolveTargetHost(
    target: GitHubRepoTarget | null,
    rawUrl: string,
    cwd: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<GitHubRepoTarget | null> {
    const trimmed = rawUrl.trim();
    if (
      !target ||
      target.host === "github.com" ||
      target.host.startsWith("-") ||
      (!/^ssh:\/\//i.test(trimmed) && trimmed.includes("://"))
    ) {
      return target;
    }
    const sshRes = await this.runRunner("ssh", ["-G", "--", target.host], cwd, cmdOpts);
    if (sshRes.executionError || sshRes.exitCode !== 0) {
      return target;
    }
    for (const line of sshRes.stdout.split(/\r?\n/)) {
      const match = /^\s*hostname\s+(\S+)\s*$/i.exec(line);
      if (match?.[1]) {
        const resolvedHost = normalizeGitHubHost(match[1]);
        if (resolvedHost.length > 0 && resolvedHost !== target.host) {
          return {
            host: resolvedHost,
            ownerRepo: target.ownerRepo,
            repoSpecifier: `${resolvedHost}/${target.ownerRepo}`,
          };
        }
        break;
      }
    }
    return target;
  }

  private async resolveBaseRepoTarget(
    cwd: string,
    baseBranch: string,
    remote: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
    baseRemoteRef?: string | null,
  ): Promise<GitHubRepoTarget | null> {
    const explicitBaseRemoteRef = baseRemoteRef?.trim() || null;
    if (explicitBaseRemoteRef) {
      const strippedRef = explicitBaseRemoteRef.startsWith("refs/remotes/")
        ? explicitBaseRemoteRef.slice("refs/remotes/".length)
        : explicitBaseRemoteRef;
      let resolvedRemote = "";
      const remotesRes = await this.runRunner("git", ["remote"], cwd, cmdOpts);
      if (remotesRes.executionError) {
        const detail =
          remotesRes.stderr.trim() ||
          remotesRes.stdout.trim() ||
          `exit code ${remotesRes.exitCode}`;
        throw new Error(`git remote failed: ${detail}`);
      }
      if (remotesRes.exitCode === 0) {
        const remotes = remotesRes.stdout
          .split(/\r?\n/)
          .map((r) => r.trim())
          .filter(Boolean)
          .sort((a, b) => b.length - a.length);
        const matched = remotes.find((r) => strippedRef.startsWith(`${r}/`));
        if (matched) {
          resolvedRemote = matched;
        }
      }
      if (!resolvedRemote && strippedRef.includes("/")) {
        resolvedRemote = strippedRef.slice(0, strippedRef.indexOf("/"));
      }
      if (!resolvedRemote || resolvedRemote.startsWith("-")) {
        throw new Error(
          `Cannot resolve remote from explicit baseRemoteRef ${JSON.stringify(explicitBaseRemoteRef)}`,
        );
      }
      const explicitUrlRes = await this.runRunner(
        "git",
        ["remote", "get-url", resolvedRemote],
        cwd,
        cmdOpts,
      );
      if (explicitUrlRes.executionError || explicitUrlRes.exitCode !== 0) {
        const detail =
          explicitUrlRes.stderr.trim() ||
          explicitUrlRes.stdout.trim() ||
          `exit code ${explicitUrlRes.exitCode}`;
        throw new Error(`git remote get-url ${resolvedRemote} failed: ${detail}`);
      }
      const explicitTarget = await this.resolveTargetHost(
        parseGitHubRepoTarget(explicitUrlRes.stdout),
        explicitUrlRes.stdout,
        cwd,
        cmdOpts,
      );
      if (!explicitTarget) {
        throw new Error(
          `Cannot parse GitHub repository target from remote ${JSON.stringify(resolvedRemote)}`,
        );
      }
      return explicitTarget;
    }

    const branchRemoteRes = await this.runRunner(
      "git",
      ["config", "--get", `branch.${baseBranch}.remote`],
      cwd,
      cmdOpts,
    );
    if (branchRemoteRes.executionError) {
      const detail =
        branchRemoteRes.stderr.trim() ||
        branchRemoteRes.stdout.trim() ||
        `exit code ${branchRemoteRes.exitCode}`;
      throw new Error(`git config --get branch.${baseBranch}.remote failed: ${detail}`);
    }
    const branchRemote = branchRemoteRes.exitCode === 0 ? branchRemoteRes.stdout.trim() : "";
    if (branchRemote.length > 0 && branchRemote !== "." && !branchRemote.startsWith("-")) {
      const urlRes = await this.runRunner("git", ["remote", "get-url", branchRemote], cwd, cmdOpts);
      if (urlRes.executionError) {
        const detail =
          urlRes.stderr.trim() || urlRes.stdout.trim() || `exit code ${urlRes.exitCode}`;
        throw new Error(`git remote get-url ${branchRemote} failed: ${detail}`);
      }
      if (urlRes.exitCode === 0) {
        const target = await this.resolveTargetHost(
          parseGitHubRepoTarget(urlRes.stdout),
          urlRes.stdout,
          cwd,
          cmdOpts,
        );
        if (target) {
          return target;
        }
      }
    }
    const fetchUrlRes = await this.runRunner("git", ["remote", "get-url", remote], cwd, cmdOpts);
    if (fetchUrlRes.executionError) {
      const detail =
        fetchUrlRes.stderr.trim() ||
        fetchUrlRes.stdout.trim() ||
        `exit code ${fetchUrlRes.exitCode}`;
      throw new Error(`git remote get-url ${remote} failed: ${detail}`);
    }
    return fetchUrlRes.exitCode === 0
      ? this.resolveTargetHost(
          parseGitHubRepoTarget(fetchUrlRes.stdout),
          fetchUrlRes.stdout,
          cwd,
          cmdOpts,
        )
      : null;
  }

  private async resolveHeadRepoTarget(
    cwd: string,
    remote: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<GitHubRepoTarget | null> {
    let pushUrlRes = await this.runRunner(
      "git",
      ["remote", "get-url", "--push", "--all", remote],
      cwd,
      cmdOpts,
    );
    if (pushUrlRes.executionError) {
      const detail =
        pushUrlRes.stderr.trim() || pushUrlRes.stdout.trim() || `exit code ${pushUrlRes.exitCode}`;
      throw new Error(`git remote get-url --push --all ${remote} failed: ${detail}`);
    }
    if (pushUrlRes.exitCode !== 0) {
      const fallbackPushRes = await this.runRunner(
        "git",
        ["remote", "get-url", "--push", remote],
        cwd,
        cmdOpts,
      );
      if (fallbackPushRes.executionError) {
        const detail =
          fallbackPushRes.stderr.trim() ||
          fallbackPushRes.stdout.trim() ||
          `exit code ${fallbackPushRes.exitCode}`;
        throw new Error(`git remote get-url --push ${remote} failed: ${detail}`);
      }
      pushUrlRes = fallbackPushRes;
    }
    if (pushUrlRes.exitCode === 0 && pushUrlRes.stdout.trim().length > 0) {
      const pushUrls = pushUrlRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (pushUrls.length > 1) {
        const distinctKeys = new Set<string>();
        for (const rawPushUrl of pushUrls) {
          const resolved = await this.resolveTargetHost(
            parseGitHubRepoTarget(rawPushUrl),
            rawPushUrl,
            cwd,
            cmdOpts,
          );
          distinctKeys.add(resolved ? resolved.repoSpecifier : rawPushUrl);
        }
        if (distinctKeys.size > 1) {
          throw new Error(
            `Remote ${JSON.stringify(remote)} has multiple push URLs (${pushUrls.length} URLs); configure a single push URL before creating or looking up a pull request`,
          );
        }
      }
      const primaryPushUrl = pushUrls[0] ?? "";
      const target = await this.resolveTargetHost(
        parseGitHubRepoTarget(primaryPushUrl),
        primaryPushUrl,
        cwd,
        cmdOpts,
      );
      return target ? { ...target, pushUrl: primaryPushUrl } : null;
    }
    const fetchUrlRes = await this.runRunner("git", ["remote", "get-url", remote], cwd, cmdOpts);
    if (fetchUrlRes.executionError) {
      const detail =
        fetchUrlRes.stderr.trim() ||
        fetchUrlRes.stdout.trim() ||
        `exit code ${fetchUrlRes.exitCode}`;
      throw new Error(`git remote get-url ${remote} failed: ${detail}`);
    }
    if (fetchUrlRes.exitCode !== 0) {
      return null;
    }
    const trimmedFetchUrl = fetchUrlRes.stdout.trim();
    const target = await this.resolveTargetHost(
      parseGitHubRepoTarget(trimmedFetchUrl),
      trimmedFetchUrl,
      cwd,
      cmdOpts,
    );
    return target ? { ...target, ...(trimmedFetchUrl ? { pushUrl: trimmedFetchUrl } : {}) } : null;
  }

  private async syncAndPushBranchLocked(
    options: SyncAndPushBranchOptions & {
      readonly fallbackCommitMessage?: string;
      readonly allowSameBranchName?: boolean;
    },
  ): Promise<SyncAndPushBranchResult> {
    const worktreePath = resolve(options.worktreePath);
    const baseBranch = assertNonEmptyFlagSafe("baseBranch", options.baseBranch);
    const remote = assertNonEmptyFlagSafe("remote", options.remote ?? "origin");
    const cmdOpts = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };

    // 1. Verify worktree is inside a git repository
    const insideRes = await this.runChecked(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      worktreePath,
      cmdOpts,
    );
    if (insideRes.stdout.trim() !== "true") {
      throw new Error(`Not a valid git worktree: ${worktreePath}`);
    }

    // 2. Resolve and validate branch name
    const headBranchRes = await this.runChecked(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      worktreePath,
      cmdOpts,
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

    if (!options.allowSameBranchName && branchName === baseBranch) {
      throw new Error(
        `Head branch (${JSON.stringify(branchName)}) must differ from base branch (${JSON.stringify(baseBranch)})`,
      );
    }

    // 3. Check working tree cleanliness and auto-commit if configured/permitted
    const statusRes = await this.runChecked(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
      worktreePath,
      cmdOpts,
    );
    const isDirty = statusRes.stdout.replace(/\0/g, "").trim().length > 0;
    let committed = false;

    if (isDirty) {
      if (options.requireClean && !options.autoCommitMessage) {
        throw new Error(
          `Worktree ${worktreePath} has uncommitted changes; commit them or supply autoCommitMessage before creating a PR`,
        );
      }
      const worktreeGitDir = await resolveGitDirFromWorktree(worktreePath);
      const setupRecords = worktreeGitDir
        ? await readWorktreeSetupArtifactRecordsFromGitDir(worktreeGitDir, { strict: true })
        : [];
      let hasHeadCommit = false;
      if (setupRecords.length > 0) {
        const headCheckRes = await this.runRunner(
          "git",
          ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
          worktreePath,
          cmdOpts,
        );
        if (headCheckRes.executionError) {
          const detail =
            headCheckRes.stderr.trim() ||
            headCheckRes.stdout.trim() ||
            `exit code ${headCheckRes.exitCode}`;
          throw new Error(`git rev-parse HEAD^{commit} failed: ${detail}`);
        }
        hasHeadCommit = headCheckRes.exitCode === 0;
      }
      const unchangedSetupInRealIndex =
        setupRecords.length > 0
          ? new Set(
              await filterUnchangedStagedSetupArtifactPaths(
                worktreePath,
                setupRecords,
                (args) => this.runRunner("git", args, worktreePath, cmdOpts),
                undefined,
                hasHeadCommit ? "HEAD" : null,
              ),
            )
          : undefined;
      const divergentPaths = findDivergentStagedWorktreePaths(
        statusRes.stdout,
        unchangedSetupInRealIndex,
      );
      if (divergentPaths.length > 0) {
        throw new Error(
          `Worktree ${worktreePath} has staged index changes that differ from the working tree (${divergentPaths.join(", ")}); commit or unstage them before syncing`,
        );
      }
      const commitMessage = (
        options.autoCommitMessage ??
        options.fallbackCommitMessage ??
        `Sync changes on ${branchName}`
      ).trim();
      let needsSetupArtifactCleanup = setupRecords.length > 0;
      let computedSetupArtifacts: readonly string[] | null = null;
      try {
        await this.runChecked("git", ["add", "-A"], worktreePath, cmdOpts);
        const setupArtifacts =
          setupRecords.length > 0
            ? await filterUnchangedStagedSetupArtifactPaths(
                worktreePath,
                setupRecords,
                (args) => this.runRunner("git", args, worktreePath, cmdOpts),
                undefined,
                hasHeadCommit ? "HEAD" : null,
              )
            : [];
        computedSetupArtifacts = setupArtifacts;
        if (worktreeGitDir) {
          await this.assertNoDirtySubmodulesBeforeCommit(worktreePath, cmdOpts);
        }
        if (setupArtifacts.length > 0) {
          await this.unstageSetupArtifactPathspecs(
            worktreePath,
            setupArtifacts,
            cmdOpts,
            hasHeadCommit,
          );
          needsSetupArtifactCleanup = false;
          const diffCachedRes = await this.runRunner(
            "git",
            ["diff", "--cached", "--quiet"],
            worktreePath,
            cmdOpts,
          );
          if (diffCachedRes.executionError) {
            const detail =
              diffCachedRes.stderr.trim() ||
              diffCachedRes.stdout.trim() ||
              `exit code ${diffCachedRes.exitCode}`;
            throw new Error(`git diff --cached --quiet failed: ${detail}`);
          }
          if (diffCachedRes.exitCode === 1) {
            await this.runChecked("git", ["commit", "-m", commitMessage], worktreePath, cmdOpts);
            committed = true;
          } else if (diffCachedRes.exitCode !== 0) {
            const detail =
              diffCachedRes.stderr.trim() ||
              diffCachedRes.stdout.trim() ||
              `exit code ${diffCachedRes.exitCode}`;
            throw new Error(`git diff --cached --quiet failed: ${detail}`);
          }
        } else {
          needsSetupArtifactCleanup = false;
          await this.runChecked("git", ["commit", "-m", commitMessage], worktreePath, cmdOpts);
          committed = true;
        }
      } finally {
        if (needsSetupArtifactCleanup) {
          const cleanupTimeoutMs = Math.min(
            options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
            15_000,
          );
          const cleanupOpts = { timeoutMs: cleanupTimeoutMs };
          const artifactsToClean =
            computedSetupArtifacts ??
            (await filterUnchangedStagedSetupArtifactPaths(
              worktreePath,
              setupRecords,
              (args) => this.runRunner("git", args, worktreePath, cleanupOpts),
              undefined,
              hasHeadCommit ? "HEAD" : null,
            ).catch(() => []));
          if (artifactsToClean.length > 0) {
            await this.unstageSetupArtifactPathspecs(
              worktreePath,
              artifactsToClean,
              cleanupOpts,
              hasHeadCommit,
            ).catch(() => undefined);
          }
        }
      }
    }

    // 4. Push branch safely via execFile (omit -u when pushing to explicit URL, same branch name cross-repo, or already-configured branch tracking)
    const pushDestination = options.pushTargetUrl
      ? assertNonEmptyFlagSafe("pushTargetUrl", options.pushTargetUrl)
      : remote;
    let pushSetUpstream = !options.allowSameBranchName && !options.pushTargetUrl;
    if (pushSetUpstream) {
      const existingRemoteRes = await this.runRunner(
        "git",
        ["config", "--get", `branch.${branchName}.remote`],
        worktreePath,
        cmdOpts,
      );
      if (existingRemoteRes.executionError) {
        const detail =
          existingRemoteRes.stderr.trim() ||
          existingRemoteRes.stdout.trim() ||
          `exitCode=${String(existingRemoteRes.exitCode)}`;
        throw new Error(`git config --get branch.${branchName}.remote failed: ${detail}`);
      }
      const existingRemote = existingRemoteRes.stdout.trim();
      if (existingRemoteRes.exitCode === 0 && existingRemote.length > 0) {
        pushSetUpstream = false;
      }
    }
    await this.runChecked(
      "git",
      [
        "push",
        ...(pushSetUpstream ? ["-u"] : []),
        pushDestination,
        `refs/heads/${branchName}:refs/heads/${branchName}`,
      ],
      worktreePath,
      cmdOpts,
    );

    return { branchName, baseBranch, committed };
  }

  private async assertNoDirtySubmodulesBeforeCommit(
    worktreePath: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<void> {
    const lsFilesRes = await this.runRunner("git", ["ls-files", "-s", "-z"], worktreePath, cmdOpts);
    if (lsFilesRes.executionError || lsFilesRes.exitCode !== 0) {
      const detail =
        lsFilesRes.stderr.trim() || lsFilesRes.stdout.trim() || `exit code ${lsFilesRes.exitCode}`;
      throw new Error(`git ls-files -s -z failed in ${worktreePath}: ${detail}`);
    }
    const submodulePaths: string[] = [];
    for (const [entryPath, entry] of parseStagedIndexEntries(lsFilesRes.stdout)) {
      if (entry.mode === "160000") {
        submodulePaths.push(entryPath);
      }
    }
    if (submodulePaths.length === 0) {
      return;
    }
    const dirtySubmodules: string[] = [];
    for (const chunk of chunkPathsByByteBudget(submodulePaths)) {
      const subStatusRes = await this.runRunner(
        "git",
        [
          "--literal-pathspecs",
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=normal",
          "--ignore-submodules=none",
          "--",
          ...chunk,
        ],
        worktreePath,
        cmdOpts,
      );
      if (subStatusRes.executionError || subStatusRes.exitCode !== 0) {
        const detail =
          subStatusRes.stderr.trim() ||
          subStatusRes.stdout.trim() ||
          `exit code ${subStatusRes.exitCode}`;
        throw new Error(`git status on submodules failed in ${worktreePath}: ${detail}`);
      }
      for (const token of subStatusRes.stdout.split("\0")) {
        if (token.length >= 4 && token[1] !== " ") {
          dirtySubmodules.push(token.slice(3));
        }
      }
    }
    if (dirtySubmodules.length > 0) {
      throw new Error(
        `Cannot commit or push worktree ${worktreePath}: submodule(s) (${dirtySubmodules.join(", ")}) have uncommitted changes that cannot be staged into the parent repository; commit or discard changes inside the submodule first`,
      );
    }
  }

  /**
   * Validates the worker worktree, auto-commits any uncommitted winner changes while
   * excluding setup script artifacts, and pushes the branch to the remote.
   */
  async syncAndPushBranch(options: SyncAndPushBranchOptions): Promise<SyncAndPushBranchResult> {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("syncAndPushBranch aborted");
    }
    const worktreePath = resolve(options.worktreePath);
    const lockKey = await resolvePhysicalRepoLockKey(worktreePath, options.repoId, {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    });
    return this.semaphores.runExclusive(
      lockKey,
      async () => {
        if (options.verificationSpec && options.verificationSpec.commands.length > 0) {
          const threadId = options.threadId ?? options.verificationRun?.threadId;
          if (!threadId) {
            throw new VerificationAdoptGateError(
              "UNVERIFIED_RUN",
              "syncAndPushBranch with verificationSpec requires threadId or verificationRun.threadId",
            );
          }
          const verified = await this.pushVerifiedPrCommitLocked({
            threadId,
            repoId: options.repoId,
            worktreePath,
            baseBranch: options.baseBranch,
            ...(options.branchName ? { branchName: options.branchName } : {}),
            ...(options.remote ? { remote: options.remote } : {}),
            ...(options.pushTargetUrl ? { pushTargetUrl: options.pushTargetUrl } : {}),
            ...(options.baseRemoteRef !== undefined
              ? { baseRemoteRef: options.baseRemoteRef }
              : {}),
            ...(options.allowSameBranchName !== undefined
              ? { allowSameBranchName: options.allowSameBranchName }
              : {}),
            commitMessage:
              options.autoCommitMessage?.trim() ||
              `Verified update for ${options.branchName ?? threadId}`,
            verificationSpec: options.verificationSpec,
            verificationRun: options.verificationRun,
            cmdOpts: {
              ...(options.signal ? { signal: options.signal } : {}),
              ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            },
          });
          return {
            branchName: verified.branchName,
            baseBranch: verified.baseBranch,
            committed: false,
            verifiedPrCommit: verified.verifiedPrCommit,
          };
        }
        return this.syncAndPushBranchLocked(options);
      },
      options.signal,
    );
  }

  private async validateVerifiedPrGateLocked(options: {
    readonly worktreePath: string;
    readonly baseBranch: string;
    readonly branchName?: string;
    readonly remote?: string;
    readonly baseRemoteRef?: string | null;
    readonly allowSameBranchName?: boolean;
    readonly verificationSpec: RepositoryVerificationSpec;
    readonly verificationRun: VerificationRun | null | undefined;
    readonly cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number };
  }): Promise<{
    readonly branchName: string;
    readonly baseBranch: string;
    readonly baseRemote: string;
    readonly checkpointCommit: string;
    readonly verificationRun: VerificationRun;
  }> {
    const { worktreePath, cmdOpts, verificationSpec, verificationRun } = options;
    const baseBranch = assertNonEmptyFlagSafe("baseBranch", options.baseBranch).replace(
      /^refs\/heads\//,
      "",
    );
    const remote = assertNonEmptyFlagSafe("remote", options.remote ?? "origin");

    const insideRes = await this.runChecked(
      "git",
      ["rev-parse", "--is-inside-work-tree"],
      worktreePath,
      cmdOpts,
    );
    if (insideRes.stdout.trim() !== "true") {
      throw new Error(`Not a valid git worktree: ${worktreePath}`);
    }

    const headBranchRes = await this.runChecked(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      worktreePath,
      cmdOpts,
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
    if (!options.allowSameBranchName && branchName === baseBranch) {
      throw new Error(
        `Head branch (${JSON.stringify(branchName)}) must differ from base branch (${JSON.stringify(baseBranch)})`,
      );
    }

    // §2.4 Gate Condition 1 & 5: passing adoptable VerificationRun without locked test tampering
    if (verificationRun?.status !== "passed") {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot push PR for ${branchName}: passing VerificationRun is required (got ${verificationRun?.status ?? "none"})`,
      );
    }
    if (!verificationRun.adoptable || verificationRun.requestedScope !== "full_adoptable") {
      throw new VerificationAdoptGateError(
        "NOT_ADOPTABLE",
        `Cannot push PR for ${branchName}: VerificationRun ${verificationRun.id} is not adoptable`,
      );
    }
    if (verificationRun.testDelta.upstreamLockedTestsTouched) {
      throw new VerificationAdoptGateError(
        "LOCKED_TESTS_TOUCHED",
        `Cannot push PR for ${branchName}: VerificationRun ${verificationRun.id} modified upstream locked tests`,
      );
    }
    if (verificationRun.redGreenProof?.required && !verificationRun.redGreenProof.satisfied) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot push PR for ${branchName}: VerificationRun ${verificationRun.id} failed required Red-Green proof (${verificationRun.redGreenProof.failureReason ?? "unsatisfied"})`,
      );
    }
    if (
      !verificationRun.baseSha ||
      !verificationRun.headTreeHash ||
      !verificationRun.mergedTreeHash
    ) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot push PR for ${branchName}: VerificationRun ${verificationRun.id} is missing baseSha/headTreeHash/mergedTreeHash`,
      );
    }

    // §2.4 Gate Condition 4: specHash matches current VerificationSpec
    if (verificationRun.specHash !== verificationSpec.specHash) {
      throw new VerificationAdoptGateError(
        "STALE_SPEC",
        `Cannot push PR for ${branchName}: VerificationRun specHash (${verificationRun.specHash}) does not match current specHash (${verificationSpec.specHash})`,
      );
    }

    // §2.4 Gate Condition 2: live worktree tree hash matches run.headTreeHash (NO `git add -A && git commit`)
    const liveSnapshot = await stageCleanWorktreeTreeUnlocked({
      worktreePath,
      ...(cmdOpts.signal ? { signal: cmdOpts.signal } : {}),
      ...(cmdOpts.timeoutMs !== undefined ? { timeoutMs: cmdOpts.timeoutMs } : {}),
    });
    if (liveSnapshot.treeSha !== verificationRun.headTreeHash) {
      throw new VerificationAdoptGateError(
        "STALE_HEAD_TREE",
        `Live worktree tree (${liveSnapshot.treeSha}) differs from verified headTreeHash (${verificationRun.headTreeHash})`,
      );
    }

    // §2.4 Gate Condition 3: remote `<baseBranch>` head SHA matches run.baseSha
    const { remote: baseRemote } = await this.resolveRemoteNameForBase(
      worktreePath,
      baseBranch,
      remote,
      cmdOpts,
      options.baseRemoteRef,
    );
    const lsRemoteRes = await this.runChecked(
      "git",
      ["ls-remote", "--heads", baseRemote, `refs/heads/${baseBranch}`],
      worktreePath,
      cmdOpts,
    );
    const expectedRefSuffix = `\trefs/heads/${baseBranch}`;
    let currentRemoteBaseSha = "";
    for (const line of lsRemoteRes.stdout.split(/\r?\n/)) {
      const trimmedLine = line.trim();
      if (!trimmedLine) {
        continue;
      }
      if (trimmedLine.endsWith(expectedRefSuffix)) {
        currentRemoteBaseSha = trimmedLine
          .slice(0, trimmedLine.length - expectedRefSuffix.length)
          .trim();
        break;
      }
    }
    if (!currentRemoteBaseSha) {
      throw new VerificationAdoptGateError(
        "STALE_REMOTE_BASE",
        `Remote ${baseRemote} has no branch refs/heads/${baseBranch}`,
      );
    }
    if (currentRemoteBaseSha !== verificationRun.baseSha) {
      throw new VerificationAdoptGateError(
        "STALE_REMOTE_BASE",
        `Remote ${baseRemote} refs/heads/${baseBranch} (${currentRemoteBaseSha}) does not match verified baseSha (${verificationRun.baseSha})`,
      );
    }

    const cpRes = await this.runRunner(
      "git",
      ["rev-parse", "--verify", "--quiet", `${verificationRun.checkpointRef}^{commit}`],
      worktreePath,
      cmdOpts,
    );
    if (cpRes.exitCode !== 0 || cpRes.stdout.trim().length === 0) {
      throw new VerificationAdoptGateError(
        "MISSING_CHECKPOINT",
        `Failed to resolve checkpointRef ${JSON.stringify(verificationRun.checkpointRef)}`,
      );
    }
    const checkpointCommit = cpRes.stdout.trim();

    return {
      branchName,
      baseBranch,
      baseRemote,
      checkpointCommit,
      verificationRun,
    };
  }

  async preflightCreatePullRequest(options: CreatePullRequestOptions): Promise<void> {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("createPullRequest preflight aborted");
    }
    const worktreePath = resolve(options.worktreePath);
    const title = options.title.trim();
    if (title.length === 0) {
      throw new Error("Pull request title must not be empty");
    }
    const cmdOpts = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    const lockKey = await resolvePhysicalRepoLockKey(worktreePath, options.repoId, {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    });
    const isVerifiedRepo =
      options.verificationSpec !== null &&
      options.verificationSpec !== undefined &&
      options.verificationSpec.commands.length > 0;

    if (
      !isVerifiedRepo &&
      options.verificationRun?.redGreenProof?.required &&
      !options.verificationRun.redGreenProof.satisfied
    ) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot create PR for ${options.threadId}: VerificationRun ${options.verificationRun.id} failed required Red-Green proof (${options.verificationRun.redGreenProof.failureReason ?? "unsatisfied"})`,
      );
    }

    await this.semaphores.runExclusive(
      lockKey,
      async () => {
        const requestedBaseBranch = assertNonEmptyFlagSafe("baseBranch", options.baseBranch);
        const remote = assertNonEmptyFlagSafe("remote", options.remote ?? "origin");
        const resolvedBaseTarget = await this.resolveBaseRepoTarget(
          worktreePath,
          requestedBaseBranch,
          remote,
          cmdOpts,
          options.baseRemoteRef,
        );
        const resolvedHeadTarget = resolvedBaseTarget
          ? await this.resolveHeadRepoTarget(worktreePath, remote, cmdOpts)
          : null;
        if (resolvedBaseTarget && resolvedHeadTarget === null) {
          throw new Error(
            `Cannot determine GitHub repository slug for remote ${JSON.stringify(remote)}`,
          );
        }
        if (
          resolvedBaseTarget &&
          resolvedHeadTarget &&
          resolvedHeadTarget.host !== resolvedBaseTarget.host
        ) {
          throw new Error(
            `Cross-host pull requests are not supported (head=${resolvedHeadTarget.host}, base=${resolvedBaseTarget.host})`,
          );
        }
        const isCrossRepo = Boolean(
          resolvedBaseTarget &&
            resolvedHeadTarget &&
            resolvedHeadTarget.repoSpecifier !== resolvedBaseTarget.repoSpecifier,
        );

        if (isVerifiedRepo && options.verificationSpec) {
          await this.validateVerifiedPrGateLocked({
            worktreePath,
            baseBranch: requestedBaseBranch,
            ...(options.branchName ? { branchName: options.branchName } : {}),
            remote,
            ...(options.baseRemoteRef !== undefined
              ? { baseRemoteRef: options.baseRemoteRef }
              : {}),
            allowSameBranchName: options.allowSameBranchName ?? isCrossRepo,
            verificationSpec: options.verificationSpec,
            verificationRun: options.verificationRun,
            cmdOpts,
          });
          return;
        }

        const insideRes = await this.runChecked(
          "git",
          ["rev-parse", "--is-inside-work-tree"],
          worktreePath,
          cmdOpts,
        );
        if (insideRes.stdout.trim() !== "true") {
          throw new Error(`Not a valid git worktree: ${worktreePath}`);
        }
        const headBranchRes = await this.runChecked(
          "git",
          ["rev-parse", "--abbrev-ref", "HEAD"],
          worktreePath,
          cmdOpts,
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
        if (!(options.allowSameBranchName ?? isCrossRepo) && branchName === requestedBaseBranch) {
          throw new Error(
            `Head branch (${JSON.stringify(branchName)}) must differ from base branch (${JSON.stringify(requestedBaseBranch)})`,
          );
        }
      },
      options.signal,
    );
  }

  async editPullRequestBody(options: {
    readonly worktreePath: string;
    readonly prUrl: string;
    readonly body: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<void> {
    const cmdOpts = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    await this.runChecked(
      "gh",
      ["pr", "edit", options.prUrl, "--body", options.body],
      resolve(options.worktreePath),
      cmdOpts,
    );
  }

  private async pushVerifiedPrCommitLocked(options: {
    readonly threadId: string;
    readonly repoId: string;
    readonly worktreePath: string;
    readonly baseBranch: string;
    readonly branchName?: string;
    readonly remote?: string;
    readonly pushTargetUrl?: string;
    readonly baseRemoteRef?: string | null;
    readonly allowSameBranchName?: boolean;
    readonly commitMessage: string;
    readonly verificationSpec: RepositoryVerificationSpec;
    readonly verificationRun: VerificationRun | null | undefined;
    readonly cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number };
  }): Promise<{
    readonly branchName: string;
    readonly baseBranch: string;
    readonly verifiedPrCommit: string;
  }> {
    const { worktreePath, cmdOpts } = options;
    const remote = assertNonEmptyFlagSafe("remote", options.remote ?? "origin");
    const { branchName, baseBranch, checkpointCommit, verificationRun } =
      await this.validateVerifiedPrGateLocked(options);
    const mergedTreeHash = verificationRun.mergedTreeHash as string;
    const baseSha = verificationRun.baseSha as string;

    const prHeadRef = buildPrHeadRefName(options.threadId);
    const prevPrHeadRes = await this.runRunner(
      "git",
      ["rev-parse", "--verify", "--quiet", `${prHeadRef}^{commit}`],
      worktreePath,
      cmdOpts,
    );
    const prevPrHeadSha =
      prevPrHeadRes.exitCode === 0 && prevPrHeadRes.stdout.trim().length > 0
        ? prevPrHeadRes.stdout.trim()
        : null;

    const commitParents = ["-p", baseSha, "-p", checkpointCommit];
    if (prevPrHeadSha && prevPrHeadSha !== baseSha && prevPrHeadSha !== checkpointCommit) {
      const [ancBase, ancCp] = await Promise.all([
        this.runRunner(
          "git",
          ["merge-base", "--is-ancestor", prevPrHeadSha, baseSha],
          worktreePath,
          cmdOpts,
        ),
        this.runRunner(
          "git",
          ["merge-base", "--is-ancestor", prevPrHeadSha, checkpointCommit],
          worktreePath,
          cmdOpts,
        ),
      ]);
      if (ancBase.exitCode !== 0 && ancCp.exitCode !== 0) {
        commitParents.push("-p", prevPrHeadSha);
      }
    }

    const identityEnv = await this.buildCommitIdentityEnv(worktreePath, cmdOpts);
    const commitTreeRes = await this.runChecked(
      "git",
      ["commit-tree", mergedTreeHash, ...commitParents, "-m", options.commitMessage],
      worktreePath,
      { ...cmdOpts, env: identityEnv },
    );
    const verifiedPrCommit = commitTreeRes.stdout.trim();

    const verifyTreeRes = await this.runChecked(
      "git",
      ["rev-parse", "--verify", `${verifiedPrCommit}^{tree}`],
      worktreePath,
      cmdOpts,
    );
    if (verifyTreeRes.stdout.trim() !== mergedTreeHash) {
      throw new Error(
        `PR commit ${verifiedPrCommit} tree (${verifyTreeRes.stdout.trim()}) does not match verified mergedTreeHash (${mergedTreeHash})`,
      );
    }

    // Update invisible refs/anyprojects/pr-heads/<threadId> ONLY — NEVER move local refs/heads/<workerBranch>
    await this.runChecked(
      "git",
      ["update-ref", prHeadRef, verifiedPrCommit],
      worktreePath,
      cmdOpts,
    );

    const pushDestination = options.pushTargetUrl
      ? assertNonEmptyFlagSafe("pushTargetUrl", options.pushTargetUrl)
      : remote;
    await this.runChecked(
      "git",
      ["push", pushDestination, `${verifiedPrCommit}:refs/heads/${branchName}`],
      worktreePath,
      cmdOpts,
    );

    return { branchName, baseBranch, verifiedPrCommit };
  }

  /**
   * Validates the worker worktree and branch, optionally commits uncommitted changes,
   * pushes the branch via `git push -u <remote> <branchName>`, and opens a GitHub PR
   * via `gh pr create` using strictly `execFile` (zero shell interpolation).
   *
   * When `verificationSpec` has `commands.length > 0`, enforces §2.4 tree-bound gates,
   * forbids uncommitted staging / local worker branch movement, pushes `verifiedPrCommit`
   * tracked via `refs/anyprojects/pr-heads/<threadId>`, and skips `gh pr create` when an
   * open PR already exists.
   */
  async createPullRequest(options: CreatePullRequestOptions): Promise<CreatePullRequestResult> {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("createPullRequest aborted");
    }
    const worktreePath = resolve(options.worktreePath);
    const title = options.title.trim();
    if (title.length === 0) {
      throw new Error("Pull request title must not be empty");
    }
    const cmdOpts = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    const lockKey = await resolvePhysicalRepoLockKey(worktreePath, options.repoId, {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    });

    const isVerifiedRepo =
      options.verificationSpec !== null &&
      options.verificationSpec !== undefined &&
      options.verificationSpec.commands.length > 0;

    if (
      !isVerifiedRepo &&
      options.verificationRun?.redGreenProof?.required &&
      !options.verificationRun.redGreenProof.satisfied
    ) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot create PR for ${options.threadId}: VerificationRun ${options.verificationRun.id} failed required Red-Green proof (${options.verificationRun.redGreenProof.failureReason ?? "unsatisfied"})`,
      );
    }

    // Hold per-repo Semaphore(1) ONLY for local Git mutations (staging/committing/pushing),
    // then release it before invoking remote GitHub CLI network APIs (`gh pr create` / `gh api`).
    const { baseTarget, headTarget, branchName, baseBranch, committed, verifiedPrCommit } =
      await this.semaphores.runExclusive(
        lockKey,
        async () => {
          const requestedBaseBranch = assertNonEmptyFlagSafe("baseBranch", options.baseBranch);
          const remote = assertNonEmptyFlagSafe("remote", options.remote ?? "origin");
          const resolvedBaseTarget = await this.resolveBaseRepoTarget(
            worktreePath,
            requestedBaseBranch,
            remote,
            cmdOpts,
            options.baseRemoteRef,
          );
          const resolvedHeadTarget = resolvedBaseTarget
            ? await this.resolveHeadRepoTarget(worktreePath, remote, cmdOpts)
            : null;
          if (resolvedBaseTarget && resolvedHeadTarget === null) {
            throw new Error(
              `Cannot determine GitHub repository slug for remote ${JSON.stringify(remote)}`,
            );
          }
          if (
            resolvedBaseTarget &&
            resolvedHeadTarget &&
            resolvedHeadTarget.host !== resolvedBaseTarget.host
          ) {
            throw new Error(
              `Cross-host pull requests are not supported (head=${resolvedHeadTarget.host}, base=${resolvedBaseTarget.host})`,
            );
          }

          const isCrossRepo = Boolean(
            resolvedBaseTarget &&
              resolvedHeadTarget &&
              resolvedHeadTarget.repoSpecifier !== resolvedBaseTarget.repoSpecifier,
          );

          if (isVerifiedRepo && options.verificationSpec) {
            const verifiedRes = await this.pushVerifiedPrCommitLocked({
              threadId: options.threadId,
              repoId: options.repoId,
              worktreePath,
              baseBranch: requestedBaseBranch,
              ...(options.branchName ? { branchName: options.branchName } : {}),
              remote,
              ...(options.pushTargetUrl ? { pushTargetUrl: options.pushTargetUrl } : {}),
              ...(options.baseRemoteRef !== undefined
                ? { baseRemoteRef: options.baseRemoteRef }
                : {}),
              allowSameBranchName: options.allowSameBranchName ?? isCrossRepo,
              commitMessage: title,
              verificationSpec: options.verificationSpec,
              verificationRun: options.verificationRun,
              cmdOpts,
            });
            return {
              baseTarget: resolvedBaseTarget,
              headTarget: resolvedHeadTarget,
              branchName: verifiedRes.branchName,
              baseBranch: verifiedRes.baseBranch,
              committed: false,
              verifiedPrCommit: verifiedRes.verifiedPrCommit,
            };
          }

          const syncRes = await this.syncAndPushBranchLocked({
            ...options,
            fallbackCommitMessage: title,
            allowSameBranchName: isCrossRepo,
          });
          return {
            baseTarget: resolvedBaseTarget,
            headTarget: resolvedHeadTarget,
            ...syncRes,
            verifiedPrCommit: undefined,
          };
        },
        options.signal,
      );

    if (isVerifiedRepo) {
      if (options.hasExistingOpenPr && options.existingPrUrl) {
        return {
          threadId: options.threadId,
          repoId: options.repoId,
          prUrl: options.existingPrUrl,
          branchName,
          baseBranch,
          title,
          committed: false,
          createdAt: this.now(),
          updated: true,
          ...(verifiedPrCommit ? { verifiedPrCommit } : {}),
        };
      }
      const lookupTarget = headTarget ?? baseTarget;
      if (lookupTarget !== null) {
        const openMatch = await this.findPullRequestByState({
          state: "open",
          worktreePath,
          baseBranch,
          branchName,
          baseTarget,
          expectedTarget: lookupTarget,
          cmdOpts,
        });
        if (openMatch) {
          return {
            threadId: options.threadId,
            repoId: options.repoId,
            prUrl: openMatch.prUrl,
            branchName,
            baseBranch,
            title,
            committed: false,
            createdAt: this.now(),
            updated: true,
            ...(verifiedPrCommit ? { verifiedPrCommit } : {}),
          };
        }
      } else {
        const listRes = await this.runRunner(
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
            "url",
            "--limit",
            "1",
          ],
          worktreePath,
          cmdOpts,
        );
        if (listRes.exitCode === 0 && !listRes.executionError && listRes.stdout.trim()) {
          let parsedList: unknown = null;
          try {
            parsedList = JSON.parse(listRes.stdout);
          } catch {
            parsedList = null;
          }
          if (
            Array.isArray(parsedList) &&
            parsedList[0] &&
            typeof parsedList[0] === "object" &&
            typeof (parsedList[0] as { url?: unknown }).url === "string" &&
            (parsedList[0] as { url: string }).url.trim().length > 0
          ) {
            return {
              threadId: options.threadId,
              repoId: options.repoId,
              prUrl: (parsedList[0] as { url: string }).url.trim(),
              branchName,
              baseBranch,
              title,
              committed: false,
              createdAt: this.now(),
              updated: true,
              ...(verifiedPrCommit ? { verifiedPrCommit } : {}),
            };
          }
        }
      }
    }

    const [headOwner = "", headRepoName = ""] = headTarget ? headTarget.ownerRepo.split("/") : [];

    // 5. Create PR via gh CLI using strictly argv array (zero shell interpolation).
    // Cross-repository forks (including organization-owned forks) use REST `head_repo`
    // because `gh pr create --head <owner>:<branch>` does not support org-owned forks.
    let prUrl: string;
    if (baseTarget && headTarget && headTarget.repoSpecifier !== baseTarget.repoSpecifier) {
      if (headTarget.host !== baseTarget.host) {
        throw new Error(
          `Cross-host pull requests are not supported (head=${headTarget.host}, base=${baseTarget.host})`,
        );
      }
      const ghRes = await this.runChecked(
        "gh",
        [
          "api",
          "--hostname",
          baseTarget.host,
          "--method",
          "POST",
          `repos/${baseTarget.ownerRepo}/pulls`,
          "-f",
          `title=${title}`,
          "-f",
          `body=${options.body}`,
          "-f",
          `base=${baseBranch}`,
          "-f",
          `head=${headOwner}:${branchName}`,
          "-f",
          `head_repo=${headRepoName}`,
          "-F",
          `draft=${options.draft ? "true" : "false"}`,
        ],
        worktreePath,
        cmdOpts,
      );
      let createdPr: unknown;
      try {
        createdPr = JSON.parse(ghRes.stdout);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to parse gh api PR response JSON: ${msg}`);
      }
      const htmlUrl =
        createdPr &&
        typeof createdPr === "object" &&
        "html_url" in createdPr &&
        typeof (createdPr as { html_url?: unknown }).html_url === "string"
          ? (createdPr as { html_url: string }).html_url
          : "";
      prUrl = parsePullRequestUrl(htmlUrl);
    } else {
      const ghArgs = [
        "pr",
        "create",
        ...(baseTarget ? ["--repo", baseTarget.repoSpecifier] : []),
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

      const ghRes = await this.runChecked("gh", ghArgs, worktreePath, cmdOpts);
      prUrl = parsePullRequestUrl(ghRes.stdout);
    }

    return {
      threadId: options.threadId,
      repoId: options.repoId,
      prUrl,
      branchName,
      baseBranch,
      title,
      committed,
      createdAt: this.now(),
      ...(isVerifiedRepo ? { updated: false } : {}),
      ...(verifiedPrCommit ? { verifiedPrCommit } : {}),
    };
  }

  private async findPullRequestByState(params: {
    readonly state: "open" | "merged";
    readonly worktreePath: string;
    readonly baseBranch: string;
    readonly branchName: string;
    readonly baseTarget: GitHubRepoTarget | null;
    readonly expectedTarget: GitHubRepoTarget;
    readonly cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number };
  }): Promise<{ readonly prUrl: string; readonly headRefOid: string | null } | null> {
    const { state, worktreePath, baseBranch, branchName, baseTarget, expectedTarget, cmdOpts } =
      params;
    const targetRepo = baseTarget ?? expectedTarget;
    const res = await this.runRunner(
      "gh",
      [
        "pr",
        "list",
        "--repo",
        targetRepo.repoSpecifier,
        "--base",
        baseBranch,
        "--head",
        branchName,
        "--state",
        state,
        "--json",
        "url,headRepository,headRepositoryOwner,headRefOid",
        "--limit",
        "100",
      ],
      worktreePath,
      cmdOpts,
    );
    if (res.exitCode !== 0 || res.executionError) {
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
      headRefOid?: unknown;
      headRepository?: { name?: unknown } | null;
      headRepositoryOwner?: { login?: unknown } | null;
    }>) {
      if (typeof entry?.url !== "string" || entry.url.trim().length === 0) {
        continue;
      }
      const ownerLogin =
        typeof entry.headRepositoryOwner?.login === "string"
          ? entry.headRepositoryOwner.login.trim()
          : "";
      const repoName =
        typeof entry.headRepository?.name === "string" ? entry.headRepository.name.trim() : "";
      if (!ownerLogin || !repoName) {
        continue;
      }
      if (`${ownerLogin}/${repoName}`.toLowerCase() !== expectedTarget.ownerRepo) {
        continue;
      }
      const headRefOid =
        typeof entry.headRefOid === "string" && entry.headRefOid.trim().length > 0
          ? entry.headRefOid.trim()
          : null;
      return { prUrl: entry.url.trim(), headRefOid };
    }
    if (parsed.length >= 100) {
      const apiTarget = targetRepo;
      const headOwner = expectedTarget.ownerRepo.split("/")[0] ?? "";
      const apiState = state === "open" ? "open" : "closed";
      const perPage = 100;
      for (let page = 1; ; page += 1) {
        const endpoint =
          `repos/${apiTarget.ownerRepo}/pulls?state=${apiState}` +
          `&head=${encodeURIComponent(`${headOwner}:${branchName}`)}` +
          `&base=${encodeURIComponent(baseBranch)}` +
          `&per_page=${perPage}&page=${page}`;
        const apiRes = await this.runRunner(
          "gh",
          ["api", "--hostname", apiTarget.host, endpoint],
          worktreePath,
          cmdOpts,
        );
        if (apiRes.exitCode !== 0 || apiRes.executionError) {
          const detail =
            apiRes.stderr.trim() || apiRes.stdout.trim() || `exit code ${apiRes.exitCode}`;
          throw new Error(`gh api pulls lookup failed: ${detail}`);
        }
        let apiParsed: unknown;
        try {
          apiParsed = JSON.parse(apiRes.stdout);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Failed to parse gh api pulls JSON output: ${msg}`);
        }
        if (!Array.isArray(apiParsed)) {
          throw new Error("Unexpected non-array JSON output from gh api pulls");
        }
        for (const prEntry of apiParsed as Array<{
          html_url?: unknown;
          merged_at?: unknown;
          head?: { sha?: unknown; repo?: { full_name?: unknown } | null } | null;
        }>) {
          if (typeof prEntry?.html_url !== "string" || prEntry.html_url.trim().length === 0) {
            continue;
          }
          if (state === "merged" && (typeof prEntry.merged_at !== "string" || !prEntry.merged_at)) {
            continue;
          }
          const fullName =
            typeof prEntry.head?.repo?.full_name === "string"
              ? prEntry.head.repo.full_name.trim().toLowerCase()
              : "";
          if (fullName === expectedTarget.ownerRepo) {
            const headRefOid =
              typeof prEntry.head?.sha === "string" && prEntry.head.sha.trim().length > 0
                ? prEntry.head.sha.trim()
                : null;
            return { prUrl: prEntry.html_url.trim(), headRefOid };
          }
        }
        if (apiParsed.length < perPage) {
          break;
        }
      }
    }
    return null;
  }

  /**
   * Looks up an existing open or already-merged pull request matching `(baseBranch, branchName)`
   * and the push target repository, returning its URL, state, cross-repo status, and head OID.
   */
  async findExistingPullRequest(options: {
    readonly repoId: string;
    readonly worktreePath: string;
    readonly baseBranch: string;
    readonly baseRemoteRef?: string | null;
    readonly branchName: string;
    readonly remote?: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<ExistingPullRequestMatch | null> {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("findExistingPullRequest aborted");
    }
    const worktreePath = resolve(options.worktreePath);
    const baseBranch = assertNonEmptyFlagSafe("baseBranch", options.baseBranch);
    const branchName = assertNonEmptyFlagSafe("branchName", options.branchName);
    const remote = assertNonEmptyFlagSafe("remote", options.remote ?? "origin");
    const cmdOpts = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    // Read-only git config lookups + remote GitHub API queries do not mutate `.git`,
    // so running outside the per-repo Semaphore(1) avoids stalling concurrent worker checkpoints.
    const baseTarget = await this.resolveBaseRepoTarget(
      worktreePath,
      baseBranch,
      remote,
      cmdOpts,
      options.baseRemoteRef,
    );
    const expectedTarget = await this.resolveHeadRepoTarget(worktreePath, remote, cmdOpts);
    if (expectedTarget === null) {
      throw new Error(
        `Cannot determine GitHub repository slug for remote ${JSON.stringify(remote)}`,
      );
    }
    if (baseTarget && expectedTarget.host !== baseTarget.host) {
      throw new Error(
        `Cross-host pull requests are not supported (head=${expectedTarget.host}, base=${baseTarget.host})`,
      );
    }
    const isCrossRepo = Boolean(
      baseTarget && expectedTarget.repoSpecifier !== baseTarget.repoSpecifier,
    );
    const openMatch = await this.findPullRequestByState({
      state: "open",
      worktreePath,
      baseBranch,
      branchName,
      baseTarget,
      expectedTarget,
      cmdOpts,
    });
    if (openMatch) {
      return {
        prUrl: openMatch.prUrl,
        state: "open",
        isCrossRepo,
        headRefOid: openMatch.headRefOid,
        ...(expectedTarget.pushUrl ? { pushUrl: expectedTarget.pushUrl } : {}),
      };
    }
    const mergedMatch = await this.findPullRequestByState({
      state: "merged",
      worktreePath,
      baseBranch,
      branchName,
      baseTarget,
      expectedTarget,
      cmdOpts,
    });
    return mergedMatch
      ? {
          prUrl: mergedMatch.prUrl,
          state: "merged",
          isCrossRepo,
          headRefOid: mergedMatch.headRefOid,
          ...(expectedTarget.pushUrl ? { pushUrl: expectedTarget.pushUrl } : {}),
        }
      : null;
  }

  /**
   * Returns `true` only when `worktreePath` has no non-setup uncommitted edits and its current
   * `HEAD` commit is already contained in `mergedHeadRefOid` (or an explicit `refs/remotes/...` `baseRemoteRef`).
   */
  async isWorktreeCoveredByMergedPr(options: {
    readonly repoId: string;
    readonly worktreePath: string;
    readonly baseBranch: string;
    readonly baseRemoteRef?: string | null;
    readonly mergedHeadRefOid: string | null;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<boolean> {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("isWorktreeCoveredByMergedPr aborted");
    }
    const worktreePath = resolve(options.worktreePath);
    assertNonEmptyFlagSafe("baseBranch", options.baseBranch);
    const cmdOpts = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    const lockKey = await resolvePhysicalRepoLockKey(worktreePath, options.repoId, {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    });

    return this.semaphores.runExclusive(
      lockKey,
      async () => {
        const statusRes = await this.runChecked(
          "git",
          ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
          worktreePath,
          cmdOpts,
        );
        if (statusRes.stdout.trim().length > 0) {
          const worktreeGitDir = await resolveGitDirFromWorktree(worktreePath);
          const setupRecords = worktreeGitDir
            ? await readWorktreeSetupArtifactRecordsFromGitDir(worktreeGitDir, { strict: true })
            : [];
          if (setupRecords.length === 0) {
            return false;
          }
          const indexPathRes = await this.runChecked(
            "git",
            ["rev-parse", "--git-path", "index"],
            worktreePath,
            cmdOpts,
          );
          const realIndexPath = isAbsolute(indexPathRes.stdout)
            ? indexPathRes.stdout
            : resolve(worktreePath, indexPathRes.stdout);
          const tmpDir = await mkdtemp(join(tmpdir(), "anyprojects-merged-chk-"));
          const tmpIndexPath = join(tmpDir, "index");
          try {
            await copyIndexPreservingRacyCheck(realIndexPath, tmpIndexPath);
            const tempEnv: NodeJS.ProcessEnv = {
              ...createIsolatedGitEnv(),
              GIT_INDEX_FILE: tmpIndexPath,
            };
            const tempOpts = { ...cmdOpts, env: tempEnv };
            const headExistsRes = await this.runRunner(
              "git",
              ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
              worktreePath,
              cmdOpts,
            );
            const hasHead = headExistsRes.exitCode === 0;
            const unstageSetupPaths = async (paths: readonly string[]): Promise<void> => {
              for (const chunk of chunkPathsByByteBudget(paths)) {
                if (hasHead) {
                  await this.runChecked(
                    "git",
                    ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...chunk],
                    worktreePath,
                    tempOpts,
                  );
                } else {
                  await this.runChecked(
                    "git",
                    [
                      "--literal-pathspecs",
                      "rm",
                      "--cached",
                      "-q",
                      "--ignore-unmatch",
                      "--",
                      ...chunk,
                    ],
                    worktreePath,
                    tempOpts,
                  );
                }
              }
            };
            const hasRemainingStagedDiff = async (): Promise<boolean> => {
              const checkRes = hasHead
                ? await this.runRunner(
                    "git",
                    ["diff", "--cached", "--quiet"],
                    worktreePath,
                    tempOpts,
                  )
                : await this.runRunner(
                    "git",
                    ["ls-files", "--cached", "-z"],
                    worktreePath,
                    tempOpts,
                  );
              if (checkRes.executionError) {
                return true;
              }
              return hasHead
                ? checkRes.exitCode !== 0
                : checkRes.exitCode !== 0 || checkRes.stdout.length > 0;
            };

            // Inspect original staged index BEFORE `git add -A` so index-only edits aren't overwritten by clean working tree files
            if (await hasRemainingStagedDiff()) {
              const origUnchangedSetup = await filterUnchangedStagedSetupArtifactPaths(
                worktreePath,
                setupRecords,
                (args) => this.runRunner("git", args, worktreePath, tempOpts),
                tempEnv,
                hasHead ? "HEAD" : null,
              );
              await unstageSetupPaths(origUnchangedSetup);
              if (await hasRemainingStagedDiff()) {
                return false;
              }
            }

            await this.runChecked("git", ["add", "-A"], worktreePath, tempOpts);
            const unchangedSetup = await filterUnchangedStagedSetupArtifactPaths(
              worktreePath,
              setupRecords,
              (args) => this.runRunner("git", args, worktreePath, tempOpts),
              tempEnv,
              hasHead ? "HEAD" : null,
            );
            await unstageSetupPaths(unchangedSetup);
            const diffCached = await this.runRunner(
              "git",
              ["diff", "--cached", "--quiet"],
              worktreePath,
              tempOpts,
            );
            if (diffCached.executionError || diffCached.exitCode !== 0) {
              return false;
            }
            const stagedListRes = await this.runRunner(
              "git",
              ["ls-files", "-s", "-z"],
              worktreePath,
              tempOpts,
            );
            if (stagedListRes.executionError || stagedListRes.exitCode !== 0) {
              return false;
            }
            const submodulePaths: string[] = [];
            for (const [entryPath, entry] of parseStagedIndexEntries(stagedListRes.stdout)) {
              if (entry.mode === "160000") {
                submodulePaths.push(entryPath);
              }
            }
            if (submodulePaths.length > 0) {
              for (const chunk of chunkPathsByByteBudget(submodulePaths)) {
                const subStatusRes = await this.runRunner(
                  "git",
                  [
                    "--literal-pathspecs",
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--untracked-files=normal",
                    "--ignore-submodules=none",
                    "--",
                    ...chunk,
                  ],
                  worktreePath,
                  cmdOpts,
                );
                if (
                  subStatusRes.executionError ||
                  subStatusRes.exitCode !== 0 ||
                  subStatusRes.stdout.replace(/\0/g, "").trim().length > 0
                ) {
                  return false;
                }
              }
            }
          } finally {
            await rm(tmpDir, { recursive: true, force: true });
          }
        }

        const headRes = await this.runRunner(
          "git",
          ["rev-parse", "--verify", "HEAD^{commit}"],
          worktreePath,
          cmdOpts,
        );
        if (headRes.executionError || headRes.exitCode !== 0 || !headRes.stdout.trim()) {
          return false;
        }
        const headSha = headRes.stdout.trim();
        if (options.mergedHeadRefOid) {
          if (headSha === options.mergedHeadRefOid) {
            return true;
          }
          const ancRes = await this.runRunner(
            "git",
            ["merge-base", "--is-ancestor", headSha, options.mergedHeadRefOid],
            worktreePath,
            cmdOpts,
          );
          return !ancRes.executionError && ancRes.exitCode === 0;
        }
        const trimmedBaseRemoteRef = options.baseRemoteRef?.trim() ?? "";
        if (!trimmedBaseRemoteRef.startsWith("refs/remotes/")) {
          return false;
        }
        const baseAncRes = await this.runRunner(
          "git",
          ["merge-base", "--is-ancestor", headSha, trimmedBaseRemoteRef],
          worktreePath,
          cmdOpts,
        );
        return !baseAncRes.executionError && baseAncRes.exitCode === 0;
      },
      options.signal,
    );
  }

  /**
   * Looks up an existing open (or already-merged) pull request matching `(baseBranch, branchName)`
   * and the push target repository so retrying PR adoption recovers the PR URL without picking a
   * fork PR or masking lookup failures.
   */
  async findOpenPullRequest(options: {
    readonly repoId: string;
    readonly worktreePath: string;
    readonly baseBranch: string;
    readonly baseRemoteRef?: string | null;
    readonly branchName: string;
    readonly remote?: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<string | null> {
    const match = await this.findExistingPullRequest(options);
    return match?.prUrl ?? null;
  }
}

export async function fetchRemoteBaseBranch(
  options: FetchRemoteBaseBranchOptions,
): Promise<FetchRemoteBaseBranchResult> {
  const service = new GitHubPrService({
    ...(options.runner ? { runner: options.runner } : {}),
    semaphores: options.semaphores ?? defaultRepoSemaphorePool,
  });
  return service.fetchRemoteBaseBranch(options);
}

export function appendLinkedPrSection(
  baseBody: string,
  siblings: readonly { readonly repoId: string; readonly prUrl: string }[],
): string {
  const stripped = baseBody.replace(/\n*## Linked Pull Requests[\s\S]*$/, "").trimEnd();
  if (siblings.length === 0) {
    return stripped;
  }
  const lines = siblings.map((s) => `- ${s.repoId}: ${s.prUrl}`);
  const section = `## Linked Pull Requests\n${lines.join("\n")}`;
  return stripped.length > 0 ? `${stripped}\n\n${section}` : section;
}

/**
 * Cross-repo Linked Pull Requests (`AC-802`):
 * - Phase 1 (preflight): validates ALL participating repos pass all 5 §2.4 PR gate conditions
 *   (and `redGreenProof` when required) under per-repo `Semaphore(1)` BEFORE pushing any remote branch.
 * - Phase 2: creates/updates each PR and cross-links all sibling PR URLs (`## Linked Pull Requests`)
 *   via `gh pr edit` on earlier PRs once all URLs are collected.
 */
export async function createLinkedPullRequests(
  options: CreateLinkedPullRequestsOptions,
): Promise<CreateLinkedPullRequestsResult> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("createLinkedPullRequests aborted");
  }
  const items = options.items;
  if (items.length === 0) {
    return { prUrlsByRepoId: {}, results: [] };
  }

  const seenRepoIds = new Set<string>();
  for (const item of items) {
    if (seenRepoIds.has(item.repoId)) {
      throw new Error(`Duplicate repoId in createLinkedPullRequests: ${item.repoId}`);
    }
    seenRepoIds.add(item.repoId);
  }

  const service = new GitHubPrService({
    ...(options.runner ? { runner: options.runner } : {}),
    semaphores: options.semaphores ?? defaultRepoSemaphorePool,
    ...(options.now ? { now: options.now } : {}),
  });

  // Phase 1: Preflight ALL items before pushing any branch or creating any PR.
  for (const item of items) {
    await service.preflightCreatePullRequest({
      ...item,
      ...(options.signal && !item.signal ? { signal: options.signal } : {}),
    });
  }

  // Phase 2: Create/update each PR and cross-link sibling PR URLs.
  const results: CreatePullRequestResult[] = [];
  const prUrlsByRepoId: Record<string, string> = {};

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i] as LinkedPullRequestItem;
    const isLastWithSiblings = i === items.length - 1 && items.length > 1;
    const body =
      isLastWithSiblings && !item.hasExistingOpenPr
        ? appendLinkedPrSection(
            item.body,
            results.map((r) => ({ repoId: r.repoId, prUrl: r.prUrl })),
          )
        : item.body;
    const created = await service.createPullRequest({
      ...item,
      body,
      ...(options.signal && !item.signal ? { signal: options.signal } : {}),
    });
    results.push(created);
    prUrlsByRepoId[item.repoId] = created.prUrl;
  }

  if (items.length > 1) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] as LinkedPullRequestItem;
      const result = results[i] as CreatePullRequestResult;
      const isLastNewlyCreated = i === items.length - 1 && result.updated !== true;
      if (isLastNewlyCreated) {
        continue;
      }
      const siblings = results
        .filter((r) => r.repoId !== item.repoId)
        .map((r) => ({ repoId: r.repoId, prUrl: r.prUrl }));
      const linkedBody = appendLinkedPrSection(item.body, siblings);
      await service.editPullRequestBody({
        worktreePath: item.worktreePath,
        prUrl: result.prUrl,
        body: linkedBody,
        ...((item.signal ?? options.signal) ? { signal: item.signal ?? options.signal } : {}),
        ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
      });
    }
  }

  return { prUrlsByRepoId, results };
}
