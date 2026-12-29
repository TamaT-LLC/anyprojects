import { isSecretRepositoryPath } from "../../security/secret-paths.js";
import {
  CHECKPOINT_REF_PREFIX,
  resolveGitPathsFast,
  stageCleanWorktreeTreeUnlocked,
} from "../checkpoint.js";
import { resolveLockKey, type WorktreeContext } from "./context.js";
import {
  extractPatchTargetPaths,
  type ParsedNumstatEntry,
  type ParsedRawDiffEntry,
  parseNameStatusZ,
  parseNumstatZ,
  parseRawDiffZ,
  splitUnifiedDiffSections,
  TRUNCATION_MARKER,
  truncateUtf8,
} from "./diff-parsers.js";
import { runGitCappedStdout, runGitStreamCapped } from "./diff-streams.js";
import { join, lstat, readFile, realpath, resolve } from "./platform.js";
import { assertSafeGitRefArg, HEX_COMMIT_SHA_RE, pathExists } from "./refs-and-paths.js";
import type {
  DiffFileEntry,
  DirtyWorktreeCheckResult,
  ExtractDiffOptions,
  GitDiffOptions,
  GitDiffResult,
  GitSummaryOptions,
  GitSummaryResult,
  ThreadDiffPayload,
} from "./types.js";

const DEFAULT_MAX_PATCH_BYTES = 512 * 1024;

export async function existingUntrackedPaths(ctx: WorktreeContext, path: string) {
  const result = await ctx.runGit(path, ["ls-files", "--others", "-z"], false, false);
  return result.stdout.split("\0").filter(Boolean);
}

