import { execFile, spawn } from "node:child_process";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  DiffFileEntry,
  DiffFileStatus,
  ThreadConflictInfo,
  ThreadDiffPayload,
} from "@anyprojects/contracts";
import {
  BASE_COMMIT_MARKER,
  type GitExecResult,
  RepoSemaphorePool,
  readWorktreeSetupArtifactsFromGitDir,
  SETUP_ARTIFACTS_MARKER,
  SETUP_STATUS_MARKER,
} from "./checkpoint.js";

const execFileAsync = promisify(execFile);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEFAULT_MAX_PATCH_BYTES = 512 * 1024;
const TRUNCATION_MARKER = "\n... (diff truncated)";
const DEFAULT_SETUP_SCRIPT_TIMEOUT_MS = 30_000;
const MIN_SETUP_SCRIPT_TIMEOUT_MS = 100;
const MAX_SETUP_SCRIPT_TIMEOUT_MS = 300_000;
const SETUP_SCRIPT_MAX_BUFFER = 4 * 1024 * 1024;

export type GitCommandObserver = (args: readonly string[], cwd: string) => void;

export interface GitWorktreeServiceOptions {
  readonly semaphores?: RepoSemaphorePool;
  readonly onGitCommand?: GitCommandObserver;
}

export function normalizeBranchName(branch: string): string {
  const trimmed = branch.trim();
  return trimmed.startsWith("refs/heads/") ? trimmed.slice("refs/heads/".length) : trimmed;
}

export interface CreateWorktreeOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreesRoot: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly slug: string;
  readonly baseBranch: string;
  readonly fromCommit?: string;
  readonly setupScript?: string | null;
  readonly setupTimeoutMs?: number;
}

export interface WorktreeCreationResult {
  readonly threadId: string;
  readonly repoId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly alreadyExisted: boolean;
  readonly setupOutput?: string;
  readonly setupExitCode?: number;
}

export interface CreateCoordinatorReadOnlyWorktreeOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreesRoot: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly baseBranch: string;
  readonly fromCommit?: string;
  readonly directoryName?: string;
}

export interface CreateDetachedReadOnlyWorktreeOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreesRoot: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly baseBranch: string;
  readonly fromCommit?: string;
  readonly directoryName?: string;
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

export interface AdoptWorktreeBranchOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly baseBranch: string;
  readonly winnerBranch: string;
  readonly winnerCheckpointRef?: string | null;
  readonly worktreePath?: string | null;
  readonly commitMessage?: string;
}

