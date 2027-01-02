import {
  createIsolatedGitEnv,
  parseGitUserIdentityConfig,
  resolveGitPathsFast,
} from "../checkpoint.js";
import type { WorktreeContext } from "./context.js";
import {
  createHash,
  dirname,
  join,
  mkdir,
  readFile,
  realpath,
  rename,
  resolve,
  writeFile,
} from "./platform.js";
import type { AdoptWorktreeBranchResult, GitExecOptions } from "./types.js";

export async function buildCommitIdentityEnv(
  ctx: WorktreeContext,
  cwd: string,
  execOpts?: GitExecOptions,
): Promise<NodeJS.ProcessEnv> {
  const env = createIsolatedGitEnv();
  const needsName = !env.GIT_AUTHOR_NAME || !env.GIT_COMMITTER_NAME;
  const needsEmail = !env.GIT_AUTHOR_EMAIL || !env.GIT_COMMITTER_EMAIL;
  if (!needsName && !needsEmail) {
    return env;
  }
  const cfgRes = await ctx.runGit(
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

export async function findAllCheckedOutWorktreesForBranch(
  ctx: WorktreeContext,
  repoPath: string,
  branchName: string,
  execOpts?: GitExecOptions,
): Promise<string[]> {
  const listRes = await ctx.runGit(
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

export async function findCheckedOutWorktreeForBranch(
  ctx: WorktreeContext,
  repoPath: string,
  branchName: string,
  execOpts?: GitExecOptions,
): Promise<string | null> {
  const matches = await findAllCheckedOutWorktreesForBranch(ctx, repoPath, branchName, execOpts);
  return matches[0] ?? null;
}

export async function resolveAdoptionReceiptPath(
  ctx: WorktreeContext,
  repoPath: string,
  adoptionId: string,
  gitExecOpts: GitExecOptions,
): Promise<string> {
  const fastPaths = await resolveGitPathsFast(repoPath);
  let commonDir = fastPaths?.commonDirRealpath ?? null;
  if (commonDir === null) {
    const commonDirRes = await ctx.runGit(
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

export async function tryReadMatchingAdoptionReceipt(
  ctx: WorktreeContext,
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
    const ancRes = await ctx.runGit(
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
      ...(typeof rec.verificationRunId === "string"
        ? { verificationRunId: rec.verificationRunId }
        : {}),
      mergedIntoBranch: baseBranch,
      fastForward: rec.fastForward === true,
      committedWorktreeChanges: rec.committedWorktreeChanges === true,
    };
    if (rec.status === "pending") {
      try {
        await persistAdoptionReceipt(receiptPath, {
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

export async function persistAdoptionReceipt(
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
