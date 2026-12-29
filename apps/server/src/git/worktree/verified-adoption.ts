import { stageCleanWorktreeTreeUnlocked, VerificationAdoptGateError } from "../checkpoint.js";
import {
  buildCommitIdentityEnv,
  findAllCheckedOutWorktreesForBranch,
  persistAdoptionReceipt,
} from "./adoption-helpers.js";
import { resolveGitCommonDirRealpath, type WorktreeContext } from "./context.js";
import { resolve } from "./platform.js";
import { assertSafeGitRefArg, pathExists } from "./refs-and-paths.js";
import type {
  AdoptWorktreeBranchOptions,
  AdoptWorktreeBranchResult,
  GitExecOptions,
} from "./types.js";

export async function validateVerifiedWorktreeAdoptionLocked(
  ctx: WorktreeContext,
  params: {
    readonly options: AdoptWorktreeBranchOptions;
    readonly repoPath: string;
    readonly baseBranch: string;
    readonly winnerBranch: string;
    readonly baseBranchExistsLocally: boolean;
    readonly localBaseCommit: string | null;
    readonly gitExecOpts: GitExecOptions;
  },
): Promise<void> {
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
  const cpCommitRes = await ctx.runGit(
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
      resolveGitCommonDirRealpath(ctx, repoPath),
      resolveGitCommonDirRealpath(ctx, resolvedWorktree),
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
    const cpTreeRes = await ctx.runGit(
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
  const checkedOutBaseWorktrees = await findAllCheckedOutWorktreesForBranch(
    ctx,
    repoPath,
    baseBranch,
    gitExecOpts,
  );
  for (const baseWt of checkedOutBaseWorktrees) {
    const baseStatusRes = await ctx.runGit(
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

export async function adoptVerifiedWorktreeBranchLocked(
  ctx: WorktreeContext,
  params: {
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
  },
): Promise<AdoptWorktreeBranchResult> {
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
  const cpCommitRes = await ctx.runGit(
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
      resolveGitCommonDirRealpath(ctx, repoPath),
      resolveGitCommonDirRealpath(ctx, resolvedWorktree),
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
    const cpTreeRes = await ctx.runGit(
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
  const checkedOutBaseWorktrees = await findAllCheckedOutWorktreesForBranch(
    ctx,
    repoPath,
    baseBranch,
    gitExecOpts,
  );
  for (const baseWt of checkedOutBaseWorktrees) {
    const baseStatusRes = await ctx.runGit(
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

  const identityEnv = await buildCommitIdentityEnv(ctx, repoPath, gitExecOpts);
  const commitRes = await ctx.runGit(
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
  const committedTreeRes = await ctx.runGit(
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
    await persistAdoptionReceipt(adoptionReceiptPath, {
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
  await ctx.runGit(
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