export interface AdoptWorktreeBranchResult {
  readonly adoptedCommit: string;
  readonly mergedIntoBranch: string;
  readonly fastForward: boolean;
  readonly committedWorktreeChanges: boolean;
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

export function buildDetachedReadOnlyDirName(threadId: string, prefix = "btw-ro"): string {
  assertSafeSegment("threadId", threadId);
  assertSafeSegment("prefix", prefix);
  return `${prefix}-${threadId}`;
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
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
  private readonly inFlightCreations = new Map<string, Promise<void>>();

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
    env?: NodeJS.ProcessEnv,
  ): Promise<GitExecResult> {
    this.onGitCommand?.(args, cwd);
    try {
      const { stdout, stderr } = await execFileAsync("git", [...args], {
        cwd,
        env: env ?? process.env,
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

  private async buildCommitIdentityEnv(cwd: string): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (!env.GIT_AUTHOR_NAME || !env.GIT_COMMITTER_NAME) {
      const nameRes = await this.runGit(cwd, ["config", "--get", "user.name"], true);
      if (nameRes.exitCode !== 0 || !nameRes.stdout.trim()) {
        env.GIT_AUTHOR_NAME = env.GIT_AUTHOR_NAME ?? "AnyProjects";
        env.GIT_COMMITTER_NAME = env.GIT_COMMITTER_NAME ?? "AnyProjects";
      }
    }
    if (!env.GIT_AUTHOR_EMAIL || !env.GIT_COMMITTER_EMAIL) {
      const emailRes = await this.runGit(cwd, ["config", "--get", "user.email"], true);
      if (emailRes.exitCode !== 0 || !emailRes.stdout.trim()) {
        env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL ?? "arena@anyprojects.local";
        env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "arena@anyprojects.local";
      }
    }
    return env;
  }

  private async runWorktreeSetupScript(
    worktreePath: string,
    repoPath: string,
    script: string,
    timeoutMs?: number,
  ): Promise<{ readonly setupOutput: string; readonly setupExitCode: number }> {
    const clampedTimeout = Math.min(
      MAX_SETUP_SCRIPT_TIMEOUT_MS,
      Math.max(
        MIN_SETUP_SCRIPT_TIMEOUT_MS,
        Math.floor(timeoutMs ?? DEFAULT_SETUP_SCRIPT_TIMEOUT_MS),
      ),
    );
    const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
    const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", script] : ["-c", script];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ANYPROJECTS_WORKTREE_PATH: worktreePath,
      ANYPROJECTS_REPO_ROOT: repoPath,
    };

    return new Promise((resolvePromise) => {
      const useDetachedGroup = process.platform !== "win32";
      const child = spawn(shell, shellArgs, {
        cwd: worktreePath,
        env,
        detached: useDetachedGroup,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let bufferExceeded = false;
      let timedOut = false;
      let settled = false;
      let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutHardCapTimer: ReturnType<typeof setTimeout> | null = null;
      let groupPollTimer: ReturnType<typeof setInterval> | null = null;
      let groupForceTimer: ReturnType<typeof setTimeout> | null = null;

      const clearAllTimers = () => {
        clearTimeout(timeoutTimer);
        if (sigkillTimer !== null) {
          clearTimeout(sigkillTimer);
          sigkillTimer = null;
        }
        if (timeoutHardCapTimer !== null) {
          clearTimeout(timeoutHardCapTimer);
          timeoutHardCapTimer = null;
        }
        if (groupPollTimer !== null) {
          clearInterval(groupPollTimer);
          groupPollTimer = null;
        }
        if (groupForceTimer !== null) {
          clearTimeout(groupForceTimer);
          groupForceTimer = null;
        }
      };

      const finish = (result: { readonly setupOutput: string; readonly setupExitCode: number }) => {
        if (settled) {
          return;
        }
        settled = true;
        clearAllTimers();
        resolvePromise(result);
      };

      const buildTimeoutOutput = () => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8").trimEnd();
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trimEnd();
        const parts = [stdout, stderr].filter(Boolean);
        parts.push(`worktree setup script timed out after ${clampedTimeout}ms`);
        return { setupOutput: parts.join("\n"), setupExitCode: 124 };
      };

      const killProcessGroup = (signal: NodeJS.Signals) => {
        if (child.pid === undefined) {
          return;
        }
        if (useDetachedGroup) {
          try {
            process.kill(-child.pid, signal);
          } catch {
            // process group already exited
          }
          return;
        }
        if (process.platform === "win32" && signal === "SIGKILL") {
          try {
            const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            });
            killer.on("error", () => undefined);
            killer.unref();
          } catch {
            // ignore
          }
        }
        try {
          child.kill(signal);
        } catch {
          // ignore
        }
      };

      const terminateProcessTree = () => {
        if (child.pid === undefined) {
          return;
        }
        killProcessGroup("SIGTERM");
        const sigkillGraceMs = Math.min(500, Math.max(150, clampedTimeout));
        sigkillTimer = setTimeout(() => {
          killProcessGroup("SIGKILL");
        }, sigkillGraceMs);
        sigkillTimer.unref();

        // Hard cap independent of stdio close (protects Windows & pipe-holding descendants)
        timeoutHardCapTimer = setTimeout(() => {
          killProcessGroup("SIGKILL");
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(buildTimeoutOutput());
        }, sigkillGraceMs + 2_000);
        timeoutHardCapTimer.unref();
      };

      const appendChunk = (target: Buffer[], chunk: Buffer) => {
        if (totalBytes >= SETUP_SCRIPT_MAX_BUFFER) {
          bufferExceeded = true;
          return;
        }
        const remaining = SETUP_SCRIPT_MAX_BUFFER - totalBytes;
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        target.push(slice);
        totalBytes += slice.length;
        if (chunk.length > remaining) {
          bufferExceeded = true;
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => appendChunk(stdoutChunks, chunk));
      child.stderr?.on("data", (chunk: Buffer) => appendChunk(stderrChunks, chunk));

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateProcessTree();
      }, clampedTimeout);
      timeoutTimer.unref();

      let spawnErrorMessage: string | null = null;
      child.on("error", (err) => {
        spawnErrorMessage = err.message;
      });

      child.on("close", (code) => {
        clearTimeout(timeoutTimer);
        const stdout = Buffer.concat(stdoutChunks).toString("utf8").trimEnd();
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trimEnd();
        const parts = [stdout, stderr].filter(Boolean);
        if (timedOut) {
          parts.push(`worktree setup script timed out after ${clampedTimeout}ms`);
          const timeoutResult = { setupOutput: parts.join("\n"), setupExitCode: 124 };
          if (!useDetachedGroup || child.pid === undefined || !isProcessGroupAlive(child.pid)) {
            finish(timeoutResult);
            return;
          }
          const pid = child.pid;
          // Do NOT cancel sigkillTimer while descendants remain alive in the process group
          groupPollTimer = setInterval(() => {
            if (!isProcessGroupAlive(pid)) {
              finish(timeoutResult);
            }
          }, 20);
          groupPollTimer.unref();
          groupForceTimer = setTimeout(() => {
            killProcessGroup("SIGKILL");
            finish(timeoutResult);
          }, 2_000);
          groupForceTimer.unref();
          return;
        }
        if (bufferExceeded) {
          parts.push(`worktree setup script output exceeded ${SETUP_SCRIPT_MAX_BUFFER} bytes`);
        }
        if (parts.length === 0 && spawnErrorMessage) {
          parts.push(spawnErrorMessage);
        }
        finish({
          setupOutput: parts.join("\n"),
          setupExitCode: typeof code === "number" ? code : 1,
        });
      });
    });
  }

