import { execFile, spawn } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  DiffFileEntry,
  DiffFileStatus,
  ThreadConflictInfo,
  ThreadDiffPayload,
} from "@anyprojects/contracts";
import { type GitExecResult, RepoSemaphorePool } from "./checkpoint.js";

const execFileAsync = promisify(execFile);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEFAULT_MAX_PATCH_BYTES = 512 * 1024;
const TRUNCATION_MARKER = "\n... (diff truncated)";

export type GitCommandObserver = (args: readonly string[], cwd: string) => void;

export interface GitWorktreeServiceOptions {
  readonly semaphores?: RepoSemaphorePool;
  readonly onGitCommand?: GitCommandObserver;
}

export interface CreateWorktreeOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreesRoot: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly slug: string;
  readonly baseBranch: string;
}

export interface WorktreeCreationResult {
  readonly threadId: string;
  readonly repoId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly alreadyExisted: boolean;
}

export interface CreateCoordinatorReadOnlyWorktreeOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreesRoot: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly baseBranch: string;
}

export interface CoordinatorWorktreeCreationResult {
  readonly threadId: string;
  readonly repoId: string;
  readonly worktreePath: string;
  readonly branchName: null;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly alreadyExisted: boolean;
}

export interface DirtyWorktreeCheckResult {
  readonly dirty: boolean;
  readonly dirtyPaths: readonly string[];
  readonly reverted: boolean;
  readonly rawStatus: string;
}

export interface GitSummaryOptions {
  readonly repoPath: string;
  readonly refRange?: string;
  readonly maxCommits?: number;
}

export interface GitSummaryResult {
  readonly log: string;
  readonly diffStat: string;
  readonly statusShort: string;
}

export interface DiffStatOptions {
  readonly repoPath: string;
  readonly baseCommit: string;
  readonly headRef: string;
}

export interface DiffStatResult {
  readonly stat: string;
  readonly changedFiles: readonly string[];
}

export interface RemoveWorktreeOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreePath: string;
  readonly branchName?: string | null;
  readonly force?: boolean;
}

export interface RemoveWorktreeResult {
  readonly removed: boolean;
  readonly pruned: boolean;
  readonly deletedBranch: boolean;
}

export interface ExtractDiffOptions {
  readonly repoPath: string;
  readonly threadId?: string;
  readonly baseCommit: string;
  readonly headRef: string;
  readonly maxPatchBytes?: number;
}

export interface CheckpointConflictInput {
  readonly threadId: string;
  readonly checkpointRef: string;
}

export interface DetectAllWorktreeConflictsOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly baseCommit: string;
  readonly checkpoints: readonly CheckpointConflictInput[];
}

export interface DetectAllConflictsResult {
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly evaluatedPairs: number;
  readonly mergeTreeCalls: number;
  readonly skippedPairs: number;
}

interface ParsedNameStatusEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: DiffFileStatus;
}

interface ParsedNumstatEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

function assertSafeSegment(label: string, value: string): void {
  if (
    !SAFE_SEGMENT_RE.test(value) ||
    value.includes("..") ||
    value.endsWith(".lock") ||
    value.endsWith(".")
  ) {
    throw new Error(`Invalid safe segment for ${label}: ${JSON.stringify(value)}`);
  }
}

function assertSafeGitRefArg(label: string, value: string): void {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw new Error(`Invalid git ref for ${label}: ${JSON.stringify(value)}`);
  }
}

export function sanitizeBranchSlug(slug: string): string {
  const cleaned = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : "work";
}

export function buildWorktreeBranchName(slug: string, threadId: string): string {
  assertSafeSegment("threadId", threadId);
  const sanitizedSlug = sanitizeBranchSlug(slug);
  const compactThreadId = threadId.toLowerCase().replace(/[^a-z0-9]/g, "");
  const shortThreadId =
    compactThreadId.length > 8
      ? compactThreadId.slice(-8)
      : compactThreadId.length > 0
        ? compactThreadId
        : "thread";
  return `ap/${sanitizedSlug}-${shortThreadId}`;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function parseNameStatusZ(raw: string): ParsedNameStatusEntry[] {
  if (raw.length === 0) {
    return [];
  }
  const tokens = raw.split("\0");
  const entries: ParsedNameStatusEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const code = tokens[i];
    if (!code) {
      i += 1;
      continue;
    }
    const kind = code[0];
    if (kind === "R" || kind === "C") {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({
          path: newPath,
          oldPath,
          status: kind === "R" ? "renamed" : "added",
        });
      }
      continue;
    }

    const filePath = tokens[i + 1];
    i += 2;
    if (filePath === undefined) {
      continue;
    }
    let status: DiffFileStatus = "modified";
    if (kind === "A") {
      status = "added";
    } else if (kind === "D") {
      status = "deleted";
    }
    entries.push({ path: filePath, status });
  }

  return entries;
}

