import { resolveGitPathsFast } from "../checkpoint.js";
import {
  getLockKey,
  MAX_CHANGED_FILES_CACHE_ENTRIES,
  resolveGitCommonDirRealpath,
  resolveLockKey,
  resolveWorktreeGitDir,
  type WorktreeContext,
} from "./context.js";
import {
  basename,
  dirname,
  join,
  lstat,
  mkdir,
  readFile,
  realpath,
  resolve,
  rm,
  stat,
} from "./platform.js";
import {
  assertSafeGitRefArg,
  assertSafeSegment,
  buildDetachedReadOnlyDirName,
  buildWorktreeBranchName,
  normalizeBranchName,
  pathExists,
} from "./refs-and-paths.js";
import {
  atomicWriteFile,
  cleanCopyStages,
  collectBaselineFingerprints,
  copyWorktreePaths,
  readWorktreeBaseCommitMarker,
  readWorktreeSetupStatus,
  recordSetupArtifacts,
  type runWorktreeSetupScript,
  verifyExistingWorktreeBaseCommit,
  writeWorktreeBaseCommitMarker,
  writeWorktreeSetupStatus,
} from "./setup.js";
import type {
  CoordinatorWorktreeCreationResult,
  CreateDetachedReadOnlyWorktreeOptions,
  CreateWorktreeOptions,
  ProjectRepository,
  WorktreeCreationResult,
} from "./types.js";

export interface LifecycleContext extends WorktreeContext {
  readonly gcAutoDisabledRepos: Map<string, string>;
  readonly inFlightCreations: Map<string, Promise<void>>;
  readonly runWorktreeSetupScript: typeof runWorktreeSetupScript;
  resolveBranchStartTarget(
    repoPath: string,
    rawBranch: string,
  ): Promise<{
    readonly commit: string;
    readonly baseBranch: string;
    readonly remoteTrackingRef: string | null;
  }>;
  resolveBranchStartCommit(repoPath: string, rawBranch: string): Promise<string>;
  resolveCommit(repoPath: string, ref: string): Promise<string | null>;
}