  private async resolveWorktreeGitDir(worktreePath: string): Promise<string> {
    const res = await this.runGit(worktreePath, ["rev-parse", "--git-dir"]);
    const raw = res.stdout.trim();
    return isAbsolute(raw) ? raw : resolve(worktreePath, raw);
  }

  private async resolveGitCommonDirRealpath(cwd: string): Promise<string> {
    const res = await this.runGit(cwd, ["rev-parse", "--git-common-dir"]);
    const raw = res.stdout.trim();
    const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
    return realpath(abs);
  }

  private async writeWorktreeBaseCommitMarker(
    worktreePath: string,
    baseCommit: string,
  ): Promise<void> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    await writeFile(join(gitDir, BASE_COMMIT_MARKER), `${baseCommit}\n`, "utf8");
  }

  private async readWorktreeBaseCommitMarker(worktreePath: string): Promise<string | null> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    try {
      const content = await readFile(join(gitDir, BASE_COMMIT_MARKER), "utf8");
      const trimmed = content.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }

  private async verifyExistingWorktreeBaseCommit(
    worktreePath: string,
    expectedBaseCommit: string,
  ): Promise<void> {
    const recordedBase = await this.readWorktreeBaseCommitMarker(worktreePath);
    if (recordedBase !== null) {
      if (recordedBase !== expectedBaseCommit) {
        throw new Error(
          `Existing worktree at ${worktreePath} was created from ${recordedBase}, which does not match requested fromCommit ${expectedBaseCommit}`,
        );
      }
      return;
    }

    const headRes = await this.runGit(
      worktreePath,
      ["rev-parse", "--verify", "HEAD^{commit}"],
      true,
    );
    const currentHead = headRes.stdout.trim();
    if (headRes.exitCode !== 0 || currentHead !== expectedBaseCommit) {
      throw new Error(
        `Existing worktree at ${worktreePath} points to ${currentHead || "unknown"}, which does not match requested fromCommit ${expectedBaseCommit}`,
      );
    }
  }

  private async collectCandidateArtifactPaths(worktreePath: string): Promise<Set<string>> {
    const paths = new Set<string>();
    const othersRes = await this.runGit(
      worktreePath,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      true,
      false,
    );
    if (othersRes.exitCode === 0 && othersRes.stdout.length > 0) {
      for (const entry of othersRes.stdout.split("\0")) {
        if (entry.length > 0) {
          paths.add(entry);
        }
      }
    }

    const headRes = await this.runGit(worktreePath, ["rev-parse", "--verify", "HEAD"], true);
    const stagedRes =
      headRes.exitCode === 0
        ? await this.runGit(
            worktreePath,
            ["diff", "--cached", "--name-only", "--diff-filter=A", "-z"],
            true,
            false,
          )
        : await this.runGit(worktreePath, ["ls-files", "--cached", "-z"], true, false);
    if (stagedRes.exitCode === 0 && stagedRes.stdout.length > 0) {
      for (const entry of stagedRes.stdout.split("\0")) {
        if (entry.length > 0) {
          paths.add(entry);
        }
      }
    }
    return paths;
  }

  private async recordSetupArtifacts(
    worktreePath: string,
    preExistingPaths?: ReadonlySet<string>,
  ): Promise<void> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    const existing = await readWorktreeSetupArtifactsFromGitDir(gitDir);
    const merged = new Set<string>(existing);
    const currentPaths = await this.collectCandidateArtifactPaths(worktreePath);
    for (const p of currentPaths) {
      if (!preExistingPaths?.has(p)) {
        merged.add(p);
      }
    }
    if (merged.size === 0) {
      return;
    }
    await writeFile(join(gitDir, SETUP_ARTIFACTS_MARKER), JSON.stringify([...merged]), "utf8");
  }

  private async readWorktreeSetupStatus(
    worktreePath: string,
  ): Promise<{ readonly completed: boolean; readonly baselinePaths: readonly string[] } | null> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    try {
      const raw = await readFile(join(gitDir, SETUP_STATUS_MARKER), "utf8");
      const parsed = JSON.parse(raw) as { completed?: unknown; baselinePaths?: unknown };
      if (parsed && typeof parsed.completed === "boolean") {
        const baselinePaths = Array.isArray(parsed.baselinePaths)
          ? parsed.baselinePaths.filter((p): p is string => typeof p === "string" && p.length > 0)
          : [];
        return { completed: parsed.completed, baselinePaths };
      }
      return null;
    } catch {
      return null;
    }
  }

  private async writeWorktreeSetupStatus(
    worktreePath: string,
    status: { readonly completed: boolean; readonly baselinePaths?: readonly string[] },
  ): Promise<void> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    await writeFile(join(gitDir, SETUP_STATUS_MARKER), JSON.stringify(status), "utf8");
  }

  private async unstageSetupArtifacts(
    worktreePath: string,
    gitEnv?: NodeJS.ProcessEnv,
  ): Promise<void> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    const setupArtifacts = await readWorktreeSetupArtifactsFromGitDir(gitDir);
    if (setupArtifacts.length === 0) {
      return;
    }
    const headRes = await this.runGit(worktreePath, ["rev-parse", "--verify", "HEAD"], true);
    const hasHead = headRes.exitCode === 0;
    for (let i = 0; i < setupArtifacts.length; i += 100) {
      const chunk = setupArtifacts.slice(i, i + 100);
      const cachedRes = await this.runGit(
        worktreePath,
        ["--literal-pathspecs", "ls-files", "--cached", "-z", "--", ...chunk],
        false,
        false,
        gitEnv,
      );
      const stagedPaths = cachedRes.stdout.split("\0").filter((entry) => entry.length > 0);
      if (stagedPaths.length === 0) {
        continue;
      }
      if (hasHead) {
        await this.runGit(
          worktreePath,
          ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...stagedPaths],
          false,
          true,
          gitEnv,
        );
      } else {
        await this.runGit(
          worktreePath,
          ["--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "-q", "--", ...stagedPaths],
          false,
          true,
          gitEnv,
        );
      }
    }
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

  private async findCheckedOutWorktreeForBranch(
    repoPath: string,
    branchName: string,
  ): Promise<string | null> {
    const listRes = await this.runGit(
      repoPath,
      ["worktree", "list", "--porcelain", "-z"],
      true,
      false,
    );
    if (listRes.exitCode !== 0 || listRes.stdout.length === 0) {
      return null;
    }
    const targetRef = `refs/heads/${branchName}`;
    let currentPath: string | null = null;
    for (const token of listRes.stdout.split("\0")) {
      if (token.startsWith("worktree ")) {
        currentPath = token.slice("worktree ".length);
      } else if (token.startsWith("branch ")) {
        const ref = token.slice("branch ".length);
        if (ref === targetRef && currentPath) {
          return currentPath;
        }
      } else if (token.length === 0) {
        currentPath = null;
      }
    }
    return null;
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
   * Resolves baseCommit (or explicit `fromCommit` SHA / checkpoint ref), disables auto GC (`gc.auto=0`),
   * creates an isolated worktree at `<worktreesRoot>/<projectId>/<threadId>` on branch
   * `ap/<sanitized-slug>-<shortThreadId>`, and optionally executes `setupScript` inside the new worktree.
   * Idempotent if the worktree already exists.
   */
  async createWorktree(options: CreateWorktreeOptions): Promise<WorktreeCreationResult> {
    assertSafeSegment("projectId", options.projectId);
    assertSafeSegment("threadId", options.threadId);
    assertSafeGitRefArg("baseBranch", options.baseBranch);

    const fromCommitArg = options.fromCommit?.trim();
    if (fromCommitArg && fromCommitArg.length > 0) {
      assertSafeGitRefArg("fromCommit", fromCommitArg);
    }

    const repoPath = resolve(options.repoPath);
    const repoId = this.getLockKey(repoPath, options.repoId);
    const worktreePath = resolve(options.worktreesRoot, options.projectId, options.threadId);
    const expectedBranchName = buildWorktreeBranchName(options.slug, options.threadId);
    const startRef = fromCommitArg && fromCommitArg.length > 0 ? fromCommitArg : options.baseBranch;
    const trimmedScript = options.setupScript?.trim();
    const hasSetupScript = Boolean(trimmedScript && trimmedScript.length > 0);

    while (true) {
      const existingInFlight = this.inFlightCreations.get(worktreePath);
      if (!existingInFlight) {
        break;
      }
      await existingInFlight.catch(() => undefined);
    }

    let releaseCreation!: () => void;
    const creationBarrier = new Promise<void>((resolveBarrier) => {
      releaseCreation = resolveBarrier;
    });
    this.inFlightCreations.set(worktreePath, creationBarrier);

    try {
      let pendingSetupRetry = false;
      let setupBaselinePaths: readonly string[] = [];
      const created = await this.semaphores.runExclusive(repoId, async () => {
        await this.runGit(repoPath, ["config", "gc.auto", "0"]);

        const baseCommitRes = await this.runGit(
          repoPath,
          ["rev-parse", "--verify", `${startRef}^{commit}`],
          true,
        );
        if (baseCommitRes.exitCode !== 0 || baseCommitRes.stdout.trim().length === 0) {
          const label = fromCommitArg ? "fromCommit" : "baseBranch";
          throw new Error(
            `Failed to resolve ${label} ${JSON.stringify(startRef)} in ${repoPath}: ${baseCommitRes.stderr}`,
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
            if (fromCommitArg && fromCommitArg.length > 0) {
              await this.verifyExistingWorktreeBaseCommit(worktreePath, baseCommit);
            }
            const recordedBase = await this.readWorktreeBaseCommitMarker(worktreePath);
            if (hasSetupScript) {
              const setupStatus = await this.readWorktreeSetupStatus(worktreePath);
              if (setupStatus?.completed === false) {
                pendingSetupRetry = true;
                setupBaselinePaths = setupStatus.baselinePaths;
              }
            }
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
              baseCommit: recordedBase ?? baseCommit,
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
          if (fromCommitArg && fromCommitArg.length > 0) {
            const existingTipRes = await this.runGit(
              repoPath,
              ["rev-parse", "--verify", `refs/heads/${expectedBranchName}^{commit}`],
              true,
            );
            const existingTip = existingTipRes.stdout.trim();
            if (existingTipRes.exitCode !== 0 || existingTip !== baseCommit) {
              throw new Error(
                `Existing branch ${JSON.stringify(expectedBranchName)} points to ${existingTip || "unknown"}, which does not match requested fromCommit ${baseCommit}`,
              );
            }
          }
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

        await this.writeWorktreeBaseCommitMarker(worktreePath, baseCommit);
        if (hasSetupScript) {
          setupBaselinePaths = [...(await this.collectCandidateArtifactPaths(worktreePath))];
          await this.writeWorktreeSetupStatus(worktreePath, {
            completed: false,
            baselinePaths: setupBaselinePaths,
          });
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

      if ((!created.alreadyExisted || pendingSetupRetry) && hasSetupScript && trimmedScript) {
        const preExistingSet = new Set(setupBaselinePaths);
        const setupRes = await this.runWorktreeSetupScript(
          created.worktreePath,
          repoPath,
          trimmedScript,
          options.setupTimeoutMs,
        );
        await this.semaphores.runExclusive(repoId, async () => {
          await this.recordSetupArtifacts(created.worktreePath, preExistingSet);
          await this.writeWorktreeSetupStatus(created.worktreePath, { completed: true });
        });
        return {
          ...created,
          setupOutput: setupRes.setupOutput,
          setupExitCode: setupRes.setupExitCode,
        };
      }

      return created;
    } finally {
      if (this.inFlightCreations.get(worktreePath) === creationBarrier) {
        this.inFlightCreations.delete(worktreePath);
      }
      releaseCreation();
    }
  }

  /**
   * Creates a detached HEAD read-only worktree at `<worktreesRoot>/<projectId>/<directoryName>`
   * (defaults to `btw-ro-<shortThreadId>`). Supports branching from an optional `fromCommit`
   * SHA or invisible checkpoint ref. Idempotent if the worktree already exists.
   */
  async createDetachedReadOnlyWorktree(
    options: CreateDetachedReadOnlyWorktreeOptions,
  ): Promise<CoordinatorWorktreeCreationResult> {
    assertSafeSegment("projectId", options.projectId);
    assertSafeSegment("threadId", options.threadId);
    assertSafeGitRefArg("baseBranch", options.baseBranch);

    const directoryName = options.directoryName ?? buildDetachedReadOnlyDirName(options.threadId);
    assertSafeSegment("directoryName", directoryName);

    const fromCommitArg = options.fromCommit?.trim();
    if (fromCommitArg && fromCommitArg.length > 0) {
      assertSafeGitRefArg("fromCommit", fromCommitArg);
    }

    const repoPath = resolve(options.repoPath);
    const repoId = this.getLockKey(repoPath, options.repoId);
    const worktreePath = resolve(options.worktreesRoot, options.projectId, directoryName);
    const startRef = fromCommitArg && fromCommitArg.length > 0 ? fromCommitArg : options.baseBranch;

    return this.semaphores.runExclusive(repoId, async () => {
      await this.runGit(repoPath, ["config", "gc.auto", "0"]);

      const baseCommitRes = await this.runGit(
        repoPath,
        ["rev-parse", "--verify", `${startRef}^{commit}`],
        true,
      );
      if (baseCommitRes.exitCode !== 0 || baseCommitRes.stdout.trim().length === 0) {
        const label = fromCommitArg ? "fromCommit" : "baseBranch";
        throw new Error(
          `Failed to resolve ${label} ${JSON.stringify(startRef)} in ${repoPath}: ${baseCommitRes.stderr}`,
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
          const headRes = await this.runGit(
            worktreePath,
            ["rev-parse", "--verify", "HEAD^{commit}"],
            true,
          );
          const currentHead = headRes.stdout.trim();
          if (headRes.exitCode !== 0 || currentHead.length === 0) {
            throw new Error(`Failed to resolve HEAD in detached worktree ${worktreePath}`);
          }
          if (fromCommitArg && fromCommitArg.length > 0 && currentHead !== baseCommit) {
            throw new Error(
              `Detached read-only worktree at ${worktreePath} is at ${currentHead}, expected ${baseCommit}`,
            );
          }
          return {
            threadId: options.threadId,
            repoId,
            worktreePath,
            branchName: null,
            baseBranch: options.baseBranch,
            baseCommit: currentHead,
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
   * Creates a detached HEAD read-only worktree for the Project Coordinator at
   * `<worktreesRoot>/<projectId>/coordinator-ro` (docs/03 §3.1 Layer 2).
   * Idempotent if the worktree already exists.
   */
  async createCoordinatorReadOnlyWorktree(
    options: CreateCoordinatorReadOnlyWorktreeOptions,
  ): Promise<CoordinatorWorktreeCreationResult> {
    return this.createDetachedReadOnlyWorktree({
      ...options,
      directoryName: options.directoryName ?? "coordinator-ro",
    });
  }

  /**
   * Safely adopts a winning Arena branch (and any uncommitted worktree or checkpoint changes)
   * into `baseBranch` under the repository's `Semaphore(1)`.
   * Fast-forwards when possible, or performs a clean merge (aborting on conflict).
   */
  async adoptWorktreeBranch(
    options: AdoptWorktreeBranchOptions,
  ): Promise<AdoptWorktreeBranchResult> {
    assertSafeGitRefArg("baseBranch", options.baseBranch);
    assertSafeGitRefArg("winnerBranch", options.winnerBranch);

    const baseBranch = options.baseBranch.trim();
    const winnerBranch = options.winnerBranch.trim();
    if (winnerBranch === baseBranch) {
      throw new Error(
        `Winner branch (${JSON.stringify(winnerBranch)}) must differ from baseBranch (${JSON.stringify(baseBranch)})`,
      );
    }

    const checkpointRef = options.winnerCheckpointRef?.trim() || null;
    if (checkpointRef) {
      assertSafeGitRefArg("winnerCheckpointRef", checkpointRef);
    }

    const repoPath = resolve(options.repoPath);
    const repoId = this.getLockKey(repoPath, options.repoId);
    const commitMessage = (
      options.commitMessage ?? `Adopt arena winner ${winnerBranch} into ${baseBranch}`
    ).trim();

    return this.semaphores.runExclusive(repoId, async () => {
      const baseCommitRes = await this.runGit(
        repoPath,
        ["rev-parse", "--verify", `refs/heads/${baseBranch}^{commit}`],
        true,
      );
      if (baseCommitRes.exitCode !== 0 || baseCommitRes.stdout.trim().length === 0) {
        throw new Error(
          `Failed to resolve baseBranch ${JSON.stringify(baseBranch)} in ${repoPath}: ${baseCommitRes.stderr}`,
        );
      }
      const baseCommit = baseCommitRes.stdout.trim();

      // Pre-validate base worktree cleanliness BEFORE staging/committing winner worktree so failed retries leave winner branch clean
      const checkedOutBaseEarly = await this.findCheckedOutWorktreeForBranch(repoPath, baseBranch);
      if (checkedOutBaseEarly) {
        const earlyStatusRes = await this.runGit(
          checkedOutBaseEarly,
          ["status", "--porcelain"],
          true,
          false,
        );
        if (earlyStatusRes.exitCode !== 0) {
          throw new Error(
            `Failed to inspect target base worktree ${checkedOutBaseEarly}: ${earlyStatusRes.stderr || earlyStatusRes.stdout}`,
          );
        }
        if (earlyStatusRes.stdout.trim().length > 0) {
          throw new Error(
            `Cannot adopt ${winnerBranch} into ${baseBranch}: working tree at ${checkedOutBaseEarly} has uncommitted changes`,
          );
        }
      }

      const winnerBranchRes = await this.runGit(
        repoPath,
        ["rev-parse", "--verify", `refs/heads/${winnerBranch}^{commit}`],
        true,
      );
      if (winnerBranchRes.exitCode !== 0 || winnerBranchRes.stdout.trim().length === 0) {
        throw new Error(
          `Failed to resolve winnerBranch ${JSON.stringify(winnerBranch)} in ${repoPath}: ${winnerBranchRes.stderr}`,
        );
      }
      const winnerBranchCommit = winnerBranchRes.stdout.trim();
      let sourceCommit = winnerBranchCommit;
      let committedWorktreeChanges = false;
      const resolvedWinnerWorktree = options.worktreePath ? resolve(options.worktreePath) : null;

      if (resolvedWinnerWorktree && (await pathExists(resolvedWinnerWorktree))) {
        const [repoCommonDir, winnerCommonDir] = await Promise.all([
          this.resolveGitCommonDirRealpath(repoPath),
          this.resolveGitCommonDirRealpath(resolvedWinnerWorktree),
        ]);
        if (winnerCommonDir !== repoCommonDir) {
          throw new Error(
            `Winner worktree ${resolvedWinnerWorktree} does not belong to repository ${repoPath}`,
          );
        }

        const winnerHeadRefRes = await this.runGit(
          resolvedWinnerWorktree,
          ["symbolic-ref", "--quiet", "HEAD"],
          true,
        );
        const winnerHeadRef = winnerHeadRefRes.stdout.trim();
        if (winnerHeadRefRes.exitCode !== 0 || winnerHeadRef !== `refs/heads/${winnerBranch}`) {
          throw new Error(
            `Winner worktree ${resolvedWinnerWorktree} is on ${winnerHeadRef || "detached HEAD"}, expected refs/heads/${winnerBranch}`,
          );
        }

        const statusRes = await this.runGit(
          resolvedWinnerWorktree,
          ["status", "--porcelain"],
          true,
          false,
        );
        if (statusRes.exitCode !== 0) {
          throw new Error(
            `Failed to inspect winner worktree ${resolvedWinnerWorktree}: ${statusRes.stderr || statusRes.stdout}`,
          );
        }
        if (statusRes.stdout.trim().length > 0) {
          // Build uncommitted candidate commit in temporary index so real index & winnerBranch stay untouched on conflict
          const identityEnv = await this.buildCommitIdentityEnv(resolvedWinnerWorktree);
          const indexPathRes = await this.runGit(resolvedWinnerWorktree, [
            "rev-parse",
            "--git-path",
            "index",
          ]);
          const realIndexPath = isAbsolute(indexPathRes.stdout)
            ? indexPathRes.stdout
            : resolve(resolvedWinnerWorktree, indexPathRes.stdout);
          const tmpDir = await mkdtemp(join(tmpdir(), "anyprojects-adopt-idx-"));
          const tmpIndexPath = join(tmpDir, "index");
          try {
            if (await pathExists(realIndexPath)) {
              await copyFile(realIndexPath, tmpIndexPath);
            }
            const tempEnv: NodeJS.ProcessEnv = {
              ...identityEnv,
              GIT_INDEX_FILE: tmpIndexPath,
            };
            await this.runGit(resolvedWinnerWorktree, ["add", "-A"], false, true, tempEnv);
            await this.unstageSetupArtifacts(resolvedWinnerWorktree, tempEnv);
            const [stagedTreeRes, winnerTreeRes] = await Promise.all([
              this.runGit(resolvedWinnerWorktree, ["write-tree"], false, true, tempEnv),
              this.runGit(repoPath, ["rev-parse", `${winnerBranchCommit}^{tree}`]),
            ]);
            const stagedTreeSha = stagedTreeRes.stdout.trim();
            if (stagedTreeSha !== winnerTreeRes.stdout.trim()) {
              const commitTreeRes = await this.runGit(
                repoPath,
                ["commit-tree", stagedTreeSha, "-p", winnerBranchCommit, "-m", commitMessage],
                false,
                true,
                identityEnv,
              );
              sourceCommit = commitTreeRes.stdout.trim();
              committedWorktreeChanges = true;
            }
          } finally {
            await rm(tmpDir, { recursive: true, force: true });
          }
        }
      }

      if (checkpointRef && !committedWorktreeChanges) {
        const cpCommitRes = await this.runGit(
          repoPath,
          ["rev-parse", "--verify", `${checkpointRef}^{commit}`],
          true,
        );
        if (cpCommitRes.exitCode !== 0 || cpCommitRes.stdout.trim().length === 0) {
          throw new Error(
            `Failed to resolve winnerCheckpointRef ${JSON.stringify(checkpointRef)} in ${repoPath}: ${cpCommitRes.stderr}`,
          );
        }
        const cpCommit = cpCommitRes.stdout.trim();

        if (cpCommit !== winnerBranchCommit) {
          const cpAlreadyMerged = await this.runGit(
            repoPath,
            ["merge-base", "--is-ancestor", cpCommit, winnerBranchCommit],
            true,
          );
          if (cpAlreadyMerged.exitCode !== 0) {
            const [cpTreeRes, winnerTreeRes] = await Promise.all([
              this.runGit(repoPath, ["rev-parse", `${cpCommit}^{tree}`]),
              this.runGit(repoPath, ["rev-parse", `${winnerBranchCommit}^{tree}`]),
            ]);
            if (cpTreeRes.stdout.trim() !== winnerTreeRes.stdout.trim()) {
              const cpParentRes = await this.runGit(
                repoPath,
                ["rev-parse", "--verify", `${cpCommit}^1`],
                true,
              );
              const cpParent = cpParentRes.exitCode === 0 ? cpParentRes.stdout.trim() : null;
              if (cpParent !== null && cpParent !== winnerBranchCommit) {
                throw new Error(
                  `Winner branch ${JSON.stringify(winnerBranch)} (${winnerBranchCommit}) has newer commits past checkpoint ${checkpointRef} (parent=${cpParent}); refusing to overwrite newer commits`,
                );
              }
              const identityEnv = await this.buildCommitIdentityEnv(repoPath);
              const commitTreeRes = await this.runGit(
                repoPath,
                [
                  "commit-tree",
                  cpTreeRes.stdout.trim(),
                  "-p",
                  winnerBranchCommit,
                  "-m",
                  commitMessage,
                ],
                false,
                true,
                identityEnv,
              );
              sourceCommit = commitTreeRes.stdout.trim();
              committedWorktreeChanges = true;
            }
          }
        }
      }

      if (sourceCommit === baseCommit) {
        return {
          adoptedCommit: baseCommit,
          mergedIntoBranch: baseBranch,
          fastForward: true,
          committedWorktreeChanges,
        };
      }

      const alreadyInBase = await this.runGit(
        repoPath,
        ["merge-base", "--is-ancestor", sourceCommit, baseCommit],
        true,
      );
      if (alreadyInBase.exitCode === 0) {
        return {
          adoptedCommit: baseCommit,
          mergedIntoBranch: baseBranch,
          fastForward: true,
          committedWorktreeChanges: false,
        };
      }

      const ffCheck = await this.runGit(
        repoPath,
        ["merge-base", "--is-ancestor", baseCommit, sourceCommit],
        true,
      );
      const isFastForward = ffCheck.exitCode === 0;

      let targetCommit = sourceCommit;
      if (!isFastForward) {
        const mergeTreeRes = await this.runGit(
          repoPath,
          ["merge-tree", "--write-tree", baseCommit, sourceCommit],
          true,
        );
        if (mergeTreeRes.exitCode !== 0) {
          throw new Error(
            `Failed to merge ${winnerBranch} into ${baseBranch} (conflict): ${(mergeTreeRes.stdout || mergeTreeRes.stderr).trim()}`,
          );
        }

        const mergedTreeSha = mergeTreeRes.stdout.split(/\r?\n/)[0]?.trim();
        if (!mergedTreeSha) {
          throw new Error(
            `git merge-tree returned empty tree SHA for ${winnerBranch} -> ${baseBranch}`,
          );
        }

        const baseTreeRes = await this.runGit(repoPath, ["rev-parse", `${baseCommit}^{tree}`]);
        if (mergedTreeSha === baseTreeRes.stdout.trim()) {
          return {
            adoptedCommit: baseCommit,
            mergedIntoBranch: baseBranch,
            fastForward: true,
            committedWorktreeChanges: false,
          };
        }

        const identityEnv = await this.buildCommitIdentityEnv(repoPath);
        const mergeCommitRes = await this.runGit(
          repoPath,
          ["commit-tree", mergedTreeSha, "-p", baseCommit, "-p", sourceCommit, "-m", commitMessage],
          false,
          true,
          identityEnv,
        );
        targetCommit = mergeCommitRes.stdout.trim();
      }

      const checkedOutBaseWorktree = await this.findCheckedOutWorktreeForBranch(
        repoPath,
        baseBranch,
      );

      if (checkedOutBaseWorktree) {
        const baseStatusRes = await this.runGit(
          checkedOutBaseWorktree,
          ["status", "--porcelain"],
          true,
          false,
        );
        if (baseStatusRes.exitCode !== 0) {
          throw new Error(
            `Failed to inspect target base worktree ${checkedOutBaseWorktree}: ${baseStatusRes.stderr || baseStatusRes.stdout}`,
          );
        }
        if (baseStatusRes.stdout.trim().length > 0) {
          throw new Error(
            `Cannot adopt ${winnerBranch} into ${baseBranch}: working tree at ${checkedOutBaseWorktree} has uncommitted changes`,
          );
        }

        // Single-process atomic push with updateInstead updates ONLY refs/heads/<baseBranch>
        // (and its working tree if still checked out) without racing against concurrent checkout switches
        await this.runGit(repoPath, [
          "push",
          "--quiet",
          "--receive-pack=git -c receive.denyCurrentBranch=updateInstead receive-pack",
          `--force-with-lease=refs/heads/${baseBranch}:${baseCommit}`,
          checkedOutBaseWorktree,
          `${targetCommit}:refs/heads/${baseBranch}`,
        ]);
      } else {
        await this.runGit(repoPath, [
          "update-ref",
          `refs/heads/${baseBranch}`,
          targetCommit,
          baseCommit,
        ]);
      }

      return {
        adoptedCommit: targetCommit,
        mergedIntoBranch: baseBranch,
        fastForward: isFastForward,
        committedWorktreeChanges,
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
          if (deleteRes.exitCode !== 0) {
            throw new Error(
              `Failed to delete worktree branch ${JSON.stringify(options.branchName)}: ${deleteRes.stderr || deleteRes.stdout}`,
            );
          }
          deletedBranch = true;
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
