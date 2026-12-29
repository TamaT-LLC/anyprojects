import { once } from "node:events";
import { createInterface } from "node:readline";
import {
  type CleanupThreadVerificationRefsOptions,
  type CleanupThreadVerificationRefsResult,
  computeLiveWorktreeTreeHash,
  createIsolatedGitEnv,
  GitCheckpointService,
  type GitExecResult,
  type PrepareWorktreeBaseMergeOptions,
  type PrepareWorktreeBaseMergeResult,
  RepoSemaphorePool,
  type StageCleanWorktreeTreeOptions,
  type StageCleanWorktreeTreeResult,
  stageCleanWorktreeTree,
} from "../checkpoint.js";
import { execGit, gitArgs, gitExecutable } from "../git-command.js";
import { adoptWorktreeBranch, preflightAdoptWorktreeBranch } from "./adoption.js";
import {
  type ConflictContext,
  detectAllWorktreeConflicts,
  getChangedFilesCached,
} from "./conflicts.js";
import {
  existingUntrackedPaths,
  extractDiff,
  getGitDiff,
  getGitSummary,
  getOriginUrl,
  inspectAndRevertDirtyWorktree,
} from "./diff-and-summary-ops.js";
import {
  createDetachedReadOnlyWorktree,
  createWorktree,
  type LifecycleContext,
  verifyCoordinatorIsolation,
} from "./lifecycle-ops.js";
import { resolve, spawn } from "./platform.js";
import { assertSafeGitRefArg, HEX_COMMIT_SHA_RE, normalizeBranchName } from "./refs-and-paths.js";
import { removeWorktree } from "./removal.js";
import { runWorktreeSetupScript } from "./setup.js";
import type {
  AdoptWorktreeBranchOptions,
  AdoptWorktreeBranchResult,
  CoordinatorWorktreeCreationResult,
  CreateCoordinatorReadOnlyWorktreeOptions,
  CreateDetachedReadOnlyWorktreeOptions,
  CreateWorktreeOptions,
  DetectAllConflictsResult,
  DetectAllWorktreeConflictsOptions,
  DiffStatOptions,
  DiffStatResult,
  DirtyWorktreeCheckResult,
  ExtractDiffOptions,
  GitCommandObserver,
  GitDiffOptions,
  GitDiffResult,
  GitExecOptions,
  GitSummaryOptions,
  GitSummaryResult,
  GitWorktreeServiceOptions,
  ProjectRepository,
  RemoveWorktreeOptions,
  RemoveWorktreeResult,
  ThreadDiffPayload,
  WorktreeCreationResult,
} from "./types.js";

export class GitWorktreeService {
  readonly semaphores: RepoSemaphorePool;
  private readonly onGitCommand?: GitCommandObserver;
  private readonly changedFilesCache = new Map<string, readonly string[]>();
  private readonly mergeTreeResultCache = new Map<string, readonly string[] | null>();
  private readonly gcAutoDisabledRepos = new Map<string, string>();
  private readonly inFlightCreations = new Map<string, Promise<void>>();
  private readonly context: LifecycleContext & ConflictContext;

  constructor(options: GitWorktreeServiceOptions = {}) {
    this.semaphores = options.semaphores ?? new RepoSemaphorePool();
    if (options.onGitCommand) {
      this.onGitCommand = options.onGitCommand;
    }
    // サービス経由で呼び出し、すべての操作で同じ実行経路と Semaphore を使う。
    this.context = {
      semaphores: this.semaphores,
      onGitCommand: (args, cwd) => this.onGitCommand?.(args, cwd),
      runGit: (...args) => this.runGit(...args),
      gcAutoDisabledRepos: this.gcAutoDisabledRepos,
      inFlightCreations: this.inFlightCreations,
      runWorktreeSetupScript: (...args) => this.runWorktreeSetupScript(...args),
      resolveBranchStartTarget: (...args) => this.resolveBranchStartTarget(...args),
      resolveBranchStartCommit: (...args) => this.resolveBranchStartCommit(...args),
      resolveCommit: (...args) => this.resolveCommit(...args),
      changedFilesCache: this.changedFilesCache,
      mergeTreeResultCache: this.mergeTreeResultCache,
    };
  }

