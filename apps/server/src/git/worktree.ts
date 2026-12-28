import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { realpathSync, statSync } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type {
  DiffFileEntry,
  DiffFileStatus,
  ProjectRepository,
  RepositoryVerificationSpec,
  ThreadConflictInfo,
  ThreadDiffPayload,
  VerificationRun,
} from "@anyprojects/contracts";
import { isUnsafeWindowsPath, projectRootConflict } from "@anyprojects/contracts";
import { childEnv, systemTool } from "../runtime/windows-tools.js";
import { isSecretRepositoryPath } from "../security/secret-paths.js";
import {
  BASE_COMMIT_MARKER,
  type CleanupThreadVerificationRefsOptions,
  type CleanupThreadVerificationRefsResult,
  cleanupThreadVerificationRefs,
  computeFileFingerprint,
  computeLiveWorktreeTreeHash,
  createIsolatedGitEnv,
  GitCheckpointService,
  type GitExecResult,
  inspectWorktreeArtifactEntries,
  MergeConflictUnresolvedError,
  type PrepareWorktreeBaseMergeOptions,
  type PrepareWorktreeBaseMergeResult,
  parseGitUserIdentityConfig,
  prepareWorktreeBaseMerge,
  RepoSemaphorePool,
  readWorktreeSetupArtifactRecordsFromGitDir,
  resolveGitPathsFast,
  resolvePhysicalRepoLockKey,
  runWithConcurrency,
  SETUP_ARTIFACTS_MARKER,
  SETUP_STATUS_MARKER,
  type SetupArtifactRecord,
  type StageCleanWorktreeTreeOptions,
  type StageCleanWorktreeTreeResult,
  stageCleanWorktreeTree,
  stageCleanWorktreeTreeUnlocked,
  VerificationAdoptGateError,
  type VerificationAdoptGateErrorCode,
} from "./checkpoint.js";
import { execGit, gitArgs, gitExecutable } from "./git-command.js";

export {
  type CleanupThreadVerificationRefsOptions,
  type CleanupThreadVerificationRefsResult,
  cleanupThreadVerificationRefs,
  computeLiveWorktreeTreeHash,
  MergeConflictUnresolvedError,
  type PrepareWorktreeBaseMergeOptions,
  type PrepareWorktreeBaseMergeResult,
  prepareWorktreeBaseMerge,
  type StageCleanWorktreeTreeOptions,
  type StageCleanWorktreeTreeResult,
  stageCleanWorktreeTree,
  VerificationAdoptGateError,
  type VerificationAdoptGateErrorCode,
};

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEFAULT_MAX_PATCH_BYTES = 512 * 1024;
const TRUNCATION_MARKER = "\n... (diff truncated)";
const DEFAULT_SETUP_SCRIPT_TIMEOUT_MS = 30_000;
const MIN_SETUP_SCRIPT_TIMEOUT_MS = 100;
const MAX_SETUP_SCRIPT_TIMEOUT_MS = 300_000;
const SETUP_SCRIPT_MAX_BUFFER = 4 * 1024 * 1024;
const DEFAULT_LOCAL_GIT_TIMEOUT_MS = 30_000;
const MAX_CHANGED_FILES_CACHE_ENTRIES = 2_000;
const HEX_COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export interface GitExecOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type GitCommandObserver = (args: readonly string[], cwd: string) => void;

export class WorktreeBranchDeleteError extends Error {
  readonly branchName: string;
  readonly worktreeRemoved: boolean;

  constructor(branchName: string, worktreeRemoved: boolean, message: string) {
    super(message);
    this.name = "WorktreeBranchDeleteError";
    this.branchName = branchName;
    this.worktreeRemoved = worktreeRemoved;
  }
}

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
  readonly baseRemoteRef?: string | null;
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
  readonly baseRemoteRef?: string | null;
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
  readonly refresh?: boolean;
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
  readonly baseRemoteRef?: string | null;
  readonly winnerBranch: string;
  readonly winnerCheckpointRef?: string | null;
  readonly worktreePath?: string | null;
  readonly commitMessage?: string;
  readonly adoptionId?: string;
  readonly verificationSpec?: RepositoryVerificationSpec | null;
  readonly verificationRun?: VerificationRun | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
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

export interface GitDiffOptions {
  readonly repoPath: string;
  readonly baseRef: string;
  readonly targetRef?: string;
  readonly path?: string;
  readonly statOnly?: boolean;
  readonly maxBytes?: number;
}

export interface GitDiffResult {
  readonly baseSha: string;
  readonly targetSha: string;
  readonly diff: string;
  readonly truncated: boolean;
  readonly byteLength: number;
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
  readonly cleanup?: {
    readonly checkpointSafe: boolean;
    readonly root: string;
    readonly projectId: string;
    readonly isIdle: () => boolean;
  };
  readonly pruneMergedBranchName?: string | null;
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
  readonly worktreePath?: string;
  readonly repoId?: string;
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

export function assertSafeSegment(label: string, value: string): void {
  if (
    !SAFE_SEGMENT_RE.test(value) ||
    value.includes("..") ||
    value.endsWith(".lock") ||
    value.endsWith(".")
  ) {
    throw new Error(`Invalid safe segment for ${label}: ${JSON.stringify(value)}`);
  }
}

export function assertSafeGitRefArg(label: string, value: string): void {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw new Error(`Invalid git ref for ${label}: ${JSON.stringify(value)}`);
  }
}

export function localFolderIdentity(info: { dev: bigint; ino: bigint }) {
  return createHash("sha256").update(`folder:${info.dev}:${info.ino}`).digest("hex");
}

/** 接続後のルート差し替えで、別のディレクトリに読み書きの許可を引き継がない。 */
export function isCurrentLocalFolder(
  folder: Pick<ProjectRepository, "rootPath" | "checkoutIdentity">,
) {
  try {
    if (realpathSync(folder.rootPath) !== folder.rootPath) return false;
    const info = statSync(folder.rootPath, { bigint: true });
    return (
      info.isDirectory() &&
      (!folder.checkoutIdentity || folder.checkoutIdentity === localFolderIdentity(info))
    );
  } catch {
    return false;
  }
}

export async function resolveLocalFolderRoot(
  rawPath: string,
  connectedRoots: readonly string[] = [],
  disallowedRoots: readonly string[] = [],
) {
  if (!isAbsolute(rawPath) || (process.platform === "win32" && isUnsafeWindowsPath(rawPath)))
    throw new Error("Enter the absolute path to a local folder");
  const rootPath = await realpath(rawPath);
  const info = await stat(rootPath, { bigint: true });
  if (!info.isDirectory() || dirname(rootPath) === rootPath)
    throw new Error("Choose a folder other than the filesystem root");
  for (const path of disallowedRoots) {
    const reserved = await realpath(path);
    if (
      rootPath === reserved ||
      rootPath.startsWith(`${reserved}${sep}`) ||
      reserved.startsWith(`${rootPath}${sep}`)
    )
      throw new Error("Local folders cannot overlap AnyProjects internal storage");
  }
  for (const path of connectedRoots) {
    const existing = await realpath(path).catch(() => path);
    const conflict = projectRootConflict({ kind: "folder", rootPath }, { rootPath: existing });
    if (conflict) throw new Error(conflict);
  }
  return {
    kind: "folder",
    rootPath,
    checkoutIdentity: localFolderIdentity(info),
    defaultBaseBranch: "",
  } as const;
}

export async function resolveProjectFolderOrRepository(
  rawPath: string,
  baseBranch: string,
  connectedRoots: readonly string[],
  options: { disallowedRoots?: readonly string[] } = {},
) {
  if (!isAbsolute(rawPath) || (process.platform === "win32" && isUnsafeWindowsPath(rawPath)))
    throw new Error("Enter the absolute path to a local Git repository or folder");

  const root = await realpath(rawPath).catch(() => {
    throw new Error(
      "The local Git repository or folder is unavailable. Check the path and permissions.",
    );
  });
  // Git 管理下ならブランチ検証の失敗をローカルフォルダに読み替えない。
  const git = await lstat(join(root, ".git")).then(
    () => true,
    async () =>
      execGit(["rev-parse", "--show-toplevel"], {
        cwd: root,
        env: { ...createIsolatedGitEnv(), LC_ALL: "C" },
        timeout: 5000,
      }).then(
        () => true,
        (error) => {
          if (error.code === 128 && /not a git repository/i.test(error.stderr)) return false;
          throw error;
        },
      ),
  );
  if (git)
    return {
      kind: "git",
      ...(await resolveRepositoryRoot(root, baseBranch, connectedRoots)),
      defaultBaseBranch: baseBranch,
    } as const;
  return resolveLocalFolderRoot(root, connectedRoots, options.disallowedRoots);
}

