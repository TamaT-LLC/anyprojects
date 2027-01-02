import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { childEnv } from "../runtime/windows-tools.js";
import { execGit, gitArgs, gitExecutable } from "./git-command.js";

const SAFE_REF_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export const CHECKPOINT_REF_PREFIX = "refs/anyprojects/checkpoints";
export const VERIFIED_REF_PREFIX = "refs/anyprojects/verified";
export const PR_HEAD_REF_PREFIX = "refs/anyprojects/pr-heads";
export const BASE_COMMIT_MARKER = "anyprojects-base-commit";
export const MERGE_PARENT_MARKER = "anyprojects-merge-parent";
export const MERGE_CONFLICTS_MARKER = "anyprojects-merge-conflicts.json";
export const SETUP_ARTIFACTS_MARKER = "anyprojects-setup-artifacts.json";
export const SETUP_STATUS_MARKER = "anyprojects-setup-status.json";

export type VerificationAdoptGateErrorCode =
  | "UNVERIFIED_RUN"
  | "NOT_ADOPTABLE"
  | "STALE_HEAD_TREE"
  | "STALE_BASE"
  | "STALE_REMOTE_BASE"
  | "STALE_SPEC"
  | "LOCKED_TESTS_TOUCHED"
  | "BASE_BRANCH_NOT_LOCAL"
  | "MISSING_CHECKPOINT";

export class VerificationAdoptGateError extends Error {
  readonly code: VerificationAdoptGateErrorCode;

  constructor(code: VerificationAdoptGateErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = "VerificationAdoptGateError";
    this.code = code;
  }
}

export class MergeConflictUnresolvedError extends Error {
  readonly reason = "merge_conflict_unresolved" as const;
  readonly conflictedPaths: readonly string[];

  constructor(conflictedPaths: readonly string[], message?: string) {
    super(
      message ??
        `Merge conflict markers or unmerged entries remain in: ${conflictedPaths.join(", ")}`,
    );
    this.name = "MergeConflictUnresolvedError";
    this.conflictedPaths = conflictedPaths;
  }
}

const ISOLATED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
] as const;

const ISOLATED_GIT_ENV_KEY_SET: ReadonlySet<string> = new Set(ISOLATED_GIT_ENV_KEYS);

/**
 * Strips repository/index/per-invocation config override variables inherited from parent
 * git processes (e.g. git hooks) so commands with `-C <path>` always target `<path>`
 * while keeping normal global identity and authentication env vars intact.
 */
export function createIsolatedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const key in baseEnv) {
    if (!Object.hasOwn(baseEnv, key)) {
      continue;
    }
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (
      ISOLATED_GIT_ENV_KEY_SET.has(name) ||
      name.startsWith("GIT_CONFIG_KEY_") ||
      name.startsWith("GIT_CONFIG_VALUE_")
    ) {
      continue;
    }
    cleanEnv[key] = baseEnv[key];
  }
  return childEnv(cleanEnv);
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;
  let hasFailed = false;
  let firstError: unknown;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!hasFailed) {
        const index = nextIndex;
        if (index >= items.length) {
          return;
        }
        nextIndex += 1;
        try {
          await worker(items[index] as T, index);
        } catch (err) {
          if (!hasFailed) {
            hasFailed = true;
            firstError = err;
          }
          return;
        }
      }
    }),
  );
  if (hasFailed) {
    throw firstError;
  }
}

export function parseGitUserIdentityConfig(stdout: string): {
  readonly hasName: boolean;
  readonly hasEmail: boolean;
} {
  let lastName = "";
  let lastEmail = "";
  if (stdout.length > 0) {
    for (const record of stdout.split("\0")) {
      if (record.length === 0) {
        continue;
      }
      const nl = record.indexOf("\n");
      if (nl <= 0) {
        continue;
      }
      const key = record.slice(0, nl).toLowerCase();
      const value = record.slice(nl + 1);
      if (key === "user.name") {
        lastName = value;
      } else if (key === "user.email") {
        lastEmail = value;
      }
    }
  }
  return {
    hasName: lastName.trim().length > 0,
    hasEmail: lastEmail.trim().length > 0,
  };
}

export interface SetupArtifactRecord {
  readonly path: string;
  readonly sha256?: string | null;
  readonly gitOid?: string | null;
  readonly mode?: string | null;
}

export interface InspectedWorktreeArtifactEntry {
  readonly gitOid: string | null;
  readonly mode: string | null;
}

const DEFAULT_PATHSPEC_CHUNK_BYTES = 16 * 1024;
const DEFAULT_PATHSPEC_CHUNK_ITEMS = 100;