  private async resolveSymbolicRemoteRef(repoPath: string, remoteRef: string): Promise<string> {
    let current = remoteRef;
    for (let depth = 0; depth < 8; depth += 1) {
      const symRes = await this.runGit(repoPath, ["symbolic-ref", "-q", current], true);
      const target = symRes.exitCode === 0 ? symRes.stdout.trim() : "";
      if (!target?.startsWith("refs/remotes/") || target === current) {
        break;
      }
      current = target;
    }
    return current;
  }

  private async deriveLocalBranchFromRemotePath(
    repoPath: string,
    remotePath: string,
    alreadyResolved = false,
  ): Promise<string> {
    let resolvedConcretePath = remotePath;
    if (!alreadyResolved) {
      const resolvedRef = await this.resolveSymbolicRemoteRef(
        repoPath,
        `refs/remotes/${remotePath}`,
      );
      resolvedConcretePath = resolvedRef.startsWith("refs/remotes/")
        ? resolvedRef.slice("refs/remotes/".length)
        : remotePath;
    }
    const remotesRes = await this.runGit(repoPath, ["remote"], true);
    const remotes =
      remotesRes.exitCode === 0
        ? remotesRes.stdout
            .split(/\r?\n/)
            .map((r) => r.trim())
            .filter(Boolean)
            .sort((a, b) => b.length - a.length)
        : [];
    const matchedRemote = remotes.find((r) => resolvedConcretePath.startsWith(`${r}/`));
    const strippedBranch = matchedRemote
      ? resolvedConcretePath.slice(matchedRemote.length + 1)
      : resolvedConcretePath.includes("/")
        ? resolvedConcretePath.slice(resolvedConcretePath.indexOf("/") + 1)
        : resolvedConcretePath;
    return strippedBranch.length > 0 && !strippedBranch.startsWith("-")
      ? strippedBranch
      : resolvedConcretePath;
  }

