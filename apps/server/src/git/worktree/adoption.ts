import { stageCleanWorktreeTreeUnlocked, VerificationAdoptGateError } from "../checkpoint.js";
import {
  buildCommitIdentityEnv,
  findCheckedOutWorktreeForBranch,
  persistAdoptionReceipt,
  resolveAdoptionReceiptPath,
  tryReadMatchingAdoptionReceipt,
} from "./adoption-helpers.js";
import { resolveGitCommonDirRealpath, resolveLockKey, type WorktreeContext } from "./context.js";
import { resolve } from "./platform.js";
import { assertSafeGitRefArg, normalizeBranchName, pathExists } from "./refs-and-paths.js";
import type {
  AdoptWorktreeBranchOptions,
  AdoptWorktreeBranchResult,
  GitExecOptions,
} from "./types.js";
import {
  adoptVerifiedWorktreeBranchLocked,
  validateVerifiedWorktreeAdoptionLocked,
} from "./verified-adoption.js";

const DEFAULT_LOCAL_GIT_TIMEOUT_MS = 30_000;

export async function preflightAdoptWorktreeBranch(
  ctx: WorktreeContext,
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
  const lockKey = await resolveLockKey(repoPath, options.repoId);
  const gitExecOpts: GitExecOptions = {
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs ?? DEFAULT_LOCAL_GIT_TIMEOUT_MS,
  };

  return ctx.semaphores.runExclusive(
    lockKey,
    async () => {
      const localBaseRes = await ctx.runGit(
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
        const adoptionReceiptPath = await resolveAdoptionReceiptPath(
          ctx,
          repoPath,
          adoptionId,
          gitExecOpts,
        );
        if (baseBranchExistsLocally && localBaseCommit) {
          const matchedReceipt = await tryReadMatchingAdoptionReceipt(
            ctx,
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
        await validateVerifiedWorktreeAdoptionLocked(ctx, {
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
      const checkedOutBaseEarly = await findCheckedOutWorktreeForBranch(
        ctx,
        repoPath,
        baseBranch,
        gitExecOpts,
      );
      if (checkedOutBaseEarly) {
        const earlyStatusRes = await ctx.runGit(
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
      const winnerBranchRes = await ctx.runGit(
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

export async function adoptWorktreeBranch(
  ctx: WorktreeContext,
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
  const lockKey = await resolveLockKey(repoPath, options.repoId);
  const commitMessage = (
    options.commitMessage ?? `Adopt arena winner ${winnerBranch} into ${baseBranch}`
  ).trim();

  const gitExecOpts: GitExecOptions = {
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs ?? DEFAULT_LOCAL_GIT_TIMEOUT_MS,
  };

  return ctx.semaphores.runExclusive(
    lockKey,
    async () => {
      const localBaseRes = await ctx.runGit(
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
        adoptionReceiptPath = await resolveAdoptionReceiptPath(
          ctx,
          repoPath,
          adoptionId,
          gitExecOpts,
        );
        if (baseBranchExistsLocally && localBaseCommit) {
          const matchedReceipt = await tryReadMatchingAdoptionReceipt(
            ctx,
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
          await persistAdoptionReceipt(adoptionReceiptPath, {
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
        return adoptVerifiedWorktreeBranchLocked(ctx, {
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
        const explicitRemoteRes = await ctx.runGit(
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
          const localAncestorOfRemote = await ctx.runGit(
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
        const originRemoteRes = await ctx.runGit(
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
          const remoteRefsRes = await ctx.runGit(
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
      const checkedOutBaseEarly = await findCheckedOutWorktreeForBranch(
        ctx,
        repoPath,
        baseBranch,
        gitExecOpts,
      );
      if (checkedOutBaseEarly) {
        const earlyStatusRes = await ctx.runGit(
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

      const winnerBranchRes = await ctx.runGit(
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
          resolveGitCommonDirRealpath(ctx, repoPath),
          resolveGitCommonDirRealpath(ctx, resolvedWinnerWorktree),
        ]);
        if (winnerCommonDir !== repoCommonDir) {
          throw new Error(
            `Winner worktree ${resolvedWinnerWorktree} does not belong to repository ${repoPath}`,
          );
        }

        const winnerHeadRefRes = await ctx.runGit(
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
          const winnerTreeRes = await ctx.runGit(
            repoPath,
            ["rev-parse", `${winnerBranchCommit}^{tree}`],
            false,
            true,
            undefined,
            gitExecOpts,
          );
          if (liveSnapshot.treeSha !== winnerTreeRes.stdout.trim()) {
            const identityEnv = await buildCommitIdentityEnv(
              ctx,
              resolvedWinnerWorktree,
              gitExecOpts,
            );
            const commitTreeRes = await ctx.runGit(
              repoPath,
              ["commit-tree", liveSnapshot.treeSha, "-p", winnerBranchCommit, "-m", commitMessage],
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
        const cpCommitRes = await ctx.runGit(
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
          const cpAlreadyMerged = await ctx.runGit(
            repoPath,
            ["merge-base", "--is-ancestor", cpCommit, winnerBranchCommit],
            true,
            true,
            undefined,
            gitExecOpts,
          );
          if (cpAlreadyMerged.exitCode !== 0) {
            const [cpTreeRes, winnerTreeRes] = await Promise.all([
              ctx.runGit(
                repoPath,
                ["rev-parse", `${cpCommit}^{tree}`],
                false,
                true,
                undefined,
                gitExecOpts,
              ),
              ctx.runGit(
                repoPath,
                ["rev-parse", `${winnerBranchCommit}^{tree}`],
                false,
                true,
                undefined,
                gitExecOpts,
              ),
            ]);
            if (cpTreeRes.stdout.trim() !== winnerTreeRes.stdout.trim()) {
              const cpParentRes = await ctx.runGit(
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
                const identityEnv = await buildCommitIdentityEnv(ctx, repoPath, gitExecOpts);
                const commitTreeRes = await ctx.runGit(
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

      const alreadyInBase = await ctx.runGit(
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
        : await ctx.runGit(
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
        const mergeTreeRes = await ctx.runGit(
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

        const baseTreeRes = await ctx.runGit(
          repoPath,
          ["rev-parse", `${baseCommit}^{tree}`],
          false,
          true,
          undefined,
          gitExecOpts,
        );
        const baseTreeSha = baseTreeRes.stdout.trim();
        if (mergedTreeSha === baseTreeSha) {
          const baseSecondParentRes = await ctx.runGit(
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
              ctx.runGit(
                repoPath,
                ["rev-parse", `${p2Commit}^{tree}`],
                false,
                true,
                undefined,
                gitExecOpts,
              ),
              ctx.runGit(
                repoPath,
                ["rev-parse", `${sourceCommit}^{tree}`],
                false,
                true,
                undefined,
                gitExecOpts,
              ),
              ctx.runGit(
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
              ctx.runGit(
                repoPath,
                ["rev-parse", `${sourceCommit}^{tree}`],
                false,
                true,
                undefined,
                gitExecOpts,
              ),
              ctx.runGit(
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
          const identityEnv = await buildCommitIdentityEnv(ctx, repoPath, gitExecOpts);
          const mergeCommitRes = await ctx.runGit(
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

      const checkedOutBaseWorktree = await findCheckedOutWorktreeForBranch(
        ctx,
        repoPath,
        baseBranch,
        gitExecOpts,
      );

      if (checkedOutBaseWorktree) {
        const baseStatusRes = await ctx.runGit(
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
        await persistAdoptionReceipt(adoptionReceiptPath, {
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
      await ctx.runGit(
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