export async function resolveRepositoryRoot(
  path: string,
  baseBranch: string,
  connectedRoots: readonly string[] = [],
): Promise<{ rootPath: string; checkoutIdentity: string }> {
  if (!isAbsolute(path) || (process.platform === "win32" && isUnsafeWindowsPath(path)))
    throw new Error("Enter the absolute path to a local Git repository");
  assertSafeGitRefArg("baseBranch", baseBranch);
  let root: string;
  try {
    root = await realpath(path);
  } catch {
    throw new Error("The local Git repository is unavailable. Check the path and permissions.");
  }

  const trimmedBranch = baseBranch.trim();
  const isPlainBranchArg = !/[~^:?*[\]\\]|\.\.|@\{/.test(trimmedBranch);
  const directCommitSpec =
    trimmedBranch === "HEAD"
      ? "HEAD^{commit}"
      : isPlainBranchArg && !trimmedBranch.startsWith("refs/remotes/")
        ? `refs/heads/${normalizeBranchName(baseBranch)}^{commit}`
        : null;

  const gitEnv = createIsolatedGitEnv();
  const connectedChecksPromise =
    connectedRoots.length > 0
      ? Promise.all(
          connectedRoots.map((previous) =>
            previous === root
              ? Promise.resolve(true)
              : realpath(previous).then(
                  (resolved) => resolved === root,
                  () => false,
                ),
          ),
        )
      : null;
  const rootStatPromise = stat(root, { bigint: true });
  // Prevent an unhandled rejection if stat(root) fails while git rev-parse is still running.
  void rootStatPromise.catch(() => undefined);

  let topLevel: string | undefined;
  let gitDir: string | undefined;
  let branchVerified = false;

  // Fast path: resolve top-level, git-dir, and local/HEAD commit in one git invocation.
  if (directCommitSpec !== null && !root.includes("\n") && !root.includes("\r")) {
    try {
      const { stdout } = await execGit(
        ["rev-parse", "--show-toplevel", "--absolute-git-dir", directCommitSpec, "--"],
        { cwd: root, env: gitEnv, timeout: 5000 },
      );
      if (!stdout.includes("\r")) {
        const lines = stdout.replace(/\n$/, "").split("\n");
        if (
          lines.length === 4 &&
          lines[3] === "--" &&
          lines[0] !== undefined &&
          lines[1] !== undefined &&
          lines[2] !== undefined &&
          HEX_COMMIT_SHA_RE.test(lines[2])
        ) {
          const [resolvedTop, resolvedGitDir] = await Promise.all([
            lines[0] === root ? Promise.resolve(root) : realpath(lines[0]),
            realpath(lines[1]),
          ]);
          topLevel = resolvedTop;
          gitDir = resolvedGitDir;
          branchVerified = true;
        }
      }
    } catch {
      // Fall through to detailed checks so remote refs and canonical error precedence match identically.
    }
  }

  if (topLevel === undefined || gitDir === undefined) {
    try {
      const gitPath = async (flag: string) => {
        const { stdout } = await execGit(["rev-parse", flag], {
          cwd: root,
          env: gitEnv,
          timeout: 5000,
        });
        // Git が付ける LF だけを取り除く。末尾の空白や改行もパスの一部。
        const raw = stdout.replace(/\n$/, "");
        return raw === root ? root : realpath(raw);
      };
      [topLevel, gitDir] = await Promise.all([
        gitPath("--show-toplevel"),
        gitPath("--absolute-git-dir"),
      ]);
    } catch {
      void connectedChecksPromise?.catch(() => undefined);
      void rootStatPromise.catch(() => undefined);
      throw new Error("The local Git repository is unavailable. Check the path and permissions.");
    }
  }

  if (topLevel !== root) {
    void connectedChecksPromise?.catch(() => undefined);
    void rootStatPromise.catch(() => undefined);
    throw new Error("Choose the root folder of the Git repository");
  }

  if (!branchVerified) {
    try {
      await new GitWorktreeService().resolveBranchStartTarget(root, baseBranch);
    } catch {
      void connectedChecksPromise?.catch(() => undefined);
      void rootStatPromise.catch(() => undefined);
      throw new Error(
        `Base branch "${baseBranch}" has no commit here. Choose an existing branch or HEAD.`,
      );
    }
  }

  // 旧版の別名は二重接続の検出にだけ使い、保存先や再接続先には採用しない。
  if (connectedChecksPromise !== null) {
    const matches = await connectedChecksPromise;
    if (matches.some(Boolean)) {
      void rootStatPromise.catch(() => undefined);
      throw new Error("This repository is already connected");
    }
  }

  const [rootInfo, gitDirInfo] = await Promise.all([
    rootStatPromise,
    stat(gitDir, { bigint: true }),
  ]);
  const identity = createHash("sha256");
  identity.update(`${root}\0${rootInfo.dev}:${rootInfo.ino}:${rootInfo.birthtimeNs}\0`);
  identity.update(`${gitDir}\0${gitDirInfo.dev}:${gitDirInfo.ino}:${gitDirInfo.birthtimeNs}\0`);
  return { rootPath: root, checkoutIdentity: identity.digest("hex") };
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

export interface ParsedRawDiffEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly oldBlobOid: string | null;
  readonly newBlobOid: string | null;
}

function normalizeBlobOid(mode: string, oid: string): string | null {
  if (!mode || mode === "000000" || mode === "160000" || mode === "120000") {
    return null;
  }
  const trimmed = oid.trim().toLowerCase();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(trimmed) || /^0+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function parseRawDiffZ(raw: string): ParsedRawDiffEntry[] {
  if (raw.length === 0) {
    return [];
  }
  const tokens = raw.split("\0");
  const entries: ParsedRawDiffEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const header = tokens[i];
    if (!header) {
      i += 1;
      continue;
    }
    const cleanHeader = header.startsWith(":") ? header.slice(1) : header;
    const parts = cleanHeader.trim().split(/\s+/);
    if (parts.length < 5) {
      i += 1;
      continue;
    }
    const oldMode = parts[0] ?? "";
    const newMode = parts[1] ?? "";
    const oldOidRaw = parts[2] ?? "";
    const newOidRaw = parts[3] ?? "";
    const status = parts[4] ?? "";
    const kind = status[0];
    const oldBlobOid = normalizeBlobOid(oldMode, oldOidRaw);
    const newBlobOid = normalizeBlobOid(newMode, newOidRaw);

    if (kind === "R" || kind === "C") {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({ path: newPath, oldPath, oldBlobOid, newBlobOid });
      }
      continue;
    }

    const filePath = tokens[i + 1];
    i += 2;
    if (filePath !== undefined) {
      entries.push({ path: filePath, oldBlobOid, newBlobOid });
    }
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
  const marker = "\ndiff --git ";
  let start: number;
  if (rawPatch.startsWith("diff --git ")) {
    start = 0;
  } else {
    const firstIdx = rawPatch.indexOf(marker);
    if (firstIdx === -1) {
      return [];
    }
    start = firstIdx + 1;
  }
  const sections: string[] = [];
  let nextIdx = rawPatch.indexOf(marker, start + 11);
  while (nextIdx !== -1) {
    sections.push(rawPatch.slice(start, nextIdx));
    start = nextIdx + 1;
    nextIdx = rawPatch.indexOf(marker, start + 11);
  }
  sections.push(rawPatch.slice(start));
  return sections;
}

function extractPatchTargetPaths(section: string): { path?: string; oldPath?: string } {
  let oldPath: string | undefined;
  let newPath: string | undefined;

  let pos = 0;
  while (pos <= section.length) {
    const nl = section.indexOf("\n", pos);
    const line = nl === -1 ? section.slice(pos) : section.slice(pos, nl);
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
    if (nl === -1) {
      break;
    }
    pos = nl + 1;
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

const systemGitEtcDirsCache = new Map<string, Promise<readonly string[] | null>>();

async function resolveSystemGitEtcDirs(): Promise<readonly string[] | null> {
  const pathKey = process.env["PATH"] ?? "";
  let pending = systemGitEtcDirsCache.get(pathKey);
  if (pending === undefined) {
    pending = (async () => {
      try {
        const { stdout } = await execGit(["--exec-path"], {
          env: createIsolatedGitEnv(),
          timeout: 5_000,
        });
        const execPath = stdout.trim();
        if (!execPath) {
          return null;
        }
        const roots = new Set<string>([execPath]);
        const realExecPath = await realpath(execPath).catch(() => null);
        if (realExecPath) {
          roots.add(realExecPath);
        }
        const etcDirs = new Set<string>(["/etc"]);
        for (const root of roots) {
          let cur = dirname(dirname(root));
          for (let depth = 0; depth < 6; depth += 1) {
            etcDirs.add(join(cur, "etc"));
            const parent = dirname(cur);
            if (parent === cur) {
              break;
            }
            cur = parent;
          }
        }
        return Array.from(etcDirs).sort();
      } catch {
        return null;
      }
    })();
    if (systemGitEtcDirsCache.size >= 16) {
      systemGitEtcDirsCache.clear();
    }
    systemGitEtcDirsCache.set(pathKey, pending);
  }
  const resolved = await pending;
  if (resolved === null) {
    systemGitEtcDirsCache.delete(pathKey);
  }
  return resolved;
}

export class GitWorktreeService {
  readonly semaphores: RepoSemaphorePool;
  private readonly onGitCommand?: GitCommandObserver;
  private readonly changedFilesCache = new Map<string, readonly string[]>();
  private readonly mergeTreeResultCache = new Map<string, readonly string[] | null>();
  private readonly gcAutoDisabledRepos = new Map<string, string>();
  private readonly inFlightCreations = new Map<string, Promise<void>>();

  constructor(options: GitWorktreeServiceOptions = {}) {
    this.semaphores = options.semaphores ?? new RepoSemaphorePool();
    if (options.onGitCommand) {
      this.onGitCommand = options.onGitCommand;
    }
  }

  private async getRepoConfigStatStamp(repoPath: string): Promise<string | null> {
    const fast = await resolveGitPathsFast(repoPath);
    if (fast === null) {
      return null;
    }
    try {
      const s = await stat(join(fast.commonDir, "config"));
      return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
    } catch {
      return null;
    }
  }

  private async ensureGcAutoDisabled(repoPath: string, lockKey: string): Promise<void> {
    const beforeStamp = await this.getRepoConfigStatStamp(repoPath);
    if (beforeStamp !== null && this.gcAutoDisabledRepos.get(lockKey) === beforeStamp) {
      return;
    }
    await this.runGit(repoPath, ["config", "gc.auto", "0"]);
    const afterStamp = await this.getRepoConfigStatStamp(repoPath);
    if (afterStamp !== null) {
      if (
        !this.gcAutoDisabledRepos.has(lockKey) &&
        this.gcAutoDisabledRepos.size >= MAX_CHANGED_FILES_CACHE_ENTRIES
      ) {
        const oldestKey = this.gcAutoDisabledRepos.keys().next().value;
        if (oldestKey !== undefined) {
          this.gcAutoDisabledRepos.delete(oldestKey);
        }
      }
      this.gcAutoDisabledRepos.set(lockKey, afterStamp);
    } else {
      this.gcAutoDisabledRepos.delete(lockKey);
    }
  }

  private getLockKey(repoPath: string, repoId?: string): string {
    return repoId ?? resolve(repoPath);
  }

  private resolveLockKey(repoPath: string, repoId?: string): Promise<string> {
    return resolvePhysicalRepoLockKey(repoPath, this.getLockKey(repoPath, repoId));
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

  private async buildCommitIdentityEnv(
    cwd: string,
    execOpts?: GitExecOptions,
  ): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = createIsolatedGitEnv();
    const needsName = !env.GIT_AUTHOR_NAME || !env.GIT_COMMITTER_NAME;
    const needsEmail = !env.GIT_AUTHOR_EMAIL || !env.GIT_COMMITTER_EMAIL;
    if (!needsName && !needsEmail) {
      return env;
    }
    const cfgRes = await this.runGit(
      cwd,
      ["config", "--null", "--get-regexp", "^user\\.(name|email)$"],
      true,
      false,
      env,
      execOpts,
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
      env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL ?? "arena@anyprojects.local";
      env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "arena@anyprojects.local";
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
    const shell = process.platform === "win32" ? systemTool("cmd") : "/bin/sh";
    const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", script] : ["-c", script];
    const env: NodeJS.ProcessEnv = {
      ...createIsolatedGitEnv(),
      ANYPROJECTS_WORKTREE_PATH: worktreePath,
      ANYPROJECTS_REPO_ROOT: repoPath,
    };

    return new Promise((resolvePromise) => {
      const useDetachedGroup = process.platform !== "win32";
      const child = spawn(shell, shellArgs, {
        windowsHide: true,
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
      let win32KillPromise: Promise<void> | null = null;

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

      const runWin32Taskkill = (): Promise<void> => {
        if (win32KillPromise) {
          return win32KillPromise;
        }
        if (child.pid === undefined) {
          return Promise.resolve();
        }
        const pid = child.pid;
        win32KillPromise = new Promise<void>((resolveKill) => {
          try {
            const killer = spawn(systemTool("taskkill"), ["/pid", String(pid), "/T", "/F"], {
              env: childEnv(process.env),
              stdio: "ignore",
              windowsHide: true,
            });
            killer.on("close", () => resolveKill());
            killer.on("error", () => {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
              resolveKill();
            });
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            resolveKill();
          }
        });
        return win32KillPromise;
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
        if (process.platform === "win32") {
          void runWin32Taskkill();
          return;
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
        if (process.platform === "win32") {
          void runWin32Taskkill();
          timeoutHardCapTimer = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(buildTimeoutOutput());
          }, 2_500);
          timeoutHardCapTimer.unref();
          return;
        }
        killProcessGroup("SIGTERM");
        const sigkillGraceMs = Math.min(500, Math.max(150, clampedTimeout));
        sigkillTimer = setTimeout(() => {
          killProcessGroup("SIGKILL");
        }, sigkillGraceMs);
        sigkillTimer.unref();

        // Hard cap independent of stdio close (protects pipe-holding descendants)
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
        if (child.pid === undefined) {
          child.off("close", onClose);
          child.stdout?.removeAllListeners("data").destroy();
          child.stderr?.removeAllListeners("data").destroy();
          finish({ setupOutput: err.message, setupExitCode: 1 });
          return;
        }
        spawnErrorMessage = err.message;
      });

      const onClose = (code: number | null) => {
        clearTimeout(timeoutTimer);
        const stdout = Buffer.concat(stdoutChunks).toString("utf8").trimEnd();
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trimEnd();
        const parts = [stdout, stderr].filter(Boolean);
        if (timedOut) {
          parts.push(`worktree setup script timed out after ${clampedTimeout}ms`);
          const timeoutResult = { setupOutput: parts.join("\n"), setupExitCode: 124 };
          if (process.platform === "win32") {
            const pendingKill = win32KillPromise ?? runWin32Taskkill();
            void pendingKill.then(() => {
              finish(timeoutResult);
            });
            return;
          }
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
      };
      child.once("close", onClose);
    });
  }

  private async resolveWorktreeGitDir(worktreePath: string): Promise<string> {
    const fast = await resolveGitPathsFast(worktreePath);
    if (fast) {
      return fast.gitDir;
    }
    const res = await this.runGit(worktreePath, ["rev-parse", "--git-dir"]);
    const raw = res.stdout.trim();
    return isAbsolute(raw) ? raw : resolve(worktreePath, raw);
  }

  private async resolveGitCommonDirRealpath(cwd: string): Promise<string> {
    const fast = await resolveGitPathsFast(cwd);
    if (fast) {
      return fast.commonDirRealpath;
    }
    const res = await this.runGit(cwd, ["rev-parse", "--git-common-dir"]);
    const raw = res.stdout.trim();
    const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
    return realpath(abs);
  }

  private async atomicWriteFile(targetPath: string, content: string): Promise<void> {
    const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await writeFile(tmpPath, content, "utf8");
      await rename(tmpPath, targetPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  private async writeWorktreeBaseCommitMarker(
    worktreePath: string,
    baseCommit: string,
  ): Promise<void> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    await this.atomicWriteFile(join(gitDir, BASE_COMMIT_MARKER), `${baseCommit}\n`);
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
    const [othersRes, ignoredRes, headRes] = await Promise.all([
      this.runGit(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"], true, false),
      this.runGit(
        worktreePath,
        ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
        true,
        false,
      ),
      this.runGit(worktreePath, ["rev-parse", "--verify", "HEAD"], true),
    ]);
    if (othersRes.exitCode !== 0) {
      throw new Error(
        `Failed to enumerate untracked files in ${worktreePath}: ${othersRes.stderr || othersRes.stdout}`,
      );
    }
    if (othersRes.stdout.length > 0) {
      for (const entry of othersRes.stdout.split("\0")) {
        if (entry.length > 0) {
          paths.add(entry);
        }
      }
    }

    if (ignoredRes.exitCode !== 0) {
      throw new Error(
        `Failed to enumerate ignored files in ${worktreePath}: ${ignoredRes.stderr || ignoredRes.stdout}`,
      );
    }
    if (ignoredRes.stdout.length > 0) {
      for (const entry of ignoredRes.stdout.split("\0")) {
        const normalized = entry.replace(/\/+$/, "");
        if (normalized.length > 0) {
          paths.add(normalized);
        }
      }
    }

    const hasHead = headRes.exitCode === 0;
    const [stagedRes, trackedRes] = await Promise.all([
      hasHead
        ? this.runGit(
            worktreePath,
            ["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=A", "-z"],
            true,
            false,
          )
        : this.runGit(worktreePath, ["ls-files", "--cached", "-z"], true, false),
      hasHead
        ? this.runGit(
            worktreePath,
            ["diff", "--no-renames", "--name-only", "-z", "HEAD"],
            true,
            false,
          )
        : this.runGit(worktreePath, ["ls-files", "--modified", "-z"], true, false),
    ]);
    if (stagedRes.exitCode !== 0) {
      throw new Error(
        `Failed to enumerate staged files in ${worktreePath}: ${stagedRes.stderr || stagedRes.stdout}`,
      );
    }
    if (stagedRes.stdout.length > 0) {
      for (const entry of stagedRes.stdout.split("\0")) {
        if (entry.length > 0) {
          paths.add(entry);
        }
      }
    }

    if (trackedRes.exitCode !== 0) {
      throw new Error(
        `Failed to enumerate modified tracked files in ${worktreePath}: ${trackedRes.stderr || trackedRes.stdout}`,
      );
    }
    if (trackedRes.stdout.length > 0) {
      for (const entry of trackedRes.stdout.split("\0")) {
        if (entry.length > 0) {
          paths.add(entry);
        }
      }
    }
    return paths;
  }

  private async collectBaselineFingerprints(
    worktreePath: string,
  ): Promise<Record<string, string | null>> {
    const paths = [...(await this.collectCandidateArtifactPaths(worktreePath))];
    const entries = await inspectWorktreeArtifactEntries(worktreePath, paths);
    const out = Object.create(null) as Record<string, string | null>;
    for (const p of paths) {
      const entry = entries.get(p);
      out[p] = entry?.gitOid ? `${entry.gitOid}:${entry.mode ?? ""}` : null;
    }
    return out;
  }

  private async recordSetupArtifacts(
    worktreePath: string,
    preExistingFingerprints?: ReadonlyMap<string, string | null | undefined>,
  ): Promise<void> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    const existing = await readWorktreeSetupArtifactRecordsFromGitDir(gitDir);
    const existingMap = new Map<string, SetupArtifactRecord>();
    const merged = new Map<string, SetupArtifactRecord>();
    for (const record of existing) {
      existingMap.set(record.path, record);
      merged.set(record.path, record);
    }
    const currentPaths = [...(await this.collectCandidateArtifactPaths(worktreePath))];
    const currentEntries = await inspectWorktreeArtifactEntries(worktreePath, currentPaths);
    const pathsToRecord: string[] = [];
    for (const p of currentPaths) {
      const hadPreExisting = preExistingFingerprints?.has(p) === true;
      if (!hadPreExisting) {
        pathsToRecord.push(p);
        continue;
      }
      const prevRecord = existingMap.get(p);
      if (prevRecord) {
        const preAttemptFp = preExistingFingerprints?.get(p);
        const ownedUnmodifiedBySetup =
          prevRecord.gitOid !== undefined
            ? prevRecord.mode !== undefined
              ? preAttemptFp ===
                (prevRecord.gitOid ? `${prevRecord.gitOid}:${prevRecord.mode ?? ""}` : null)
              : (typeof preAttemptFp === "string"
                  ? (preAttemptFp.split(":")[0] ?? null)
                  : preAttemptFp) === prevRecord.gitOid
            : prevRecord.sha256 === undefined;
        if (ownedUnmodifiedBySetup) {
          pathsToRecord.push(p);
        }
      }
    }
    const fingerprints = new Array<string | null>(pathsToRecord.length);
    await runWithConcurrency(pathsToRecord, 8, async (p, index) => {
      fingerprints[index] = await computeFileFingerprint(join(worktreePath, p));
    });
    for (let index = 0; index < pathsToRecord.length; index += 1) {
      const p = pathsToRecord[index] as string;
      const sha256 = fingerprints[index] ?? null;
      const inspected = currentEntries.get(p);
      const gitOid = inspected?.gitOid ?? null;
      const mode = inspected?.mode ?? null;
      merged.set(p, { path: p, gitOid, mode, sha256 });
    }
    if (merged.size === 0) {
      return;
    }
    await this.atomicWriteFile(
      join(gitDir, SETUP_ARTIFACTS_MARKER),
      JSON.stringify([...merged.values()]),
    );
  }

  private async readWorktreeSetupStatus(worktreePath: string): Promise<{
    readonly completed: boolean;
    readonly artifactsRecorded: boolean;
    readonly baselinePaths: readonly string[];
    readonly baselineFingerprints?: Readonly<Record<string, string | null>>;
  } | null> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    try {
      const raw = await readFile(join(gitDir, SETUP_STATUS_MARKER), "utf8");
      const parsed = JSON.parse(raw) as {
        completed?: unknown;
        artifactsRecorded?: unknown;
        baselinePaths?: unknown;
        baselineFingerprints?: unknown;
      };
      if (parsed && typeof parsed.completed === "boolean") {
        const baselinePaths = Array.isArray(parsed.baselinePaths)
          ? parsed.baselinePaths.filter((p): p is string => typeof p === "string" && p.length > 0)
          : [];
        let baselineFingerprints: Record<string, string | null> | undefined;
        if (
          parsed.baselineFingerprints !== null &&
          typeof parsed.baselineFingerprints === "object" &&
          !Array.isArray(parsed.baselineFingerprints)
        ) {
          baselineFingerprints = Object.create(null) as Record<string, string | null>;
          for (const [k, v] of Object.entries(parsed.baselineFingerprints)) {
            if (k.length > 0 && (v === null || typeof v === "string")) {
              baselineFingerprints[k] = v;
            }
          }
        }
        return {
          completed: parsed.completed,
          artifactsRecorded: parsed.artifactsRecorded === true,
          baselinePaths,
          ...(baselineFingerprints ? { baselineFingerprints } : {}),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private async writeWorktreeSetupStatus(
    worktreePath: string,
    status: {
      readonly completed: boolean;
      readonly artifactsRecorded?: boolean;
      readonly baselinePaths?: readonly string[];
      readonly baselineFingerprints?: Readonly<Record<string, string | null>>;
    },
  ): Promise<void> {
    const gitDir = await this.resolveWorktreeGitDir(worktreePath);
    await this.atomicWriteFile(join(gitDir, SETUP_STATUS_MARKER), JSON.stringify(status));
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

  private async findAllCheckedOutWorktreesForBranch(
    repoPath: string,
    branchName: string,
    execOpts?: GitExecOptions,
  ): Promise<string[]> {
    const listRes = await this.runGit(
      repoPath,
      ["worktree", "list", "--porcelain", "-z"],
      true,
      false,
      undefined,
      execOpts,
    );
    if (listRes.exitCode !== 0 || listRes.stdout.length === 0) {
      return [];
    }
    const targetRef = `refs/heads/${branchName}`;
    const matches: string[] = [];
    let currentPath: string | null = null;
    for (const token of listRes.stdout.split("\0")) {
      if (token.startsWith("worktree ")) {
        currentPath = token.slice("worktree ".length);
      } else if (token.startsWith("branch ")) {
        const ref = token.slice("branch ".length);
        if (ref === targetRef && currentPath) {
          matches.push(currentPath);
        }
      } else if (token.length === 0) {
        currentPath = null;
      }
    }
    return matches;
  }

  private async findCheckedOutWorktreeForBranch(
    repoPath: string,
    branchName: string,
    execOpts?: GitExecOptions,
  ): Promise<string | null> {
    const matches = await this.findAllCheckedOutWorktreesForBranch(repoPath, branchName, execOpts);
    return matches[0] ?? null;
  }

  private async runGitCappedStdout(
    cwd: string,
    args: readonly string[],
    maxBytes: number,
  ): Promise<{ readonly stdout: string; readonly truncated: boolean }> {
    this.onGitCommand?.(args, cwd);
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(gitExecutable(), gitArgs(args), {
        windowsHide: true,
        cwd,
        env: createIsolatedGitEnv(),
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

    const explicitBaseRemoteRef = options.baseRemoteRef?.trim() || null;
    if (explicitBaseRemoteRef) {
      assertSafeGitRefArg("baseRemoteRef", explicitBaseRemoteRef);
    }

    const repoPath = resolve(options.repoPath);
    const repoId = this.getLockKey(repoPath, options.repoId);
    const lockKey = await this.resolveLockKey(repoPath, options.repoId);
    const worktreePath = resolve(options.worktreesRoot, options.projectId, options.threadId);
    const expectedBranchName = buildWorktreeBranchName(options.slug, options.threadId);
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
      return await this.semaphores.runExclusive(lockKey, async () => {
        await this.ensureGcAutoDisabled(repoPath, lockKey);

        const hasFromCommit = Boolean(fromCommitArg && fromCommitArg.length > 0);
        let explicitFromCommitSha: string | null = null;
        if (hasFromCommit && fromCommitArg) {
          const baseCommitRes = await this.runGit(
            repoPath,
            ["rev-parse", "--verify", `${fromCommitArg}^{commit}`],
            true,
          );
          if (baseCommitRes.exitCode !== 0 || baseCommitRes.stdout.trim().length === 0) {
            throw new Error(
              `Failed to resolve fromCommit ${JSON.stringify(fromCommitArg)} in ${repoPath}: ${baseCommitRes.stderr}`,
            );
          }
          explicitFromCommitSha = baseCommitRes.stdout.trim();
        }
        const repoCommonDir = await this.resolveGitCommonDirRealpath(repoPath);
        const pendingIntentPath = join(
          repoCommonDir,
          `anyprojects-setup-pending-${options.projectId}-${options.threadId}.json`,
        );

        let pendingSetupRetry = false;
        const setupBaselineFingerprints = new Map<string, string | null | undefined>();
        let createdResult: WorktreeCreationResult | null = null;

        if (await pathExists(worktreePath)) {
          const insideRes = await this.runGit(
            worktreePath,
            ["rev-parse", "--is-inside-work-tree"],
            true,
          );
          if (insideRes.exitCode === 0 && insideRes.stdout.trim() === "true") {
            const existingCommonDir = await this.resolveGitCommonDirRealpath(worktreePath);
            if (existingCommonDir !== repoCommonDir) {
              throw new Error(
                `Existing worktree at ${worktreePath} belongs to repository ${existingCommonDir}, not ${repoCommonDir}`,
              );
            }
            if (explicitFromCommitSha) {
              await this.verifyExistingWorktreeBaseCommit(worktreePath, explicitFromCommitSha);
            }
            const existingBranchRes = await this.runGit(
              worktreePath,
              ["rev-parse", "--abbrev-ref", "HEAD"],
              true,
            );
            const rawBranch = existingBranchRes.stdout.trim();
            if (
              existingBranchRes.exitCode !== 0 ||
              rawBranch.length === 0 ||
              rawBranch === "HEAD"
            ) {
              throw new Error(
                `Existing worktree at ${worktreePath} is in detached HEAD state; expected branch ${expectedBranchName}`,
              );
            }
            if (rawBranch !== expectedBranchName) {
              throw new Error(
                `Existing worktree at ${worktreePath} is on branch ${JSON.stringify(rawBranch)}; expected branch ${expectedBranchName}`,
              );
            }
            const recordedBase = await this.readWorktreeBaseCommitMarker(worktreePath);
            if (hasSetupScript) {
              const setupStatus = await this.readWorktreeSetupStatus(worktreePath);
              if (setupStatus?.completed === false) {
                pendingSetupRetry = true;
                if (setupStatus.artifactsRecorded) {
                  const collected = await this.collectBaselineFingerprints(worktreePath);
                  for (const [k, v] of Object.entries(collected)) {
                    setupBaselineFingerprints.set(k, v);
                  }
                  await this.writeWorktreeSetupStatus(worktreePath, {
                    completed: false,
                    artifactsRecorded: false,
                    baselinePaths: Object.keys(collected),
                    baselineFingerprints: collected,
                  });
                } else if (setupStatus.baselineFingerprints) {
                  for (const [k, v] of Object.entries(setupStatus.baselineFingerprints)) {
                    setupBaselineFingerprints.set(k, v);
                  }
                } else {
                  for (const p of setupStatus.baselinePaths) {
                    setupBaselineFingerprints.set(p, undefined);
                  }
                }
                await rm(pendingIntentPath, { force: true }).catch(() => undefined);
              } else if (setupStatus === null && (await pathExists(pendingIntentPath))) {
                pendingSetupRetry = true;
                const collected = await this.collectBaselineFingerprints(worktreePath);
                for (const [k, v] of Object.entries(collected)) {
                  setupBaselineFingerprints.set(k, v);
                }
                await this.writeWorktreeSetupStatus(worktreePath, {
                  completed: false,
                  artifactsRecorded: false,
                  baselinePaths: Object.keys(collected),
                  baselineFingerprints: collected,
                });
                await rm(pendingIntentPath, { force: true }).catch(() => undefined);
              }
            }
            const resolvedTarget = await this.resolveBranchStartTarget(
              repoPath,
              explicitBaseRemoteRef ?? options.baseBranch,
            ).catch(() => null);
            const resolvedTargetBaseBranch =
              resolvedTarget?.baseBranch ?? normalizeBranchName(options.baseBranch);
            const resolvedRemoteTrackingRef =
              resolvedTarget?.remoteTrackingRef ?? explicitBaseRemoteRef ?? null;
            let existingBaseCommit = recordedBase ?? explicitFromCommitSha;
            if (!existingBaseCommit) {
              const headRes = await this.runGit(
                worktreePath,
                ["rev-parse", "--verify", "HEAD^{commit}"],
                true,
              );
              existingBaseCommit = headRes.stdout.trim() || resolvedTarget?.commit || "";
            }

            createdResult = {
              threadId: options.threadId,
              repoId,
              worktreePath,
              branchName: rawBranch,
              baseBranch: resolvedTargetBaseBranch,
              ...(resolvedRemoteTrackingRef ? { baseRemoteRef: resolvedRemoteTrackingRef } : {}),
              baseCommit: existingBaseCommit,
              alreadyExisted: true,
            };
          }
        }

        if (!createdResult) {
          const branchExistsRes = await this.runGit(
            repoPath,
            ["show-ref", "--verify", "--quiet", `refs/heads/${expectedBranchName}`],
            true,
          );
          let baseCommit = "";
          let resolvedTargetBaseBranch = normalizeBranchName(options.baseBranch);
          let resolvedRemoteTrackingRef: string | null = explicitBaseRemoteRef;
          if (explicitFromCommitSha) {
            baseCommit = explicitFromCommitSha;
            const resolvedTarget = await this.resolveBranchStartTarget(
              repoPath,
              explicitBaseRemoteRef ?? options.baseBranch,
            ).catch(() => null);
            resolvedTargetBaseBranch =
              resolvedTarget?.baseBranch ?? normalizeBranchName(options.baseBranch);
            resolvedRemoteTrackingRef =
              resolvedTarget?.remoteTrackingRef ?? explicitBaseRemoteRef ?? null;
          } else if (branchExistsRes.exitCode === 0) {
            const resolvedTarget = await this.resolveBranchStartTarget(
              repoPath,
              explicitBaseRemoteRef ?? options.baseBranch,
            ).catch(() => null);
            resolvedTargetBaseBranch =
              resolvedTarget?.baseBranch ?? normalizeBranchName(options.baseBranch);
            resolvedRemoteTrackingRef =
              resolvedTarget?.remoteTrackingRef ?? explicitBaseRemoteRef ?? null;

            const storedBaseRes = await this.runGit(
              repoPath,
              ["config", "--local", "--get", `branch.${expectedBranchName}.anyprojectsBaseCommit`],
              true,
            );
            const storedBaseCandidate =
              storedBaseRes.exitCode === 0 ? storedBaseRes.stdout.trim() : "";
            if (storedBaseCandidate.length > 0) {
              const verifiedStoredRes = await this.runGit(
                repoPath,
                ["rev-parse", "--verify", `${storedBaseCandidate}^{commit}`],
                true,
              );
              if (verifiedStoredRes.exitCode === 0 && verifiedStoredRes.stdout.trim().length > 0) {
                baseCommit = verifiedStoredRes.stdout.trim();
              }
            }
            if (!baseCommit && resolvedTarget?.commit) {
              const mergeBaseRes = await this.runGit(
                repoPath,
                ["merge-base", `refs/heads/${expectedBranchName}`, resolvedTarget.commit],
                true,
              );
              if (mergeBaseRes.exitCode === 0 && mergeBaseRes.stdout.trim().length > 0) {
                baseCommit = mergeBaseRes.stdout.trim();
              }
            }
            if (!baseCommit) {
              const tipRes = await this.runGit(
                repoPath,
                ["rev-parse", "--verify", `refs/heads/${expectedBranchName}^{commit}`],
                true,
              );
              baseCommit = tipRes.stdout.trim();
            }
          } else {
            const resolvedTarget = await this.resolveBranchStartTarget(
              repoPath,
              explicitBaseRemoteRef ?? options.baseBranch,
            );
            baseCommit = resolvedTarget.commit;
            resolvedTargetBaseBranch = resolvedTarget.baseBranch;
            resolvedRemoteTrackingRef = resolvedTarget.remoteTrackingRef ?? explicitBaseRemoteRef;
          }

          await mkdir(dirname(worktreePath), { recursive: true });
          await this.runGit(repoPath, ["worktree", "prune"]);

          if (hasSetupScript) {
            await this.atomicWriteFile(
              pendingIntentPath,
              JSON.stringify({ threadId: options.threadId, baselinePaths: [] }),
            );
          }

          try {
            if (branchExistsRes.exitCode === 0) {
              if (explicitFromCommitSha) {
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
              await this.runGit(
                repoPath,
                [
                  "config",
                  "--local",
                  `branch.${expectedBranchName}.anyprojectsBaseCommit`,
                  baseCommit,
                ],
                true,
              );
            }

            await this.writeWorktreeBaseCommitMarker(worktreePath, baseCommit);
            if (hasSetupScript) {
              const collected = await this.collectBaselineFingerprints(worktreePath);
              for (const [k, v] of Object.entries(collected)) {
                setupBaselineFingerprints.set(k, v);
              }
              await this.writeWorktreeSetupStatus(worktreePath, {
                completed: false,
                artifactsRecorded: false,
                baselinePaths: Object.keys(collected),
                baselineFingerprints: collected,
              });
              await rm(pendingIntentPath, { force: true }).catch(() => undefined);
            }
          } catch (err) {
            if (!(await pathExists(worktreePath))) {
              await rm(pendingIntentPath, { force: true }).catch(() => undefined);
            }
            throw err;
          }

          createdResult = {
            threadId: options.threadId,
            repoId,
            worktreePath,
            branchName: expectedBranchName,
            baseBranch: resolvedTargetBaseBranch,
            ...(resolvedRemoteTrackingRef ? { baseRemoteRef: resolvedRemoteTrackingRef } : {}),
            baseCommit,
            alreadyExisted: false,
          };
        }

        if (
          (!createdResult.alreadyExisted || pendingSetupRetry) &&
          hasSetupScript &&
          trimmedScript
        ) {
          // Intentionally executed inside the per-repo Semaphore(1) because user setup scripts
          // may mutate shared `.git` state (e.g. git hooks, submodules, config) alongside
          // `recordSetupArtifacts`, preserving AGENTS.md Invariant #3.
          const setupRes = await this.runWorktreeSetupScript(
            createdResult.worktreePath,
            repoPath,
            trimmedScript,
            options.setupTimeoutMs,
          );
          await this.recordSetupArtifacts(createdResult.worktreePath, setupBaselineFingerprints);
          await this.writeWorktreeSetupStatus(createdResult.worktreePath, {
            completed: setupRes.setupExitCode === 0,
            ...(setupRes.setupExitCode === 0 ? {} : { artifactsRecorded: true }),
          });
          return {
            ...createdResult,
            setupOutput: setupRes.setupOutput,
            setupExitCode: setupRes.setupExitCode,
          };
        }

        return createdResult;
      });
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
    const lockKey = await this.resolveLockKey(repoPath, options.repoId);
    const worktreePath = resolve(options.worktreesRoot, options.projectId, directoryName);

    return this.semaphores.runExclusive(lockKey, async () => {
      await this.ensureGcAutoDisabled(repoPath, lockKey);

      const hasFromCommit = Boolean(fromCommitArg && fromCommitArg.length > 0);
      let baseCommit: string;
      if (hasFromCommit && fromCommitArg) {
        const baseCommitRes = await this.runGit(
          repoPath,
          ["rev-parse", "--verify", `${fromCommitArg}^{commit}`],
          true,
        );
        if (baseCommitRes.exitCode !== 0 || baseCommitRes.stdout.trim().length === 0) {
          throw new Error(
            `Failed to resolve fromCommit ${JSON.stringify(fromCommitArg)} in ${repoPath}: ${baseCommitRes.stderr}`,
          );
        }
        baseCommit = baseCommitRes.stdout.trim();
      } else {
        const remote =
          options.refresh && options.baseBranch !== "HEAD"
            ? await this.resolveCommit(
                repoPath,
                `refs/remotes/origin/${normalizeBranchName(options.baseBranch)}`,
              )
            : null;
        baseCommit = remote ?? (await this.resolveBranchStartCommit(repoPath, options.baseBranch));
      }

      if (await pathExists(worktreePath)) {
        const insideRes = await this.runGit(
          worktreePath,
          ["rev-parse", "--is-inside-work-tree"],
          true,
        );
        if (insideRes.exitCode === 0 && insideRes.stdout.trim() === "true") {
          await this.verifyDetachedLocation(
            repoPath,
            options.worktreesRoot,
            options.projectId,
            worktreePath,
          );
          const headRefRes = await this.runGit(
            worktreePath,
            ["rev-parse", "--abbrev-ref", "HEAD"],
            true,
          );
          if (headRefRes.exitCode !== 0 || headRefRes.stdout.trim() !== "HEAD") {
            throw new Error(
              `Existing worktree at ${worktreePath} is attached to branch ${JSON.stringify(headRefRes.stdout.trim())}; refusing to reuse as detached read-only worktree`,
            );
          }
          const headRes = await this.runGit(
            worktreePath,
            ["rev-parse", "--verify", "HEAD^{commit}"],
            true,
          );
          const currentHead = headRes.stdout.trim();
          if (headRes.exitCode !== 0 || currentHead.length === 0) {
            throw new Error(`Failed to resolve HEAD in detached worktree ${worktreePath}`);
          }
          if (options.refresh && currentHead !== baseCommit) {
            if (
              directoryName !== buildDetachedReadOnlyDirName(options.threadId) &&
              directoryName !== `coordinator-ro-${repoId}` &&
              directoryName !== "coordinator-ro"
            )
              throw new Error("Refusing unmanaged detached worktree refresh");
            const gitDir = await this.resolveWorktreeGitDir(worktreePath);
            const markers = [
              "index.lock",
              "HEAD.lock",
              "rebase-apply",
              "rebase-merge",
              "MERGE_HEAD",
              "CHERRY_PICK_HEAD",
              "REVERT_HEAD",
              "sequencer",
              "BISECT_LOG",
            ];
            if (
              (await Promise.all(markers.map((name) => pathExists(join(gitDir, name))))).some(
                Boolean,
              ) ||
              (await this.runGit(worktreePath, ["status", "--porcelain", "--untracked-files=no"]))
                .stdout
            )
              throw new Error("Cannot refresh busy or dirty detached worktree");
            await this.runGit(worktreePath, [
              "-c",
              "core.hooksPath=/dev/null",
              "checkout",
              "--detach",
              "--no-overwrite-ignore",
              baseCommit,
            ]);
          } else if (fromCommitArg && fromCommitArg.length > 0 && currentHead !== baseCommit) {
            throw new Error(
              `Detached read-only worktree at ${worktreePath} is at ${currentHead}, expected ${baseCommit}`,
            );
          }
          return {
            threadId: options.threadId,
            repoId,
            worktreePath,
            branchName: null,
            baseBranch: normalizeBranchName(options.baseBranch),
            baseCommit: options.refresh ? baseCommit : currentHead,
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
        baseBranch: normalizeBranchName(options.baseBranch),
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
  async verifyCoordinatorIsolation(
    repo: ProjectRepository,
    root: string,
    projectId: string,
    path: string,
  ) {
    const expected = resolve(root, projectId, `coordinator-ro-${repo.id}`);
    if (resolve(path) !== expected) throw new Error("Unexpected Coordinator directory");
    const key = await this.resolveLockKey(repo.rootPath, repo.id);
    await this.semaphores.runExclusive(key, async () => {
      await this.verifyDetachedLocation(repo.rootPath, root, projectId, path);
      const symbolic = await this.runGit(path, ["symbolic-ref", "-q", "HEAD"], true);
      if (
        symbolic.execFailed ||
        symbolic.exitCode !== 1 ||
        !(await this.resolveCommit(path, "HEAD"))
      )
        throw new Error("Coordinator requires a detached commit");
    });
  }
  private async verifyDetachedLocation(
    repoPath: string,
    root: string,
    project: string,
    path: string,
  ) {
    const gitDir = await this.resolveWorktreeGitDir(path);
    const marker = join(path, ".git");
    const common = await this.resolveGitCommonDirRealpath(repoPath);
    const actual = await this.resolveGitCommonDirRealpath(path);
    if (common !== actual)
      throw new Error(
        `Existing worktree at ${path} belongs to repository ${actual}, not ${common}`,
      );
    if (
      (await realpath(path)) !== join(await realpath(root), project, basename(path)) ||
      !(await lstat(marker)).isFile() ||
      dirname(await realpath(gitDir)) !== join(common, "worktrees") ||
      (await realpath((await readFile(join(gitDir, "gitdir"), "utf8")).trim())) !==
        (await realpath(marker))
    )
      throw new Error("Invalid detached worktree ownership");
  }
  async createCoordinatorReadOnlyWorktree(
    options: CreateCoordinatorReadOnlyWorktreeOptions,
  ): Promise<CoordinatorWorktreeCreationResult> {
    return this.createDetachedReadOnlyWorktree({
      ...options,
      refresh: true,
      directoryName: options.directoryName ?? "coordinator-ro",
    });
  }

  /**
   * Safely adopts a winning Arena branch (and any uncommitted worktree or checkpoint changes)
   * into `baseBranch` under the repository's `Semaphore(1)`.
   * Fast-forwards when possible, or performs a clean merge (aborting on conflict).
   */
  async preflightAdoptWorktreeBranch(
    options: AdoptWorktreeBranchOptions,
  ): Promise<{ readonly alreadyAdoptedResult: AdoptWorktreeBranchResult | null }> {
    assertSafeGitRefArg("baseBranch", options.baseBranch);
    assertSafeGitRefArg("winnerBranch", options.winnerBranch);
    const baseBranch = normalizeBranchName(options.baseBranch);
    const winnerBranch = normalizeBranchName(options.winnerBranch);
    if (winnerBranch === baseBranch) {
      throw new Error(
        `Winner branch (${JSON.stringify(winnerBranch)}) must differ from baseBranch (${JSON.stringify(baseBranch)})`,
      );
    }
    const checkpointRef = options.winnerCheckpointRef?.trim() || null;
    if (checkpointRef) {
      assertSafeGitRefArg("winnerCheckpointRef", checkpointRef);
    }
    const explicitRemoteRef = options.baseRemoteRef?.trim() || null;
    if (explicitRemoteRef) {
      assertSafeGitRefArg("baseRemoteRef", explicitRemoteRef);
    }
    const repoPath = resolve(options.repoPath);
    const adoptionId = options.adoptionId?.trim() || null;
    const lockKey = await this.resolveLockKey(repoPath, options.repoId);
    const gitExecOpts: GitExecOptions = {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_LOCAL_GIT_TIMEOUT_MS,
    };

    return this.semaphores.runExclusive(
      lockKey,
      async () => {
        const localBaseRes = await this.runGit(
          repoPath,
          ["rev-parse", "--verify", `refs/heads/${baseBranch}^{commit}`],
          true,
          true,
          undefined,
          gitExecOpts,
        );
        const baseBranchExistsLocally =
          localBaseRes.exitCode === 0 && localBaseRes.stdout.trim().length > 0;
        const localBaseCommit = baseBranchExistsLocally ? localBaseRes.stdout.trim() : null;

        if (adoptionId) {
          const adoptionReceiptPath = await this.resolveAdoptionReceiptPath(
            repoPath,
            adoptionId,
            gitExecOpts,
          );
          if (baseBranchExistsLocally && localBaseCommit) {
            const matchedReceipt = await this.tryReadMatchingAdoptionReceipt(
              adoptionReceiptPath,
              adoptionId,
              baseBranch,
              winnerBranch,
              repoPath,
              localBaseCommit,
              gitExecOpts,
            );
            if (matchedReceipt) {
              return { alreadyAdoptedResult: matchedReceipt };
            }
          }
        }

        if (options.verificationSpec && options.verificationSpec.commands.length > 0) {
          await this.validateVerifiedWorktreeAdoptionLocked({
            options,
            repoPath,
            baseBranch,
            winnerBranch,
            baseBranchExistsLocally,
            localBaseCommit,
            gitExecOpts,
          });
          return { alreadyAdoptedResult: null };
        }

        if (
          options.verificationRun?.redGreenProof?.required &&
          !options.verificationRun.redGreenProof.satisfied
        ) {
          throw new VerificationAdoptGateError(
            "UNVERIFIED_RUN",
            `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${options.verificationRun.id} failed required Red-Green proof (${options.verificationRun.redGreenProof.failureReason ?? "unsatisfied"})`,
          );
        }
        const checkedOutBaseEarly = await this.findCheckedOutWorktreeForBranch(
          repoPath,
          baseBranch,
          gitExecOpts,
        );
        if (checkedOutBaseEarly) {
          const earlyStatusRes = await this.runGit(
            checkedOutBaseEarly,
            ["status", "--porcelain", "--untracked-files=normal"],
            true,
            false,
            undefined,
            gitExecOpts,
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
          true,
          undefined,
          gitExecOpts,
        );
        if (winnerBranchRes.exitCode !== 0 || winnerBranchRes.stdout.trim().length === 0) {
          throw new Error(
            `Failed to resolve winnerBranch ${JSON.stringify(winnerBranch)} in ${repoPath}: ${winnerBranchRes.stderr}`,
          );
        }
        return { alreadyAdoptedResult: null };
      },
      options.signal,
    );
  }

  private async validateVerifiedWorktreeAdoptionLocked(params: {
    readonly options: AdoptWorktreeBranchOptions;
    readonly repoPath: string;
    readonly baseBranch: string;
    readonly winnerBranch: string;
    readonly baseBranchExistsLocally: boolean;
    readonly localBaseCommit: string | null;
    readonly gitExecOpts: GitExecOptions;
  }): Promise<void> {
    const {
      options,
      repoPath,
      baseBranch,
      winnerBranch,
      baseBranchExistsLocally,
      localBaseCommit,
      gitExecOpts,
    } = params;
    const spec = options.verificationSpec;
    if (!spec || spec.commands.length === 0) {
      throw new Error("adoptVerifiedWorktreeBranchLocked requires a non-empty verificationSpec");
    }
    const run = options.verificationRun;
    if (run?.status !== "passed") {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: passing VerificationRun is required (got ${run?.status ?? "none"})`,
      );
    }
    if (!run.adoptable || run.requestedScope !== "full_adoptable") {
      throw new VerificationAdoptGateError(
        "NOT_ADOPTABLE",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${run.id} is not adoptable (scope=${run.requestedScope}, adoptable=${String(run.adoptable)})`,
      );
    }
    if (run.testDelta.upstreamLockedTestsTouched) {
      throw new VerificationAdoptGateError(
        "LOCKED_TESTS_TOUCHED",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${run.id} modified upstream locked tests`,
      );
    }
    if (run.redGreenProof?.required && !run.redGreenProof.satisfied) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${run.id} failed required Red-Green proof (${run.redGreenProof.failureReason ?? "unsatisfied"})`,
      );
    }
    if (!run.baseSha || !run.headTreeHash || !run.mergedTreeHash) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${run.id} is missing baseSha/headTreeHash/mergedTreeHash`,
      );
    }
    if (run.specHash !== spec.specHash) {
      throw new VerificationAdoptGateError(
        "STALE_SPEC",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun specHash (${run.specHash}) does not match current specHash (${spec.specHash})`,
      );
    }
    if (!baseBranchExistsLocally || !localBaseCommit) {
      throw new VerificationAdoptGateError(
        "BASE_BRANCH_NOT_LOCAL",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: local branch refs/heads/${baseBranch} does not exist`,
      );
    }
    if (localBaseCommit !== run.baseSha) {
      throw new VerificationAdoptGateError(
        "STALE_BASE",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: local refs/heads/${baseBranch} (${localBaseCommit}) does not match verified baseSha (${run.baseSha})`,
      );
    }
    const checkpointRef = (options.winnerCheckpointRef?.trim() || run.checkpointRef).trim();
    assertSafeGitRefArg("winnerCheckpointRef", checkpointRef);
    const cpCommitRes = await this.runGit(
      repoPath,
      ["rev-parse", "--verify", `${checkpointRef}^{commit}`],
      true,
      true,
      undefined,
      gitExecOpts,
    );
    if (cpCommitRes.exitCode !== 0 || cpCommitRes.stdout.trim().length === 0) {
      throw new VerificationAdoptGateError(
        "MISSING_CHECKPOINT",
        `Failed to resolve checkpointRef ${JSON.stringify(checkpointRef)} in ${repoPath}: ${cpCommitRes.stderr}`,
      );
    }
    const checkpointCommit = cpCommitRes.stdout.trim();
    const resolvedWorktree = options.worktreePath ? resolve(options.worktreePath) : null;
    if (resolvedWorktree) {
      if (!(await pathExists(resolvedWorktree))) {
        throw new VerificationAdoptGateError(
          "STALE_HEAD_TREE",
          `Winner worktree ${resolvedWorktree} does not exist`,
        );
      }
      const [repoCommonDir, winnerCommonDir] = await Promise.all([
        this.resolveGitCommonDirRealpath(repoPath),
        this.resolveGitCommonDirRealpath(resolvedWorktree),
      ]);
      if (winnerCommonDir !== repoCommonDir) {
        throw new Error(
          `Winner worktree ${resolvedWorktree} does not belong to repository ${repoPath}`,
        );
      }
      const liveSnapshot = await stageCleanWorktreeTreeUnlocked({
        worktreePath: resolvedWorktree,
        ...(gitExecOpts.signal ? { signal: gitExecOpts.signal } : {}),
        ...(gitExecOpts.timeoutMs !== undefined ? { timeoutMs: gitExecOpts.timeoutMs } : {}),
      });
      if (liveSnapshot.treeSha !== run.headTreeHash) {
        throw new VerificationAdoptGateError(
          "STALE_HEAD_TREE",
          `Live worktree tree (${liveSnapshot.treeSha}) differs from verified headTreeHash (${run.headTreeHash})`,
        );
      }
    } else {
      const cpTreeRes = await this.runGit(
        repoPath,
        ["rev-parse", "--verify", `${checkpointCommit}^{tree}`],
        true,
        true,
        undefined,
        gitExecOpts,
      );
      if (cpTreeRes.exitCode !== 0 || cpTreeRes.stdout.trim() !== run.headTreeHash) {
        throw new VerificationAdoptGateError(
          "STALE_HEAD_TREE",
          `Checkpoint tree (${cpTreeRes.stdout.trim()}) differs from verified headTreeHash (${run.headTreeHash})`,
        );
      }
    }
    const checkedOutBaseWorktrees = await this.findAllCheckedOutWorktreesForBranch(
      repoPath,
      baseBranch,
      gitExecOpts,
    );
    for (const baseWt of checkedOutBaseWorktrees) {
      const baseStatusRes = await this.runGit(
        baseWt,
        ["status", "--porcelain", "--untracked-files=normal"],
        true,
        false,
        undefined,
        gitExecOpts,
      );
      if (baseStatusRes.exitCode !== 0) {
        throw new Error(
          `Failed to inspect target base worktree ${baseWt}: ${baseStatusRes.stderr || baseStatusRes.stdout}`,
        );
      }
      if (baseStatusRes.stdout.trim().length > 0) {
        throw new Error(
          `Cannot adopt ${winnerBranch} into ${baseBranch}: working tree at ${baseWt} has uncommitted changes`,
        );
      }
    }
  }

  async adoptWorktreeBranch(
    options: AdoptWorktreeBranchOptions,
  ): Promise<AdoptWorktreeBranchResult> {
    assertSafeGitRefArg("baseBranch", options.baseBranch);
    assertSafeGitRefArg("winnerBranch", options.winnerBranch);

    const baseBranch = normalizeBranchName(options.baseBranch);
    const winnerBranch = normalizeBranchName(options.winnerBranch);
    if (winnerBranch === baseBranch) {
      throw new Error(
        `Winner branch (${JSON.stringify(winnerBranch)}) must differ from baseBranch (${JSON.stringify(baseBranch)})`,
      );
    }

    const checkpointRef = options.winnerCheckpointRef?.trim() || null;
    if (checkpointRef) {
      assertSafeGitRefArg("winnerCheckpointRef", checkpointRef);
    }
    const explicitRemoteRef = options.baseRemoteRef?.trim() || null;
    if (explicitRemoteRef) {
      assertSafeGitRefArg("baseRemoteRef", explicitRemoteRef);
    }

    const repoPath = resolve(options.repoPath);
    const adoptionId = options.adoptionId?.trim() || null;
    const lockKey = await this.resolveLockKey(repoPath, options.repoId);
    const commitMessage = (
      options.commitMessage ?? `Adopt arena winner ${winnerBranch} into ${baseBranch}`
    ).trim();

    const gitExecOpts: GitExecOptions = {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_LOCAL_GIT_TIMEOUT_MS,
    };

    return this.semaphores.runExclusive(
      lockKey,
      async () => {
        const localBaseRes = await this.runGit(
          repoPath,
          ["rev-parse", "--verify", `refs/heads/${baseBranch}^{commit}`],
          true,
          true,
          undefined,
          gitExecOpts,
        );
        const baseBranchExistsLocally =
          localBaseRes.exitCode === 0 && localBaseRes.stdout.trim().length > 0;
        const localBaseCommit = baseBranchExistsLocally ? localBaseRes.stdout.trim() : null;

        let adoptionReceiptPath: string | null = null;
        if (adoptionId) {
          adoptionReceiptPath = await this.resolveAdoptionReceiptPath(
            repoPath,
            adoptionId,
            gitExecOpts,
          );
          if (baseBranchExistsLocally && localBaseCommit) {
            const matchedReceipt = await this.tryReadMatchingAdoptionReceipt(
              adoptionReceiptPath,
              adoptionId,
              baseBranch,
              winnerBranch,
              repoPath,
              localBaseCommit,
              gitExecOpts,
            );
            if (matchedReceipt) {
              return matchedReceipt;
            }
          }
        }

        const finishWithReceipt = async (
          res: AdoptWorktreeBranchResult,
        ): Promise<AdoptWorktreeBranchResult> => {
          if (adoptionId && adoptionReceiptPath) {
            await this.persistAdoptionReceipt(adoptionReceiptPath, {
              adoptionId,
              baseBranch,
              winnerBranch,
              status: "committed",
              previousBaseCommit: localBaseCommit,
              ...res,
            });
          }
          return res;
        };

        // Phase 7 §2.4: When repository has a configured VerificationSpec (`commands.length > 0`),
        // enforce all 5 tree-bound verification gate conditions and commit `run.mergedTreeHash`.
        if (options.verificationSpec && options.verificationSpec.commands.length > 0) {
          return this.adoptVerifiedWorktreeBranchLocked({
            options,
            repoPath,
            baseBranch,
            winnerBranch,
            commitMessage,
            baseBranchExistsLocally,
            localBaseCommit,
            adoptionId,
            adoptionReceiptPath,
            finishWithReceipt,
            gitExecOpts,
          });
        }
        if (
          options.verificationRun?.redGreenProof?.required &&
          !options.verificationRun.redGreenProof.satisfied
        ) {
          throw new VerificationAdoptGateError(
            "UNVERIFIED_RUN",
            `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${options.verificationRun.id} failed required Red-Green proof (${options.verificationRun.redGreenProof.failureReason ?? "unsatisfied"})`,
          );
        }

        let baseCommitRes = localBaseRes;
        if (explicitRemoteRef) {
          const explicitRemoteRes = await this.runGit(
            repoPath,
            ["rev-parse", "--verify", `${explicitRemoteRef}^{commit}`],
            true,
            true,
            undefined,
            gitExecOpts,
          );
          if (explicitRemoteRes.exitCode !== 0 || explicitRemoteRes.stdout.trim().length === 0) {
            throw new Error(
              `Failed to resolve baseBranch ${JSON.stringify(baseBranch)} (baseRemoteRef ${JSON.stringify(explicitRemoteRef)}) in ${repoPath}: ${explicitRemoteRes.stderr}`,
            );
          }
          const explicitRemoteCommit = explicitRemoteRes.stdout.trim();
          if (
            baseBranchExistsLocally &&
            localBaseCommit &&
            localBaseCommit !== explicitRemoteCommit
          ) {
            const localAncestorOfRemote = await this.runGit(
              repoPath,
              ["merge-base", "--is-ancestor", localBaseCommit, explicitRemoteCommit],
              true,
              true,
              undefined,
              gitExecOpts,
            );
            if (localAncestorOfRemote.exitCode !== 0) {
              throw new Error(
                `Cannot adopt ${winnerBranch} into ${baseBranch}: local branch refs/heads/${baseBranch} (${localBaseCommit}) has diverged from or is ahead of explicit baseRemoteRef ${explicitRemoteRef} (${explicitRemoteCommit}); align ${baseBranch} before adopting`,
              );
            }
          }
          baseCommitRes = explicitRemoteRes;
        } else if (!baseBranchExistsLocally) {
          const originRemoteRes = await this.runGit(
            repoPath,
            ["rev-parse", "--verify", `refs/remotes/origin/${baseBranch}^{commit}`],
            true,
            true,
            undefined,
            gitExecOpts,
          );
          if (originRemoteRes.exitCode === 0 && originRemoteRes.stdout.trim().length > 0) {
            baseCommitRes = originRemoteRes;
          } else {
            const remoteRefsRes = await this.runGit(
              repoPath,
              ["for-each-ref", "--format=%(objectname)", `refs/remotes/*/${baseBranch}`],
              true,
              true,
              undefined,
              gitExecOpts,
            );
            const candidateOids =
              remoteRefsRes.exitCode === 0
                ? remoteRefsRes.stdout
                    .split(/\r?\n/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                : [];
            if (candidateOids.length === 1 && candidateOids[0]) {
              baseCommitRes = { stdout: candidateOids[0], stderr: "", exitCode: 0 };
            }
          }
        }
        if (baseCommitRes.exitCode !== 0 || baseCommitRes.stdout.trim().length === 0) {
          throw new Error(
            `Failed to resolve baseBranch ${JSON.stringify(baseBranch)} in ${repoPath}: ${baseCommitRes.stderr}`,
          );
        }
        const baseCommit = baseCommitRes.stdout.trim();

        // Pre-validate base worktree cleanliness BEFORE staging/committing winner worktree so failed retries leave winner branch clean
        const checkedOutBaseEarly = await this.findCheckedOutWorktreeForBranch(
          repoPath,
          baseBranch,
          gitExecOpts,
        );
        if (checkedOutBaseEarly) {
          const earlyStatusRes = await this.runGit(
            checkedOutBaseEarly,
            ["status", "--porcelain", "--untracked-files=normal"],
            true,
            false,
            undefined,
            gitExecOpts,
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
          true,
          undefined,
          gitExecOpts,
        );
        if (winnerBranchRes.exitCode !== 0 || winnerBranchRes.stdout.trim().length === 0) {
          throw new Error(
            `Failed to resolve winnerBranch ${JSON.stringify(winnerBranch)} in ${repoPath}: ${winnerBranchRes.stderr}`,
          );
        }
        const winnerBranchCommit = winnerBranchRes.stdout.trim();
        let sourceCommit = winnerBranchCommit;
        let committedWorktreeChanges = false;
        let inspectedLiveWorktree = false;
        const resolvedWinnerWorktree = options.worktreePath ? resolve(options.worktreePath) : null;

        if (resolvedWinnerWorktree && (await pathExists(resolvedWinnerWorktree))) {
          inspectedLiveWorktree = true;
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
            true,
            undefined,
            gitExecOpts,
          );
          const winnerHeadRef = winnerHeadRefRes.stdout.trim();
          if (winnerHeadRefRes.exitCode !== 0 || winnerHeadRef !== `refs/heads/${winnerBranch}`) {
            throw new Error(
              `Winner worktree ${resolvedWinnerWorktree} is on ${winnerHeadRef || "detached HEAD"}, expected refs/heads/${winnerBranch}`,
            );
          }

          const liveSnapshot = await stageCleanWorktreeTreeUnlocked({
            worktreePath: resolvedWinnerWorktree,
            parentCommit: winnerBranchCommit,
            rejectDivergentStagedChanges: true,
            ...(gitExecOpts.signal ? { signal: gitExecOpts.signal } : {}),
            ...(gitExecOpts.timeoutMs !== undefined ? { timeoutMs: gitExecOpts.timeoutMs } : {}),
          });
          if (liveSnapshot.hasUncommittedChanges) {
            const winnerTreeRes = await this.runGit(
              repoPath,
              ["rev-parse", `${winnerBranchCommit}^{tree}`],
              false,
              true,
              undefined,
              gitExecOpts,
            );
            if (liveSnapshot.treeSha !== winnerTreeRes.stdout.trim()) {
              const identityEnv = await this.buildCommitIdentityEnv(
                resolvedWinnerWorktree,
                gitExecOpts,
              );
              const commitTreeRes = await this.runGit(
                repoPath,
                [
                  "commit-tree",
                  liveSnapshot.treeSha,
                  "-p",
                  winnerBranchCommit,
                  "-m",
                  commitMessage,
                ],
                false,
                true,
                identityEnv,
                gitExecOpts,
              );
              sourceCommit = commitTreeRes.stdout.trim();
              committedWorktreeChanges = true;
            }
          }
        }

        if (checkpointRef && !committedWorktreeChanges) {
          const cpCommitRes = await this.runGit(
            repoPath,
            ["rev-parse", "--verify", `${checkpointRef}^{commit}`],
            true,
            true,
            undefined,
            gitExecOpts,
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
              true,
              undefined,
              gitExecOpts,
            );
            if (cpAlreadyMerged.exitCode !== 0) {
              const [cpTreeRes, winnerTreeRes] = await Promise.all([
                this.runGit(
                  repoPath,
                  ["rev-parse", `${cpCommit}^{tree}`],
                  false,
                  true,
                  undefined,
                  gitExecOpts,
                ),
                this.runGit(
                  repoPath,
                  ["rev-parse", `${winnerBranchCommit}^{tree}`],
                  false,
                  true,
                  undefined,
                  gitExecOpts,
                ),
              ]);
              if (cpTreeRes.stdout.trim() !== winnerTreeRes.stdout.trim()) {
                const cpParentRes = await this.runGit(
                  repoPath,
                  ["rev-parse", "--verify", `${cpCommit}^1`],
                  true,
                  true,
                  undefined,
                  gitExecOpts,
                );
                const cpParent = cpParentRes.exitCode === 0 ? cpParentRes.stdout.trim() : null;
                if (cpParent !== null && cpParent !== winnerBranchCommit) {
                  throw new Error(
                    `Winner branch ${JSON.stringify(winnerBranch)} (${winnerBranchCommit}) has newer commits past checkpoint ${checkpointRef} (parent=${cpParent}); refusing to overwrite newer commits`,
                  );
                }
                if (!inspectedLiveWorktree) {
                  const identityEnv = await this.buildCommitIdentityEnv(repoPath, gitExecOpts);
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
                    gitExecOpts,
                  );
                  sourceCommit = commitTreeRes.stdout.trim();
                  committedWorktreeChanges = true;
                }
              }
            }
          }
        }

        if (
          baseBranchExistsLocally &&
          localBaseCommit === baseCommit &&
          sourceCommit === baseCommit
        ) {
          return await finishWithReceipt({
            adoptedCommit: baseCommit,
            mergedIntoBranch: baseBranch,
            fastForward: true,
            committedWorktreeChanges,
          });
        }

        const alreadyInBase = await this.runGit(
          repoPath,
          ["merge-base", "--is-ancestor", sourceCommit, baseCommit],
          true,
          true,
          undefined,
          gitExecOpts,
        );
        if (
          baseBranchExistsLocally &&
          localBaseCommit === baseCommit &&
          alreadyInBase.exitCode === 0
        ) {
          return await finishWithReceipt({
            adoptedCommit: baseCommit,
            mergedIntoBranch: baseBranch,
            fastForward: true,
            committedWorktreeChanges: false,
          });
        }

        const isAlreadyCovered = alreadyInBase.exitCode === 0;
        const ffCheck = isAlreadyCovered
          ? { exitCode: 0 }
          : await this.runGit(
              repoPath,
              ["merge-base", "--is-ancestor", baseCommit, sourceCommit],
              true,
              true,
              undefined,
              gitExecOpts,
            );
        const isFastForward = ffCheck.exitCode === 0;

        let targetCommit = isAlreadyCovered ? baseCommit : sourceCommit;
        let skipEquivalentMergeCommit = false;
        if (!isFastForward) {
          const mergeTreeRes = await this.runGit(
            repoPath,
            ["merge-tree", "--write-tree", baseCommit, sourceCommit],
            true,
            true,
            undefined,
            gitExecOpts,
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

          const baseTreeRes = await this.runGit(
            repoPath,
            ["rev-parse", `${baseCommit}^{tree}`],
            false,
            true,
            undefined,
            gitExecOpts,
          );
          const baseTreeSha = baseTreeRes.stdout.trim();
          if (mergedTreeSha === baseTreeSha) {
            const baseSecondParentRes = await this.runGit(
              repoPath,
              ["rev-parse", "--verify", `${baseCommit}^2^{commit}`],
              true,
              true,
              undefined,
              gitExecOpts,
            );
            if (baseSecondParentRes.exitCode === 0) {
              const p2Commit = baseSecondParentRes.stdout.trim();
              const [p2TreeRes, srcTreeRes, p2ParentRes] = await Promise.all([
                this.runGit(
                  repoPath,
                  ["rev-parse", `${p2Commit}^{tree}`],
                  false,
                  true,
                  undefined,
                  gitExecOpts,
                ),
                this.runGit(
                  repoPath,
                  ["rev-parse", `${sourceCommit}^{tree}`],
                  false,
                  true,
                  undefined,
                  gitExecOpts,
                ),
                this.runGit(
                  repoPath,
                  ["rev-parse", "--verify", `${p2Commit}^1`],
                  true,
                  true,
                  undefined,
                  gitExecOpts,
                ),
              ]);
              const p2FirstParent = p2ParentRes.exitCode === 0 ? p2ParentRes.stdout.trim() : null;
              if (
                p2TreeRes.stdout.trim() === srcTreeRes.stdout.trim() &&
                (p2Commit === winnerBranchCommit || p2FirstParent === winnerBranchCommit)
              ) {
                if (baseBranchExistsLocally && localBaseCommit === baseCommit) {
                  return await finishWithReceipt({
                    adoptedCommit: baseCommit,
                    mergedIntoBranch: baseBranch,
                    fastForward: true,
                    committedWorktreeChanges: false,
                  });
                }
                targetCommit = baseCommit;
                skipEquivalentMergeCommit = true;
              }
            } else if (committedWorktreeChanges) {
              const [srcTreeRes, baseFirstParentRes] = await Promise.all([
                this.runGit(
                  repoPath,
                  ["rev-parse", `${sourceCommit}^{tree}`],
                  false,
                  true,
                  undefined,
                  gitExecOpts,
                ),
                this.runGit(
                  repoPath,
                  ["rev-parse", "--verify", `${baseCommit}^1`],
                  true,
                  true,
                  undefined,
                  gitExecOpts,
                ),
              ]);
              const baseFirstParent =
                baseFirstParentRes.exitCode === 0 ? baseFirstParentRes.stdout.trim() : null;
              if (
                baseTreeSha === srcTreeRes.stdout.trim() &&
                baseFirstParent === winnerBranchCommit
              ) {
                if (baseBranchExistsLocally && localBaseCommit === baseCommit) {
                  return await finishWithReceipt({
                    adoptedCommit: baseCommit,
                    mergedIntoBranch: baseBranch,
                    fastForward: true,
                    committedWorktreeChanges: false,
                  });
                }
                targetCommit = baseCommit;
                skipEquivalentMergeCommit = true;
              }
            }
          }

          if (!skipEquivalentMergeCommit) {
            const identityEnv = await this.buildCommitIdentityEnv(repoPath, gitExecOpts);
            const mergeCommitRes = await this.runGit(
              repoPath,
              [
                "commit-tree",
                mergedTreeSha,
                "-p",
                baseCommit,
                "-p",
                sourceCommit,
                "-m",
                commitMessage,
              ],
              false,
              true,
              identityEnv,
              gitExecOpts,
            );
            targetCommit = mergeCommitRes.stdout.trim();
          }
        }

        const checkedOutBaseWorktree = await this.findCheckedOutWorktreeForBranch(
          repoPath,
          baseBranch,
          gitExecOpts,
        );

        if (checkedOutBaseWorktree) {
          const baseStatusRes = await this.runGit(
            checkedOutBaseWorktree,
            ["status", "--porcelain", "--untracked-files=normal"],
            true,
            false,
            undefined,
            gitExecOpts,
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
        }

        // Persist write-ahead intent BEFORE push so if push succeeds and post-push receipt write fails, retry still reconciles
        if (adoptionId && adoptionReceiptPath) {
          await this.persistAdoptionReceipt(adoptionReceiptPath, {
            adoptionId,
            baseBranch,
            winnerBranch,
            status: "pending",
            previousBaseCommit: localBaseCommit,
            adoptedCommit: targetCommit,
            mergedIntoBranch: baseBranch,
            fastForward: isFastForward,
            committedWorktreeChanges,
          });
        }

        // Always push atomically with updateInstead + force-with-lease so concurrent checkouts stay synchronized
        const pushTarget = checkedOutBaseWorktree ?? repoPath;
        const leaseExpectation = baseBranchExistsLocally && localBaseCommit ? localBaseCommit : "";
        await this.runGit(
          repoPath,
          [
            "push",
            "--quiet",
            "--receive-pack=git -c receive.denyCurrentBranch=updateInstead receive-pack",
            `--force-with-lease=refs/heads/${baseBranch}:${leaseExpectation}`,
            pushTarget,
            `${targetCommit}:refs/heads/${baseBranch}`,
          ],
          false,
          true,
          undefined,
          gitExecOpts,
        );

        return await finishWithReceipt({
          adoptedCommit: targetCommit,
          mergedIntoBranch: baseBranch,
          fastForward: isFastForward,
          committedWorktreeChanges,
        });
      },
      options.signal,
    );
  }

  private async adoptVerifiedWorktreeBranchLocked(params: {
    readonly options: AdoptWorktreeBranchOptions;
    readonly repoPath: string;
    readonly baseBranch: string;
    readonly winnerBranch: string;
    readonly commitMessage: string;
    readonly baseBranchExistsLocally: boolean;
    readonly localBaseCommit: string | null;
    readonly adoptionId: string | null;
    readonly adoptionReceiptPath: string | null;
    readonly finishWithReceipt: (
      res: AdoptWorktreeBranchResult,
    ) => Promise<AdoptWorktreeBranchResult>;
    readonly gitExecOpts: GitExecOptions;
  }): Promise<AdoptWorktreeBranchResult> {
    const {
      options,
      repoPath,
      baseBranch,
      winnerBranch,
      commitMessage,
      baseBranchExistsLocally,
      localBaseCommit,
      adoptionId,
      adoptionReceiptPath,
      finishWithReceipt,
      gitExecOpts,
    } = params;

    const spec = options.verificationSpec;
    if (!spec || spec.commands.length === 0) {
      throw new Error("adoptVerifiedWorktreeBranchLocked requires a non-empty verificationSpec");
    }

    const run = options.verificationRun;
    if (run?.status !== "passed") {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: passing VerificationRun is required (got ${run?.status ?? "none"})`,
      );
    }
    if (!run.adoptable || run.requestedScope !== "full_adoptable") {
      throw new VerificationAdoptGateError(
        "NOT_ADOPTABLE",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${run.id} is not adoptable (scope=${run.requestedScope}, adoptable=${String(run.adoptable)})`,
      );
    }
    if (run.testDelta.upstreamLockedTestsTouched) {
      throw new VerificationAdoptGateError(
        "LOCKED_TESTS_TOUCHED",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${run.id} modified upstream locked tests`,
      );
    }
    if (run.redGreenProof?.required && !run.redGreenProof.satisfied) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${run.id} failed required Red-Green proof (${run.redGreenProof.failureReason ?? "unsatisfied"})`,
      );
    }
    if (!run.baseSha || !run.headTreeHash || !run.mergedTreeHash) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun ${run.id} is missing baseSha/headTreeHash/mergedTreeHash`,
      );
    }
    if (run.specHash !== spec.specHash) {
      throw new VerificationAdoptGateError(
        "STALE_SPEC",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: VerificationRun specHash (${run.specHash}) does not match current specHash (${spec.specHash})`,
      );
    }
    if (!baseBranchExistsLocally || !localBaseCommit) {
      throw new VerificationAdoptGateError(
        "BASE_BRANCH_NOT_LOCAL",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: local branch refs/heads/${baseBranch} does not exist`,
      );
    }
    if (localBaseCommit !== run.baseSha) {
      throw new VerificationAdoptGateError(
        "STALE_BASE",
        `Cannot adopt ${winnerBranch} into ${baseBranch}: local refs/heads/${baseBranch} (${localBaseCommit}) does not match verified baseSha (${run.baseSha})`,
      );
    }

    const checkpointRef = (options.winnerCheckpointRef?.trim() || run.checkpointRef).trim();
    assertSafeGitRefArg("winnerCheckpointRef", checkpointRef);
    const cpCommitRes = await this.runGit(
      repoPath,
      ["rev-parse", "--verify", `${checkpointRef}^{commit}`],
      true,
      true,
      undefined,
      gitExecOpts,
    );
    if (cpCommitRes.exitCode !== 0 || cpCommitRes.stdout.trim().length === 0) {
      throw new VerificationAdoptGateError(
        "MISSING_CHECKPOINT",
        `Failed to resolve checkpointRef ${JSON.stringify(checkpointRef)} in ${repoPath}: ${cpCommitRes.stderr}`,
      );
    }
    const checkpointCommit = cpCommitRes.stdout.trim();

    const resolvedWorktree = options.worktreePath ? resolve(options.worktreePath) : null;
    if (resolvedWorktree) {
      if (!(await pathExists(resolvedWorktree))) {
        throw new VerificationAdoptGateError(
          "STALE_HEAD_TREE",
          `Winner worktree ${resolvedWorktree} does not exist`,
        );
      }
      const [repoCommonDir, winnerCommonDir] = await Promise.all([
        this.resolveGitCommonDirRealpath(repoPath),
        this.resolveGitCommonDirRealpath(resolvedWorktree),
      ]);
      if (winnerCommonDir !== repoCommonDir) {
        throw new Error(
          `Winner worktree ${resolvedWorktree} does not belong to repository ${repoPath}`,
        );
      }
      const liveSnapshot = await stageCleanWorktreeTreeUnlocked({
        worktreePath: resolvedWorktree,
        ...(gitExecOpts.signal ? { signal: gitExecOpts.signal } : {}),
        ...(gitExecOpts.timeoutMs !== undefined ? { timeoutMs: gitExecOpts.timeoutMs } : {}),
      });
      if (liveSnapshot.treeSha !== run.headTreeHash) {
        throw new VerificationAdoptGateError(
          "STALE_HEAD_TREE",
          `Live worktree tree (${liveSnapshot.treeSha}) differs from verified headTreeHash (${run.headTreeHash})`,
        );
      }
    } else {
      const cpTreeRes = await this.runGit(
        repoPath,
        ["rev-parse", "--verify", `${checkpointCommit}^{tree}`],
        true,
        true,
        undefined,
        gitExecOpts,
      );
      if (cpTreeRes.exitCode !== 0 || cpTreeRes.stdout.trim() !== run.headTreeHash) {
        throw new VerificationAdoptGateError(
          "STALE_HEAD_TREE",
          `Checkpoint tree (${cpTreeRes.stdout.trim()}) differs from verified headTreeHash (${run.headTreeHash})`,
        );
      }
    }

    // Check ALL worktrees checking out `baseBranch` are clean before creating/pushing the adoption commit
    const checkedOutBaseWorktrees = await this.findAllCheckedOutWorktreesForBranch(
      repoPath,
      baseBranch,
      gitExecOpts,
    );
    for (const baseWt of checkedOutBaseWorktrees) {
      const baseStatusRes = await this.runGit(
        baseWt,
        ["status", "--porcelain", "--untracked-files=normal"],
        true,
        false,
        undefined,
        gitExecOpts,
      );
      if (baseStatusRes.exitCode !== 0) {
        throw new Error(
          `Failed to inspect target base worktree ${baseWt}: ${baseStatusRes.stderr || baseStatusRes.stdout}`,
        );
      }
      if (baseStatusRes.stdout.trim().length > 0) {
        throw new Error(
          `Cannot adopt ${winnerBranch} into ${baseBranch}: working tree at ${baseWt} has uncommitted changes`,
        );
      }
    }

    const identityEnv = await this.buildCommitIdentityEnv(repoPath, gitExecOpts);
    const commitRes = await this.runGit(
      repoPath,
      [
        "commit-tree",
        run.mergedTreeHash,
        "-p",
        run.baseSha,
        "-p",
        checkpointCommit,
        "-m",
        commitMessage,
      ],
      false,
      true,
      identityEnv,
      gitExecOpts,
    );
    const newCommit = commitRes.stdout.trim();
    const committedTreeRes = await this.runGit(
      repoPath,
      ["rev-parse", "--verify", `${newCommit}^{tree}`],
      false,
      true,
      undefined,
      gitExecOpts,
    );
    if (committedTreeRes.stdout.trim() !== run.mergedTreeHash) {
      throw new Error(
        `Adopted commit ${newCommit} tree (${committedTreeRes.stdout.trim()}) does not match verified mergedTreeHash (${run.mergedTreeHash})`,
      );
    }

    if (adoptionId && adoptionReceiptPath) {
      await this.persistAdoptionReceipt(adoptionReceiptPath, {
        adoptionId,
        baseBranch,
        winnerBranch,
        status: "pending",
        previousBaseCommit: run.baseSha,
        adoptedCommit: newCommit,
        mergedIntoBranch: baseBranch,
        fastForward: false,
        committedWorktreeChanges: false,
      });
    }

    const pushTarget = checkedOutBaseWorktrees[0] ?? repoPath;
    await this.runGit(
      repoPath,
      [
        "push",
        "--quiet",
        "--receive-pack=git -c receive.denyCurrentBranch=updateInstead receive-pack",
        `--force-with-lease=refs/heads/${baseBranch}:${run.baseSha}`,
        pushTarget,
        `${newCommit}:refs/heads/${baseBranch}`,
      ],
      false,
      true,
      undefined,
      gitExecOpts,
    );

    return await finishWithReceipt({
      adoptedCommit: newCommit,
      mergedIntoBranch: baseBranch,
      fastForward: false,
      committedWorktreeChanges: false,
    });
  }

  private async resolveAdoptionReceiptPath(
    repoPath: string,
    adoptionId: string,
    gitExecOpts: GitExecOptions,
  ): Promise<string> {
    const fastPaths = await resolveGitPathsFast(repoPath);
    let commonDir = fastPaths?.commonDirRealpath ?? null;
    if (commonDir === null) {
      const commonDirRes = await this.runGit(
        repoPath,
        ["rev-parse", "--git-common-dir"],
        false,
        true,
        undefined,
        gitExecOpts,
      );
      const rawCommonDir = resolve(repoPath, commonDirRes.stdout.trim());
      commonDir = await realpath(rawCommonDir).catch(() => rawCommonDir);
    }
    const digest = createHash("sha256").update(adoptionId).digest("hex");
    return join(commonDir, "anyprojects", "adoptions", `${digest}.json`);
  }

  private async tryReadMatchingAdoptionReceipt(
    receiptPath: string,
    adoptionId: string,
    baseBranch: string,
    winnerBranch: string,
    repoPath: string,
    localBaseCommit: string,
    gitExecOpts: GitExecOptions,
  ): Promise<AdoptWorktreeBranchResult | null> {
    try {
      const raw = await readFile(receiptPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return null;
      }
      const rec = parsed as Record<string, unknown>;
      if (
        rec.adoptionId !== adoptionId ||
        rec.baseBranch !== baseBranch ||
        rec.winnerBranch !== winnerBranch ||
        typeof rec.adoptedCommit !== "string" ||
        rec.adoptedCommit.length === 0
      ) {
        return null;
      }
      if (rec.status === "pending") {
        const hasValidPrev =
          rec.previousBaseCommit === null || typeof rec.previousBaseCommit === "string";
        if (!hasValidPrev || rec.adoptedCommit === rec.previousBaseCommit) {
          return null;
        }
        if (rec.previousBaseCommit !== null && localBaseCommit === rec.previousBaseCommit) {
          return null;
        }
      } else if (rec.status !== undefined && rec.status !== "committed") {
        return null;
      }
      const ancRes = await this.runGit(
        repoPath,
        ["merge-base", "--is-ancestor", rec.adoptedCommit, localBaseCommit],
        true,
        true,
        undefined,
        gitExecOpts,
      );
      if (ancRes.exitCode !== 0) {
        return null;
      }
      const matchedResult: AdoptWorktreeBranchResult = {
        adoptedCommit: rec.adoptedCommit,
        mergedIntoBranch: baseBranch,
        fastForward: rec.fastForward === true,
        committedWorktreeChanges: rec.committedWorktreeChanges === true,
      };
      if (rec.status === "pending") {
        try {
          await this.persistAdoptionReceipt(receiptPath, {
            ...matchedResult,
            adoptionId,
            baseBranch,
            winnerBranch,
            status: "committed",
            previousBaseCommit: (rec.previousBaseCommit as string | null | undefined) ?? null,
          });
        } catch {
          // Receipt is already reconciled against localBaseCommit; preserve matchedResult even if write fails
        }
      }
      return matchedResult;
    } catch {
      return null;
    }
  }

  private async persistAdoptionReceipt(
    receiptPath: string,
    receipt: AdoptWorktreeBranchResult & {
      readonly adoptionId: string;
      readonly baseBranch: string;
      readonly winnerBranch: string;
      readonly status: "pending" | "committed";
      readonly previousBaseCommit: string | null;
    },
  ): Promise<void> {
    await mkdir(dirname(receiptPath), { recursive: true });
    const tmpPath = `${receiptPath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmpPath, JSON.stringify(receipt), "utf8");
    await rename(tmpPath, receiptPath);
  }

  /**
   * Coordinator Layer 2 post-turn defense: inspects `git status --porcelain`; if non-empty,
   * discards all staged/tracked edits (`git reset --hard HEAD`) and untracked files (`git clean -fd`),
   * then verifies the worktree is clean. Refuses unless target is a detached linked worktree
   * (never the main checkout).
   */
  async existingUntrackedPaths(path: string) {
    const result = await this.runGit(path, ["ls-files", "--others", "-z"], false, false);
    return result.stdout.split("\0").filter(Boolean);
  }
  async inspectAndRevertDirtyWorktree(
    worktreePath: string,
    existing: readonly string[] = [],
  ): Promise<DirtyWorktreeCheckResult> {
    const resolvedPath = resolve(worktreePath);
    const lockKey = await this.resolveLockKey(resolvedPath);
    return this.semaphores.runExclusive(lockKey, async () => {
      // Fast zero-spawn verification using `.git` pointer + `<gitDir>/HEAD`; falls back to git CLI
      // when HEAD is not a raw commit OID (including symbolic branches and reftable stubs).
      const fast = await resolveGitPathsFast(resolvedPath);
      if (fast !== null) {
        const canonicalGitDir = await realpath(fast.gitDir).catch(() => fast.gitDir);
        if (canonicalGitDir === fast.commonDirRealpath) {
          throw new Error(`Refusing to revert non-detached or main-repo worktree: ${resolvedPath}`);
        }
        const headPath = join(fast.gitDir, "HEAD");
        const headStat = await lstat(headPath).catch(() => null);
        const headRaw = headStat?.isFile()
          ? await readFile(headPath, "utf8").catch(() => null)
          : null;
        const isDetachedCommitHead = headRaw !== null && HEX_COMMIT_SHA_RE.test(headRaw.trim());
        if (!isDetachedCommitHead) {
          const symRefRes = await this.runGit(
            resolvedPath,
            ["symbolic-ref", "-q", "HEAD"],
            true,
            false,
          );
          if (symRefRes.execFailed || symRefRes.exitCode !== 1) {
            throw new Error(
              `Refusing to revert non-detached or main-repo worktree: ${resolvedPath}`,
            );
          }
        }
      } else {
        const [gitDirRes, commonDirRes, symRefRes] = await Promise.all([
          this.runGit(resolvedPath, ["rev-parse", "--git-dir"], true, false),
          this.runGit(resolvedPath, ["rev-parse", "--git-common-dir"], true, false),
          this.runGit(resolvedPath, ["symbolic-ref", "-q", "HEAD"], true, false),
        ]);
        if (
          gitDirRes.execFailed ||
          gitDirRes.exitCode !== 0 ||
          commonDirRes.execFailed ||
          commonDirRes.exitCode !== 0
        ) {
          throw new Error(`Refusing dirty-worktree revert outside git worktree: ${resolvedPath}`);
        }
        const gitDirOutput = gitDirRes.stdout.replace(/\r?\n$/, "");
        const commonDirOutput = commonDirRes.stdout.replace(/\r?\n$/, "");
        if (!gitDirOutput || !commonDirOutput) {
          throw new Error(`Refusing dirty-worktree revert outside git worktree: ${resolvedPath}`);
        }
        const gitDirPath = resolve(resolvedPath, gitDirOutput);
        const commonDirPath = resolve(resolvedPath, commonDirOutput);
        const [canonicalGitDir, canonicalCommonDir] = await Promise.all([
          realpath(gitDirPath).catch(() => gitDirPath),
          realpath(commonDirPath).catch(() => commonDirPath),
        ]);
        if (
          canonicalGitDir === canonicalCommonDir ||
          symRefRes.execFailed ||
          symRefRes.exitCode !== 1
        ) {
          throw new Error(`Refusing to revert non-detached or main-repo worktree: ${resolvedPath}`);
        }
      }

      const preserve = existing.length
        ? ["--", ...existing.map((path) => `:(exclude,literal)${path}`)]
        : [];
      const statusRes = await this.runGit(
        resolvedPath,
        ["status", "--porcelain", "--untracked-files=normal", ...preserve],
        true,
        false,
      );
      const rawStatus = statusRes.stdout.trimEnd();
      if (statusRes.execFailed || statusRes.exitCode !== 0 || rawStatus.length === 0) {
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

      const resetRes = await this.runGit(resolvedPath, ["reset", "--hard", "HEAD"], true);
      const cleanRes = await this.runGit(resolvedPath, ["clean", "-fd", ...preserve], true);
      const afterStatusRes = await this.runGit(
        resolvedPath,
        ["status", "--porcelain", "--untracked-files=normal", ...preserve],
        true,
        false,
      );
      const reverted =
        !resetRes.execFailed &&
        resetRes.exitCode === 0 &&
        !cleanRes.execFailed &&
        cleanRes.exitCode === 0 &&
        !afterStatusRes.execFailed &&
        afterStatusRes.exitCode === 0 &&
        afterStatusRes.stdout.trim() === "";

      return {
        dirty: true,
        dirtyPaths,
        reverted,
        rawStatus,
      };
    });
  }

  /** URL of the `origin` remote, or `null` when the repository has none. */
  async getOriginUrl(repoPath: string): Promise<string | null> {
    const result = await this.runGit(
      resolve(repoPath),
      ["remote", "get-url", "origin"],
      true,
      true,
      undefined,
      { timeoutMs: 1_500 },
    );
    return result.exitCode === 0 && result.stdout.length > 0 ? result.stdout : null;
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
   * Read-only git diff for Coordinator and read-only Review Worker `git_diff` MCP tool.
   * Rejects option-injected refs, path traversal, and `.git` metadata paths.
   */
  async getGitDiff(options: GitDiffOptions): Promise<GitDiffResult> {
    const repoPath = resolve(options.repoPath);
    const baseRef = options.baseRef.trim();
    const targetRef = (options.targetRef ?? "HEAD").trim() || "HEAD";
    assertSafeGitRefArg("baseRef", baseRef);
    assertSafeGitRefArg("targetRef", targetRef);
    if (
      baseRef.includes("\0") ||
      targetRef.includes("\0") ||
      baseRef.includes("..") ||
      targetRef.includes("..")
    ) {
      throw new Error("Invalid git ref: contains forbidden sequence");
    }

    let safePath: string | null = null;
    if (
      options.path !== undefined &&
      options.path.trim().length > 0 &&
      options.path.trim() !== "."
    ) {
      const rawTrimmed = options.path.trim();
      const normalized = rawTrimmed.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");
      if (rawTrimmed.startsWith("/") || rawTrimmed.includes("\0")) {
        throw new Error(`Invalid argument "path": ${JSON.stringify(options.path)}`);
      }
      if (normalized.length > 0 && normalized !== ".") {
        if (normalized.split("/").some((seg) => seg === ".." || seg === ".git" || seg === "")) {
          throw new Error(`Invalid argument "path": ${JSON.stringify(options.path)}`);
        }
        safePath = normalized;
      }
    }

    const verifyRef = async (ref: string) => {
      const verify = (type: "commit" | "tree") =>
        this.runGit(
          repoPath,
          ["--no-replace-objects", "rev-parse", "--verify", "--end-of-options", `${ref}^{${type}}`],
          true,
        );
      const commit = await verify("commit");
      return commit.exitCode === 0 ? commit : verify("tree");
    };
    const [baseVerify, targetVerify] = await Promise.all([
      verifyRef(baseRef),
      verifyRef(targetRef),
    ]);
    if (baseVerify.exitCode !== 0) {
      throw new Error(
        `Invalid baseRef "${baseRef}": ${baseVerify.stderr.trim() || "ref not found"}`,
      );
    }
    if (targetVerify.exitCode !== 0) {
      throw new Error(
        `Invalid targetRef "${targetRef}": ${targetVerify.stderr.trim() || "ref not found"}`,
      );
    }
    const baseSha = baseVerify.stdout.trim();
    const targetSha = targetVerify.stdout.trim();

    const diffArgs = [
      "--no-replace-objects",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--ignore-submodules=all",
    ];
    if (options.statOnly === true) {
      diffArgs.push("--stat");
    }
    if (safePath && isSecretRepositoryPath(safePath)) throw new Error("Protected diff path");
    const range = [baseSha, targetSha, "--", ...(safePath ? [`:(literal)${safePath}`] : [])];
    const names = await this.runGit(
      repoPath,
      [...diffArgs.filter((arg) => arg !== "--stat"), "--name-only", "-z", ...range],
      false,
      false,
    );
    if (names.stdout.includes("\uFFFD")) throw new Error("Unsupported diff filename");
    const excluded = names.stdout
      .split("\0")
      .filter(isSecretRepositoryPath)
      .map((path) => `:(exclude,literal)${path}`);
    diffArgs.push(...range, ...excluded);
    const maxBytes = Math.min(262_144, Math.max(1024, Math.floor(options.maxBytes ?? 65_536)));
    const diffRes = await this.runGitStreamCapped(repoPath, diffArgs, maxBytes, 15_000);
    if (!diffRes.truncated && diffRes.exitCode !== 0) {
      throw new Error(`git diff failed: ${diffRes.stderr.trim() || `exit ${diffRes.exitCode}`}`);
    }

    return {
      baseSha,
      targetSha,
      diff: diffRes.diff,
      truncated: diffRes.truncated,
      byteLength: diffRes.byteLength,
    };
  }

  private runGitStreamCapped(
    cwd: string,
    args: readonly string[],
    maxBytes: number,
    timeoutMs: number,
  ): Promise<{
    readonly diff: string;
    readonly truncated: boolean;
    readonly byteLength: number;
    readonly exitCode: number;
    readonly stderr: string;
  }> {
    this.onGitCommand?.(args, cwd);
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(gitExecutable(), gitArgs(args), {
        windowsHide: true,
        cwd,
        env: createIsolatedGitEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let stderrBytes = 0;
      const stderrChunks: Buffer[] = [];
      const MAX_STDERR_BYTES = 64 * 1024;
      let settled = false;
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      const scheduleForceKill = () => {
        if (killTimer !== null) return;
        killTimer = setTimeout(() => {
          killTimer = null;
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may already have exited
          }
        }, 500);
        killTimer.unref();
      };

      const timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
        scheduleForceKill();
      }, timeoutMs);
      timeoutTimer.unref();

      const clearTimers = () => {
        clearTimeout(timeoutTimer);
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
      };

      const sliceUtf8Safe = (buf: Buffer): Buffer => {
        if (buf.byteLength <= maxBytes) {
          return buf;
        }
        let leadIdx = maxBytes - 1;
        while (leadIdx > 0 && ((buf[leadIdx] ?? 0) & 0xc0) === 0x80) {
          leadIdx -= 1;
        }
        const lead = buf[leadIdx] ?? 0;
        const seqLen =
          (lead & 0x80) === 0
            ? 1
            : (lead & 0xe0) === 0xc0
              ? 2
              : (lead & 0xf0) === 0xe0
                ? 3
                : (lead & 0xf8) === 0xf0
                  ? 4
                  : 1;
        const end = leadIdx + seqLen <= maxBytes ? maxBytes : leadIdx;
        return buf.subarray(0, end);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (truncated) return;
        const remaining = maxBytes + 1 - totalBytes;
        if (remaining <= 0) {
          truncated = true;
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore
          }
          scheduleForceKill();
          return;
        }
        if (chunk.byteLength > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
          truncated = true;
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore
          }
          scheduleForceKill();
        } else {
          chunks.push(chunk);
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            truncated = true;
            try {
              child.kill("SIGTERM");
            } catch {
              // Ignore
            }
            scheduleForceKill();
          }
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return;
        const take = Math.min(chunk.byteLength, MAX_STDERR_BYTES - stderrBytes);
        stderrChunks.push(chunk.subarray(0, take));
        stderrBytes += take;
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        rejectPromise(err);
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (timedOut) {
          rejectPromise(new Error(`git diff timed out after ${timeoutMs}ms`));
          return;
        }
        const combined = Buffer.concat(chunks);
        const safeBuf = truncated ? sliceUtf8Safe(combined) : combined;
        resolvePromise({
          diff: safeBuf.toString("utf8"),
          truncated,
          byteLength: safeBuf.byteLength,
          exitCode: code ?? (truncated ? 0 : 1),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      });
    });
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

  private async pruneMergedApBranchLocked(repoPath: string, branchName: string): Promise<boolean> {
    if (!branchName.startsWith("ap/")) return false;
    assertSafeGitRefArg("pruneMergedBranchName", branchName);
    const merged = await this.runGit(
      repoPath,
      ["merge-base", "--is-ancestor", `refs/heads/${branchName}`, "HEAD"],
      true,
    );
    if (merged.exitCode !== 0) return false;
    return (await this.runGit(repoPath, ["branch", "-d", branchName], true)).exitCode === 0;
  }

  private async assertManagedResidual(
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

  private async assertUnregistered(repoPath: string, target: string) {
    const { stdout } = await this.runGit(repoPath, ["worktree", "list", "--porcelain", "-z"]);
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

  /**
   * Safely removes a managed worktree, prunes stale worktree entries, and optionally deletes
   * a managed `ap/*` branch if `branchName` is supplied.
   */
  async removeWorktree(options: RemoveWorktreeOptions): Promise<RemoveWorktreeResult> {
    const repoPath = resolve(options.repoPath);
    const lockKey = await this.resolveLockKey(repoPath, options.repoId);
    const worktreePath = resolve(options.worktreePath);

    return this.semaphores.runExclusive(lockKey, async () => {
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
        const removeRes = await this.runGit(repoPath, removeArgs, true);
        if (removeRes.exitCode === 0) {
          removed = true;
        } else {
          failure = new Error(
            `Failed to remove worktree ${worktreePath}: ${removeRes.stderr || removeRes.stdout}`,
          );
        }
      }

      await this.runGit(repoPath, ["worktree", "prune"]);

      if (guard && (await pathExists(worktreePath))) {
        if (!guard.checkpointSafe) throw new Error("Missing safety checkpoint");
        await this.assertUnregistered(repoPath, worktreePath);
        await this.assertManagedResidual(repoPath, worktreePath, guard);
        await rm(worktreePath, { recursive: true });
        removed = true;
      } else if (failure) throw failure;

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
        deletedBranch = await this.pruneMergedApBranchLocked(
          repoPath,
          options.pruneMergedBranchName,
        );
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
    const resolvedWorktreePath = options.worktreePath ? resolve(options.worktreePath) : null;

    if (resolvedWorktreePath && (await pathExists(resolvedWorktreePath))) {
      const lockKey = await this.resolveLockKey(repoPath, options.repoId);
      // Acquire Semaphore(1) ONLY while staging the temporary index to produce immutable `treeSha`;
      // release the lock before executing read-only `git diff` commands so other workers are never stalled.
      const stagedTarget = await this.semaphores.runExclusive(lockKey, async () => {
        if (!(await pathExists(resolvedWorktreePath))) {
          return null;
        }
        const [wtHeadRes, headTreeRes] = await Promise.all([
          this.runGit(resolvedWorktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], true),
          this.runGit(repoPath, ["rev-parse", "--verify", `${options.headRef}^{tree}`], true),
        ]);
        const wtHeadCommit =
          wtHeadRes.exitCode === 0 && wtHeadRes.stdout.trim().length > 0
            ? wtHeadRes.stdout.trim()
            : undefined;
        const liveSnapshot = await stageCleanWorktreeTreeUnlocked({
          worktreePath: resolvedWorktreePath,
          ...(wtHeadCommit ? { parentCommit: wtHeadCommit } : {}),
        });
        const headTreeSha = headTreeRes.exitCode === 0 ? headTreeRes.stdout.trim() : "";
        const matchesCheckpoint = headTreeSha.length > 0 && headTreeSha === liveSnapshot.treeSha;
        return {
          diffTargetRef: liveSnapshot.treeSha,
          reportedHeadRef: matchesCheckpoint ? options.headRef : liveSnapshot.treeSha,
        };
      });
      if (stagedTarget !== null) {
        return this.buildDiffFromRefs({
          repoPath,
          threadId,
          baseCommit: options.baseCommit,
          diffTargetRef: stagedTarget.diffTargetRef,
          reportedHeadRef: stagedTarget.reportedHeadRef,
          maxPatchBytes,
        });
      }
    }

    return this.buildDiffFromRefs({
      repoPath,
      threadId,
      baseCommit: options.baseCommit,
      diffTargetRef: options.headRef,
      reportedHeadRef: options.headRef,
      maxPatchBytes,
    });
  }

  private async buildDiffFromRefs(params: {
    readonly repoPath: string;
    readonly threadId: string;
    readonly baseCommit: string;
    readonly diffTargetRef: string;
    readonly reportedHeadRef: string;
    readonly maxPatchBytes: number;
  }): Promise<ThreadDiffPayload> {
    const { repoPath, threadId, baseCommit, diffTargetRef, reportedHeadRef, maxPatchBytes } =
      params;

    // Run metadata + capped unified diff in parallel to eliminate one full git diff round-trip.
    // Use Promise.allSettled so no git diff child process outlives the caller or semaphore on error.
    const hardCapBytes = maxPatchBytes + 64 * 1024;
    const [nameStatusSettled, numstatSettled, rawSettled, patchSettled] = await Promise.allSettled([
      this.runGit(
        repoPath,
        ["diff", "--name-status", "-M", "-z", baseCommit, diffTargetRef],
        false,
        false,
      ),
      this.runGit(
        repoPath,
        ["diff", "--numstat", "-M", "-z", baseCommit, diffTargetRef],
        false,
        false,
      ),
      this.runGit(
        repoPath,
        ["diff", "--raw", "--no-abbrev", "-M", "-z", baseCommit, diffTargetRef],
        false,
        false,
      ),
      this.runGitCappedStdout(
        repoPath,
        [
          "-c",
          "core.quotepath=false",
          "diff",
          "-M",
          "--no-color",
          "--no-ext-diff",
          baseCommit,
          diffTargetRef,
        ],
        hardCapBytes,
      ),
    ]);
    if (nameStatusSettled.status === "rejected") {
      throw nameStatusSettled.reason;
    }
    if (numstatSettled.status === "rejected") {
      throw numstatSettled.reason;
    }
    if (rawSettled.status === "rejected") {
      throw rawSettled.reason;
    }
    if (patchSettled.status === "rejected") {
      throw patchSettled.reason;
    }
    const nameStatusRes = nameStatusSettled.value;
    const numstatRes = numstatSettled.value;
    const rawRes = rawSettled.value;
    const patchRes = patchSettled.value;

    const nameStatusEntries = parseNameStatusZ(nameStatusRes.stdout);
    const numstatEntries = parseNumstatZ(numstatRes.stdout);
    const rawEntries = parseRawDiffZ(rawRes.stdout);

    if (nameStatusEntries.length === 0 && numstatEntries.length === 0) {
      return {
        threadId,
        baseCommit,
        headRef: reportedHeadRef,
        files: [],
        truncated: false,
      };
    }

    const numstatByPath = new Map<string, ParsedNumstatEntry>();
    for (const entry of numstatEntries) {
      numstatByPath.set(entry.path, entry);
    }
    const rawByPath = new Map<string, ParsedRawDiffEntry>();
    for (const entry of rawEntries) {
      rawByPath.set(entry.path, entry);
    }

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

      const rawMeta = rawByPath.get(meta.path) ?? rawEntries[idx];
      const binaryFields = binary
        ? {
            oldBlobOid: rawMeta?.oldBlobOid ?? null,
            newBlobOid: rawMeta?.newBlobOid ?? null,
          }
        : {};

      const entry: DiffFileEntry =
        meta.oldPath !== undefined
          ? {
              path: meta.path,
              oldPath: meta.oldPath,
              status: meta.status,
              additions,
              deletions,
              binary,
              ...binaryFields,
              patch,
            }
          : {
              path: meta.path,
              status: meta.status,
              additions,
              deletions,
              binary,
              ...binaryFields,
              patch,
            };
      files.push(entry);
    }

    return {
      threadId,
      baseCommit,
      headRef: reportedHeadRef,
      files,
      truncated,
    };
  }

  private async resolveChangedFilesAndSha(
    repoPath: string,
    baseCommit: string,
    checkpointRef: string,
    options?: { readonly noRenames?: boolean },
  ): Promise<{ readonly files: readonly string[]; readonly sha: string }> {
    assertSafeGitRefArg("baseCommit", baseCommit);
    assertSafeGitRefArg("checkpointRef", checkpointRef);

    const normalizedRepo = resolve(repoPath);
    const trimmedRef = checkpointRef.trim();
    const noRenames = options?.noRenames === true;
    const renameSuffix = noRenames ? "nr" : "r";
    let commitSha: string;
    if (HEX_COMMIT_SHA_RE.test(trimmedRef)) {
      const normalizedSha = trimmedRef.toLowerCase();
      const directKey = `${normalizedRepo}::${baseCommit}::${normalizedSha}::${renameSuffix}`;
      const directCached = this.changedFilesCache.get(directKey);
      if (directCached) {
        // Refresh LRU order
        this.changedFilesCache.delete(directKey);
        this.changedFilesCache.set(directKey, directCached);
        return { files: directCached, sha: normalizedSha };
      }
      // Still verify commit existence on cache miss before caching
      const verifyRes = await this.runGit(normalizedRepo, [
        "rev-parse",
        "--verify",
        `${trimmedRef}^{commit}`,
      ]);
      commitSha = verifyRes.stdout.trim();
    } else {
      // Always resolve symbolic refs (including refs/anyprojects/checkpoints/* which can be
      // overwritten via git update-ref) so caches stay strictly keyed by immutable commit SHAs.
      const revRes = await this.runGit(normalizedRepo, [
        "rev-parse",
        "--verify",
        `${trimmedRef}^{commit}`,
      ]);
      commitSha = revRes.stdout.trim();
    }
    const cacheKey = `${normalizedRepo}::${baseCommit}::${commitSha}::${renameSuffix}`;
    const cached = this.changedFilesCache.get(cacheKey);
    if (cached) {
      this.changedFilesCache.delete(cacheKey);
      this.changedFilesCache.set(cacheKey, cached);
      return { files: cached, sha: commitSha };
    }

    const diffArgs = noRenames
      ? ["diff", "--name-only", "--no-renames", "-z", `${baseCommit}...${commitSha}`]
      : ["diff", "--name-only", "-z", `${baseCommit}...${commitSha}`];
    const diffRes = await this.runGit(normalizedRepo, diffArgs, false, false);
    const files =
      diffRes.stdout.length === 0
        ? []
        : diffRes.stdout.split("\0").filter((entry) => entry.length > 0);
    if (this.changedFilesCache.size >= MAX_CHANGED_FILES_CACHE_ENTRIES) {
      const oldestKey = this.changedFilesCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.changedFilesCache.delete(oldestKey);
      }
    }
    this.changedFilesCache.set(cacheKey, files);
    return { files, sha: commitSha };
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
    const resolved = await this.resolveChangedFilesAndSha(repoPath, baseCommit, checkpointRef);
    return resolved.files;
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
    const lockKey = await this.resolveLockKey(repoPath, options.repoId);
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

    const [mergeConfigStamp, changedFileEntries] = await Promise.all([
      this.computeMergeConfigStamp(repoPath),
      Promise.all(
        checkpoints.map(async (cp) => {
          // Use --no-renames so a renamed file emits both old and new paths, catching
          // rename/modify conflicts against sibling threads touching the original path.
          const resolved = await this.resolveChangedFilesAndSha(
            repoPath,
            options.baseCommit,
            cp.checkpointRef,
            { noRenames: true },
          );
          return { set: new Set(resolved.files), sha: resolved.sha || null };
        }),
      ),
    ]);
    const worktreeAttrStampCache = new Map<string, Promise<string | null>>();
    const statWorktreeAttributes = (attrPath: string): Promise<string | null> => {
      let pending = worktreeAttrStampCache.get(attrPath);
      if (pending === undefined) {
        pending = stat(attrPath).then(
          (s) => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`,
          (err) => {
            const code = (err as NodeJS.ErrnoException).code;
            return code === "ENOENT" || code === "ENOTDIR" ? "absent" : null;
          },
        );
        worktreeAttrStampCache.set(attrPath, pending);
      }
      return pending;
    };
    const computeWorktreeAttributesStampForPaths = async (
      paths: readonly string[],
    ): Promise<string | null> => {
      const attrFiles = new Set<string>([join(repoPath, ".gitattributes")]);
      for (const relPath of paths) {
        let slashIdx = relPath.indexOf("/");
        while (slashIdx > 0) {
          attrFiles.add(join(repoPath, relPath.slice(0, slashIdx), ".gitattributes"));
          slashIdx = relPath.indexOf("/", slashIdx + 1);
        }
      }
      const sortedPaths = Array.from(attrFiles).sort();
      const stamps = await Promise.all(sortedPaths.map((p) => statWorktreeAttributes(p)));
      if (stamps.some((entry) => entry === null)) {
        return null;
      }
      // Hash into a fixed-length digest so mergeTreeResultCache keys stay bounded even for wide diffs.
      const digest = createHash("sha256");
      for (let idx = 0; idx < sortedPaths.length; idx += 1) {
        digest.update(sortedPaths[idx] ?? "");
        digest.update("\0");
        digest.update(stamps[idx] ?? "");
        digest.update("\0");
      }
      return digest.digest("hex");
    };

    let evaluatedPairs = 0;
    let mergeTreeCalls = 0;
    let skippedPairs = 0;

    for (let i = 0; i < checkpoints.length; i += 1) {
      const left = checkpoints[i];
      const leftEntry = changedFileEntries[i];
      if (!left || !leftEntry) {
        continue;
      }
      const leftSet = leftEntry.set;

      for (let j = i + 1; j < checkpoints.length; j += 1) {
        const right = checkpoints[j];
        const rightEntry = changedFileEntries[j];
        if (!right || !rightEntry || left.threadId === right.threadId) {
          continue;
        }
        const rightSet = rightEntry.set;

        evaluatedPairs += 1;
        const intersectingFiles: string[] = [];
        const [smallerSet, largerSet] =
          leftSet.size <= rightSet.size ? [leftSet, rightSet] : [rightSet, leftSet];
        for (const file of smallerSet) {
          if (largerSet.has(file)) {
            intersectingFiles.push(file);
          }
        }

        if (intersectingFiles.length === 0) {
          skippedPairs += 1;
          continue;
        }

        // Stamp working-tree .gitattributes along the union of both checkpoints' changed paths
        // (including rename destinations from --no-renames) so destination-dir merge attributes
        // always invalidate mergeTreeResultCache.
        const worktreeAttrStamp =
          mergeConfigStamp !== null
            ? await computeWorktreeAttributesStampForPaths([...leftSet, ...rightSet])
            : null;
        const pairCacheKey =
          mergeConfigStamp !== null && worktreeAttrStamp !== null && leftEntry.sha && rightEntry.sha
            ? leftEntry.sha <= rightEntry.sha
              ? `${repoPath}::${mergeConfigStamp}::${worktreeAttrStamp}::${leftEntry.sha}::${rightEntry.sha}`
              : `${repoPath}::${mergeConfigStamp}::${worktreeAttrStamp}::${rightEntry.sha}::${leftEntry.sha}`
            : null;
        let conflictingFiles: readonly string[] | null;
        if (pairCacheKey !== null && this.mergeTreeResultCache.has(pairCacheKey)) {
          const cachedConflict = this.mergeTreeResultCache.get(pairCacheKey) ?? null;
          this.mergeTreeResultCache.delete(pairCacheKey);
          this.mergeTreeResultCache.set(pairCacheKey, cachedConflict);
          conflictingFiles = cachedConflict;
        } else {
          mergeTreeCalls += 1;
          const mergeOutcome = await this.semaphores.runExclusive(lockKey, async () => {
            const mergeRes = await this.runGit(
              repoPath,
              [
                "merge-tree",
                "--write-tree",
                "-z",
                "--name-only",
                leftEntry.sha ?? left.checkpointRef,
                rightEntry.sha ?? right.checkpointRef,
              ],
              true,
              false,
            );
            const fields = mergeRes.stdout.split("\0");
            const hasTreeOid = HEX_COMMIT_SHA_RE.test(fields[0]?.trim() ?? "");
            if (mergeRes.exitCode === 0) {
              return {
                cacheable: !mergeRes.execFailed && hasTreeOid,
                conflicts: null as readonly string[] | null,
              };
            }
            if (mergeRes.execFailed || mergeRes.exitCode !== 1 || !hasTreeOid) {
              // Transient git spawn/signal/execution failure (e.g. EAGAIN/EMFILE/exit 128):
              // fall back conservatively for this pass without poisoning the cache.
              return { cacheable: false, conflicts: intersectingFiles as readonly string[] };
            }
            const parsed: string[] = [];
            for (let fieldIdx = 1; fieldIdx < fields.length; fieldIdx += 1) {
              const field = fields[fieldIdx] ?? "";
              if (field === "") {
                break;
              }
              parsed.push(field);
            }
            return {
              cacheable: true,
              conflicts: (parsed.length > 0 ? parsed : intersectingFiles) as readonly string[],
            };
          });
          conflictingFiles = mergeOutcome.conflicts;
          if (pairCacheKey !== null && mergeOutcome.cacheable) {
            if (this.mergeTreeResultCache.size >= MAX_CHANGED_FILES_CACHE_ENTRIES) {
              const oldestKey = this.mergeTreeResultCache.keys().next().value;
              if (oldestKey !== undefined) {
                this.mergeTreeResultCache.delete(oldestKey);
              }
            }
            this.mergeTreeResultCache.set(pairCacheKey, conflictingFiles);
          }
        }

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

  /**
   * Computes a lightweight filesystem stamp over git config & attributes files that can alter
   * `git merge-tree` behavior (e.g. `.git/info/attributes`, custom merge drivers in `.git/config`
   * or user/system configs). Returns `null` (fail-closed, skip cache) on unexpected layouts/errors.
   */
  private async computeMergeConfigStamp(repoPath: string): Promise<string | null> {
    const fast = await resolveGitPathsFast(repoPath);
    if (fast === null) {
      return null;
    }
    const home = process.env["HOME"] || homedir();
    const xdgConfigHome = process.env["XDG_CONFIG_HOME"] || join(home, ".config");
    const repoConfigPaths = [join(fast.commonDir, "config"), join(fast.gitDir, "config.worktree")];
    const repoAttrPaths = [join(fast.commonDir, "info", "attributes")];
    const externalConfigPaths: string[] = [];
    if (process.env["GIT_CONFIG_GLOBAL"]) {
      externalConfigPaths.push(process.env["GIT_CONFIG_GLOBAL"]);
    } else if (home) {
      externalConfigPaths.push(join(home, ".gitconfig"), join(xdgConfigHome, "git", "config"));
    }
    const noSystemConfig = process.env["GIT_CONFIG_NOSYSTEM"];
    const noSystemAttr = process.env["GIT_ATTR_NOSYSTEM"];
    const checkSystemConfig = noSystemConfig !== "1" && noSystemConfig !== "true";
    const checkSystemAttr = noSystemAttr !== "1" && noSystemAttr !== "true";
    const systemEtcDirs =
      (checkSystemConfig && !process.env["GIT_CONFIG_SYSTEM"]) || checkSystemAttr
        ? await resolveSystemGitEtcDirs()
        : [];
    if (systemEtcDirs === null) {
      return null;
    }
    if (checkSystemConfig) {
      if (process.env["GIT_CONFIG_SYSTEM"]) {
        externalConfigPaths.push(process.env["GIT_CONFIG_SYSTEM"]);
      } else {
        for (const etcDir of systemEtcDirs) {
          externalConfigPaths.push(join(etcDir, "gitconfig"));
        }
      }
    }
    const externalAttrPaths: string[] = xdgConfigHome
      ? [join(xdgConfigHome, "git", "attributes")]
      : [];
    if (checkSystemAttr) {
      for (const etcDir of systemEtcDirs) {
        externalAttrPaths.push(join(etcDir, "gitattributes"));
      }
    }

    const statStamp = async (filePath: string, strict: boolean): Promise<string | null> => {
      try {
        const s = await stat(filePath);
        return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR" || (!strict && code === "EACCES")) {
          return "absent";
        }
        return null;
      }
    };

    const [repoConfigStamps, repoAttrStamps, externalConfigStamps, externalAttrStamps] =
      await Promise.all([
        Promise.all(repoConfigPaths.map((p) => statStamp(p, true))),
        Promise.all(repoAttrPaths.map((p) => statStamp(p, true))),
        Promise.all(externalConfigPaths.map((p) => statStamp(p, false))),
        Promise.all(externalAttrPaths.map((p) => statStamp(p, false))),
      ]);
    const allStamps = [
      ...repoConfigStamps,
      ...repoAttrStamps,
      ...externalConfigStamps,
      ...externalAttrStamps,
    ];
    if (allStamps.some((entry) => entry === null)) {
      return null;
    }

    // If any local, worktree, global, or system git config delegates to external attributes or
    // included config files whose targets are not tracked above, bypass cross-call caching fail-closed.
    const existingConfigPaths: string[] = [];
    for (let i = 0; i < repoConfigPaths.length; i += 1) {
      const p = repoConfigPaths[i];
      if (p && repoConfigStamps[i] !== "absent") {
        existingConfigPaths.push(p);
      }
    }
    for (let i = 0; i < externalConfigPaths.length; i += 1) {
      const p = externalConfigPaths[i];
      if (p && externalConfigStamps[i] !== "absent") {
        existingConfigPaths.push(p);
      }
    }
    const configBodies = await Promise.all(
      existingConfigPaths.map((p) => readFile(p, "utf8").catch(() => null)),
    );
    for (const cfg of configBodies) {
      if (
        cfg === null ||
        /\battributesfile\s*=|\[include(?:If)?[\s"\]]|\[merge\s+"[^"]+"\]|\bdriver\s*=/i.test(cfg)
      ) {
        return null;
      }
    }

    const envFlags = `${process.env["GIT_CONFIG_PARAMETERS"] ?? ""}|${process.env["GIT_CONFIG_COUNT"] ?? ""}|${process.env["GIT_ATTR_NOSYSTEM"] ?? ""}`;
    return createHash("sha256")
      .update(allStamps.join(","))
      .update("\0")
      .update(envFlags)
      .digest("hex");
  }
}