export async function inspectAndRevertDirtyWorktree(
  ctx: WorktreeContext,
  worktreePath: string,
  existing: readonly string[] = [],
): Promise<DirtyWorktreeCheckResult> {
  const resolvedPath = resolve(worktreePath);
  const lockKey = await resolveLockKey(resolvedPath);
  return ctx.semaphores.runExclusive(lockKey, async () => {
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
        const symRefRes = await ctx.runGit(
          resolvedPath,
          ["symbolic-ref", "-q", "HEAD"],
          true,
          false,
        );
        if (symRefRes.execFailed || symRefRes.exitCode !== 1) {
          throw new Error(`Refusing to revert non-detached or main-repo worktree: ${resolvedPath}`);
        }
      }
    } else {
      const [gitDirRes, commonDirRes, symRefRes] = await Promise.all([
        ctx.runGit(resolvedPath, ["rev-parse", "--git-dir"], true, false),
        ctx.runGit(resolvedPath, ["rev-parse", "--git-common-dir"], true, false),
        ctx.runGit(resolvedPath, ["symbolic-ref", "-q", "HEAD"], true, false),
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
    const statusRes = await ctx.runGit(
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

    const resetRes = await ctx.runGit(resolvedPath, ["reset", "--hard", "HEAD"], true);
    const cleanRes = await ctx.runGit(resolvedPath, ["clean", "-fd", ...preserve], true);
    const afterStatusRes = await ctx.runGit(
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

export async function getOriginUrl(ctx: WorktreeContext, repoPath: string): Promise<string | null> {
  const result = await ctx.runGit(
    resolve(repoPath),
    ["remote", "get-url", "origin"],
    true,
    true,
    undefined,
    { timeoutMs: 1_500 },
  );
  return result.exitCode === 0 && result.stdout.length > 0 ? result.stdout : null;
}

export async function getGitSummary(
  ctx: WorktreeContext,
  options: GitSummaryOptions,
): Promise<GitSummaryResult> {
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
    ctx.runGit(repoPath, logArgs, true),
    refRange && refRange.length > 0
      ? ctx.runGit(repoPath, ["diff", "--stat", refRange], true)
      : ctx.runGit(repoPath, ["diff", "--stat"], true),
    ctx.runGit(repoPath, ["status", "--short"], true),
  ]);

  return {
    log: logRes.stdout,
    diffStat: diffRes.stdout,
    statusShort: statusRes.stdout,
  };
}

export async function getGitDiff(
  ctx: WorktreeContext,
  options: GitDiffOptions,
): Promise<GitDiffResult> {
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
  if (options.path !== undefined && options.path.trim().length > 0 && options.path.trim() !== ".") {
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
      ctx.runGit(
        repoPath,
        ["--no-replace-objects", "rev-parse", "--verify", "--end-of-options", `${ref}^{${type}}`],
        true,
      );
    const commit = await verify("commit");
    return commit.exitCode === 0 ? commit : verify("tree");
  };
  const [baseVerify, targetVerify] = await Promise.all([verifyRef(baseRef), verifyRef(targetRef)]);
  if (baseVerify.exitCode !== 0) {
    throw new Error(`Invalid baseRef "${baseRef}": ${baseVerify.stderr.trim() || "ref not found"}`);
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
  const names = await ctx.runGit(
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
  const diffRes = await runGitStreamCapped(ctx, repoPath, diffArgs, maxBytes, 15_000);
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

export async function extractDiff(
  ctx: WorktreeContext,
  options: ExtractDiffOptions,
): Promise<ThreadDiffPayload> {
  const repoPath = resolve(options.repoPath);
  const threadId = options.threadId ?? "";
  if (options.scope && options.scope !== "all") {
    const valid =
      options.scope === "since_last_review"
        ? /^[0-9a-f]{40}$/.test(options.baseCommit)
        : options.baseCommit.startsWith(`${CHECKPOINT_REF_PREFIX}/${threadId}/`);
    if (
      !valid ||
      (await ctx.runGit(repoPath, ["cat-file", "-e", `${options.baseCommit}^{tree}`], true))
        .exitCode !== 0
    ) {
      return {
        threadId,
        scope: options.scope,
        baseCommit: "",
        headRef: options.headRef,
        files: [],
        truncated: false,
        scopeUnavailableReason: "baseline_missing",
      };
    }
  }
  assertSafeGitRefArg("baseCommit", options.baseCommit);
  assertSafeGitRefArg("headRef", options.headRef);
  const maxPatchBytes = Math.max(1024, options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES);
  const resolvedWorktreePath = options.worktreePath ? resolve(options.worktreePath) : null;

  if (resolvedWorktreePath && (await pathExists(resolvedWorktreePath))) {
    const lockKey = await resolveLockKey(repoPath, options.repoId);
    // Acquire Semaphore(1) ONLY while staging the temporary index to produce immutable `treeSha`;
    // release the lock before executing read-only `git diff` commands so other workers are never stalled.
    const stagedTarget = await ctx.semaphores.runExclusive(lockKey, async () => {
      if (!(await pathExists(resolvedWorktreePath))) {
        return null;
      }
      const [wtHeadRes, headTreeRes] = await Promise.all([
        ctx.runGit(resolvedWorktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], true),
        ctx.runGit(repoPath, ["rev-parse", "--verify", `${options.headRef}^{tree}`], true),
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
      return buildDiffFromRefs(ctx, {
        repoPath,
        threadId,
        baseCommit: options.baseCommit,
        diffTargetRef: stagedTarget.diffTargetRef,
        reportedHeadRef: stagedTarget.reportedHeadRef,
        maxPatchBytes,
      });
    }
  }

  return buildDiffFromRefs(ctx, {
    repoPath,
    threadId,
    baseCommit: options.baseCommit,
    diffTargetRef: options.headRef,
    reportedHeadRef: options.headRef,
    maxPatchBytes,
  });
}

async function buildDiffFromRefs(
  ctx: WorktreeContext,
  params: {
    readonly repoPath: string;
    readonly threadId: string;
    readonly baseCommit: string;
    readonly diffTargetRef: string;
    readonly reportedHeadRef: string;
    readonly maxPatchBytes: number;
  },
): Promise<ThreadDiffPayload> {
  const { repoPath, threadId, baseCommit, diffTargetRef, reportedHeadRef, maxPatchBytes } = params;

  // Run metadata + capped unified diff in parallel to eliminate one full git diff round-trip.
  // Use Promise.allSettled so no git diff child process outlives the caller or semaphore on error.
  const hardCapBytes = maxPatchBytes + 64 * 1024;
  const [nameStatusSettled, numstatSettled, rawSettled, patchSettled] = await Promise.allSettled([
    ctx.runGit(
      repoPath,
      ["diff", "--name-status", "-M", "-z", baseCommit, diffTargetRef],
      false,
      false,
    ),
    ctx.runGit(
      repoPath,
      ["diff", "--numstat", "-M", "-z", baseCommit, diffTargetRef],
      false,
      false,
    ),
    ctx.runGit(
      repoPath,
      ["diff", "--raw", "--no-abbrev", "-M", "-z", baseCommit, diffTargetRef],
      false,
      false,
    ),
    runGitCappedStdout(
      ctx,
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