  async resolveBranchStartTarget(
    repoPath: string,
    rawBranch: string,
  ): Promise<{
    readonly commit: string;
    readonly baseBranch: string;
    readonly remoteTrackingRef: string | null;
  }> {
    const trimmedRaw = rawBranch.trim();
    if (trimmedRaw === "HEAD") {
      const [headCommitRes, symbolicRes] = await Promise.all([
        this.runGit(repoPath, ["rev-parse", "--verify", "HEAD^{commit}"], true),
        this.runGit(repoPath, ["symbolic-ref", "-q", "HEAD"], true),
      ]);
      if (headCommitRes.exitCode === 0 && headCommitRes.stdout.trim().length > 0) {
        const rawSymRef = symbolicRes.exitCode === 0 ? symbolicRes.stdout.trim() : "";
        const symbolicBranch = rawSymRef.startsWith("refs/heads/")
          ? rawSymRef.slice("refs/heads/".length)
          : "HEAD";
        return {
          commit: headCommitRes.stdout.trim(),
          baseBranch: symbolicBranch,
          remoteTrackingRef: null,
        };
      }
      throw new Error(
        `Failed to resolve baseBranch ${JSON.stringify(rawBranch)} in ${repoPath}: ${headCommitRes.stderr}`,
      );
    }
    if (trimmedRaw.startsWith("refs/remotes/")) {
      const resolvedRemoteRef = await this.resolveSymbolicRemoteRef(repoPath, trimmedRaw);
      const remotePath = resolvedRemoteRef.slice("refs/remotes/".length);
      const [remoteBranchRes, targetLocalBranch] = await Promise.all([
        this.runGit(repoPath, ["rev-parse", "--verify", `${resolvedRemoteRef}^{commit}`], true),
        this.deriveLocalBranchFromRemotePath(repoPath, remotePath, true),
      ]);
      if (remoteBranchRes.exitCode === 0 && remoteBranchRes.stdout.trim().length > 0) {
        return {
          commit: remoteBranchRes.stdout.trim(),
          baseBranch: targetLocalBranch,
          remoteTrackingRef: resolvedRemoteRef,
        };
      }
      throw new Error(
        `Failed to resolve baseBranch ${JSON.stringify(rawBranch)} in ${repoPath}: ${remoteBranchRes.stderr}`,
      );
    }

    const cleanBranch = normalizeBranchName(rawBranch);
    const localBranchRes = await this.runGit(
      repoPath,
      ["rev-parse", "--verify", `refs/heads/${cleanBranch}^{commit}`],
      true,
    );
    if (localBranchRes.exitCode === 0 && localBranchRes.stdout.trim().length > 0) {
      return {
        commit: localBranchRes.stdout.trim(),
        baseBranch: cleanBranch,
        remoteTrackingRef: null,
      };
    }
    if (!trimmedRaw.startsWith("refs/heads/") && cleanBranch.includes("/")) {
      const remoteRef = `refs/remotes/${cleanBranch}`;
      const resolvedRemoteRef = await this.resolveSymbolicRemoteRef(repoPath, remoteRef);
      const remotePath = resolvedRemoteRef.slice("refs/remotes/".length);
      const [remoteBranchRes, targetLocalBranch] = await Promise.all([
        this.runGit(repoPath, ["rev-parse", "--verify", `${resolvedRemoteRef}^{commit}`], true),
        this.deriveLocalBranchFromRemotePath(repoPath, remotePath, true),
      ]);
      if (remoteBranchRes.exitCode === 0 && remoteBranchRes.stdout.trim().length > 0) {
        return {
          commit: remoteBranchRes.stdout.trim(),
          baseBranch: targetLocalBranch,
          remoteTrackingRef: resolvedRemoteRef,
        };
      }
    }
    throw new Error(
      `Failed to resolve baseBranch ${JSON.stringify(rawBranch)} in ${repoPath}: ${localBranchRes.stderr}`,
    );
  }

  async resolveBranchStartCommit(repoPath: string, rawBranch: string): Promise<string> {
    const resolved = await this.resolveBranchStartTarget(repoPath, rawBranch);
    return resolved.commit;
  }