export function chunkPathsByByteBudget(
  paths: readonly string[],
  maxBytes = DEFAULT_PATHSPEC_CHUNK_BYTES,
  maxItems = DEFAULT_PATHSPEC_CHUNK_ITEMS,
): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const entry of paths) {
    // Include spacing, potential Win32 quoting, and NUL overhead per pathspec argument.
    const entryBytes = Buffer.byteLength(entry, "utf8") + 4;
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentBytes + entryBytes > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += entryBytes;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

async function hashBufferWithGit(worktreePath: string, content: Buffer): Promise<string | null> {
  return new Promise<string | null>((resolvePromise) => {
    const child = spawn(gitExecutable(), gitArgs(["hash-object", "--stdin"]), {
      windowsHide: true,
      cwd: worktreePath,
      env: createIsolatedGitEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    let settled = false;
    const finish = (value: string | null) => {
      if (!settled) {
        settled = true;
        resolvePromise(value);
      }
    };
    child.stdout.on("data", (d: Buffer) => outChunks.push(d));
    child.on("error", () => finish(null));
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => {
      if (code === 0) {
        const oid = Buffer.concat(outChunks).toString("utf8").trim();
        finish(oid.length > 0 ? oid : null);
      } else {
        finish(null);
      }
    });
    child.stdin.end(content);
  });
}

export async function inspectWorktreeArtifactEntries(
  worktreePath: string,
  paths: readonly string[],
): Promise<Map<string, InspectedWorktreeArtifactEntry>> {
  const result = new Map<string, InspectedWorktreeArtifactEntry>();
  const regularFiles: string[] = [];
  const regularModes = new Map<string, string>();
  const fileModeRes = await runGit(
    worktreePath,
    ["config", "--type=bool", "--get", "core.filemode"],
    undefined,
    true,
  );
  const useFileMode =
    fileModeRes.exitCode === 0
      ? fileModeRes.stdout.trim() !== "false"
      : process.platform !== "win32";
  const existingIndexModes = new Map<string, string>();
  type InspectedStatOutcome =
    | { readonly kind: "symlink"; readonly gitOid: string | null }
    | { readonly kind: "file"; readonly mode: string | null }
    | { readonly kind: "absent" };
  const outcomes = new Array<InspectedStatOutcome>(paths.length);

  await runWithConcurrency(paths, 8, async (relPath, index) => {
    try {
      const absPath = join(worktreePath, relPath);
      const st = await lstat(absPath);
      if (st.isSymbolicLink()) {
        const targetBuf = await readlink(absPath, { encoding: "buffer" });
        outcomes[index] = {
          kind: "symlink",
          gitOid: await hashBufferWithGit(worktreePath, targetBuf),
        };
      } else if (st.isFile()) {
        // Git determines executable mode solely from the owner execute bit when core.filemode is enabled.
        outcomes[index] = {
          kind: "file",
          mode: useFileMode ? ((st.mode & 0o100) !== 0 ? "100755" : "100644") : null,
        };
      } else {
        outcomes[index] = { kind: "absent" };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        outcomes[index] = { kind: "absent" };
      } else {
        throw err;
      }
    }
  });

  for (let index = 0; index < paths.length; index += 1) {
    const relPath = paths[index] as string;
    const outcome = outcomes[index];
    if (!outcome || outcome.kind === "absent") {
      result.set(relPath, { gitOid: null, mode: null });
    } else if (outcome.kind === "symlink") {
      result.set(relPath, { gitOid: outcome.gitOid, mode: "120000" });
    } else {
      regularFiles.push(relPath);
      if (outcome.mode !== null) {
        regularModes.set(relPath, outcome.mode);
      }
    }
  }
  if (!useFileMode && regularFiles.length > 0) {
    for (const chunk of chunkPathsByByteBudget(regularFiles)) {
      const lsRes = await runGit(
        worktreePath,
        ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...chunk],
        undefined,
        true,
      );
      if (lsRes.exitCode === 0) {
        for (const [path, entry] of parseStagedIndexEntries(lsRes.stdout)) {
          existingIndexModes.set(path, entry.mode);
        }
      }
    }
    for (const relPath of regularFiles) {
      regularModes.set(relPath, existingIndexModes.get(relPath) ?? "100644");
    }
  }
  for (const chunk of chunkPathsByByteBudget(regularFiles)) {
    const batchRes = await runGit(worktreePath, ["hash-object", "--", ...chunk], undefined, true);
    const lines =
      batchRes.exitCode === 0
        ? batchRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
        : [];
    if (batchRes.exitCode === 0 && lines.length === chunk.length) {
      for (let i = 0; i < chunk.length; i += 1) {
        const p = chunk[i];
        const oid = lines[i];
        if (p && oid) {
          result.set(p, { gitOid: oid, mode: regularModes.get(p) ?? "100644" });
        }
      }
      continue;
    }
    for (const p of chunk) {
      const singleRes = await runGit(worktreePath, ["hash-object", "--", p], undefined, true);
      const oid = singleRes.exitCode === 0 ? singleRes.stdout.trim() : "";
      result.set(p, {
        gitOid: oid.length > 0 ? oid : null,
        mode: regularModes.get(p) ?? "100644",
      });
    }
  }
  return result;
}

export async function computeGitBlobOids(
  worktreePath: string,
  paths: readonly string[],
): Promise<Map<string, string | null>> {
  const inspected = await inspectWorktreeArtifactEntries(worktreePath, paths);
  const result = new Map<string, string | null>();
  for (const [p, entry] of inspected) {
    result.set(p, entry.gitOid);
  }
  return result;
}

export async function computeFileFingerprint(absPath: string): Promise<string | null> {
  try {
    const st = await lstat(absPath);
    if (st.isSymbolicLink()) {
      const target = await readlink(absPath);
      return `symlink:${createHash("sha256").update(target, "utf8").digest("hex")}`;
    }
    if (st.isFile()) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(absPath)) {
        hash.update(chunk);
      }
      return hash.digest("hex");
    }
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

const SETUP_ARTIFACT_CACHE_MAX_ENTRIES = 64;
const setupArtifactRecordCache = new Map<
  string,
  {
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly size: bigint;
    readonly ino: bigint;
    readonly strictValid: boolean;
    readonly records: readonly SetupArtifactRecord[];
  }
>();

const COMMIT_IDENTITY_CACHE_TTL_MS = 30_000;
const COMMIT_IDENTITY_CACHE_MAX_ENTRIES = 128;

export async function readWorktreeSetupArtifactRecordsFromGitDir(
  gitDir: string,
  options?: { readonly strict?: boolean },
): Promise<readonly SetupArtifactRecord[]> {
  const markerPath = join(gitDir, SETUP_ARTIFACTS_MARKER);
  let fileStat: {
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly size: bigint;
    readonly ino: bigint;
  };
  try {
    fileStat = await stat(markerPath, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    setupArtifactRecordCache.delete(markerPath);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    if (options?.strict) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to read setup artifacts marker ${markerPath}: ${msg}`);
    }
    return [];
  }

  const cached = setupArtifactRecordCache.get(markerPath);
  if (
    cached &&
    cached.mtimeNs === fileStat.mtimeNs &&
    cached.ctimeNs === fileStat.ctimeNs &&
    cached.size === fileStat.size &&
    cached.ino === fileStat.ino &&
    (!options?.strict || cached.strictValid)
  ) {
    setupArtifactRecordCache.delete(markerPath);
    setupArtifactRecordCache.set(markerPath, cached);
    return cached.records;
  }

  let raw: string;
  try {
    raw = await readFile(markerPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    setupArtifactRecordCache.delete(markerPath);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    if (options?.strict) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to read setup artifacts marker ${markerPath}: ${msg}`);
    }
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (options?.strict) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to parse setup artifacts marker ${markerPath}: ${msg}`);
    }
    return [];
  }
  if (!Array.isArray(parsed)) {
    if (options?.strict) {
      throw new Error(`Malformed setup artifacts marker ${markerPath}: expected JSON array`);
    }
    return [];
  }
  let strictValid = true;
  const records: SetupArtifactRecord[] = [];
  for (const item of parsed) {
    if (typeof item === "string" && item.length > 0) {
      records.push({ path: item });
      continue;
    }
    if (
      item !== null &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      typeof (item as { path?: unknown }).path === "string" &&
      (item as { path: string }).path.length > 0
    ) {
      const rawHash = (item as { sha256?: unknown }).sha256;
      if (rawHash !== undefined && rawHash !== null && typeof rawHash !== "string") {
        if (options?.strict) {
          throw new Error(`Malformed setup artifacts marker ${markerPath}: invalid sha256 field`);
        }
        strictValid = false;
        continue;
      }
      const rawGitOid = (item as { gitOid?: unknown }).gitOid;
      if (rawGitOid !== undefined && rawGitOid !== null && typeof rawGitOid !== "string") {
        if (options?.strict) {
          throw new Error(`Malformed setup artifacts marker ${markerPath}: invalid gitOid field`);
        }
        strictValid = false;
        continue;
      }
      const rawMode = (item as { mode?: unknown }).mode;
      if (rawMode !== undefined && rawMode !== null && typeof rawMode !== "string") {
        if (options?.strict) {
          throw new Error(`Malformed setup artifacts marker ${markerPath}: invalid mode field`);
        }
        strictValid = false;
        continue;
      }
      records.push({
        path: (item as { path: string }).path,
        ...(rawHash !== undefined ? { sha256: rawHash as string | null } : {}),
        ...(rawGitOid !== undefined ? { gitOid: rawGitOid as string | null } : {}),
        ...(rawMode !== undefined ? { mode: rawMode as string | null } : {}),
      });
      continue;
    }
    if (options?.strict) {
      throw new Error(
        `Malformed setup artifacts marker ${markerPath}: expected array of non-empty paths or artifact records`,
      );
    }
    strictValid = false;
  }
  if (setupArtifactRecordCache.size >= SETUP_ARTIFACT_CACHE_MAX_ENTRIES) {
    const oldest = setupArtifactRecordCache.keys().next().value;
    if (oldest !== undefined) {
      setupArtifactRecordCache.delete(oldest);
    }
  }
  setupArtifactRecordCache.set(markerPath, {
    mtimeNs: fileStat.mtimeNs,
    ctimeNs: fileStat.ctimeNs,
    size: fileStat.size,
    ino: fileStat.ino,
    strictValid,
    records,
  });
  return records;
}

export async function readWorktreeSetupArtifactsFromGitDir(
  gitDir: string,
  options?: { readonly strict?: boolean },
): Promise<readonly string[]> {
  const records = await readWorktreeSetupArtifactRecordsFromGitDir(gitDir, options);
  return records.map((record) => record.path);
}

export interface StagedIndexEntry {
  readonly mode: string;
  readonly oid: string;
}

export type StagedGitRunner = (
  args: readonly string[],
) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;

export function parseStagedIndexEntries(stdout: string): Map<string, StagedIndexEntry> {
  const entries = new Map<string, StagedIndexEntry>();
  if (stdout.length === 0) {
    return entries;
  }
  for (const record of stdout.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const tabIdx = record.indexOf("\t");
    if (tabIdx <= 0) {
      continue;
    }
    const meta = record.slice(0, tabIdx).trim().split(/\s+/);
    const mode = meta[0] ?? "";
    const oid = meta[1] ?? "";
    const filePath = record.slice(tabIdx + 1);
    if (mode.length > 0 && oid.length > 0 && filePath.length > 0) {
      entries.set(filePath, { mode, oid });
    }
  }
  return entries;
}

async function readStagedBlobSha256(
  worktreePath: string,
  entry: StagedIndexEntry,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(gitExecutable(), gitArgs(["cat-file", "blob", entry.oid]), {
      windowsHide: true,
      cwd: worktreePath,
      env: createIsolatedGitEnv(gitEnv ?? process.env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const hash = createHash("sha256");
    let stderrText = "";
    let settled = false;
    child.stdout.on("data", (chunk: Buffer) => {
      hash.update(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrText.length < 4096) {
        stderrText += chunk.toString("utf8");
      }
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        rejectPromise(err);
      }
    });
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      if (code !== 0) {
        rejectPromise(
          new Error(
            `git cat-file blob ${entry.oid} failed with exit code ${String(code)}: ${stderrText.trim()}`,
          ),
        );
        return;
      }
      const digest = hash.digest("hex");
      resolvePromise(entry.mode === "120000" ? `symlink:${digest}` : digest);
    });
  });
}

export function findDivergentStagedWorktreePaths(
  porcelainStdout: string,
  ignorePaths?: ReadonlySet<string>,
): string[] {
  const divergent = new Set<string>();
  const stagedDeleted = new Set<string>();
  const untracked = new Set<string>();
  const isNul = porcelainStdout.includes("\0");
  const tokens = isNul ? porcelainStdout.split("\0") : porcelainStdout.split(/\r?\n/);

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) {
      continue;
    }
    const x = token[0] ?? " ";
    const y = token[1] ?? " ";
    const entryPath = token.slice(3);
    if (isNul && (x === "R" || x === "C")) {
      const origPath = tokens[i + 1];
      i += 1;
      if (origPath) {
        stagedDeleted.add(origPath);
      }
    }
    const indexChanged = x !== " " && x !== "?" && x !== "!";
    const worktreeChanged = y !== " " && y !== "?" && y !== "!";
    if (indexChanged && worktreeChanged) {
      divergent.add(entryPath);
    }
    if (x === "D") {
      stagedDeleted.add(entryPath);
    }
    if (x === "?" && y === "?") {
      untracked.add(entryPath);
    }
  }

  for (const delPath of stagedDeleted) {
    if (untracked.has(delPath)) {
      divergent.add(delPath);
      continue;
    }
    const delPrefix = `${delPath}/`;
    for (const uPath of untracked) {
      if (uPath.startsWith(delPrefix) || delPath.startsWith(`${uPath}/`)) {
        divergent.add(delPath);
        divergent.add(uPath);
      }
    }
  }

  return [...divergent].filter((p) => !ignorePaths?.has(p));
}

export async function filterUnchangedStagedSetupArtifactPaths(
  worktreePath: string,
  records: readonly SetupArtifactRecord[],
  runGitInTargetIndex: StagedGitRunner,
  gitEnv?: NodeJS.ProcessEnv,
  parentRef?: string | null,
  options?: { readonly preferSingleFullIndexScan?: boolean },
): Promise<string[]> {
  const unchanged: string[] = [];
  const fingerprinted: SetupArtifactRecord[] = records.filter(
    (record) => record.gitOid !== undefined || record.sha256 !== undefined,
  );
  if (fingerprinted.length === 0) {
    return unchanged;
  }

  const stagedEntries = new Map<string, StagedIndexEntry>();
  const pathChunks = chunkPathsByByteBudget(fingerprinted.map((r) => r.path));
  let loadedFullIndex = false;
  if (options?.preferSingleFullIndexScan === true && pathChunks.length > 1) {
    // When setup recorded thousands of paths (e.g. after package installation), a single
    // `git ls-files -s -z` filtered against an in-memory Set avoids hundreds of serial spawns.
    // Fall back to chunked scans if full-index output exceeds maxBuffer or otherwise fails.
    const res = await runGitInTargetIndex(["ls-files", "-s", "-z"]).catch(() => null);
    if (res !== null && res.exitCode === 0) {
      const fingerprintedPaths = new Set(fingerprinted.map((r) => r.path));
      const missingCheckPaths = new Set<string>();
      for (const record of fingerprinted) {
        const hasPresenceFingerprint =
          (typeof record.gitOid === "string" && record.gitOid.length > 0) ||
          (typeof record.sha256 === "string" && record.sha256.length > 0);
        if (!hasPresenceFingerprint) {
          missingCheckPaths.add(record.path);
        }
      }
      for (const [path, entry] of parseStagedIndexEntries(res.stdout)) {
        if (fingerprintedPaths.has(path)) {
          stagedEntries.set(path, entry);
          continue;
        }
        if (missingCheckPaths.size > 0) {
          let slashIdx = path.indexOf("/");
          while (slashIdx > 0) {
            if (missingCheckPaths.has(path.slice(0, slashIdx))) {
              stagedEntries.set(path, entry);
              break;
            }
            slashIdx = path.indexOf("/", slashIdx + 1);
          }
        }
      }
      loadedFullIndex = true;
    }
  }
  if (!loadedFullIndex) {
    for (const chunk of pathChunks) {
      const res = await runGitInTargetIndex([
        "--literal-pathspecs",
        "ls-files",
        "-s",
        "-z",
        "--",
        ...chunk,
      ]);
      if (res.exitCode !== 0) {
        throw new Error(
          `Failed to inspect staged setup artifacts in ${worktreePath}: ${res.stderr || res.stdout}`,
        );
      }
      for (const [path, entry] of parseStagedIndexEntries(res.stdout)) {
        stagedEntries.set(path, entry);
      }
    }
  }

  const maybeMissingFromIndex: string[] = [];
  for (const record of fingerprinted) {
    const entry = stagedEntries.get(record.path);
    const hasPresenceFingerprint =
      (typeof record.gitOid === "string" && record.gitOid.length > 0) ||
      (typeof record.sha256 === "string" && record.sha256.length > 0);
    if (!entry) {
      if (!hasPresenceFingerprint) {
        maybeMissingFromIndex.push(record.path);
      }
      continue;
    }
    const modeMatches = record.mode === undefined || entry.mode === record.mode;
    if (!modeMatches) {
      continue;
    }
    if (typeof record.gitOid === "string" && record.gitOid.length > 0) {
      if (entry.oid === record.gitOid) {
        unchanged.push(record.path);
      }
      continue;
    }
    if (typeof record.sha256 === "string" && record.sha256.length > 0) {
      const stagedSha = await readStagedBlobSha256(worktreePath, entry, gitEnv);
      if (stagedSha === record.sha256) {
        unchanged.push(record.path);
      }
    }
  }

  const unchangedSet = new Set(unchanged);
  const remainingStagedDirPrefixes = new Set<string>();
  for (const stagedPath of stagedEntries.keys()) {
    if (unchangedSet.has(stagedPath)) {
      continue;
    }
    let slashIdx = stagedPath.indexOf("/");
    while (slashIdx > 0) {
      remainingStagedDirPrefixes.add(stagedPath.slice(0, slashIdx));
      slashIdx = stagedPath.indexOf("/", slashIdx + 1);
    }
  }
  const missingFromIndex = maybeMissingFromIndex.filter(
    (relPath) => !remainingStagedDirPrefixes.has(relPath),
  );

  if (missingFromIndex.length > 0 && typeof parentRef === "string" && parentRef.length > 0) {
    const ancestors = new Set<string>();
    for (const relPath of missingFromIndex) {
      let slashIdx = relPath.indexOf("/");
      while (slashIdx > 0) {
        ancestors.add(relPath.slice(0, slashIdx));
        slashIdx = relPath.indexOf("/", slashIdx + 1);
      }
    }
    const stagedAncestorFiles = new Set<string>();
    if (ancestors.size > 0) {
      for (const chunk of chunkPathsByByteBudget([...ancestors])) {
        const ancRes = await runGitInTargetIndex([
          "--literal-pathspecs",
          "ls-files",
          "-s",
          "-z",
          "--",
          ...chunk,
        ]);
        if (ancRes.exitCode !== 0) {
          throw new Error(
            `Failed to inspect staged ancestor paths in ${worktreePath}: ${ancRes.stderr || ancRes.stdout}`,
          );
        }
        for (const [stagedPath] of parseStagedIndexEntries(ancRes.stdout)) {
          if (ancestors.has(stagedPath)) {
            stagedAncestorFiles.add(stagedPath);
          }
        }
      }
    }
    const eligibleMissing = missingFromIndex.filter((relPath) => {
      if (stagedAncestorFiles.size === 0) {
        return true;
      }
      let slashIdx = relPath.indexOf("/");
      while (slashIdx > 0) {
        if (stagedAncestorFiles.has(relPath.slice(0, slashIdx))) {
          return false;
        }
        slashIdx = relPath.indexOf("/", slashIdx + 1);
      }
      return true;
    });
    for (const chunk of chunkPathsByByteBudget(eligibleMissing)) {
      const missingSet = new Set(chunk);
      const treeRes = await runGitInTargetIndex([
        "--literal-pathspecs",
        "ls-tree",
        "--name-only",
        "-r",
        "-z",
        parentRef,
        "--",
        ...chunk,
      ]);
      if (treeRes.exitCode !== 0) {
        throw new Error(
          `Failed to inspect parent tree ${parentRef} in ${worktreePath}: ${treeRes.stderr || treeRes.stdout}`,
        );
      }
      for (const entry of treeRes.stdout.split("\0")) {
        if (missingSet.has(entry)) {
          unchanged.push(entry);
        }
      }
    }
  }
  return unchanged;
}

export function buildCheckpointRefName(threadId: string, turnId: string): string {
  assertSafeRefSegment("threadId", threadId);
  assertSafeRefSegment("turnId", turnId);
  return `${CHECKPOINT_REF_PREFIX}/${threadId}/${turnId}`;
}

export function buildVerifiedRefName(threadId: string, runId: string): string {
  assertSafeRefSegment("threadId", threadId);
  assertSafeRefSegment("runId", runId);
  return `${VERIFIED_REF_PREFIX}/${threadId}/${runId}`;
}

export function buildPrHeadRefName(threadId: string): string {
  assertSafeRefSegment("threadId", threadId);
  return `${PR_HEAD_REF_PREFIX}/${threadId}`;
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
  private readonly queue: Array<{ readonly resolve: () => void }> = [];

  constructor(permits = 1) {
    if (permits < 1) {
      throw new RangeError("Semaphore permits must be >= 1");
    }
    this.permits = permits;
  }

  get busy(): boolean {
    return this.permits === 0;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Semaphore acquire aborted");
    }
    if (this.permits > 0) {
      this.permits -= 1;
      return this.createRelease();
    }
    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const waiter = {
        resolve: () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve(this.createRelease());
        },
      };
      const onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        const idx = this.queue.indexOf(waiter);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        reject(
          signal?.reason instanceof Error ? signal.reason : new Error("Semaphore acquire aborted"),
        );
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }

  async runExclusive<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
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
        next.resolve();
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

  runExclusive<T>(repoId: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.get(repoId).runExclusive(fn, signal);
  }
}

export const defaultRepoSemaphorePool = new RepoSemaphorePool();

export interface StageCleanWorktreeTreeOptions {
  readonly worktreePath: string;
  readonly repoId?: string;
  readonly parentCommit?: string;
  readonly semaphores?: RepoSemaphorePool;
  readonly rejectDivergentStagedChanges?: boolean;
  readonly rejectDivergentMessagePrefix?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface StageCleanWorktreeTreeResult {
  readonly treeSha: string;
  readonly hasUncommittedChanges: boolean;
}

async function atomicWriteTextFile(targetPath: string, content: string): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function unstageSetupArtifactsInTargetIndex(params: {
  readonly worktreePath: string;
  readonly gitDir: string;
  readonly indexEnv: NodeJS.ProcessEnv;
  readonly parentCommit?: string | null;
  readonly preferSingleFullIndexScan?: boolean;
  readonly runGitInIndex: StagedGitRunner;
}): Promise<void> {
  const setupRecords = await readWorktreeSetupArtifactRecordsFromGitDir(params.gitDir, {
    strict: true,
  });
  if (setupRecords.length === 0) {
    return;
  }
  const setupArtifacts = await filterUnchangedStagedSetupArtifactPaths(
    params.worktreePath,
    setupRecords,
    params.runGitInIndex,
    params.indexEnv,
    params.parentCommit ?? null,
    params.preferSingleFullIndexScan !== undefined
      ? { preferSingleFullIndexScan: params.preferSingleFullIndexScan }
      : undefined,
  );
  if (setupArtifacts.length === 0) {
    return;
  }
  for (const chunk of chunkPathsByByteBudget(setupArtifacts)) {
    const recordedPaths = new Set(chunk);
    const cachedRes = await params.runGitInIndex([
      "--literal-pathspecs",
      "ls-files",
      "--cached",
      "-z",
      "--",
      ...chunk,
    ]);
    if (cachedRes.exitCode !== 0) {
      throw new Error(
        `Failed to inspect staged setup paths in ${params.worktreePath}: ${cachedRes.stderr || cachedRes.stdout}`,
      );
    }
    const pathSet = new Set(
      cachedRes.stdout.split("\0").filter((entry) => recordedPaths.has(entry)),
    );
    if (params.parentCommit) {
      const parentTreeRes = await params.runGitInIndex([
        "--literal-pathspecs",
        "ls-tree",
        "--name-only",
        "-r",
        "-z",
        params.parentCommit,
        "--",
        ...chunk,
      ]);
      if (parentTreeRes.exitCode !== 0) {
        throw new Error(
          `Failed to inspect parent tree ${params.parentCommit} in ${params.worktreePath}: ${parentTreeRes.stderr || parentTreeRes.stdout}`,
        );
      }
      for (const entry of parentTreeRes.stdout.split("\0")) {
        if (recordedPaths.has(entry)) {
          pathSet.add(entry);
        }
      }
    }
    const pathsToRestore = [...pathSet];
    if (pathsToRestore.length === 0) {
      continue;
    }
    const restoreRes = params.parentCommit
      ? await params.runGitInIndex([
          "--literal-pathspecs",
          "reset",
          "-q",
          params.parentCommit,
          "--",
          ...pathsToRestore,
        ])
      : await params.runGitInIndex([
          "--literal-pathspecs",
          "rm",
          "--cached",
          "--ignore-unmatch",
          "-q",
          "--",
          ...pathsToRestore,
        ]);
    if (restoreRes.exitCode !== 0) {
      throw new Error(
        `Failed to exclude setup artifacts in ${params.worktreePath}: ${restoreRes.stderr || restoreRes.stdout}`,
      );
    }
  }
}

export async function stageCleanWorktreeTreeUnlocked(
  options: Omit<StageCleanWorktreeTreeOptions, "semaphores" | "repoId">,
): Promise<StageCleanWorktreeTreeResult> {
  const worktreePath = resolve(options.worktreePath);
  const baseEnv = createIsolatedGitEnv();
  const statusRes = await runGit(
    worktreePath,
    ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    baseEnv,
    true,
    false,
    options.signal,
    options.timeoutMs,
  );
  if (statusRes.exitCode !== 0) {
    throw new Error(
      `Failed to inspect worktree ${worktreePath}: ${statusRes.stderr || statusRes.stdout}`,
    );
  }
  if (statusRes.stdout.replace(/\0/g, "").trim().length === 0) {
    const baseTreeRef = options.parentCommit ? `${options.parentCommit}^{tree}` : "HEAD^{tree}";
    const treeRes = await runGit(
      worktreePath,
      ["rev-parse", "--verify", baseTreeRef],
      baseEnv,
      true,
      true,
      options.signal,
      options.timeoutMs,
    );
    if (treeRes.exitCode !== 0 || treeRes.stdout.trim().length === 0) {
      throw new Error(`Failed to resolve clean worktree tree in ${worktreePath}`);
    }
    return { treeSha: treeRes.stdout.trim(), hasUncommittedChanges: false };
  }

  const fastPaths = await resolveGitPathsFast(worktreePath);
  let realIndexPath = fastPaths?.indexPath ?? null;
  let gitDir = fastPaths?.gitDir ?? null;
  if (realIndexPath === null || gitDir === null) {
    const [indexPathRes, gitDirRes] = await Promise.all([
      runGit(
        worktreePath,
        ["rev-parse", "--git-path", "index"],
        baseEnv,
        false,
        true,
        options.signal,
        options.timeoutMs,
      ),
      runGit(
        worktreePath,
        ["rev-parse", "--git-dir"],
        baseEnv,
        false,
        true,
        options.signal,
        options.timeoutMs,
      ),
    ]);
    realIndexPath = isAbsolute(indexPathRes.stdout)
      ? indexPathRes.stdout
      : resolve(worktreePath, indexPathRes.stdout);
    gitDir = isAbsolute(gitDirRes.stdout)
      ? gitDirRes.stdout
      : resolve(worktreePath, gitDirRes.stdout);
  }

  let resolvedParent = options.parentCommit;
  if (!resolvedParent) {
    const headRes = await runGit(
      worktreePath,
      ["rev-parse", "--verify", "HEAD^{commit}"],
      baseEnv,
      true,
      true,
      options.signal,
      options.timeoutMs,
    );
    resolvedParent = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined;
  }

  if (options.rejectDivergentStagedChanges) {
    const setupRecords = await readWorktreeSetupArtifactRecordsFromGitDir(gitDir, {
      strict: true,
    });
    const unchangedSetup =
      setupRecords.length > 0
        ? new Set(
            await filterUnchangedStagedSetupArtifactPaths(
              worktreePath,
              setupRecords,
              (args) =>
                runGit(worktreePath, args, baseEnv, true, false, options.signal, options.timeoutMs),
              baseEnv,
              resolvedParent ?? null,
            ),
          )
        : undefined;
    const divergent = findDivergentStagedWorktreePaths(statusRes.stdout, unchangedSetup);
    if (divergent.length > 0) {
      const prefix =
        options.rejectDivergentMessagePrefix ?? `Cannot adopt worktree ${worktreePath}`;
      throw new Error(
        `${prefix}: staged index changes differ from the working tree (${divergent.join(", ")}); commit or unstage them before adopting`,
      );
    }
  }

  const tmpDir = await mkdtemp(join(tmpdir(), "anyprojects-wt-tree-"));
  const tmpIndexPath = join(tmpDir, "index");
  try {
    await copyIndexPreservingRacyCheck(realIndexPath, tmpIndexPath);
    const tempEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      GIT_INDEX_FILE: tmpIndexPath,
    };
    await runGit(
      worktreePath,
      ["add", "-A"],
      tempEnv,
      false,
      true,
      options.signal,
      options.timeoutMs,
    );
    await unstageSetupArtifactsInTargetIndex({
      worktreePath,
      gitDir,
      indexEnv: tempEnv,
      parentCommit: resolvedParent ?? null,
      preferSingleFullIndexScan: true,
      runGitInIndex: (args) =>
        runGit(worktreePath, args, tempEnv, true, false, options.signal, options.timeoutMs),
    });
    const stagedTreeRes = await runGit(
      worktreePath,
      ["write-tree"],
      tempEnv,
      false,
      true,
      options.signal,
      options.timeoutMs,
    );
    return { treeSha: stagedTreeRes.stdout.trim(), hasUncommittedChanges: true };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Stages the worktree into a temporary `GIT_INDEX_FILE` under the repository's `Semaphore(1)`,
 * excluding unchanged `worktreeSetupScript` artifacts, and returns the resulting tree hash.
 */
export async function stageCleanWorktreeTree(
  options: StageCleanWorktreeTreeOptions,
): Promise<StageCleanWorktreeTreeResult> {
  const worktreePath = resolve(options.worktreePath);
  const semaphores = options.semaphores ?? defaultRepoSemaphorePool;
  const lockKey = await resolvePhysicalRepoLockKey(worktreePath, options.repoId ?? worktreePath, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  return semaphores.runExclusive(
    lockKey,
    () => stageCleanWorktreeTreeUnlocked(options),
    options.signal,
  );
}

/**
 * Computes the live worktree tree SHA under per-repo `Semaphore(1)` using the exact same
 * setup-script artifact exclusions as checkpoint creation.
 */
export async function computeLiveWorktreeTreeHash(
  options: StageCleanWorktreeTreeOptions,
): Promise<string> {
  const res = await stageCleanWorktreeTree(options);
  return res.treeSha;
}

export interface GitExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly execFailed?: boolean;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  allowNonZero = false,
  trimOutput = true,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execGit(args, {
      cwd,
      env: env ?? createIsolatedGitEnv(),
      maxBuffer: 32 * 1024 * 1024,
      ...(signal ? { signal } : {}),
      ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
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
      signal?.aborted ||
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

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies a real Git index file to a temporary `GIT_INDEX_FILE` path while flooring its mtime
 * to the whole-second timestamp of the original index so copying onto a newer timestamp never
 * defeats Git's racy-git check for same-second, same-size edits.
 */
export async function copyIndexPreservingRacyCheck(src: string, dest: string): Promise<void> {
  const indexStat = await stat(src).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  });
  if (!indexStat) {
    return;
  }
  try {
    await copyFile(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw err;
  }
  const floorSec = Math.floor(indexStat.mtimeMs / 1000);
  await utimes(dest, floorSec, floorSec);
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
  readonly secondParentSha?: string | null;
}

export type CreateCheckpointCheckedResult =
  | ({ readonly ok: true } & CheckpointResult)
  | {
      readonly ok: false;
      readonly reason: "merge_conflict_unresolved";
      readonly conflictedPaths: readonly string[];
    };

export interface CaptureManualCheckpointOptions {
  readonly repoId: string;
  readonly worktreePath: string;
  readonly threadId: string;
  readonly runId: string;
  readonly latestCheckpointRef?: string | null;
  readonly message?: string;
}

export type CaptureManualCheckpointResult =
  | {
      readonly ok: true;
      readonly captured: boolean;
      readonly checkpointRef: string;
      readonly commitSha: string;
      readonly treeSha: string;
      readonly secondParentSha: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: "merge_conflict_unresolved";
      readonly conflictedPaths: readonly string[];
    };

export interface PrepareWorktreeBaseMergeOptions {
  readonly repoId: string;
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly threadId: string;
  readonly newBaseSha: string;
  readonly latestCheckpointRef?: string | null;
  readonly checkpointTurnId?: string;
  readonly message?: string;
  readonly semaphores?: RepoSemaphorePool;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface PrepareWorktreeBaseMergeResult {
  readonly ok: true;
  readonly baseSha: string;
  readonly checkpointRef: string | null;
  readonly checkpointCommitSha: string;
  readonly capturedNewCheckpoint: boolean;
  readonly alreadyUpToDate: boolean;
  readonly hasConflicts: boolean;
  readonly conflictedPaths: readonly string[];
}

export interface CleanupThreadVerificationRefsOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly threadId: string;
  readonly includeCheckpoints?: boolean;
  readonly keepCheckpointRefs?: readonly string[];
  readonly archiveDiff?: {
    readonly safetyRef: string;
    readonly startRef: string | null;
    readonly endRef: string | null;
    readonly reviewTree: string | undefined;
  };
  readonly maintenance?: {
    readonly isIdle: () => boolean;
    readonly looseObjectThreshold?: number;
  };
  readonly semaphores?: RepoSemaphorePool;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface CleanupThreadVerificationRefsResult {
  readonly deletedRefs: readonly string[];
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

export interface ResolvePhysicalRepoLockKeyOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ResolvedGitPaths {
  readonly gitDir: string;
  readonly commonDir: string;
  readonly commonDirRealpath: string;
  readonly indexPath: string;
}

/**
 * Zero-subprocess fast path for resolving `.git` metadata directories (`gitDir`, `commonDir`, `indexPath`)
 * when `gitPath` is a repository root or linked worktree root.
 * Returns `null` for subdirectories, bare repos, symlinked `.git`, or unexpected formats so callers
 * cleanly fall back to `git rev-parse`.
 */
export async function resolveGitPathsFast(gitPath: string): Promise<ResolvedGitPaths | null> {
  let absGitPath: string;
  try {
    absGitPath = await realpath(resolve(gitPath));
  } catch {
    return null;
  }
  const dotGitPath = join(absGitPath, ".git");
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(dotGitPath);
  } catch {
    return null;
  }

  let gitDir: string;
  if (st.isDirectory()) {
    gitDir = dotGitPath;
  } else if (st.isFile()) {
    let content: string;
    try {
      content = await readFile(dotGitPath, "utf8");
    } catch {
      return null;
    }
    const body = content.replace(/[\r\n]+$/, "");
    if (body.includes("\n") || body.includes("\r")) {
      return null;
    }
    const firstLine = body.trim();
    if (!firstLine.startsWith("gitdir:")) {
      return null;
    }
    const rawTarget = firstLine.slice("gitdir:".length).trim();
    if (rawTarget.length === 0) {
      return null;
    }
    gitDir = isAbsolute(rawTarget) ? rawTarget : resolve(absGitPath, rawTarget);
  } else {
    return null;
  }

  if (!(await pathExists(join(gitDir, "HEAD")))) {
    return null;
  }

  let commonDir = gitDir;
  try {
    const commonDirBody = (await readFile(join(gitDir, "commondir"), "utf8")).replace(
      /[\r\n]+$/,
      "",
    );
    if (commonDirBody.includes("\n") || commonDirBody.includes("\r")) {
      return null;
    }
    const commonDirRaw = commonDirBody.trim();
    if (commonDirRaw.length > 0) {
      commonDir = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(gitDir, commonDirRaw);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return null;
    }
  }

  if (!(await pathExists(join(commonDir, "objects")))) {
    return null;
  }

  let commonDirRealpath: string;
  try {
    commonDirRealpath = await realpath(commonDir);
  } catch {
    return null;
  }

  return {
    gitDir,
    commonDir,
    commonDirRealpath,
    indexPath: join(gitDir, "index"),
  };
}

export async function resolvePhysicalRepoLockKey(
  gitPath: string,
  fallbackKey: string,
  options?: ResolvePhysicalRepoLockKeyOptions,
): Promise<string> {
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Git lock key resolution aborted");
  }
  const fastPaths = await resolveGitPathsFast(gitPath);
  if (fastPaths) {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Git lock key resolution aborted");
    }
    return fastPaths.commonDirRealpath;
  }
  try {
    const { stdout } = await execGit(["rev-parse", "--git-common-dir"], {
      cwd: gitPath,
      env: createIsolatedGitEnv(),
      maxBuffer: 16 * 1024 * 1024,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    });
    const raw = stdout.trim();
    if (raw.length > 0) {
      const abs = isAbsolute(raw) ? raw : resolve(gitPath, raw);
      return await realpath(abs);
    }
  } catch (err) {
    if (options?.signal?.aborted) {
      throw err;
    }
    const execErr = err as NodeJS.ErrnoException & {
      stderr?: string;
      killed?: boolean;
      name?: string;
    };
    if (
      execErr.killed === true ||
      execErr.name === "AbortError" ||
      execErr.code === "ABORT_ERR" ||
      execErr.code === "ETIMEDOUT"
    ) {
      throw new Error(
        `git rev-parse --git-common-dir aborted or timed out in ${gitPath}: ${(execErr.stderr ?? execErr.message).trim()}`,
      );
    }
    // Fall back to logical key only when path is non-git, missing, or mocked
  }
  return fallbackKey;
}

function parseUnmergedIndexPaths(lsFilesUnmergedStdout: string): string[] {
  const paths = new Set<string>();
  for (const record of lsFilesUnmergedStdout.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const tabIdx = record.indexOf("\t");
    if (tabIdx > 0) {
      const filePath = record.slice(tabIdx + 1);
      if (filePath.length > 0) {
        paths.add(filePath);
      }
    }
  }
  return [...paths];
}

function hasConflictMarkerLine(content: Buffer): boolean {
  // Skip binary payloads (NUL byte in initial bytes)
  const sampleLen = Math.min(content.byteLength, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (content[i] === 0) {
      return false;
    }
  }
  const text = content.toString("utf8");
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    // Do not flag a standalone `=======` line (e.g. Markdown setext headings); leftover opening or
    // closing conflict delimiters always flag.
    if (line.startsWith("<<<<<<< ") || line.startsWith(">>>>>>> ")) {
      return true;
    }
  }
  return false;
}

interface RecordedConflictEntry {
  readonly path: string;
  readonly hasTextMarkers: boolean;
  readonly digest: string | null;
}

async function inspectConflictEntry(
  worktreePath: string,
  relPath: string,
): Promise<RecordedConflictEntry> {
  const absPath = join(worktreePath, relPath);
  try {
    const st = await lstat(absPath);
    if (!st.isFile()) {
      return { path: relPath, hasTextMarkers: false, digest: `mode:${st.mode}` };
    }
    const buf = await readFile(absPath);
    const digest = createHash("sha256").update(buf).digest("hex");
    return { path: relPath, hasTextMarkers: hasConflictMarkerLine(buf), digest };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { path: relPath, hasTextMarkers: false, digest: null };
    }
    throw err;
  }
}

export async function scanPathsForConflictMarkers(
  worktreePath: string,
  paths: readonly string[],
): Promise<string[]> {
  const uniquePaths = [...new Set(paths)].sort();
  const flagged = new Array<boolean>(uniquePaths.length).fill(false);
  await runWithConcurrency(uniquePaths, 8, async (relPath, index) => {
    const absPath = join(worktreePath, relPath);
    try {
      const st = await lstat(absPath);
      if (!st.isFile()) {
        return;
      }
      const buf = await readFile(absPath);
      if (hasConflictMarkerLine(buf)) {
        flagged[index] = true;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return;
      }
      throw err;
    }
  });
  return uniquePaths.filter((_, index) => flagged[index] === true);
}

async function resolveWorktreeGitPaths(worktreePath: string): Promise<{
  readonly gitDir: string;
  readonly commonDirRealpath: string;
  readonly realIndexPath: string;
}> {
  const fastPaths = await resolveGitPathsFast(worktreePath);
  if (fastPaths) {
    return {
      gitDir: fastPaths.gitDir,
      commonDirRealpath: fastPaths.commonDirRealpath,
      realIndexPath: fastPaths.indexPath,
    };
  }
  const baseEnv = createIsolatedGitEnv();
  const [gitDirRes, commonDirRes, indexPathRes] = await Promise.all([
    runGit(worktreePath, ["rev-parse", "--git-dir"], baseEnv),
    runGit(worktreePath, ["rev-parse", "--git-common-dir"], baseEnv),
    runGit(worktreePath, ["rev-parse", "--git-path", "index"], baseEnv),
  ]);
  const gitDir = isAbsolute(gitDirRes.stdout)
    ? gitDirRes.stdout
    : resolve(worktreePath, gitDirRes.stdout);
  const rawCommonDir = isAbsolute(commonDirRes.stdout)
    ? commonDirRes.stdout
    : resolve(worktreePath, commonDirRes.stdout);
  const commonDirRealpath = await realpath(rawCommonDir);
  const realIndexPath = isAbsolute(indexPathRes.stdout)
    ? indexPathRes.stdout
    : resolve(worktreePath, indexPathRes.stdout);
  return { gitDir, commonDirRealpath, realIndexPath };
}

async function readActiveMergeParent(
  worktreePath: string,
  worktreeGitDir: string,
): Promise<{
  readonly secondParentSha: string | null;
  readonly recordedConflicts: readonly string[];
  readonly recordedConflictEntries: readonly RecordedConflictEntry[];
  readonly abortedMerge: boolean;
  readonly staleMarkerAlreadyMerged: boolean;
}> {
  const baseEnv = createIsolatedGitEnv();
  let markerSha: string | null = null;
  try {
    const raw = await readFile(join(worktreeGitDir, MERGE_PARENT_MARKER), "utf8");
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      const verifyRes = await runGit(
        worktreePath,
        ["rev-parse", "--verify", "--quiet", `${trimmed}^{commit}`],
        baseEnv,
        true,
      );
      if (verifyRes.exitCode !== 0 || verifyRes.stdout.trim().length === 0) {
        throw new Error(
          `Invalid ${MERGE_PARENT_MARKER} commit ${JSON.stringify(trimmed)} in ${worktreeGitDir}`,
        );
      }
      markerSha = verifyRes.stdout.trim();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw err;
    }
  }

  let mergeHeadSha: string | null = null;
  try {
    const rawMergeHead = await readFile(join(worktreeGitDir, "MERGE_HEAD"), "utf8");
    const firstLine = rawMergeHead.split(/\r?\n/)[0]?.trim() ?? "";
    if (firstLine.length > 0) {
      const verifyRes = await runGit(
        worktreePath,
        ["rev-parse", "--verify", "--quiet", `${firstLine}^{commit}`],
        baseEnv,
        true,
      );
      if (verifyRes.exitCode === 0 && verifyRes.stdout.trim().length > 0) {
        mergeHeadSha = verifyRes.stdout.trim();
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw err;
    }
  }

  let recordedConflictEntries: RecordedConflictEntry[] = [];
  try {
    const rawConflicts = await readFile(join(worktreeGitDir, MERGE_CONFLICTS_MARKER), "utf8");
    const parsed = JSON.parse(rawConflicts) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === "string" && item.length > 0) {
          recordedConflictEntries.push({ path: item, hasTextMarkers: true, digest: null });
        } else if (
          item &&
          typeof item === "object" &&
          typeof (item as { path?: unknown }).path === "string" &&
          (item as { path: string }).path.length > 0
        ) {
          const rec = item as { path: string; hasTextMarkers?: unknown; digest?: unknown };
          recordedConflictEntries.push({
            path: rec.path,
            hasTextMarkers: rec.hasTextMarkers === true,
            digest: typeof rec.digest === "string" ? rec.digest : null,
          });
        }
      }
    }
  } catch {
    recordedConflictEntries = [];
  }
  const recordedConflicts = recordedConflictEntries.map((e) => e.path);

  if (markerSha !== null && mergeHeadSha === null) {
    // MERGE_HEAD is gone while our marker remains: distinguish a worker-committed merge (or
    // post-HEAD crash cleanup) from an aborted merge (`git merge --abort` / `git reset --hard`).
    const ancestorRes = await runGit(
      worktreePath,
      ["merge-base", "--is-ancestor", markerSha, "HEAD"],
      baseEnv,
      true,
    );
    if (ancestorRes.exitCode === 0) {
      return {
        secondParentSha: null,
        recordedConflicts,
        recordedConflictEntries,
        abortedMerge: false,
        staleMarkerAlreadyMerged: true,
      };
    }
    return {
      secondParentSha: null,
      recordedConflicts,
      recordedConflictEntries,
      abortedMerge: true,
      staleMarkerAlreadyMerged: false,
    };
  }

  return {
    secondParentSha: mergeHeadSha ?? markerSha,
    recordedConflicts,
    recordedConflictEntries,
    abortedMerge: false,
    staleMarkerAlreadyMerged: false,
  };
}

async function findUnresolvedMergeConflictPaths(
  worktreePath: string,
  baseEnv: NodeJS.ProcessEnv,
  mergeState: Pick<
    Awaited<ReturnType<typeof readActiveMergeParent>>,
    "recordedConflicts" | "recordedConflictEntries"
  >,
): Promise<{
  readonly realUnmergedPaths: string[];
  readonly unresolved: string[];
}> {
  const unmergedRes = await runGit(
    worktreePath,
    ["ls-files", "--unmerged", "-z"],
    baseEnv,
    true,
    false,
  );
  const realUnmergedPaths =
    unmergedRes.exitCode === 0 ? parseUnmergedIndexPaths(unmergedRes.stdout) : [];
  const realUnmergedSet = new Set(realUnmergedPaths);
  const scanTargets = [...realUnmergedPaths, ...mergeState.recordedConflicts];
  const markerPaths = await scanPathsForConflictMarkers(worktreePath, scanTargets);

  const untouchedMarkerless: string[] = [];
  for (const entry of mergeState.recordedConflictEntries) {
    if (!entry.hasTextMarkers && realUnmergedSet.has(entry.path)) {
      const current = await inspectConflictEntry(worktreePath, entry.path);
      if (current.digest === entry.digest) {
        untouchedMarkerless.push(entry.path);
      }
    }
  }

  return {
    realUnmergedPaths,
    unresolved: [...new Set([...markerPaths, ...untouchedMarkerless])].sort(),
  };
}

const ARCHIVE_DIFF_PREFIX = "anyprojects archive diff ";
export function archiveDiffSubject(start: string | null, end: string | null): string {
  return `${ARCHIVE_DIFF_PREFIX}${start ?? "-"} ${end ?? "-"}`;
}

const lastRepack = new WeakMap<AsyncSemaphore, number>();
const REPACK_COOLDOWN_MS = 60 * 60 * 1000;

/** ref 整理と同じ物理リポジトリのロックを保持したまま呼ぶ。 */
async function maintainObjectsLocked(
  repoPath: string,
  lock: AsyncSemaphore,
  options: CleanupThreadVerificationRefsOptions,
): Promise<void> {
  const maintenance = options.maintenance;
  if (
    !maintenance?.isIdle() ||
    Date.now() - (lastRepack.get(lock) ?? -Infinity) < REPACK_COOLDOWN_MS
  )
    return;
  const env = { ...createIsolatedGitEnv(), LC_ALL: "C" };
  const git = (args: string[], allowNonZero = false) =>
    runGit(repoPath, args, env, allowNonZero, true, options.signal, options.timeoutMs);
  const count = /^(\d+) objects?\b/.exec((await git(["count-objects"])).stdout);
  if (!count || Number(count[1]) < (maintenance.looseObjectThreshold ?? 1024)) return;
  const config = await git(["config", "--get", "gc.auto"], true);
  if (config.exitCode !== 0 || config.stdout !== "0" || !maintenance.isIdle()) return;

  lastRepack.set(lock, Date.now());
  await git(["repack", "-Adq"]);
  // 別 Worktree で作成され、まだ ref に到達していないオブジェクトを保護する。
  if (maintenance.isIdle()) await git(["prune", "--expire=2.weeks.ago"]);
}

export class GitCheckpointService {
  readonly semaphores: RepoSemaphorePool;
  private readonly commitIdentityCache = new Map<
    string,
    { readonly hasName: boolean; readonly hasEmail: boolean; readonly expiresAt: number }
  >();

  constructor(semaphores = defaultRepoSemaphorePool) {
    this.semaphores = semaphores;
  }

  /**
   * Captures the full filesystem state (including tracked edits, deletions, and untracked files)
   * into an invisible ref `refs/anyprojects/checkpoints/<threadId>/<turnId>` using a temporary
   * GIT_INDEX_FILE, leaving the real `.git/index` and working tree completely untouched
   * (unless finalizing an active `anyprojects-merge-parent` / `MERGE_HEAD` 2-parent merge).
   */
  async createCheckpoint(options: CreateCheckpointOptions): Promise<CheckpointResult> {
    const refName = buildCheckpointRefName(options.threadId, options.turnId);
    const worktreePath = options.worktreePath;
    const fastPaths = await resolveGitPathsFast(worktreePath);
    const lockKey =
      fastPaths?.commonDirRealpath ??
      (await resolvePhysicalRepoLockKey(worktreePath, options.repoId));

    return this.semaphores.runExclusive(lockKey, async () =>
      this.createCheckpointUnlocked(options, refName, fastPaths),
    );
  }

  /**
   * Same as `createCheckpoint`, returning a discriminated result when unresolved merge conflicts
   * block 2-parent checkpoint finalization.
   */
  async createCheckpointChecked(
    options: CreateCheckpointOptions,
  ): Promise<CreateCheckpointCheckedResult> {
    try {
      const cp = await this.createCheckpoint(options);
      return { ok: true, ...cp };
    } catch (err) {
      if (err instanceof MergeConflictUnresolvedError) {
        return {
          ok: false,
          reason: "merge_conflict_unresolved",
          conflictedPaths: err.conflictedPaths,
        };
      }
      throw err;
    }
  }

  /**
   * Captures `refs/anyprojects/checkpoints/<threadId>/manual-<runId>` under `Semaphore(1)`
   * ONLY when the live worktree tree (excluding setup artifacts) differs from `latestCheckpointRef`
   * (or when `latestCheckpointRef` is missing/unresolvable).
   */
  async captureManualCheckpoint(
    options: CaptureManualCheckpointOptions,
  ): Promise<CaptureManualCheckpointResult> {
    const manualTurnId = `manual-${options.runId}`;
    const refName = buildCheckpointRefName(options.threadId, manualTurnId);
    const worktreePath = resolve(options.worktreePath);
    const fastPaths = await resolveGitPathsFast(worktreePath);
    const lockKey =
      fastPaths?.commonDirRealpath ??
      (await resolvePhysicalRepoLockKey(worktreePath, options.repoId));

    return this.semaphores.runExclusive(lockKey, async () => {
      const gitPaths = fastPaths
        ? {
            gitDir: fastPaths.gitDir,
            commonDirRealpath: fastPaths.commonDirRealpath,
            realIndexPath: fastPaths.indexPath,
          }
        : await resolveWorktreeGitPaths(worktreePath);
      const baseEnv = createIsolatedGitEnv();
      const mergeState = await readActiveMergeParent(worktreePath, gitPaths.gitDir);

      if (mergeState.secondParentSha !== null || mergeState.abortedMerge) {
        try {
          const cp = await this.createCheckpointUnlocked(
            {
              repoId: options.repoId,
              worktreePath,
              threadId: options.threadId,
              turnId: manualTurnId,
              message:
                options.message ??
                `anyprojects manual checkpoint thread=${options.threadId} run=${options.runId}`,
            },
            refName,
            fastPaths,
          );
          return {
            ok: true,
            captured: true,
            checkpointRef: cp.refName,
            commitSha: cp.commitSha,
            treeSha: cp.treeSha,
            secondParentSha: cp.secondParentSha ?? null,
          };
        } catch (err) {
          if (err instanceof MergeConflictUnresolvedError) {
            return {
              ok: false,
              reason: "merge_conflict_unresolved",
              conflictedPaths: err.conflictedPaths,
            };
          }
          throw err;
        }
      }

      const liveSnapshot = await stageCleanWorktreeTreeUnlocked({ worktreePath });
      const latestRef = options.latestCheckpointRef?.trim() || null;
      if (latestRef) {
        const [commitRes, treeRes] = await Promise.all([
          runGit(
            worktreePath,
            ["rev-parse", "--verify", "--quiet", `${latestRef}^{commit}`],
            baseEnv,
            true,
          ),
          runGit(
            worktreePath,
            ["rev-parse", "--verify", "--quiet", `${latestRef}^{tree}`],
            baseEnv,
            true,
          ),
        ]);
        if (
          commitRes.exitCode === 0 &&
          commitRes.stdout.trim().length > 0 &&
          treeRes.exitCode === 0 &&
          treeRes.stdout.trim() === liveSnapshot.treeSha
        ) {
          return {
            ok: true,
            captured: false,
            checkpointRef: latestRef,
            commitSha: commitRes.stdout.trim(),
            treeSha: liveSnapshot.treeSha,
            secondParentSha: null,
          };
        }
      }

      const cp = await this.createCheckpointUnlocked(
        {
          repoId: options.repoId,
          worktreePath,
          threadId: options.threadId,
          turnId: manualTurnId,
          message:
            options.message ??
            `anyprojects manual checkpoint thread=${options.threadId} run=${options.runId}`,
        },
        refName,
        fastPaths,
      );
      return {
        ok: true,
        captured: true,
        checkpointRef: cp.refName,
        commitSha: cp.commitSha,
        treeSha: cp.treeSha,
        secondParentSha: cp.secondParentSha ?? null,
      };
    });
  }

  /**
   * Prepares a worker worktree to resolve a base-merge conflict (`§2.2 unmergeable`) or
   * base-advanced semantic failure (`§3.2 #6 base_advanced_failure`) under `Semaphore(1)`.
   */
  async prepareWorktreeBaseMerge(
    options: PrepareWorktreeBaseMergeOptions,
  ): Promise<PrepareWorktreeBaseMergeResult> {
    const worktreePath = resolve(options.worktreePath);
    const repoPath = resolve(options.repoPath);
    const lockKey = await resolvePhysicalRepoLockKey(worktreePath, options.repoId, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });

    return this.semaphores.runExclusive(
      lockKey,
      async () => {
        const baseEnv = createIsolatedGitEnv();
        const trimmedBase = options.newBaseSha.trim();
        if (trimmedBase.length === 0 || trimmedBase.startsWith("-")) {
          throw new Error(`Invalid newBaseSha: ${JSON.stringify(options.newBaseSha)}`);
        }
        const [wtPaths, repoCommonDir, baseRes] = await Promise.all([
          resolveWorktreeGitPaths(worktreePath),
          resolvePhysicalRepoLockKey(repoPath, options.repoId),
          runGit(
            repoPath,
            ["rev-parse", "--verify", "--quiet", `${trimmedBase}^{commit}`],
            baseEnv,
            true,
            true,
            options.signal,
            options.timeoutMs,
          ),
        ]);
        if (wtPaths.commonDirRealpath !== repoCommonDir) {
          throw new Error(`Worktree ${worktreePath} does not belong to repository ${repoPath}`);
        }
        if (baseRes.exitCode !== 0 || baseRes.stdout.trim().length === 0) {
          throw new Error(
            `Failed to resolve newBaseSha ${JSON.stringify(options.newBaseSha)} in ${repoPath}: ${baseRes.stderr}`,
          );
        }
        const resolvedNewBaseSha = baseRes.stdout.trim();

        // If a previous base merge was aborted (or already merged), clear stale markers before
        // capturing the pre-merge checkpoint so sync_and_repair can recover cleanly.
        const priorMergeState = await readActiveMergeParent(worktreePath, wtPaths.gitDir);
        if (priorMergeState.abortedMerge || priorMergeState.staleMarkerAlreadyMerged) {
          await Promise.all([
            rm(join(wtPaths.gitDir, MERGE_PARENT_MARKER), { force: true }),
            rm(join(wtPaths.gitDir, MERGE_CONFLICTS_MARKER), { force: true }),
          ]);
        } else if (priorMergeState.secondParentSha !== null) {
          // An active merge is still in progress: if unresolved conflicts remain, keep the
          // merge state intact and return it so sync_and_repair can resume the repair turn
          // instead of failing inside pre-merge checkpoint creation.
          const { unresolved } = await findUnresolvedMergeConflictPaths(
            worktreePath,
            baseEnv,
            priorMergeState,
          );
          if (unresolved.length > 0) {
            const headRes = await runGit(
              worktreePath,
              ["rev-parse", "--verify", "HEAD^{commit}"],
              baseEnv,
              false,
              true,
              options.signal,
              options.timeoutMs,
            );
            return {
              ok: true,
              baseSha: priorMergeState.secondParentSha,
              checkpointRef: options.latestCheckpointRef?.trim() || null,
              checkpointCommitSha: headRes.stdout.trim(),
              capturedNewCheckpoint: false,
              alreadyUpToDate: false,
              hasConflicts: true,
              conflictedPaths: unresolved,
            };
          }
        }

        // Step 1: Capture new checkpoint if live worktree tree differs from latestCheckpointRef
        const liveSnapshot = await stageCleanWorktreeTreeUnlocked({
          worktreePath,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
        let checkpointRef = options.latestCheckpointRef?.trim() || null;
        let checkpointCommitSha: string | null = null;
        let checkpointTreeSha: string | null = null;
        let capturedNewCheckpoint = false;

        if (checkpointRef) {
          const [cpCommitRes, cpTreeRes] = await Promise.all([
            runGit(
              worktreePath,
              ["rev-parse", "--verify", "--quiet", `${checkpointRef}^{commit}`],
              baseEnv,
              true,
            ),
            runGit(
              worktreePath,
              ["rev-parse", "--verify", "--quiet", `${checkpointRef}^{tree}`],
              baseEnv,
              true,
            ),
          ]);
          if (
            cpCommitRes.exitCode === 0 &&
            cpCommitRes.stdout.trim().length > 0 &&
            cpTreeRes.exitCode === 0 &&
            cpTreeRes.stdout.trim() === liveSnapshot.treeSha
          ) {
            checkpointCommitSha = cpCommitRes.stdout.trim();
            checkpointTreeSha = cpTreeRes.stdout.trim();
          }
        }

        if (checkpointCommitSha === null || checkpointTreeSha === null) {
          const turnId = options.checkpointTurnId ?? `pre-merge-${Date.now()}`;
          const newRefName = buildCheckpointRefName(options.threadId, turnId);
          const cp = await this.createCheckpointUnlocked(
            {
              repoId: options.repoId,
              worktreePath,
              threadId: options.threadId,
              turnId,
              message:
                options.message ??
                `anyprojects pre-merge checkpoint thread=${options.threadId} turn=${turnId}`,
            },
            newRefName,
            null,
          );
          checkpointRef = cp.refName;
          checkpointCommitSha = cp.commitSha;
          checkpointTreeSha = cp.treeSha;
          capturedNewCheckpoint = true;
        }

        // Step 2: Advance worker branch HEAD to checkpointCommitSha and sync real index
        const symRefRes = await runGit(
          worktreePath,
          ["symbolic-ref", "-q", "HEAD"],
          baseEnv,
          true,
          true,
          options.signal,
          options.timeoutMs,
        );
        if (symRefRes.exitCode === 0 && symRefRes.stdout.trim().startsWith("refs/heads/")) {
          await runGit(
            worktreePath,
            ["update-ref", symRefRes.stdout.trim(), checkpointCommitSha],
            baseEnv,
            false,
            true,
            options.signal,
            options.timeoutMs,
          );
        } else {
          await runGit(
            worktreePath,
            ["update-ref", "--no-deref", "HEAD", checkpointCommitSha],
            baseEnv,
            false,
            true,
            options.signal,
            options.timeoutMs,
          );
        }
        await runGit(
          worktreePath,
          ["read-tree", checkpointTreeSha],
          baseEnv,
          false,
          true,
          options.signal,
          options.timeoutMs,
        );

        // Step 3: Run `git merge --no-commit --no-ff <newBaseSha>` (exit 0 or 1 valid; exit > 1 throws)
        const identity = await this.buildCommitIdentityEnv(worktreePath, baseEnv);
        const mergeRes = await runGit(
          worktreePath,
          ["merge", "--no-commit", "--no-ff", resolvedNewBaseSha],
          identity.env,
          true,
          true,
          options.signal,
          options.timeoutMs,
        );
        if (mergeRes.execFailed || mergeRes.exitCode > 1) {
          throw new Error(
            `git merge --no-commit --no-ff ${resolvedNewBaseSha} failed in ${worktreePath} (exit ${mergeRes.exitCode}): ${mergeRes.stderr || mergeRes.stdout}`,
          );
        }

        const mergeHeadRes = await runGit(
          worktreePath,
          ["rev-parse", "--verify", "--quiet", "MERGE_HEAD^{commit}"],
          baseEnv,
          true,
        );
        if (mergeHeadRes.exitCode !== 0 || mergeHeadRes.stdout.trim().length === 0) {
          if (mergeRes.exitCode !== 0) {
            throw new Error(
              `git merge --no-commit --no-ff ${resolvedNewBaseSha} aborted before creating MERGE_HEAD in ${worktreePath} (exit ${mergeRes.exitCode}): ${mergeRes.stderr || mergeRes.stdout}`,
            );
          }
          return {
            ok: true,
            baseSha: resolvedNewBaseSha,
            checkpointRef,
            checkpointCommitSha,
            capturedNewCheckpoint,
            alreadyUpToDate: true,
            hasConflicts: false,
            conflictedPaths: [],
          };
        }

        const unmergedRes = await runGit(
          worktreePath,
          ["ls-files", "--unmerged", "-z"],
          baseEnv,
          true,
          false,
        );
        const conflictedPaths =
          unmergedRes.exitCode === 0 ? parseUnmergedIndexPaths(unmergedRes.stdout) : [];

        // Step 4: Record `.git/worktrees/<wt>/anyprojects-merge-parent` (and initial conflicted path snapshots)
        await atomicWriteTextFile(
          join(wtPaths.gitDir, MERGE_PARENT_MARKER),
          `${resolvedNewBaseSha}\n`,
        );
        if (conflictedPaths.length > 0) {
          const conflictEntries: RecordedConflictEntry[] = [];
          await runWithConcurrency(conflictedPaths, 8, async (relPath) => {
            conflictEntries.push(await inspectConflictEntry(worktreePath, relPath));
          });
          await atomicWriteTextFile(
            join(wtPaths.gitDir, MERGE_CONFLICTS_MARKER),
            JSON.stringify(conflictEntries),
          );
        } else {
          await rm(join(wtPaths.gitDir, MERGE_CONFLICTS_MARKER), { force: true }).catch(
            () => undefined,
          );
        }

        return {
          ok: true,
          baseSha: resolvedNewBaseSha,
          checkpointRef,
          checkpointCommitSha,
          capturedNewCheckpoint,
          alreadyUpToDate: false,
          hasConflicts: mergeRes.exitCode === 1 || conflictedPaths.length > 0,
          conflictedPaths,
        };
      },
      options.signal,
    );
  }

  // 直近ターンの開始・終了と最終レビューの比較元だけを安全用コミットから到達可能にする。
  // 元の安全用コミットが第1親。ブランチや作業ツリーの履歴には触れない。
  private async retainArchiveDiff(
    repoPath: string,
    diff: NonNullable<CleanupThreadVerificationRefsOptions["archiveDiff"]>,
    checkpoints: ReadonlySet<string>,
    baseEnv: NodeJS.ProcessEnv,
  ): Promise<void> {
    const { safetyRef, startRef, endRef, reviewTree } = diff;
    if (!checkpoints.has(safetyRef) || (!startRef && !reviewTree)) return;
    const current = await runGit(repoPath, ["show", "-s", "--format=%H%x00%s", safetyRef], baseEnv);
    const [previous, subject] = current.stdout.split("\0");
    if (!previous || subject?.startsWith(ARCHIVE_DIFF_PREFIX)) return;
    const { env } = await this.buildCommitIdentityEnv(repoPath, baseEnv);
    const parents = [previous];
    const start = startRef && checkpoints.has(startRef) ? startRef : null;
    const end = start && endRef && checkpoints.has(endRef) ? endRef : null;
    if (start) parents.push(start);
    if (end) parents.push(end);
    if (reviewTree && HEX_OID_RE.test(reviewTree)) {
      const tree = await runGit(repoPath, ["cat-file", "-t", reviewTree], env, true);
      if (tree.stdout === "tree") {
        const review = await runGit(
          repoPath,
          ["commit-tree", reviewTree, "-m", "anyprojects review baseline"],
          env,
        );
        parents.push(review.stdout);
      }
    }
    if (parents.length === 1) return;
    const snapshot = await runGit(
      repoPath,
      [
        "commit-tree",
        `${previous}^{tree}`,
        ...parents.flatMap((parent) => ["-p", parent]),
        "-m",
        archiveDiffSubject(start, end),
      ],
      env,
    );
    await runGit(repoPath, ["update-ref", "--no-deref", safetyRef, snapshot.stdout, previous], env);
  }

  /**
   * Removes `refs/anyprojects/verified/<threadId>/*` and `refs/anyprojects/pr-heads/<threadId>`
   * (and optionally `refs/anyprojects/checkpoints/<threadId>/*`) under per-repo `Semaphore(1)`.
   */
  async cleanupThreadVerificationRefs(
    options: CleanupThreadVerificationRefsOptions,
  ): Promise<CleanupThreadVerificationRefsResult> {
    assertSafeRefSegment("threadId", options.threadId);
    const repoPath = resolve(options.repoPath);
    const lockKey = await resolvePhysicalRepoLockKey(repoPath, options.repoId ?? repoPath, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });

    return this.semaphores.runExclusive(
      lockKey,
      async () => {
        if (!(await pathExists(repoPath))) {
          return { deletedRefs: [] };
        }
        const baseEnv = createIsolatedGitEnv();
        const checkpointPrefix = `${CHECKPOINT_REF_PREFIX}/${options.threadId}/`;
        const keep = new Set(options.keepCheckpointRefs);
        const checkpoints = new Set<string>();
        const prefixes = [
          `${VERIFIED_REF_PREFIX}/${options.threadId}/`,
          ...(options.includeCheckpoints ? [checkpointPrefix] : []),
        ];
        const refsToDelete = new Set<string>();
        for (const prefix of prefixes) {
          const listRes = await runGit(
            repoPath,
            ["for-each-ref", "--format=%(refname)", prefix],
            baseEnv,
            false,
            true,
            options.signal,
            options.timeoutMs,
          );
          for (const ref of listRes.stdout.split(/\r?\n/)) {
            if (!ref.startsWith(prefix)) continue;
            if (prefix === checkpointPrefix) {
              checkpoints.add(ref);
              if (keep.has(ref)) continue;
            }
            refsToDelete.add(ref);
          }
        }
        const prHeadRef = buildPrHeadRefName(options.threadId);
        const prHeadExists = await runGit(
          repoPath,
          ["show-ref", "--verify", "--quiet", prHeadRef],
          baseEnv,
          true,
          true,
          options.signal,
          options.timeoutMs,
        );
        if (prHeadExists.exitCode === 0) {
          refsToDelete.add(prHeadRef);
        }

        if (options.archiveDiff && keep.has(options.archiveDiff.safetyRef)) {
          await this.retainArchiveDiff(repoPath, options.archiveDiff, checkpoints, baseEnv);
        }
        const deletedRefs: string[] = [];
        for (const ref of refsToDelete) {
          await runGit(
            repoPath,
            ["update-ref", "--no-deref", "-d", ref],
            baseEnv,
            false,
            true,
            options.signal,
            options.timeoutMs,
          );
          deletedRefs.push(ref);
        }
        await maintainObjectsLocked(repoPath, this.semaphores.get(lockKey), options).catch(
          (error) => console.warn("Git object maintenance failed", error),
        );
        return { deletedRefs };
      },
      options.signal,
    );
  }

  private async createCheckpointUnlocked(
    options: CreateCheckpointOptions,
    refName: string,
    fastPaths: ResolvedGitPaths | null,
  ): Promise<CheckpointResult> {
    const worktreePath = options.worktreePath;
    const gitPaths = fastPaths
      ? {
          gitDir: fastPaths.gitDir,
          commonDirRealpath: fastPaths.commonDirRealpath,
          realIndexPath: fastPaths.indexPath,
        }
      : await resolveWorktreeGitPaths(worktreePath);
    const { gitDir, realIndexPath } = gitPaths;

    const baseEnv = createIsolatedGitEnv();
    const mergeState = await readActiveMergeParent(worktreePath, gitDir);

    if (mergeState.abortedMerge) {
      throw new MergeConflictUnresolvedError(
        mergeState.recordedConflicts.length > 0 ? mergeState.recordedConflicts : ["MERGE_HEAD"],
      );
    }
    if (mergeState.staleMarkerAlreadyMerged) {
      await Promise.all([
        rm(join(gitDir, MERGE_PARENT_MARKER), { force: true }),
        rm(join(gitDir, MERGE_CONFLICTS_MARKER), { force: true }),
      ]);
    }

    // If an active base-merge is in progress, scan ONLY unmerged and recorded-conflict paths
    // (never unrelated modified files such as Markdown headings with `=======`) for conflict markers
    // or untouched markerless conflicts (modify/delete, binary) BEFORE creating any commit.
    if (mergeState.secondParentSha !== null) {
      const conflictScan = await findUnresolvedMergeConflictPaths(
        worktreePath,
        baseEnv,
        mergeState,
      );
      if (conflictScan.unresolved.length > 0) {
        throw new MergeConflictUnresolvedError(conflictScan.unresolved);
      }
    }

    const tmpDir = await mkdtemp(join(tmpdir(), "anyprojects-idx-"));
    const tmpIndexPath = join(tmpDir, "index");
    let stagePromise: Promise<void> | null = null;

    try {
      const tempEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        GIT_INDEX_FILE: tmpIndexPath,
      };

      // Run independent read-only lookups in parallel with temporary-index staging (`git add -A`)
      stagePromise = (async () => {
        await copyIndexPreservingRacyCheck(realIndexPath, tmpIndexPath);
        await runGit(worktreePath, ["add", "-A"], tempEnv);
      })();
      const [, headRes, setupRecords, commitIdentity] = await Promise.all([
        stagePromise,
        runGit(worktreePath, ["rev-parse", "--verify", "HEAD"], baseEnv, true),
        readWorktreeSetupArtifactRecordsFromGitDir(gitDir, { strict: true }),
        this.buildCommitIdentityEnv(worktreePath, baseEnv),
      ]);
      const parentSha = headRes.exitCode === 0 ? headRes.stdout.trim() : null;

      if (mergeState.secondParentSha !== null) {
        const tempUnmergedRes = await runGit(
          worktreePath,
          ["ls-files", "--unmerged", "-z"],
          tempEnv,
          true,
          false,
        );
        const tempUnmerged =
          tempUnmergedRes.exitCode === 0 ? parseUnmergedIndexPaths(tempUnmergedRes.stdout) : [];
        if (tempUnmerged.length > 0) {
          throw new MergeConflictUnresolvedError(tempUnmerged);
        }
      }

      if (setupRecords.length > 0) {
        await unstageSetupArtifactsInTargetIndex({
          worktreePath,
          gitDir,
          indexEnv: tempEnv,
          parentCommit: parentSha,
          preferSingleFullIndexScan: true,
          runGitInIndex: (args) => runGit(worktreePath, args, tempEnv, true, false),
        });
      }

      const treeRes = await runGit(worktreePath, ["write-tree"], tempEnv);
      const treeSha = treeRes.stdout.trim();

      const commitArgs = ["commit-tree", treeSha];
      if (parentSha) {
        commitArgs.push("-p", parentSha);
      }
      if (
        mergeState.secondParentSha !== null &&
        mergeState.secondParentSha !== parentSha &&
        HEX_OID_RE.test(mergeState.secondParentSha)
      ) {
        commitArgs.push("-p", mergeState.secondParentSha);
      }
      commitArgs.push(
        "-m",
        options.message ??
          `anyprojects checkpoint thread=${options.threadId} turn=${options.turnId}`,
      );

      let commitRes: GitExecResult;
      try {
        commitRes = await runGit(worktreePath, commitArgs, commitIdentity.env);
      } catch (err) {
        // If cached git user.name/user.email became stale mid-TTL (e.g. unset under
        // user.useConfigOnly=true), invalidate cache and retry once with fresh identity config.
        if (!commitIdentity.fromCache) {
          throw err;
        }
        this.commitIdentityCache.delete(resolve(worktreePath));
        const freshIdentity = await this.buildCommitIdentityEnv(worktreePath, baseEnv, true);
        commitRes = await runGit(worktreePath, commitArgs, freshIdentity.env);
      }
      const commitSha = commitRes.stdout.trim();

      await runGit(worktreePath, ["update-ref", refName, commitSha], baseEnv);

      if (mergeState.secondParentSha !== null) {
        // Advance HEAD and sync the real index BEFORE removing MERGE_HEAD / markers so a failure
        // or crash mid-finalization never drops the second-parent merge state.
        const symRefRes = await runGit(worktreePath, ["symbolic-ref", "-q", "HEAD"], baseEnv, true);
        if (symRefRes.exitCode === 0 && symRefRes.stdout.trim().startsWith("refs/heads/")) {
          await runGit(worktreePath, ["update-ref", symRefRes.stdout.trim(), commitSha], baseEnv);
        } else {
          await runGit(worktreePath, ["update-ref", "--no-deref", "HEAD", commitSha], baseEnv);
        }

        await runGit(worktreePath, ["read-tree", "--reset", treeSha], baseEnv);

        await Promise.all([
          rm(join(gitDir, "MERGE_HEAD"), { force: true }),
          rm(join(gitDir, "MERGE_MODE"), { force: true }),
          rm(join(gitDir, "MERGE_MSG"), { force: true }),
          rm(join(gitDir, MERGE_PARENT_MARKER), { force: true }),
          rm(join(gitDir, MERGE_CONFLICTS_MARKER), { force: true }),
        ]);
      }

      return {
        refName,
        commitSha,
        treeSha,
        parentSha,
        ...(mergeState.secondParentSha !== null
          ? { secondParentSha: mergeState.secondParentSha }
          : {}),
      };
    } finally {
      if (stagePromise) {
        await stagePromise.catch(() => undefined);
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * Disables git auto-gc on a managed repository so GC only runs during idle maintenance.
   */
  async disableAutoGc(repoId: string, repoPath: string): Promise<void> {
    const lockKey = await resolvePhysicalRepoLockKey(repoPath, repoId);
    await this.semaphores.runExclusive(lockKey, async () => {
      await runGit(repoPath, ["config", "gc.auto", "0"]);
    });
  }

  /**
   * Startup recovery step 3: runs `git worktree prune` and removes stale `index.lock`
   * files ONLY inside managed worktree gitdirs (never touching unmanaged user checkouts).
   */
  async cleanupStaleLocks(options: CleanupStaleLocksOptions): Promise<CleanupStaleLocksResult> {
    const lockKey = await resolvePhysicalRepoLockKey(options.repoPath, options.repoId);
    return this.semaphores.runExclusive(lockKey, async () => {
      if (!(await pathExists(options.repoPath))) {
        return { pruned: false, removedLockPaths: [] };
      }

      let commonGitDir = (await resolveGitPathsFast(options.repoPath))?.commonDirRealpath ?? null;
      if (commonGitDir === null) {
        const commonDirRes = await runGit(
          options.repoPath,
          ["rev-parse", "--git-common-dir"],
          undefined,
          true,
        );
        if (commonDirRes.exitCode !== 0 || !commonDirRes.stdout) {
          return { pruned: false, removedLockPaths: [] };
        }
        commonGitDir = await realpath(
          isAbsolute(commonDirRes.stdout)
            ? commonDirRes.stdout
            : resolve(options.repoPath, commonDirRes.stdout),
        );
      }

      await runGit(options.repoPath, ["worktree", "prune"]);
      const managedWorktreesGitRoot = join(commonGitDir, "worktrees");

      const removedLockPaths: string[] = [];

      for (const wtPath of options.managedWorktreePaths) {
        if (!(await pathExists(wtPath))) {
          continue;
        }
        let rawGitDir = (await resolveGitPathsFast(wtPath))?.gitDir ?? null;
        if (rawGitDir === null) {
          const wtGitDirRes = await runGit(wtPath, ["rev-parse", "--git-dir"], undefined, true);
          if (wtGitDirRes.exitCode !== 0 || !wtGitDirRes.stdout) {
            continue;
          }
          rawGitDir = isAbsolute(wtGitDirRes.stdout)
            ? wtGitDirRes.stdout
            : resolve(wtPath, wtGitDirRes.stdout);
        }
        const resolvedGitDir = await realpath(rawGitDir);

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

  /** 固定チェックポイントが既定ブランチまたはマージされた PR に含まれるかを検査する。 */
  async containsChange(
    repoPath: string,
    ref: string,
    headOid: string,
    source: "base" | "pr" = "base",
  ) {
    if (
      !HEX_OID_RE.test(headOid) ||
      !(HEX_OID_RE.test(ref) || ref.startsWith(`${CHECKPOINT_REF_PREFIX}/`))
    )
      return false;
    const git = (args: string[]) =>
      runGit(repoPath, ["--no-replace-objects", ...args], undefined, true, true, undefined, 5000);
    const ancestor = async (commit: string) =>
      (await git(["merge-base", "--is-ancestor", commit, headOid])).exitCode === 0;
    // 参照は一度だけ解決し、以降は固定したコミット同士で照合する。
    let commit = ref;
    if (!HEX_OID_RE.test(ref)) {
      if ((await git(["check-ref-format", ref])).exitCode !== 0) return false;
      const resolved = await git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
      if (resolved.exitCode !== 0 || !HEX_OID_RE.test(resolved.stdout)) return false;
      commit = resolved.stdout;
    }
    if (await ancestor(commit)) return true;
    // PR 作成時に同じ内容を別コミットとして確定した場合もツリー全体の一致を要求する。
    if (source === "pr") {
      const trees = await git(["rev-parse", `${commit}^{tree}`, `${headOid}^{tree}`]);
      const [current, pushed] = trees.stdout.split("\n");
      return trees.exitCode === 0 && !!current && current === pushed;
    }
    if (HEX_OID_RE.test(ref)) return false;
    // 自動チェックポイントは HEAD を親に持つ。未コミットの差分を含むときは親の着地では足りない。
    const parent = `${commit}^1`;
    const trees = await git(["rev-parse", `${commit}^{tree}`, `${parent}^{tree}`]);
    const [current, previous] = trees.stdout.split("\n");
    return trees.exitCode === 0 && !!current && current === previous && (await ancestor(parent));
  }

  /**
   * Lists changed file paths between baseCommit and checkpointRef.
   */
  async listChangedFiles(
    repoPath: string,
    baseCommit: string,
    checkpointRef: string,
  ): Promise<string[]> {
    const res = await runGit(repoPath, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${baseCommit}...${checkpointRef}`,
    ]);
    if (!res.stdout) {
      return [];
    }
    return res.stdout.split("\0").filter((entry) => entry.length > 0);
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
        ["merge-tree", "--write-tree", "-z", "--name-only", leftCheckpointRef, rightCheckpointRef],
        undefined,
        true,
        false,
      );
      if (mergeRes.exitCode === 0) {
        return {
          hasConflict: false,
          skippedMergeTree: false,
          intersectingFiles,
          conflictingFiles: [],
        };
      }
      // NUL-delimited fields after the tree OID up to the first empty field are raw unquoted filenames
      const fields = mergeRes.stdout.split("\0");
      const conflictingFiles: string[] = [];
      for (let i = 1; i < fields.length; i += 1) {
        const field = fields[i] ?? "";
        if (field === "") {
          break;
        }
        conflictingFiles.push(field);
      }
      return {
        hasConflict: true,
        skippedMergeTree: false,
        intersectingFiles,
        conflictingFiles: conflictingFiles.length > 0 ? conflictingFiles : intersectingFiles,
      };
    });
  }

  private async buildCommitIdentityEnv(
    worktreePath: string,
    baseEnv?: NodeJS.ProcessEnv,
    bypassCache = false,
  ): Promise<{ readonly env: NodeJS.ProcessEnv; readonly fromCache: boolean }> {
    const env: NodeJS.ProcessEnv = baseEnv ? { ...baseEnv } : createIsolatedGitEnv();
    const needsName = !env.GIT_AUTHOR_NAME || !env.GIT_COMMITTER_NAME;
    const needsEmail = !env.GIT_AUTHOR_EMAIL || !env.GIT_COMMITTER_EMAIL;
    if (!needsName && !needsEmail) {
      return { env, fromCache: false };
    }
    // Key strictly by resolved worktree path so worktree-specific git configs (extensions.worktreeConfig
    // or conditional includeIf) are never cross-contaminated across sibling worktrees.
    const key = resolve(worktreePath);
    const nowMs = Date.now();
    const cached = bypassCache ? undefined : this.commitIdentityCache.get(key);
    let hasName: boolean;
    let hasEmail: boolean;
    let fromCache = false;
    if (cached && nowMs < cached.expiresAt) {
      hasName = cached.hasName;
      hasEmail = cached.hasEmail;
      fromCache = true;
    } else {
      const cfgRes = await runGit(
        worktreePath,
        ["config", "--null", "--get-regexp", "^user\\.(name|email)$"],
        env,
        true,
      );
      const parsed =
        cfgRes.exitCode === 0
          ? parseGitUserIdentityConfig(cfgRes.stdout)
          : { hasName: false, hasEmail: false };
      hasName = parsed.hasName;
      hasEmail = parsed.hasEmail;
      // Only cache configured identities; missing name/email is never cached so newly added
      // git user settings take effect immediately on the next checkpoint without a 30s delay.
      if (hasName && hasEmail) {
        if (this.commitIdentityCache.size >= COMMIT_IDENTITY_CACHE_MAX_ENTRIES) {
          const oldest = this.commitIdentityCache.keys().next().value;
          if (oldest !== undefined) {
            this.commitIdentityCache.delete(oldest);
          }
        }
        this.commitIdentityCache.set(key, {
          hasName,
          hasEmail,
          expiresAt: nowMs + COMMIT_IDENTITY_CACHE_TTL_MS,
        });
      } else {
        this.commitIdentityCache.delete(key);
      }
    }
    if (needsName && !hasName) {
      env.GIT_AUTHOR_NAME = env.GIT_AUTHOR_NAME ?? "AnyProjects";
      env.GIT_COMMITTER_NAME = env.GIT_COMMITTER_NAME ?? "AnyProjects";
    }
    if (needsEmail && !hasEmail) {
      env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL ?? "checkpoint@anyprojects.local";
      env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "checkpoint@anyprojects.local";
    }
    return { env, fromCache };
  }
}

export async function prepareWorktreeBaseMerge(
  options: PrepareWorktreeBaseMergeOptions,
): Promise<PrepareWorktreeBaseMergeResult> {
  const svc = new GitCheckpointService(options.semaphores ?? defaultRepoSemaphorePool);
  return svc.prepareWorktreeBaseMerge(options);
}

export async function cleanupThreadVerificationRefs(
  options: CleanupThreadVerificationRefsOptions,
): Promise<CleanupThreadVerificationRefsResult> {
  const svc = new GitCheckpointService(options.semaphores ?? defaultRepoSemaphorePool);
  return svc.cleanupThreadVerificationRefs(options);
}