async function getRepoConfigStatStamp(repoPath: string): Promise<string | null> {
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

async function ensureGcAutoDisabled(
  ctx: LifecycleContext,
  repoPath: string,
  lockKey: string,
): Promise<void> {
  const beforeStamp = await getRepoConfigStatStamp(repoPath);
  if (beforeStamp !== null && ctx.gcAutoDisabledRepos.get(lockKey) === beforeStamp) {
    return;
  }
  await ctx.runGit(repoPath, ["config", "gc.auto", "0"]);
  const afterStamp = await getRepoConfigStatStamp(repoPath);
  if (afterStamp !== null) {
    if (
      !ctx.gcAutoDisabledRepos.has(lockKey) &&
      ctx.gcAutoDisabledRepos.size >= MAX_CHANGED_FILES_CACHE_ENTRIES
    ) {
      const oldestKey = ctx.gcAutoDisabledRepos.keys().next().value;
      if (oldestKey !== undefined) {
        ctx.gcAutoDisabledRepos.delete(oldestKey);
      }
    }
    ctx.gcAutoDisabledRepos.set(lockKey, afterStamp);
  } else {
    ctx.gcAutoDisabledRepos.delete(lockKey);
  }
}

export async function createWorktree(
  ctx: LifecycleContext,
  options: CreateWorktreeOptions,
): Promise<WorktreeCreationResult> {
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
  const repoId = getLockKey(repoPath, options.repoId);
  const lockKey = await resolveLockKey(repoPath, options.repoId);
  const worktreePath = resolve(options.worktreesRoot, options.projectId, options.threadId);
  const expectedBranchName = buildWorktreeBranchName(options.slug, options.threadId);
  const trimmedScript = options.setupScript?.trim();
  const copyPaths = options.worktreeCopyPaths ?? [];
  const needsSetup = Boolean(trimmedScript) || copyPaths.length > 0;

  while (true) {
    const existingInFlight = ctx.inFlightCreations.get(worktreePath);
    if (!existingInFlight) {
      break;
    }
    await existingInFlight.catch(() => undefined);
  }

  let releaseCreation!: () => void;
  const creationBarrier = new Promise<void>((resolveBarrier) => {
    releaseCreation = resolveBarrier;
  });
  ctx.inFlightCreations.set(worktreePath, creationBarrier);

  try {
    const waiting = ctx.semaphores.get(lockKey).busy;
    if (waiting) void options.onStartup?.("waiting_on_lock");
    return await ctx.semaphores.runExclusive(lockKey, async () => {
      if (waiting) await options.onStartup?.(null);
      await ensureGcAutoDisabled(ctx, repoPath, lockKey);

      const hasFromCommit = Boolean(fromCommitArg && fromCommitArg.length > 0);
      let explicitFromCommitSha: string | null = null;
      if (hasFromCommit && fromCommitArg) {
        const baseCommitRes = await ctx.runGit(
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
      const repoCommonDir = await resolveGitCommonDirRealpath(ctx, repoPath);
      const pendingIntentPath = join(
        repoCommonDir,
        `anyprojects-setup-pending-${options.projectId}-${options.threadId}.json`,
      );

      let pendingSetupRetry = false;
      const setupBaselineFingerprints = new Map<string, string | null | undefined>();
      let createdResult: WorktreeCreationResult | null = null;

      if (await pathExists(worktreePath)) {
        const insideRes = await ctx.runGit(
          worktreePath,
          ["rev-parse", "--is-inside-work-tree"],
          true,
        );
        if (insideRes.exitCode === 0 && insideRes.stdout.trim() === "true") {
          const existingCommonDir = await resolveGitCommonDirRealpath(ctx, worktreePath);
          if (existingCommonDir !== repoCommonDir) {
            throw new Error(
              `Existing worktree at ${worktreePath} belongs to repository ${existingCommonDir}, not ${repoCommonDir}`,
            );
          }
          if (explicitFromCommitSha) {
            await verifyExistingWorktreeBaseCommit(ctx, worktreePath, explicitFromCommitSha);
          }
          const existingBranchRes = await ctx.runGit(
            worktreePath,
            ["rev-parse", "--abbrev-ref", "HEAD"],
            true,
          );
          const rawBranch = existingBranchRes.stdout.trim();
          if (existingBranchRes.exitCode !== 0 || rawBranch.length === 0 || rawBranch === "HEAD") {
            throw new Error(
              `Existing worktree at ${worktreePath} is in detached HEAD state; expected branch ${expectedBranchName}`,
            );
          }
          if (rawBranch !== expectedBranchName) {
            throw new Error(
              `Existing worktree at ${worktreePath} is on branch ${JSON.stringify(rawBranch)}; expected branch ${expectedBranchName}`,
            );
          }
          const recordedBase = await readWorktreeBaseCommitMarker(ctx, worktreePath);
          const setupStatus = await readWorktreeSetupStatus(ctx, worktreePath);
          if (setupStatus?.completed === false) await cleanCopyStages(ctx, worktreePath);
          if (needsSetup) {
            if (setupStatus?.completed === false) {
              pendingSetupRetry = true;
              if (setupStatus.artifactsRecorded) {
                const collected = await collectBaselineFingerprints(ctx, worktreePath);
                for (const [k, v] of Object.entries(collected)) {
                  setupBaselineFingerprints.set(k, v);
                }
                await writeWorktreeSetupStatus(ctx, worktreePath, {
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
              await cleanCopyStages(ctx, worktreePath);
              const collected = await collectBaselineFingerprints(ctx, worktreePath);
              for (const [k, v] of Object.entries(collected)) {
                setupBaselineFingerprints.set(k, v);
              }
              await writeWorktreeSetupStatus(ctx, worktreePath, {
                completed: false,
                artifactsRecorded: false,
                baselinePaths: Object.keys(collected),
                baselineFingerprints: collected,
              });
              await rm(pendingIntentPath, { force: true }).catch(() => undefined);
            }
          }
          const resolvedTarget = await ctx
            .resolveBranchStartTarget(repoPath, explicitBaseRemoteRef ?? options.baseBranch)
            .catch(() => null);
          const resolvedTargetBaseBranch =
            resolvedTarget?.baseBranch ?? normalizeBranchName(options.baseBranch);
          const resolvedRemoteTrackingRef =
            resolvedTarget?.remoteTrackingRef ?? explicitBaseRemoteRef ?? null;
          let existingBaseCommit = recordedBase ?? explicitFromCommitSha;
          if (!existingBaseCommit) {
            const headRes = await ctx.runGit(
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
        const branchExistsRes = await ctx.runGit(
          repoPath,
          ["show-ref", "--verify", "--quiet", `refs/heads/${expectedBranchName}`],
          true,
        );
        let baseCommit = "";
        let resolvedTargetBaseBranch = normalizeBranchName(options.baseBranch);
        let resolvedRemoteTrackingRef: string | null = explicitBaseRemoteRef;
        if (explicitFromCommitSha) {
          baseCommit = explicitFromCommitSha;
          const resolvedTarget = await ctx
            .resolveBranchStartTarget(repoPath, explicitBaseRemoteRef ?? options.baseBranch)
            .catch(() => null);
          resolvedTargetBaseBranch =
            resolvedTarget?.baseBranch ?? normalizeBranchName(options.baseBranch);
          resolvedRemoteTrackingRef =
            resolvedTarget?.remoteTrackingRef ?? explicitBaseRemoteRef ?? null;
        } else if (branchExistsRes.exitCode === 0) {
          const resolvedTarget = await ctx
            .resolveBranchStartTarget(repoPath, explicitBaseRemoteRef ?? options.baseBranch)
            .catch(() => null);
          resolvedTargetBaseBranch =
            resolvedTarget?.baseBranch ?? normalizeBranchName(options.baseBranch);
          resolvedRemoteTrackingRef =
            resolvedTarget?.remoteTrackingRef ?? explicitBaseRemoteRef ?? null;

          const storedBaseRes = await ctx.runGit(
            repoPath,
            ["config", "--local", "--get", `branch.${expectedBranchName}.anyprojectsBaseCommit`],
            true,
          );
          const storedBaseCandidate =
            storedBaseRes.exitCode === 0 ? storedBaseRes.stdout.trim() : "";
          if (storedBaseCandidate.length > 0) {
            const verifiedStoredRes = await ctx.runGit(
              repoPath,
              ["rev-parse", "--verify", `${storedBaseCandidate}^{commit}`],
              true,
            );
            if (verifiedStoredRes.exitCode === 0 && verifiedStoredRes.stdout.trim().length > 0) {
              baseCommit = verifiedStoredRes.stdout.trim();
            }
          }
          if (!baseCommit && resolvedTarget?.commit) {
            const mergeBaseRes = await ctx.runGit(
              repoPath,
              ["merge-base", `refs/heads/${expectedBranchName}`, resolvedTarget.commit],
              true,
            );
            if (mergeBaseRes.exitCode === 0 && mergeBaseRes.stdout.trim().length > 0) {
              baseCommit = mergeBaseRes.stdout.trim();
            }
          }
          if (!baseCommit) {
            const tipRes = await ctx.runGit(
              repoPath,
              ["rev-parse", "--verify", `refs/heads/${expectedBranchName}^{commit}`],
              true,
            );
            baseCommit = tipRes.stdout.trim();
          }
        } else {
          const resolvedTarget = await ctx.resolveBranchStartTarget(
            repoPath,
            explicitBaseRemoteRef ?? options.baseBranch,
          );
          baseCommit = resolvedTarget.commit;
          resolvedTargetBaseBranch = resolvedTarget.baseBranch;
          resolvedRemoteTrackingRef = resolvedTarget.remoteTrackingRef ?? explicitBaseRemoteRef;
        }

        await mkdir(dirname(worktreePath), { recursive: true });
        await ctx.runGit(repoPath, ["worktree", "prune"]);

        if (needsSetup) {
          await atomicWriteFile(
            pendingIntentPath,
            JSON.stringify({ threadId: options.threadId, baselinePaths: [] }),
          );
        }

        try {
          if (branchExistsRes.exitCode === 0) {
            if (explicitFromCommitSha) {
              const existingTipRes = await ctx.runGit(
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
            await ctx.runGit(repoPath, ["worktree", "add", worktreePath, expectedBranchName]);
          } else {
            await ctx.runGit(repoPath, [
              "worktree",
              "add",
              "-b",
              expectedBranchName,
              worktreePath,
              baseCommit,
            ]);
            await ctx.runGit(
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

          await writeWorktreeBaseCommitMarker(ctx, worktreePath, baseCommit);
          if (needsSetup) {
            if (copyPaths.length) await cleanCopyStages(ctx, worktreePath);
            const collected = await collectBaselineFingerprints(ctx, worktreePath);
            for (const [k, v] of Object.entries(collected)) {
              setupBaselineFingerprints.set(k, v);
            }
            await writeWorktreeSetupStatus(ctx, worktreePath, {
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

      if ((!createdResult.alreadyExisted || pendingSetupRetry) && needsSetup) {
        // Intentionally executed inside the per-repo Semaphore(1) because user setup scripts
        // may mutate shared `.git` state (e.g. git hooks, submodules, config) alongside
        // `recordSetupArtifacts`, preserving AGENTS.md Invariant #3.
        await options.onStartup?.("running_setup");
        let setupRes: Awaited<ReturnType<typeof runWorktreeSetupScript>> | undefined;
        try {
          if (copyPaths.length) {
            await copyWorktreePaths(
              repoPath,
              worktreePath,
              copyPaths,
              options,
              pendingSetupRetry ? ctx : undefined,
            );
          }
          setupRes = trimmedScript
            ? await ctx.runWorktreeSetupScript(
                createdResult.worktreePath,
                repoPath,
                trimmedScript,
                options.setupTimeoutMs,
              )
            : undefined;
        } finally {
          // 途中で失敗しても、すでに搬入したファイルを Checkpoint に含めない。
          await recordSetupArtifacts(ctx, worktreePath, setupBaselineFingerprints);
        }
        const completed = !setupRes || setupRes.setupExitCode === 0;
        await writeWorktreeSetupStatus(ctx, worktreePath, {
          completed,
          ...(!completed ? { artifactsRecorded: true } : {}),
        });
        return setupRes ? { ...createdResult, ...setupRes } : createdResult;
      }

      return createdResult;
    });
  } finally {
    if (ctx.inFlightCreations.get(worktreePath) === creationBarrier) {
      ctx.inFlightCreations.delete(worktreePath);
    }
    releaseCreation();
  }
}

export async function createDetachedReadOnlyWorktree(
  ctx: LifecycleContext,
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
  const repoId = getLockKey(repoPath, options.repoId);
  const lockKey = await resolveLockKey(repoPath, options.repoId);
  const worktreePath = resolve(options.worktreesRoot, options.projectId, directoryName);

  const waiting = ctx.semaphores.get(lockKey).busy;
  if (waiting) void options.onStartup?.("waiting_on_lock");
  return ctx.semaphores.runExclusive(lockKey, async () => {
    if (waiting) await options.onStartup?.(null);
    await ensureGcAutoDisabled(ctx, repoPath, lockKey);

    const hasFromCommit = Boolean(fromCommitArg && fromCommitArg.length > 0);
    let baseCommit: string;
    if (hasFromCommit && fromCommitArg) {
      const baseCommitRes = await ctx.runGit(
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
          ? await ctx.resolveCommit(
              repoPath,
              `refs/remotes/origin/${normalizeBranchName(options.baseBranch)}`,
            )
          : null;
      baseCommit = remote ?? (await ctx.resolveBranchStartCommit(repoPath, options.baseBranch));
    }

    if (await pathExists(worktreePath)) {
      const insideRes = await ctx.runGit(
        worktreePath,
        ["rev-parse", "--is-inside-work-tree"],
        true,
      );
      if (insideRes.exitCode === 0 && insideRes.stdout.trim() === "true") {
        await verifyDetachedLocation(
          ctx,
          repoPath,
          options.worktreesRoot,
          options.projectId,
          worktreePath,
        );
        const headRefRes = await ctx.runGit(
          worktreePath,
          ["rev-parse", "--abbrev-ref", "HEAD"],
          true,
        );
        if (headRefRes.exitCode !== 0 || headRefRes.stdout.trim() !== "HEAD") {
          throw new Error(
            `Existing worktree at ${worktreePath} is attached to branch ${JSON.stringify(headRefRes.stdout.trim())}; refusing to reuse as detached read-only worktree`,
          );
        }
        const headRes = await ctx.runGit(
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
          const gitDir = await resolveWorktreeGitDir(ctx, worktreePath);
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
            (await ctx.runGit(worktreePath, ["status", "--porcelain", "--untracked-files=no"]))
              .stdout
          )
            throw new Error("Cannot refresh busy or dirty detached worktree");
          await ctx.runGit(worktreePath, [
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
    await ctx.runGit(repoPath, ["worktree", "prune"]);
    await ctx.runGit(repoPath, ["worktree", "add", "--detach", worktreePath, baseCommit]);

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

export async function verifyCoordinatorIsolation(
  ctx: LifecycleContext,
  repo: ProjectRepository,
  root: string,
  projectId: string,
  path: string,
) {
  const expected = resolve(root, projectId, `coordinator-ro-${repo.id}`);
  if (resolve(path) !== expected) throw new Error("Unexpected Coordinator directory");
  const key = await resolveLockKey(repo.rootPath, repo.id);
  await ctx.semaphores.runExclusive(key, async () => {
    await verifyDetachedLocation(ctx, repo.rootPath, root, projectId, path);
    const symbolic = await ctx.runGit(path, ["symbolic-ref", "-q", "HEAD"], true);
    if (symbolic.execFailed || symbolic.exitCode !== 1 || !(await ctx.resolveCommit(path, "HEAD")))
      throw new Error("Coordinator requires a detached commit");
  });
}

async function verifyDetachedLocation(
  ctx: LifecycleContext,
  repoPath: string,
  root: string,
  project: string,
  path: string,
) {
  const gitDir = await resolveWorktreeGitDir(ctx, path);
  const marker = join(path, ".git");
  const common = await resolveGitCommonDirRealpath(ctx, repoPath);
  const actual = await resolveGitCommonDirRealpath(ctx, path);
  if (common !== actual)
    throw new Error(`Existing worktree at ${path} belongs to repository ${actual}, not ${common}`);
  if (
    (await realpath(path)) !== join(await realpath(root), project, basename(path)) ||
    !(await lstat(marker)).isFile() ||
    dirname(await realpath(gitDir)) !== join(common, "worktrees") ||
    (await realpath((await readFile(join(gitDir, "gitdir"), "utf8")).trim())) !==
      (await realpath(marker))
  )
    throw new Error("Invalid detached worktree ownership");
}