export function parseNumstatZ(raw: string): ParsedNumstatEntry[] {
  if (raw.length === 0) {
    return [];
  }
  const tokens = raw.split("\0");
  const entries: ParsedNumstatEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) {
      i += 1;
      continue;
    }
    const firstTab = token.indexOf("\t");
    if (firstTab === -1) {
      i += 1;
      continue;
    }
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) {
      i += 1;
      continue;
    }

    const addStr = token.slice(0, firstTab);
    const delStr = token.slice(firstTab + 1, secondTab);
    const rest = token.slice(secondTab + 1);
    const binary = addStr === "-" && delStr === "-";
    const additions = binary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delStr, 10) || 0;

    if (rest === "") {
      // Rename entry: "<add>\t<del>\t\0<oldPath>\0<newPath>\0"
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({
          path: newPath,
          oldPath,
          additions,
          deletions,
          binary,
        });
      }
      continue;
    }

    i += 1;
    entries.push({
      path: rest,
      additions,
      deletions,
      binary,
    });
  }

  return entries;
}

function splitUnifiedDiffSections(rawPatch: string): string[] {
  if (rawPatch.length === 0) {
    return [];
  }
  const sections: string[] = [];
  const lines = rawPatch.split("\n");
  let current: string[] = [];

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current.length > 0) {
        sections.push(current.join("\n"));
      }
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    }
  }
  if (current.length > 0) {
    sections.push(current.join("\n"));
  }
  return sections;
}

function extractPatchTargetPaths(section: string): { path?: string; oldPath?: string } {
  let oldPath: string | undefined;
  let newPath: string | undefined;

  const lines = section.split("\n");
  for (const line of lines) {
    if (line.startsWith("@@")) {
      break;
    }
    if (line.startsWith("rename from ")) {
      oldPath = line.slice("rename from ".length);
    } else if (line.startsWith("rename to ")) {
      newPath = line.slice("rename to ".length);
    } else if (line.startsWith("+++ b/")) {
      newPath = line.slice("+++ b/".length);
    } else if (line.startsWith("--- a/") && oldPath === undefined) {
      oldPath = line.slice("--- a/".length);
    }
  }

  const out: { path?: string; oldPath?: string } = {};
  if (newPath !== undefined) {
    out.path = newPath;
  } else if (oldPath !== undefined) {
    out.path = oldPath;
  }
  if (oldPath !== undefined) {
    out.oldPath = oldPath;
  }
  return out;
}

function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return input;
  }
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  if (budget === 0) {
    return TRUNCATION_MARKER.trimStart();
  }
  const buf = Buffer.from(input, "utf8");
  let sliceEnd = budget;
  // Walk back past UTF-8 continuation bytes (0b10xxxxxx) to avoid splitting a codepoint
  while (sliceEnd > 0 && ((buf[sliceEnd] ?? 0) & 0xc0) === 0x80) {
    sliceEnd -= 1;
  }
  const partial = buf.subarray(0, sliceEnd).toString("utf8");
  const lastNewline = partial.lastIndexOf("\n");
  const cleanCut = lastNewline > 0 ? partial.slice(0, lastNewline) : partial;
  return `${cleanCut}${TRUNCATION_MARKER}`;
}

export class GitWorktreeService {
  readonly semaphores: RepoSemaphorePool;
  private readonly onGitCommand?: GitCommandObserver;
  private readonly changedFilesCache = new Map<string, readonly string[]>();

  constructor(options: GitWorktreeServiceOptions = {}) {
    this.semaphores = options.semaphores ?? new RepoSemaphorePool();
    if (options.onGitCommand) {
      this.onGitCommand = options.onGitCommand;
    }
  }

