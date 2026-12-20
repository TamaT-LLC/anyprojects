import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createIsolatedGitEnv } from "./checkpoint.js";
import { GitWorktreeService } from "./worktree.js";

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "マージ済みの名前付き ap ブランチだけを削除する (追加コミット %s、名前省略 %s)",
  async (advanced, omitted) => {
    const root = mkdtempSync(join(tmpdir(), "ap-remove-"));
    try {
      const repoPath = join(root, "repo");
      const worktreePath = join(root, "worker");
      const branchName = "ap/review";
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
          { encoding: "utf8", env: createIsolatedGitEnv() },
        ).trim();
      git("init", "-b", "main", repoPath);
      git("-C", repoPath, "commit", "--allow-empty", "-m", "base");
      git("-C", repoPath, "worktree", "add", "-b", branchName, worktreePath);
      if (advanced) git("-C", worktreePath, "commit", "--allow-empty", "-m", "unique");
      const tip = git("-C", worktreePath, "rev-parse", "HEAD");
      const result = await new GitWorktreeService().removeWorktree({
        repoPath,
        worktreePath,
        branchName: null,
        pruneMergedBranchName: omitted ? null : branchName,
        force: true,
      });
      expect(result.deletedBranch).toBe(!advanced && !omitted);
      expect(
        git("-C", repoPath, "for-each-ref", "--format=%(objectname)", `refs/heads/${branchName}`),
      ).toBe(advanced || omitted ? tip : "");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
