import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { createIsolatedGitEnv } from "./checkpoint.js";
import { GitWorktreeService } from "./worktree.js";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

it("Git 起動時に error だけが届いても履歴照合を終了する", async () => {
  const stdout = new PassThrough();
  const child = Object.assign(new ChildProcess(), { stdout });
  const failure = new Error("spawn ENOENT");
  vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => child.emit("error", failure));
    return child;
  });
  await expect(
    new GitWorktreeService().resolveInspectionRevision(".", "a".repeat(40), [], () => false),
  ).rejects.toBe(failure);
  expect(stdout.destroyed).toBe(true);
  expect(stdout.listenerCount("data")).toBe(0);
  expect(child.listenerCount("close")).toBe(0);
}, 1000);

it("セットアップ起動時に error だけが届いても両ストリームを解放する", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new ChildProcess(), { stdout, stderr });
  vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
    return child;
  });
  await expect(
    new GitWorktreeService()["runWorktreeSetupScript"](".", ".", "echo test"),
  ).resolves.toEqual({ setupOutput: "spawn ENOENT", setupExitCode: 1 });
  for (const stream of [stdout, stderr]) {
    expect(stream.destroyed).toBe(true);
    expect(stream.listenerCount("data")).toBe(0);
  }
  expect(child.listenerCount("close")).toBe(0);
}, 1000);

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

it("git_diff は baseRef と targetRef の両方で tree SHA を受け付ける", async () => {
  const repoPath = mkdtempSync(join(tmpdir(), "ap-tree-"));
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repoPath,
        encoding: "utf8",
        env: createIsolatedGitEnv(),
      }).trim();
    git("init", "-b", "main");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repoPath, "change"), "new line\n");
    git("add", "change");
    const tree = git("write-tree");
    const service = new GitWorktreeService();
    const forward = await service.getGitDiff({ repoPath, baseRef: "main", targetRef: tree });
    expect(forward.baseSha).toBe(base);
    expect(forward.targetSha).toBe(tree);
    expect(forward.diff).toContain("+new line");
    const reverse = await service.getGitDiff({ repoPath, baseRef: tree });
    expect(reverse.baseSha).toBe(tree);
    expect(reverse.diff).toContain("-new line");
    await expect(
      service.getGitDiff({ repoPath, baseRef: git("rev-parse", ":change") }),
    ).rejects.toThrow("Invalid baseRef");
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});