  private getLockKey(repoPath: string, repoId?: string): string {
    return repoId ?? resolve(repoPath);
  }

  private async runGit(
    cwd: string,
    args: readonly string[],
    allowNonZero = false,
    trimOutput = true,
  ): Promise<GitExecResult> {
    this.onGitCommand?.(args, cwd);
    try {
      const { stdout, stderr } = await execFileAsync("git", [...args], {
        cwd,
        env: process.env,
        maxBuffer: 32 * 1024 * 1024,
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
      };
      const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
      if (allowNonZero) {
        return {
          stdout: trimOutput ? (execErr.stdout ?? "").trimEnd() : (execErr.stdout ?? ""),
          stderr: (execErr.stderr ?? "").trimEnd(),
          exitCode,
        };
      }
      throw new Error(
        `git ${args.join(" ")} failed in ${cwd} (exit ${exitCode}): ${(execErr.stderr ?? execErr.message).trim()}`,
      );
    }
  }

  private async runGitCappedStdout(
    cwd: string,
    args: readonly string[],
    maxBytes: number,
  ): Promise<{ readonly stdout: string; readonly truncated: boolean }> {
    this.onGitCommand?.(args, cwd);
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn("git", [...args], {
        cwd,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const chunks: Buffer[] = [];
      let receivedBytes = 0;
      let truncated = false;
      const stderrChunks: Buffer[] = [];

      child.stdout.on("data", (chunk: Buffer) => {
        if (truncated) {
          return;
        }
        const remaining = maxBytes - receivedBytes;
        if (chunk.byteLength <= remaining) {
          chunks.push(chunk);
          receivedBytes += chunk.byteLength;
        } else {
          if (remaining > 0) {
            chunks.push(chunk.subarray(0, remaining));
            receivedBytes += remaining;
          }
          truncated = true;
          child.kill("SIGTERM");
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });

      child.on("error", (err) => {
        rejectPromise(err);
      });

      child.on("close", (code) => {
        if (!truncated && code !== 0) {
          const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
          rejectPromise(
            new Error(`git ${args.join(" ")} failed in ${cwd} (exit ${code ?? -1}): ${stderrText}`),
          );
          return;
        }
        resolvePromise({
          stdout: Buffer.concat(chunks).toString("utf8"),
          truncated,
        });
      });
    });
  }

  /**
   * Resolves baseCommit, disables auto GC (`gc.auto=0`), and creates an isolated worktree
   * at `<worktreesRoot>/<projectId>/<threadId>` on branch `ap/<sanitized-slug>-<shortThreadId>`.
   * Idempotent if the worktree already exists.
   */
  async createWorktree(options: CreateWorktreeOptions): Promise<WorktreeCreationResult> {
    assertSafeSegment("projectId", options.projectId);
    assertSafeSegment("threadId", options.threadId);
    assertSafeGitRefArg("baseBranch", options.baseBranch);

    const repoPath = resolve(options.repoPath);
    const repoId = this.getLockKey(repoPath, options.repoId);
    const worktreePath = resolve(options.worktreesRoot, options.projectId, options.threadId);
    const expectedBranchName = buildWorktreeBranchName(options.slug, options.threadId);

    return this.semaphores.runExclusive(repoId, async () => {
      await this.runGit(repoPath, ["config", "gc.auto", "0"]);

      const baseCommitRes = await this.runGit(
        repoPath,
        ["rev-parse", "--verify", `${options.baseBranch}^{commit}`],
        true,
      );
      if (baseCommitRes.exitCode !== 0 || baseCommitRes.stdout.trim().length === 0) {
        throw new Error(
          `Failed to resolve baseBranch ${JSON.stringify(options.baseBranch)} in ${repoPath}: ${baseCommitRes.stderr}`,
        );
      }
      const baseCommit = baseCommitRes.stdout.trim();

      if (await pathExists(worktreePath)) {
        const insideRes = await this.runGit(
          worktreePath,
          ["rev-parse", "--is-inside-work-tree"],
          true,
        );
        if (insideRes.exitCode === 0 && insideRes.stdout.trim() === "true") {
          const existingBranchRes = await this.runGit(
            worktreePath,
            ["rev-parse", "--abbrev-ref", "HEAD"],
            true,
          );
          const existingBranch =
            existingBranchRes.exitCode === 0 &&
            existingBranchRes.stdout.trim().length > 0 &&
            existingBranchRes.stdout.trim() !== "HEAD"
              ? existingBranchRes.stdout.trim()
              : expectedBranchName;

          return {
            threadId: options.threadId,
            repoId,
            worktreePath,
            branchName: existingBranch,
            baseBranch: options.baseBranch,
            baseCommit,
            alreadyExisted: true,
          };
        }
      }

      await mkdir(dirname(worktreePath), { recursive: true });
      await this.runGit(repoPath, ["worktree", "prune"]);

      const branchExistsRes = await this.runGit(
        repoPath,
        ["show-ref", "--verify", "--quiet", `refs/heads/${expectedBranchName}`],
        true,
      );

      if (branchExistsRes.exitCode === 0) {
        await this.runGit(repoPath, ["worktree", "add", worktreePath, expectedBranchName]);
      } else {
        await this.runGit(repoPath, [
          "worktree",
          "add",
          "-b",
          expectedBranchName,
          worktreePath,
          baseCommit,
        ]);
      }

      return {
        threadId: options.threadId,
        repoId,
        worktreePath,
        branchName: expectedBranchName,
        baseBranch: options.baseBranch,
        baseCommit,
        alreadyExisted: false,
      };
    });
  }

  /**
   * Creates a detached HEAD read-only worktree for the Project Coordinator at
   * `<worktreesRoot>/<projectId>/coordinator-ro` (docs/03 §3.1 Layer 2).
   * Idempotent if the worktree already exists.
   */
  async createCoordinatorReadOnlyWorktree(
    options: CreateCoordinatorReadOnlyWorktreeOptions,
  ): Promise<CoordinatorWorktreeCreationResult> {
    assertSafeSegment("projectId", options.projectId);
    assertSafeSegment("threadId", options.threadId);
    assertSafeGitRefArg("baseBranch", options.baseBranch);

    const repoPath = resolve(options.repoPath);
    const repoId = this.getLockKey(repoPath, options.repoId);
    const worktreePath = resolve(options.worktreesRoot, options.projectId, "coordinator-ro");

    return this.semaphores.runExclusive(repoId, async () => {
      await this.runGit(repoPath, ["config", "gc.auto", "0"]);

      const baseCommitRes = await this.runGit(
        repoPath,
        ["rev-parse", "--verify", `${options.baseBranch}^{commit}`],
        true,
      );
      if (baseCommitRes.exitCode !== 0 || baseCommitRes.stdout.trim().length === 0) {
        throw new Error(
          `Failed to resolve baseBranch ${JSON.stringify(options.baseBranch)} in ${repoPath}: ${baseCommitRes.stderr}`,
        );
      }
      const baseCommit = baseCommitRes.stdout.trim();

      if (await pathExists(worktreePath)) {
        const insideRes = await this.runGit(
          worktreePath,
          ["rev-parse", "--is-inside-work-tree"],
          true,
        );
        if (insideRes.exitCode === 0 && insideRes.stdout.trim() === "true") {
          return {
            threadId: options.threadId,
            repoId,
            worktreePath,
            branchName: null,
            baseBranch: options.baseBranch,
            baseCommit,
            alreadyExisted: true,
          };
        }
      }

      await mkdir(dirname(worktreePath), { recursive: true });
      await this.runGit(repoPath, ["worktree", "prune"]);
      await this.runGit(repoPath, ["worktree", "add", "--detach", worktreePath, baseCommit]);

      return {
        threadId: options.threadId,
        repoId,
        worktreePath,
        branchName: null,
        baseBranch: options.baseBranch,
        baseCommit,
        alreadyExisted: false,
      };
    });
  }

  /**
   * Coordinator Layer 2 post-turn defense: inspects `git status --porcelain`; if non-empty,
   * discards all tracked edits (`git checkout -- .`) and untracked files (`git clean -fd`).
   */
  async inspectAndRevertDirtyWorktree(worktreePath: string): Promise<DirtyWorktreeCheckResult> {
    const resolvedPath = resolve(worktreePath);
    const statusRes = await this.runGit(resolvedPath, ["status", "--porcelain"], true, false);
    const rawStatus = statusRes.stdout.trimEnd();
    if (statusRes.exitCode !== 0 || rawStatus.length === 0) {
      return {
        dirty: false,
        dirtyPaths: [],
        reverted: false,
        rawStatus: "",
      };
    }

    const dirtyPaths = rawStatus
      .split(/\r?\n/)
      .map((line) => line.slice(3).trim())
      .filter((p) => p.length > 0);

    await this.runGit(resolvedPath, ["checkout", "--", "."], true);
    await this.runGit(resolvedPath, ["clean", "-fd"], true);

    return {
      dirty: true,
      dirtyPaths,
      reverted: true,
      rawStatus,
    };
  }

  /**
   * Read-only git summary for Coordinator's `git_summary` MCP tool (safe Bash alternative).
   */
  async getGitSummary(options: GitSummaryOptions): Promise<GitSummaryResult> {
    const repoPath = resolve(options.repoPath);
    const maxCommits = Math.min(100, Math.max(1, Math.floor(options.maxCommits ?? 15)));
    const refRange = options.refRange?.trim();
    if (refRange && refRange.length > 0) {
      assertSafeGitRefArg("refRange", refRange);
    }

    const logArgs = ["log", "--oneline", "-n", String(maxCommits)];
    if (refRange && refRange.length > 0) {
      logArgs.push(refRange);
    }

    const [logRes, diffRes, statusRes] = await Promise.all([
      this.runGit(repoPath, logArgs, true),
      refRange && refRange.length > 0
        ? this.runGit(repoPath, ["diff", "--stat", refRange], true)
        : this.runGit(repoPath, ["diff", "--stat"], true),
      this.runGit(repoPath, ["status", "--short"], true),
    ]);

    return {
      log: logRes.stdout,
      diffStat: diffRes.stdout,
      statusShort: statusRes.stdout,
    };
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

  /**
   * Safely removes a managed worktree, prunes stale worktree entries, and optionally deletes
   * a managed `ap/*` branch if `branchName` is supplied.
   */
  async removeWorktree(options: RemoveWorktreeOptions): Promise<RemoveWorktreeResult> {
    const repoPath = resolve(options.repoPath);
    const repoId = this.getLockKey(repoPath, options.repoId);
    const worktreePath = resolve(options.worktreePath);

    return this.semaphores.runExclusive(repoId, async () => {
      let removed = false;
      if (await pathExists(worktreePath)) {
        const removeArgs = ["worktree", "remove"];
        if (options.force) {
          removeArgs.push("--force");
        }
        removeArgs.push(worktreePath);
        const removeRes = await this.runGit(repoPath, removeArgs, true);
        if (removeRes.exitCode === 0) {
          removed = true;
        } else {
          throw new Error(
            `Failed to remove worktree ${worktreePath}: ${removeRes.stderr || removeRes.stdout}`,
          );
        }
      }

      await this.runGit(repoPath, ["worktree", "prune"]);

      let deletedBranch = false;
      if (options.branchName?.startsWith("ap/")) {
        assertSafeGitRefArg("branchName", options.branchName);
        const existsRes = await this.runGit(
          repoPath,
          ["show-ref", "--verify", "--quiet", `refs/heads/${options.branchName}`],
          true,
        );
        if (existsRes.exitCode === 0) {
          const deleteFlag = options.force ? "-D" : "-d";
          const deleteRes = await this.runGit(
            repoPath,
            ["branch", deleteFlag, options.branchName],
            true,
          );
          deletedBranch = deleteRes.exitCode === 0;
        }
      }

      return {
        removed,
        pruned: true,
        deletedBranch,
      };
    });
  }

  /**
   * Extracts a structured diff payload against an invisible checkpoint ref or commit
   * without touching any working tree or index.
   */
  async extractDiff(options: ExtractDiffOptions): Promise<ThreadDiffPayload> {
    assertSafeGitRefArg("baseCommit", options.baseCommit);
    assertSafeGitRefArg("headRef", options.headRef);

    const repoPath = resolve(options.repoPath);
    const threadId = options.threadId ?? "";
    const maxPatchBytes = Math.max(1024, options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES);

    const [nameStatusRes, numstatRes] = await Promise.all([
      this.runGit(
        repoPath,
        ["diff", "--name-status", "-M", "-z", options.baseCommit, options.headRef],
        false,
        false,
      ),
      this.runGit(
        repoPath,
        ["diff", "--numstat", "-M", "-z", options.baseCommit, options.headRef],
        false,
        false,
      ),
    ]);

    const nameStatusEntries = parseNameStatusZ(nameStatusRes.stdout);
    const numstatEntries = parseNumstatZ(numstatRes.stdout);

    if (nameStatusEntries.length === 0 && numstatEntries.length === 0) {
      return {
        threadId,
        baseCommit: options.baseCommit,
        headRef: options.headRef,
        files: [],
        truncated: false,
      };
    }

    const numstatByPath = new Map<string, ParsedNumstatEntry>();
    for (const entry of numstatEntries) {
      numstatByPath.set(entry.path, entry);
    }

    // Stream unified diff with hard upper cap so huge files cannot OOM the server
    const hardCapBytes = maxPatchBytes + 64 * 1024;
    const patchRes = await this.runGitCappedStdout(
      repoPath,
      [
        "-c",
        "core.quotepath=false",
        "diff",
        "-M",
        "--no-color",
        "--no-ext-diff",
        options.baseCommit,
        options.headRef,
      ],
      hardCapBytes,
    );

    const sections = splitUnifiedDiffSections(patchRes.stdout);
    const sectionByPath = new Map<string, string>();
    for (const section of sections) {
      const target = extractPatchTargetPaths(section);
      if (target.path) {
        sectionByPath.set(target.path, section);
      }
      if (target.oldPath && !sectionByPath.has(target.oldPath)) {
        sectionByPath.set(target.oldPath, section);
      }
    }

    let truncated = patchRes.truncated;
    let remainingBytes = maxPatchBytes;
    const files: DiffFileEntry[] = [];

    for (let idx = 0; idx < nameStatusEntries.length; idx += 1) {
      const meta = nameStatusEntries[idx];
      if (!meta) {
        continue;
      }
      const stat = numstatByPath.get(meta.path) ?? numstatEntries[idx];
      const binary = stat?.binary ?? false;
      const additions = stat?.additions ?? 0;
      const deletions = stat?.deletions ?? 0;

      const rawSection = sectionByPath.get(meta.path) ?? sections[idx] ?? "";
      let patch = "";

      if (binary) {
        patch = `Binary file differs (${meta.path})`;
      } else if (remainingBytes <= 0) {
        truncated = true;
        patch = TRUNCATION_MARKER.trimStart();
      } else {
        const sectionBytes = Buffer.byteLength(rawSection, "utf8");
        if (sectionBytes > remainingBytes) {
          patch = truncateUtf8(rawSection, remainingBytes);
          remainingBytes = 0;
          truncated = true;
        } else {
          patch = rawSection;
          remainingBytes -= sectionBytes;
        }
      }

      const entry: DiffFileEntry =
        meta.oldPath !== undefined
          ? {
              path: meta.path,
              oldPath: meta.oldPath,
              status: meta.status,
              additions,
              deletions,
              binary,
              patch,
            }
          : {
              path: meta.path,
              status: meta.status,
              additions,
              deletions,
              binary,
              patch,
            };
      files.push(entry);
    }

    return {
      threadId,
      baseCommit: options.baseCommit,
      headRef: options.headRef,
      files,
      truncated,
    };
  }

  /**
   * Computes and caches changed files (`git diff --name-only <baseCommit>...<checkpointRef>`)
   * keyed by resolved commit SHA so immutable checkpoints are never re-diffed redundantly.
   */
  async getChangedFilesCached(
    repoPath: string,
    baseCommit: string,
    checkpointRef: string,
  ): Promise<readonly string[]> {
    assertSafeGitRefArg("baseCommit", baseCommit);
    assertSafeGitRefArg("checkpointRef", checkpointRef);

    const normalizedRepo = resolve(repoPath);
    const revRes = await this.runGit(normalizedRepo, [
      "rev-parse",
      "--verify",
      `${checkpointRef}^{commit}`,
    ]);
    const commitSha = revRes.stdout.trim();
    const cacheKey = `${normalizedRepo}::${baseCommit}::${commitSha}`;
    const cached = this.changedFilesCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const diffRes = await this.runGit(normalizedRepo, [
      "diff",
      "--name-only",
      `${baseCommit}...${commitSha}`,
    ]);
    const files =
      diffRes.stdout.length === 0
        ? []
        : diffRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
    this.changedFilesCache.set(cacheKey, files);
    return files;
  }

  /**
   * Detects conflicts across all active worktree checkpoints by first computing/caching
   * per-thread changed file sets and ONLY invoking `git merge-tree --write-tree` for pairs
   * whose changed file sets intersect (Invariant 3 — avoiding O(N^2) merge-tree executions).
   */
  async detectAllWorktreeConflicts(
    options: DetectAllWorktreeConflictsOptions,
  ): Promise<DetectAllConflictsResult> {
    const repoPath = resolve(options.repoPath);
    const repoId = this.getLockKey(repoPath, options.repoId);
    const checkpoints = options.checkpoints;

    const mutableConflicts = new Map<string, ThreadConflictInfo[]>();
    for (const cp of checkpoints) {
      if (!mutableConflicts.has(cp.threadId)) {
        mutableConflicts.set(cp.threadId, []);
      }
    }

    if (checkpoints.length < 2) {
      const conflictsByThread: Record<string, readonly ThreadConflictInfo[]> = {};
      for (const [threadId, list] of mutableConflicts.entries()) {
        conflictsByThread[threadId] = list;
      }
      return {
        conflictsByThread,
        evaluatedPairs: 0,
        mergeTreeCalls: 0,
        skippedPairs: 0,
      };
    }

    const changedFileSets = await Promise.all(
      checkpoints.map(async (cp) => {
        const files = await this.getChangedFilesCached(
          repoPath,
          options.baseCommit,
          cp.checkpointRef,
        );
        return new Set(files);
      }),
    );

    let evaluatedPairs = 0;
    let mergeTreeCalls = 0;
    let skippedPairs = 0;

    for (let i = 0; i < checkpoints.length; i += 1) {
      const left = checkpoints[i];
      const leftSet = changedFileSets[i];
      if (!left || !leftSet) {
        continue;
      }

      for (let j = i + 1; j < checkpoints.length; j += 1) {
        const right = checkpoints[j];
        const rightSet = changedFileSets[j];
        if (!right || !rightSet || left.threadId === right.threadId) {
          continue;
        }

        evaluatedPairs += 1;
        const intersectingFiles: string[] = [];
        for (const file of leftSet) {
          if (rightSet.has(file)) {
            intersectingFiles.push(file);
          }
        }

        if (intersectingFiles.length === 0) {
          skippedPairs += 1;
          continue;
        }

        mergeTreeCalls += 1;
        const conflictingFiles = await this.semaphores.runExclusive(repoId, async () => {
          const mergeRes = await this.runGit(
            repoPath,
            ["merge-tree", "--write-tree", "--name-only", left.checkpointRef, right.checkpointRef],
            true,
          );
          if (mergeRes.exitCode === 0) {
            return null;
          }
          const lines = mergeRes.stdout.split(/\r?\n/);
          const parsed: string[] = [];
          for (let lineIdx = 1; lineIdx < lines.length; lineIdx += 1) {
            const line = lines[lineIdx]?.trim() ?? "";
            if (line === "") {
              break;
            }
            parsed.push(line);
          }
          return parsed.length > 0 ? parsed : intersectingFiles;
        });

        if (conflictingFiles) {
          mutableConflicts.get(left.threadId)?.push({
            threadId: left.threadId,
            conflictingThreadId: right.threadId,
            conflictingFiles,
          });
          mutableConflicts.get(right.threadId)?.push({
            threadId: right.threadId,
            conflictingThreadId: left.threadId,
            conflictingFiles,
          });
        }
      }
    }

    const conflictsByThread: Record<string, readonly ThreadConflictInfo[]> = {};
    for (const [threadId, list] of mutableConflicts.entries()) {
      conflictsByThread[threadId] = list;
    }

    return {
      conflictsByThread,
      evaluatedPairs,
      mergeTreeCalls,
      skippedPairs,
    };
  }
}
