import { homedir } from "node:os";
import { createIsolatedGitEnv, resolveGitPathsFast } from "../checkpoint.js";
import { execGit } from "../git-command.js";
import {
  MAX_CHANGED_FILES_CACHE_ENTRIES,
  resolveLockKey,
  type WorktreeContext,
} from "./context.js";
import { createHash, dirname, join, readFile, realpath, resolve, stat } from "./platform.js";
import { assertSafeGitRefArg, HEX_COMMIT_SHA_RE } from "./refs-and-paths.js";
import type {
  DetectAllConflictsResult,
  DetectAllWorktreeConflictsOptions,
  ThreadConflictInfo,
} from "./types.js";

export interface ConflictContext extends WorktreeContext {
  readonly changedFilesCache: Map<string, readonly string[]>;
  readonly mergeTreeResultCache: Map<string, readonly string[] | null>;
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

async function resolveChangedFilesAndSha(
  ctx: ConflictContext,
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
    const directCached = ctx.changedFilesCache.get(directKey);
    if (directCached) {
      // Refresh LRU order
      ctx.changedFilesCache.delete(directKey);
      ctx.changedFilesCache.set(directKey, directCached);
      return { files: directCached, sha: normalizedSha };
    }
    // Still verify commit existence on cache miss before caching
    const verifyRes = await ctx.runGit(normalizedRepo, [
      "rev-parse",
      "--verify",
      `${trimmedRef}^{commit}`,
    ]);
    commitSha = verifyRes.stdout.trim();
  } else {
    // Always resolve symbolic refs (including refs/anyprojects/checkpoints/* which can be
    // overwritten via git update-ref) so caches stay strictly keyed by immutable commit SHAs.
    const revRes = await ctx.runGit(normalizedRepo, [
      "rev-parse",
      "--verify",
      `${trimmedRef}^{commit}`,
    ]);
    commitSha = revRes.stdout.trim();
  }
  const cacheKey = `${normalizedRepo}::${baseCommit}::${commitSha}::${renameSuffix}`;
  const cached = ctx.changedFilesCache.get(cacheKey);
  if (cached) {
    ctx.changedFilesCache.delete(cacheKey);
    ctx.changedFilesCache.set(cacheKey, cached);
    return { files: cached, sha: commitSha };
  }

  const diffArgs = noRenames
    ? ["diff", "--name-only", "--no-renames", "-z", `${baseCommit}...${commitSha}`]
    : ["diff", "--name-only", "-z", `${baseCommit}...${commitSha}`];
  const diffRes = await ctx.runGit(normalizedRepo, diffArgs, false, false);
  const files =
    diffRes.stdout.length === 0
      ? []
      : diffRes.stdout.split("\0").filter((entry) => entry.length > 0);
  if (ctx.changedFilesCache.size >= MAX_CHANGED_FILES_CACHE_ENTRIES) {
    const oldestKey = ctx.changedFilesCache.keys().next().value;
    if (oldestKey !== undefined) {
      ctx.changedFilesCache.delete(oldestKey);
    }
  }
  ctx.changedFilesCache.set(cacheKey, files);
  return { files, sha: commitSha };
}

export async function getChangedFilesCached(
  ctx: ConflictContext,
  repoPath: string,
  baseCommit: string,
  checkpointRef: string,
): Promise<readonly string[]> {
  const resolved = await resolveChangedFilesAndSha(ctx, repoPath, baseCommit, checkpointRef);
  return resolved.files;
}

export async function detectAllWorktreeConflicts(
  ctx: ConflictContext,
  options: DetectAllWorktreeConflictsOptions,
): Promise<DetectAllConflictsResult> {
  const repoPath = resolve(options.repoPath);
  const lockKey = await resolveLockKey(repoPath, options.repoId);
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
    computeMergeConfigStamp(repoPath),
    Promise.all(
      checkpoints.map(async (cp) => {
        // Use --no-renames so a renamed file emits both old and new paths, catching
        // rename/modify conflicts against sibling threads touching the original path.
        const resolved = await resolveChangedFilesAndSha(
          ctx,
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
      if (pairCacheKey !== null && ctx.mergeTreeResultCache.has(pairCacheKey)) {
        const cachedConflict = ctx.mergeTreeResultCache.get(pairCacheKey) ?? null;
        ctx.mergeTreeResultCache.delete(pairCacheKey);
        ctx.mergeTreeResultCache.set(pairCacheKey, cachedConflict);
        conflictingFiles = cachedConflict;
      } else {
        mergeTreeCalls += 1;
        const mergeOutcome = await ctx.semaphores.runExclusive(lockKey, async () => {
          const mergeRes = await ctx.runGit(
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
          if (ctx.mergeTreeResultCache.size >= MAX_CHANGED_FILES_CACHE_ENTRIES) {
            const oldestKey = ctx.mergeTreeResultCache.keys().next().value;
            if (oldestKey !== undefined) {
              ctx.mergeTreeResultCache.delete(oldestKey);
            }
          }
          ctx.mergeTreeResultCache.set(pairCacheKey, conflictingFiles);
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
async function computeMergeConfigStamp(repoPath: string): Promise<string | null> {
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