  private async runGit(
    cwd: string,
    args: readonly string[],
    allowNonZero = false,
    trimOutput = true,
    env?: NodeJS.ProcessEnv,
    execOpts?: GitExecOptions,
  ): Promise<GitExecResult> {
    this.onGitCommand?.(args, cwd);
    try {
      const { stdout, stderr } = await execGit(args, {
        cwd,
        env: env ?? createIsolatedGitEnv(),
        maxBuffer: 32 * 1024 * 1024,
        ...(execOpts?.signal ? { signal: execOpts.signal } : {}),
        ...(execOpts?.timeoutMs !== undefined ? { timeout: execOpts.timeoutMs } : {}),
      });
      return {
        stdout: trimOutput ? stdout.trimEnd() : stdout,
        stderr: stderr.trimEnd(),
        exitCode: 0,
      };
    } catch (err) {
      const execErr = err as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
        code?: number | string;
        killed?: boolean;
      };
      if (
        execOpts?.signal?.aborted ||
        execErr.name === "AbortError" ||
        execErr.code === "ABORT_ERR" ||
        execErr.killed
      ) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      const execFailed = typeof execErr.code !== "number";
      const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
      if (allowNonZero) {
        return {
          stdout: trimOutput ? (execErr.stdout ?? "").trimEnd() : (execErr.stdout ?? ""),
          stderr: (execErr.stderr ?? "").trimEnd(),
          exitCode,
          ...(execFailed ? { execFailed: true } : {}),
        };
      }
      throw new Error(
        `git ${args.join(" ")} failed in ${cwd} (exit ${exitCode}): ${(execErr.stderr ?? execErr.message).trim()}`,
      );
    }
  }

  private runWorktreeSetupScript(
    worktreePath: string,
    repoPath: string,
    script: string,
    timeoutMs?: number,
  ): Promise<{ readonly setupOutput: string; readonly setupExitCode: number }> {
    return runWorktreeSetupScript(worktreePath, repoPath, script, timeoutMs);
  }

  async stageCleanWorktreeTree(
    options: Omit<StageCleanWorktreeTreeOptions, "semaphores">,
  ): Promise<StageCleanWorktreeTreeResult> {
    return stageCleanWorktreeTree({
      ...options,
      semaphores: this.semaphores,
    });
  }

  async computeLiveWorktreeTreeHash(
    options: Omit<StageCleanWorktreeTreeOptions, "semaphores">,
  ): Promise<string> {
    return computeLiveWorktreeTreeHash({
      ...options,
      semaphores: this.semaphores,
    });
  }

  async prepareWorktreeBaseMerge(
    options: Omit<PrepareWorktreeBaseMergeOptions, "semaphores">,
  ): Promise<PrepareWorktreeBaseMergeResult> {
    const checkpoints = new GitCheckpointService(this.semaphores);
    return checkpoints.prepareWorktreeBaseMerge(options);
  }

  async cleanupThreadVerificationRefs(
    options: Omit<CleanupThreadVerificationRefsOptions, "semaphores">,
  ): Promise<CleanupThreadVerificationRefsResult> {
    const checkpoints = new GitCheckpointService(this.semaphores);
    return checkpoints.cleanupThreadVerificationRefs(options);
  }

  private async reachableRevision(root: string, ref: string) {
    const args = [
      "--no-replace-objects",
      "log",
      "--format=%H %T",
      "--no-notes",
      "--no-show-signature",
      "--branches",
      "--tags",
      "--remotes=origin/*",
      "HEAD",
    ];
    const child = spawn(gitExecutable(), gitArgs(args), {
      cwd: root,
      env: createIsolatedGitEnv(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout });
    let spawnFailure: unknown;
    const closed = once(child, "close").catch((error: unknown) => {
      spawnFailure = error;
      lines.close();
    });
    let found = false;
    try {
      for await (const line of lines) {
        if (line.split(" ").includes(ref)) {
          found = true;
          break;
        }
      }
    } finally {
      lines.close();
      child.stdout.destroy();
      if (child.pid !== undefined && child.exitCode === null) child.kill();
      await closed;
    }
    if (spawnFailure) throw spawnFailure;
    return found;
  }

  async resolveInspectionRevision(
    root: string,
    ref: string,
    pins: readonly string[],
    ownsCheckpoint: (id: string) => boolean,
  ) {
    const denied = () => new Error("Repository revision or file is not allowed");
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(ref) || ref.includes("..")) throw denied();
    const checkpoint = /^refs\/anyprojects\/checkpoints\/([^/]+)\/.+$/.exec(ref);
    if (checkpoint && !ownsCheckpoint(checkpoint[1] ?? "")) throw denied();
    const raw = HEX_COMMIT_SHA_RE.test(ref);
    let oid: string | undefined;
    if (raw) {
      if (pins.includes(ref)) oid = ref;
      else {
        if (await this.reachableRevision(root, ref)) oid = ref;
      }
    } else {
      const names =
        ref === "HEAD" || checkpoint || /^refs\/(heads|tags|remotes\/origin)\//.test(ref)
          ? [ref]
          : ref.startsWith("refs/")
            ? []
            : [
                `refs/heads/${ref}`,
                `refs/tags/${ref}`,
                ...(ref.startsWith("origin/") ? [`refs/remotes/${ref}`] : []),
              ];
      for (const name of names) {
        const r = await this.runGit(
          root,
          ["--no-replace-objects", "rev-parse", "--verify", "--end-of-options", `${name}^{}`],
          true,
        );
        if (!r.exitCode && HEX_COMMIT_SHA_RE.test(r.stdout)) {
          oid = r.stdout;
          break;
        }
      }
    }
    if (!oid) throw denied();
    return oid;
  }

  async readRepositoryBlob(
    root: string,
    path: string,
    ref: string,
    pins: readonly string[],
    ownsCheckpoint: (id: string) => boolean,
  ) {
    const oid = await this.resolveInspectionRevision(root, ref, pins, ownsCheckpoint);
    const denied = () => new Error("Repository file is not allowed");
    const git = async (args: string[]) =>
      (await this.runGit(root, ["--no-replace-objects", ...args], false, false)).stdout;
    const entry = await git(["--literal-pathspecs", "ls-tree", "-z", oid, "--", path]);
    const blob = /^100(?:644|755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t/.exec(entry)?.[1];
    if (
      !blob ||
      entry.slice(entry.indexOf("\t") + 1) !== `${path}\0` ||
      (await git(["cat-file", "-t", blob])).trim() !== "blob"
    )
      throw denied();
    return {
      content: await git(["cat-file", "blob", blob]),
      blobOid: blob,
      resolvedCommitSha: (await git(["cat-file", "-t", oid])).trim() === "commit" ? oid : null,
    };
  }

  async resolveCommit(repoPath: string, ref: string): Promise<string | null> {
    assertSafeGitRefArg("ref", ref);
    const res = await this.runGit(
      resolve(repoPath),
      ["rev-parse", "--verify", `${ref.trim()}^{commit}`],
      true,
    );
    const sha = res.stdout.trim();
    return res.exitCode === 0 && sha.length > 0 ? sha : null;
  }

  /**
   * Resolves baseCommit (or explicit `fromCommit` SHA / checkpoint ref), disables auto GC (`gc.auto=0`),
   * creates an isolated worktree at `<worktreesRoot>/<projectId>/<threadId>` on branch
   * `ap/<sanitized-slug>-<shortThreadId>`, and optionally executes `setupScript` inside the new worktree.
   * Idempotent if the worktree already exists.
   */
  createWorktree(options: CreateWorktreeOptions): Promise<WorktreeCreationResult> {
    return createWorktree(this.context, options);
  }

  /**
   * Creates a detached HEAD read-only worktree at `<worktreesRoot>/<projectId>/<directoryName>`
   * (defaults to `btw-ro-<shortThreadId>`). Supports branching from an optional `fromCommit`
   * SHA or invisible checkpoint ref. Idempotent if the worktree already exists.
   */
  createDetachedReadOnlyWorktree(
    options: CreateDetachedReadOnlyWorktreeOptions,
  ): Promise<CoordinatorWorktreeCreationResult> {
    return createDetachedReadOnlyWorktree(this.context, options);
  }

  verifyCoordinatorIsolation(
    repo: ProjectRepository,
    root: string,
    projectId: string,
    path: string,
  ) {
    return verifyCoordinatorIsolation(this.context, repo, root, projectId, path);
  }

  /**
   * Creates a detached HEAD read-only worktree for the Project Coordinator at
   * `<worktreesRoot>/<projectId>/coordinator-ro` (docs/03 §3.1 Layer 2).
   * Idempotent if the worktree already exists.
   */
  async createCoordinatorReadOnlyWorktree(
    options: CreateCoordinatorReadOnlyWorktreeOptions,
  ): Promise<CoordinatorWorktreeCreationResult> {
    return this.createDetachedReadOnlyWorktree({
      ...options,
      refresh: true,
      directoryName: options.directoryName ?? "coordinator-ro",
    });
  }

  preflightAdoptWorktreeBranch(
    options: AdoptWorktreeBranchOptions,
  ): Promise<{ readonly alreadyAdoptedResult: AdoptWorktreeBranchResult | null }> {
    return preflightAdoptWorktreeBranch(this.context, options);
  }

  /**
   * Safely adopts a winning Arena branch (and any uncommitted worktree or checkpoint changes)
   * into `baseBranch` under the repository's `Semaphore(1)`.
   * Fast-forwards when possible, or performs a clean merge (aborting on conflict).
   */
  adoptWorktreeBranch(options: AdoptWorktreeBranchOptions): Promise<AdoptWorktreeBranchResult> {
    return adoptWorktreeBranch(this.context, options);
  }

  existingUntrackedPaths(path: string) {
    return existingUntrackedPaths(this.context, path);
  }

  /**
   * Coordinator Layer 2 post-turn defense: inspects `git status --porcelain`; if non-empty,
   * discards all staged/tracked edits (`git reset --hard HEAD`) and untracked files (`git clean -fd`),
   * then verifies the worktree is clean. Refuses unless target is a detached linked worktree
   * (never the main checkout).
   */
  inspectAndRevertDirtyWorktree(
    worktreePath: string,
    existing: readonly string[] = [],
  ): Promise<DirtyWorktreeCheckResult> {
    return inspectAndRevertDirtyWorktree(this.context, worktreePath, existing);
  }

  /** URL of the `origin` remote, or `null` when the repository has none. */
  getOriginUrl(repoPath: string): Promise<string | null> {
    return getOriginUrl(this.context, repoPath);
  }

  /**
   * Read-only git summary for Coordinator's `git_summary` MCP tool (safe Bash alternative).
   */
  getGitSummary(options: GitSummaryOptions): Promise<GitSummaryResult> {
    return getGitSummary(this.context, options);
  }

  /**
   * Read-only git diff for Coordinator and read-only Review Worker `git_diff` MCP tool.
   * Rejects option-injected refs, path traversal, and `.git` metadata paths.
   */
  getGitDiff(options: GitDiffOptions): Promise<GitDiffResult> {
    return getGitDiff(this.context, options);
  }

  /**
   * Returns `git diff --stat` and changed file paths between `baseCommit` and `headRef`.
   */
  async getDiffStat(options: DiffStatOptions): Promise<DiffStatResult> {
    assertSafeGitRefArg("baseCommit", options.baseCommit);
    assertSafeGitRefArg("headRef", options.headRef);
    const repoPath = resolve(options.repoPath);

    const [statRes, changedFiles] = await Promise.all([
      this.runGit(repoPath, ["diff", "--stat", options.baseCommit, options.headRef], true),
      this.getChangedFilesCached(repoPath, options.baseCommit, options.headRef).catch(() => []),
    ]);

    return {
      stat: statRes.stdout,
      changedFiles,
    };
  }

  async resolveTreeHash(repoPath: string, ref: string): Promise<string | null> {
    const result = await this.runGit(
      repoPath,
      ["rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`],
      true,
    );
    return result.exitCode === 0 && HEX_COMMIT_SHA_RE.test(result.stdout) ? result.stdout : null;
  }

  /**
   * Safely removes a managed worktree, prunes stale worktree entries, and optionally deletes
   * a managed `ap/*` branch if `branchName` is supplied.
   */
  removeWorktree(options: RemoveWorktreeOptions): Promise<RemoveWorktreeResult> {
    return removeWorktree(this.context, options);
  }

  /**
   * Extracts a structured diff payload against an invisible checkpoint ref or commit
   * without touching any working tree or index.
   */
  extractDiff(options: ExtractDiffOptions): Promise<ThreadDiffPayload> {
    return extractDiff(this.context, options);
  }

  /**
   * Computes and caches changed files (`git diff --name-only <baseCommit>...<checkpointRef>`)
   * keyed by resolved commit SHA so immutable checkpoints are never re-diffed redundantly.
   */
  getChangedFilesCached(
    repoPath: string,
    baseCommit: string,
    checkpointRef: string,
  ): Promise<readonly string[]> {
    return getChangedFilesCached(this.context, repoPath, baseCommit, checkpointRef);
  }

  /**
   * Detects conflicts across all active worktree checkpoints by first computing/caching
   * per-thread changed file sets and ONLY invoking `git merge-tree --write-tree` for pairs
   * whose changed file sets intersect (Invariant 3 — avoiding O(N^2) merge-tree executions).
   */
  detectAllWorktreeConflicts(
    options: DetectAllWorktreeConflictsOptions,
  ): Promise<DetectAllConflictsResult> {
    return detectAllWorktreeConflicts(this.context, options);
  }
}
