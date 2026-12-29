import { resolve } from "node:path";
import {
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type TestDeltaSummary,
} from "@anyprojects/contracts";
import {
  chunkPathsByByteBudget,
  createIsolatedGitEnv,
  defaultRepoSemaphorePool,
  type RepoSemaphorePool,
  resolvePhysicalRepoLockKey,
} from "../git/checkpoint.js";
import { execGit } from "../git/git-command.js";
import { scopeMatcher } from "../orchestrator/scope-hints.js";

const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

const SKIP_MARKER_RE =
  /(?:describe\.skip\(|test\.todo\(|it\.todo\(|\.skip\(|@pytest\.mark\.skip\b|@pytest\.mark\.xfail\b|@unittest\.skip\b|@Ignore\b|@Disabled\b|#\[ignore\]|t\.Skip\()/g;

export function normalizePosixRepoPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

export function compileGlobMatcher(glob: string): RegExp {
  const normalized = normalizePosixRepoPath(glob.trim());
  let regexSrc = "^";
  let i = 0;
  while (i < normalized.length) {
    if (normalized[i] === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regexSrc += "(?:.*/)?";
        i += 3;
        continue;
      }
      regexSrc += ".*";
      i += 2;
      continue;
    }
    const ch = normalized[i] as string;
    if (ch === "*") {
      regexSrc += "[^/]*";
    } else if (ch === "?") {
      regexSrc += "[^/]";
    } else {
      regexSrc += escapeRegExpChar(ch);
    }
    i += 1;
  }
  regexSrc += "$";
  return new RegExp(regexSrc);
}

export function matchesAnyGlob(repoPath: string, matchers: readonly RegExp[]): boolean {
  const normalized = normalizePosixRepoPath(repoPath);
  return matchers.some((matcher) => matcher.test(normalized));
}

export function countSkipMarkersInUnifiedDiff(diffText: string): {
  readonly skipMarkersAdded: number;
  readonly skipMarkersRemoved: number;
} {
  let skipMarkersAdded = 0;
  let skipMarkersRemoved = 0;
  for (const line of diffText.split("\n")) {
    if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("@@")
    ) {
      continue;
    }
    if (line.startsWith("+")) {
      const content = line.slice(1);
      const matches = content.match(SKIP_MARKER_RE);
      if (matches) {
        skipMarkersAdded += matches.length;
      }
    } else if (line.startsWith("-")) {
      const content = line.slice(1);
      const matches = content.match(SKIP_MARKER_RE);
      if (matches) {
        skipMarkersRemoved += matches.length;
      }
    }
  }
  return { skipMarkersAdded, skipMarkersRemoved };
}

interface TreeBlobEntry {
  readonly mode: string;
  readonly oid: string;
}

function parseLsTreeZ(stdout: string): Map<string, TreeBlobEntry> {
  const entries = new Map<string, TreeBlobEntry>();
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
    const oid = meta[2] ?? "";
    const filePath = normalizePosixRepoPath(record.slice(tabIdx + 1));
    if (mode.length > 0 && oid.length > 0 && filePath.length > 0) {
      entries.set(filePath, { mode, oid });
    }
  }
  return entries;
}

async function runGitCommand(
  cwd: string,
  args: readonly string[],
  options?: {
    readonly allowNonZero?: boolean;
    readonly trimOutput?: boolean;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly execFailed?: boolean;
}> {
  try {
    const { stdout, stderr } = await execGit(args, {
      cwd,
      env: createIsolatedGitEnv(),
      maxBuffer: 32 * 1024 * 1024,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    });
    return {
      stdout: options?.trimOutput === false ? stdout : stdout.trimEnd(),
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
      options?.signal?.aborted ||
      execErr.name === "AbortError" ||
      execErr.code === "ABORT_ERR" ||
      execErr.killed
    ) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    const execFailed = typeof execErr.code !== "number";
    const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
    if (options?.allowNonZero) {
      return {
        stdout:
          options?.trimOutput === false ? (execErr.stdout ?? "") : (execErr.stdout ?? "").trimEnd(),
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

export interface ComputeTestDeltaOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly baseSha: string;
  readonly mergedTreeHash: string;
  readonly surfaceGlobs?: readonly string[];
  readonly testGlobs?: readonly string[];
  readonly lockUpstreamTests?: boolean;
  readonly lockedTestPaths?: readonly string[];
  readonly scopeHints?: readonly string[];
  readonly scopeParentRefs?: readonly string[];
  readonly contractCheckpointRef?: string | null;
  readonly semaphores?: RepoSemaphorePool;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type ComputeTestDeltaResult =
  | {
      readonly ok: true;
      readonly testDelta: TestDeltaSummary;
      readonly changedTestPaths: readonly string[];
    }
  | {
      readonly ok: false;
      readonly status: "unmergeable";
      readonly conflictingFiles: readonly string[];
    }
  | {
      readonly ok: false;
      readonly status: "error";
      readonly errorKind: "git_merge_tree_error" | "missing_contract_checkpoint";
      readonly detail: string;
    };

async function readTreeEntriesForPaths(
  repoPath: string,
  treeHash: string,
  paths: readonly string[],
  cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<Map<string, TreeBlobEntry>> {
  const result = new Map<string, TreeBlobEntry>();
  for (const chunk of chunkPathsByByteBudget(paths)) {
    const res = await runGitCommand(
      repoPath,
      ["--literal-pathspecs", "ls-tree", "-r", "-z", treeHash, "--", ...chunk],
      { ...cmdOpts, trimOutput: false },
    );
    for (const [p, entry] of parseLsTreeZ(res.stdout)) {
      result.set(p, entry);
    }
  }
  return result;
}

// 各段の両親を保持し、直列の変更（親で追加したファイルを次の親で編集する等）も正しく合流する。
async function mergeScopeBaseline(
  options: ComputeTestDeltaOptions,
  repoPath: string,
  refs: readonly string[],
  cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
) {
  const semaphores = options.semaphores ?? defaultRepoSemaphorePool;
  const lockKey = await resolvePhysicalRepoLockKey(repoPath, options.repoId ?? repoPath, cmdOpts);
  return semaphores.runExclusive(
    lockKey,
    async () => {
      let commit = options.baseSha;
      let tree = commit;
      for (const [index, ref] of refs.entries()) {
        if (!ref)
          return {
            ok: false as const,
            status: "error" as const,
            errorKind: "missing_contract_checkpoint" as const,
            detail: "Missing verified parent checkpoint.",
          };
        const mergeRes = await runGitCommand(
          repoPath,
          ["merge-tree", "--write-tree", "-z", "--name-only", commit, ref],
          { ...cmdOpts, allowNonZero: true, trimOutput: false },
        );
        const fields = mergeRes.stdout.split("\0");
        const treeOid = fields[0]?.trim() ?? "";
        if (mergeRes.execFailed || mergeRes.exitCode > 1 || !HEX_OID_RE.test(treeOid)) {
          return {
            ok: false as const,
            status: "error" as const,
            errorKind: "git_merge_tree_error" as const,
            detail:
              mergeRes.stderr.trim() ||
              mergeRes.stdout.trim() ||
              `git merge-tree exited with ${mergeRes.exitCode}`,
          };
        }
        if (mergeRes.exitCode === 1) {
          const conflictingFiles: string[] = [];
          for (let idx = 1; idx < fields.length; idx += 1) {
            const field = fields[idx] ?? "";
            if (field === "") {
              break;
            }
            conflictingFiles.push(field);
          }
          return {
            ok: false as const,
            status: "unmergeable" as const,
            conflictingFiles,
          };
        }

        tree = treeOid;
        if (index + 1 < refs.length) {
          const step = await runGitCommand(
            repoPath,
            [
              "-c",
              "user.name=AnyProjects",
              "-c",
              "user.email=anyprojects@localhost",
              "commit-tree",
              tree,
              "-p",
              commit,
              "-p",
              ref,
              "-m",
              "Scope baseline",
            ],
            cmdOpts,
          );
          commit = step.stdout;
        }
      }
      return { ok: true as const, tree };
    },
    options.signal,
  );
}

/**
 * Deterministically computes `TestDeltaSummary` (§2.3) from `git diff <baseSha> <mergedTreeHash>`,
 * including 3-way `git merge-tree` contract verification for `upstreamLockedTestsTouched` and
 * multi-language skip-marker additions/removals.
 */
export async function computeTestDeltaSummary(
  options: ComputeTestDeltaOptions,
): Promise<ComputeTestDeltaResult> {
  const repoPath = resolve(options.repoPath);
  const cmdOpts = {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };

  const surfaceGlobs = options.surfaceGlobs ?? DEFAULT_VERIFICATION_SURFACE_GLOBS;
  const testGlobs = options.testGlobs ?? DEFAULT_TEST_FILE_GLOBS;
  const surfaceMatchers = surfaceGlobs.map(compileGlobMatcher);
  const testMatchers = testGlobs.map(compileGlobMatcher);

  const nameStatusRes = await runGitCommand(
    repoPath,
    ["diff", "--name-status", "--no-renames", "-z", options.baseSha, options.mergedTreeHash],
    { ...cmdOpts, trimOutput: false },
  );

  const touchedSurfaceSet = new Set<string>();
  const touchedTestPathsSet = new Set<string>();
  const changedTestPaths: string[] = [];
  let testFilesAdded = 0;
  let testFilesModified = 0;
  let testFilesDeleted = 0;

  if (nameStatusRes.stdout.length > 0) {
    const tokens = nameStatusRes.stdout.split("\0");
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const status = tokens[i] ?? "";
      const rawFilePath = tokens[i + 1] ?? "";
      if (status.length === 0 || rawFilePath.length === 0) {
        continue;
      }
      const filePath = normalizePosixRepoPath(rawFilePath);
      if (matchesAnyGlob(filePath, surfaceMatchers)) {
        touchedSurfaceSet.add(filePath);
      }
      if (matchesAnyGlob(filePath, testMatchers)) {
        changedTestPaths.push(filePath);
        const code = status[0];
        if (code === "A") {
          testFilesAdded += 1;
          touchedTestPathsSet.add(filePath);
        } else if (code === "D") {
          testFilesDeleted += 1;
        } else {
          testFilesModified += 1;
          touchedTestPathsSet.add(filePath);
        }
      }
    }
  }

  let skipMarkersAdded = 0;
  let skipMarkersRemoved = 0;
  if (changedTestPaths.length > 0) {
    for (const chunk of chunkPathsByByteBudget(changedTestPaths)) {
      const diffRes = await runGitCommand(
        repoPath,
        [
          "-c",
          "core.quotepath=false",
          "--literal-pathspecs",
          "diff",
          "-U0",
          "--no-color",
          "--no-ext-diff",
          options.baseSha,
          options.mergedTreeHash,
          "--",
          ...chunk,
        ],
        { ...cmdOpts, trimOutput: false },
      );
      const counts = countSkipMarkersInUnifiedDiff(diffRes.stdout);
      skipMarkersAdded += counts.skipMarkersAdded;
      skipMarkersRemoved += counts.skipMarkersRemoved;
    }
  }

  let outOfScopePaths: string[] = [];
  const parentRefs = options.scopeParentRefs ?? [];
  let baseline = options.baseSha;
  if (options.scopeHints?.length) {
    if (parentRefs.length) {
      const merged = await mergeScopeBaseline(options, repoPath, parentRefs, cmdOpts);
      if (!merged.ok) return merged;
      baseline = merged.tree;
    }
    const diff = await runGitCommand(
      repoPath,
      ["diff", "--name-only", "--no-renames", "-z", baseline, options.mergedTreeHash],
      { ...cmdOpts, trimOutput: false },
    );
    const matches = scopeMatcher(options.scopeHints);
    outOfScopePaths = diff.stdout.split("\0").filter((path) => path && !matches(path));
  }

  let upstreamLockedTestsTouched = false;
  const lockedPaths = (options.lockedTestPaths ?? []).map(normalizePosixRepoPath).filter(Boolean);
  if (options.lockUpstreamTests === true && lockedPaths.length > 0) {
    if (!options.contractCheckpointRef?.trim()) {
      return {
        ok: false,
        status: "error",
        errorKind: "missing_contract_checkpoint",
        detail:
          "lockUpstreamTests is enabled with lockedTestPaths, but contractCheckpointRef is missing.",
      };
    }
    const contractMergeOutcome =
      options.scopeHints?.length &&
      parentRefs.length === 1 &&
      parentRefs[0] === options.contractCheckpointRef
        ? { ok: true as const, tree: baseline }
        : await mergeScopeBaseline(options, repoPath, [options.contractCheckpointRef], cmdOpts);
    if (!contractMergeOutcome.ok) return contractMergeOutcome;

    const [expectedEntries, actualEntries] = await Promise.all([
      readTreeEntriesForPaths(repoPath, contractMergeOutcome.tree, lockedPaths, cmdOpts),
      readTreeEntriesForPaths(repoPath, options.mergedTreeHash, lockedPaths, cmdOpts),
    ]);

    for (const lockedPath of lockedPaths) {
      const expectedEntry = expectedEntries.get(lockedPath);
      const actualEntry = actualEntries.get(lockedPath);
      if (!expectedEntry && !actualEntry) {
        continue;
      }
      if (
        !expectedEntry ||
        !actualEntry ||
        expectedEntry.mode !== actualEntry.mode ||
        expectedEntry.oid !== actualEntry.oid
      ) {
        upstreamLockedTestsTouched = true;
        break;
      }
    }
  }

  const touchedSurfacePaths = [...touchedSurfaceSet].sort();
  const touchedTestPaths = [...touchedTestPathsSet].sort();
  return {
    ok: true,
    testDelta: {
      ...(outOfScopePaths.length ? { outOfScopePaths } : {}),
      verificationSurfaceTouched: touchedSurfacePaths.length > 0,
      touchedSurfacePaths,
      touchedTestPaths,
      upstreamLockedTestsTouched,
      testFilesAdded,
      testFilesModified,
      testFilesDeleted,
      skipMarkersAdded,
      skipMarkersRemoved,
    },
    changedTestPaths: [...new Set(changedTestPaths)].sort(),
  };
}
