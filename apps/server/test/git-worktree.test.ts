import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWorktreeBranchName,
  GitCheckpointService,
  GitWorktreeService,
  RepoSemaphorePool,
  sanitizeBranchSlug,
} from "../src/git/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempRepo(): { repoPath: string; baseCommit: string } {
  const repoPath = makeTempDir("anyprojects-wt-repo-");

  execFileSync("git", ["init", "-b", "main", repoPath]);
  execFileSync("git", ["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);

  writeFileSync(join(repoPath, "shared.txt"), "alpha\nbeta\ngamma\n");
  writeFileSync(join(repoPath, "rename-me.txt"), "line1\nline2\nline3\nline4\n");
  writeFileSync(join(repoPath, "delete-me.txt"), "obsolete\n");

  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "initial commit"]);

  const baseCommit = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  return { repoPath, baseCommit };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("GitWorktreeService", () => {
  it("sanitizes slugs and builds deterministic ap/<slug>-<shortThreadId> branch names", () => {
    expect(sanitizeBranchSlug("Fix Auth / OAuth2!!")).toBe("fix-auth-oauth2");
    expect(sanitizeBranchSlug("   ---   ")).toBe("work");
    expect(buildWorktreeBranchName("Add Diff Viewer", "thread-01JABC1234")).toBe(
      "ap/add-diff-viewer-jabc1234",
    );
  });

  it("creates isolated worktrees idempotently, disables gc.auto, and removes worktrees cleanly", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-root-");
    const semaphores = new RepoSemaphorePool();
    const service = new GitWorktreeService({ semaphores });

    const created = await service.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "thread-worker-01",
      slug: "Implement Diff Viewer!",
      baseBranch: "main",
    });

    expect(created.alreadyExisted).toBe(false);
    expect(created.baseCommit).toBe(baseCommit);
    expect(created.baseBranch).toBe("main");
    expect(created.branchName).toBe("ap/implement-diff-viewer-worker01");
    expect(created.worktreePath).toBe(join(worktreesRoot, "proj-1", "thread-worker-01"));
    expect(existsSync(join(created.worktreePath, "shared.txt"))).toBe(true);

    // Verify gc.auto=0 was configured on the repo
    const gcAuto = execFileSync("git", ["-C", repoPath, "config", "--get", "gc.auto"], {
      encoding: "utf8",
    }).trim();
    expect(gcAuto).toBe("0");

    // Calling createWorktree again for the same thread is idempotent
    const second = await service.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "thread-worker-01",
      slug: "Implement Diff Viewer!",
      baseBranch: "main",
    });
    expect(second.alreadyExisted).toBe(true);
    expect(second.worktreePath).toBe(created.worktreePath);
    expect(second.branchName).toBe(created.branchName);

    // Removing the worktree removes directory, prunes git metadata, and deletes ap/* branch
    const removed = await service.removeWorktree({
      repoPath,
      repoId: "repo-1",
      worktreePath: created.worktreePath,
      branchName: created.branchName,
      force: true,
    });
    expect(removed.removed).toBe(true);
    expect(removed.pruned).toBe(true);
    expect(removed.deletedBranch).toBe(true);
    expect(existsSync(created.worktreePath)).toBe(false);

    // Removing again is safe & idempotent
    const removedAgain = await service.removeWorktree({
      repoPath,
      repoId: "repo-1",
      worktreePath: created.worktreePath,
      branchName: created.branchName,
      force: true,
    });
    expect(removedAgain.removed).toBe(false);
    expect(removedAgain.pruned).toBe(true);
  });

  it("extracts added, modified, deleted, renamed, and binary diffs from invisible checkpoint refs without touching working tree", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    // Create uncommitted edits: modify, rename, delete, add text, add binary
    writeFileSync(join(repoPath, "shared.txt"), "alpha\nbeta-changed\ngamma\ndelta\n");
    unlinkSync(join(repoPath, "rename-me.txt"));
    writeFileSync(join(repoPath, "renamed-file.txt"), "line1\nline2\nline3\nline4\nline5\n");
    unlinkSync(join(repoPath, "delete-me.txt"));
    writeFileSync(join(repoPath, "added file.txt"), "hello world\n");
    writeFileSync(join(repoPath, "asset.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00]));

    const statusBefore = execFileSync("git", ["-C", repoPath, "status", "--porcelain"], {
      encoding: "utf8",
    });
    const indexBefore = readFileSync(join(repoPath, ".git", "index"));

    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: repoPath,
      threadId: "thread-diff",
      turnId: "turn-1",
    });

    const diff = await worktrees.extractDiff({
      repoPath,
      threadId: "thread-diff",
      baseCommit,
      headRef: cp.refName,
    });

    expect(diff.threadId).toBe("thread-diff");
    expect(diff.baseCommit).toBe(baseCommit);
    expect(diff.headRef).toBe(cp.refName);
    expect(diff.truncated).toBe(false);

    const byPath = new Map(diff.files.map((f) => [f.path, f]));

    const modified = byPath.get("shared.txt");
    expect(modified).toBeDefined();
    expect(modified?.status).toBe("modified");
    expect(modified?.additions).toBe(2);
    expect(modified?.deletions).toBe(1);
    expect(modified?.binary).toBe(false);
    expect(modified?.patch).toContain("+beta-changed");

    const renamed = byPath.get("renamed-file.txt");
    expect(renamed).toBeDefined();
    expect(renamed?.status).toBe("renamed");
    expect(renamed?.oldPath).toBe("rename-me.txt");
    expect(renamed?.additions).toBe(1);
    expect(renamed?.deletions).toBe(0);

    const deleted = byPath.get("delete-me.txt");
    expect(deleted).toBeDefined();
    expect(deleted?.status).toBe("deleted");
    expect(deleted?.deletions).toBe(1);

    const added = byPath.get("added file.txt");
    expect(added).toBeDefined();
    expect(added?.status).toBe("added");
    expect(added?.additions).toBe(1);

    const binary = byPath.get("asset.bin");
    expect(binary).toBeDefined();
    expect(binary?.status).toBe("added");
    expect(binary?.binary).toBe(true);
    expect(binary?.additions).toBe(0);
    expect(binary?.deletions).toBe(0);
    expect(binary?.patch).toContain("Binary file differs");

    // Verify extractDiff did NOT touch working tree or .git/index
    expect(
      execFileSync("git", ["-C", repoPath, "status", "--porcelain"], {
        encoding: "utf8",
      }),
    ).toBe(statusBefore);
    expect(readFileSync(join(repoPath, ".git", "index")).equals(indexBefore)).toBe(true);
  });

  it("truncates huge diffs cleanly when maxPatchBytes is exceeded", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const bigLines = Array.from({ length: 400 }, (_, i) => `line-${i}: ${"x".repeat(40)}`).join(
      "\n",
    );
    writeFileSync(join(repoPath, "huge.txt"), `${bigLines}\n`);

    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: repoPath,
      threadId: "thread-huge",
      turnId: "turn-1",
    });

    const diff = await worktrees.extractDiff({
      repoPath,
      threadId: "thread-huge",
      baseCommit,
      headRef: cp.refName,
      maxPatchBytes: 1024,
    });

    expect(diff.truncated).toBe(true);
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]?.path).toBe("huge.txt");
    expect(diff.files[0]?.patch).toContain("(diff truncated)");
    expect(Buffer.byteLength(diff.files[0]?.patch ?? "", "utf8")).toBeLessThanOrEqual(1024);
  });

  it("skips git merge-tree for disjoint worktrees and catches uncommitted-checkpoint conflicts when intersecting", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-conflicts-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);

    const observedGitCommands: string[][] = [];
    const worktrees = new GitWorktreeService({
      semaphores,
      onGitCommand: (args) => {
        observedGitCommands.push([...args]);
      },
    });

    const wtA = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-a",
      slug: "task-a",
      baseBranch: "main",
    });
    const wtB = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-b",
      slug: "task-b",
      baseBranch: "main",
    });
    const wtC = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-c",
      slug: "task-c",
      baseBranch: "main",
    });

    // Worker A edits shared.txt (uncommitted!)
    writeFileSync(join(wtA.worktreePath, "shared.txt"), "alpha\nworker-A-change\ngamma\n");
    const cpA = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtA.worktreePath,
      threadId: "worker-a",
      turnId: "turn-1",
    });

    // Worker B edits ONLY worker-b-only.txt (disjoint from A and C!)
    writeFileSync(join(wtB.worktreePath, "worker-b-only.txt"), "totally independent\n");
    const cpB = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtB.worktreePath,
      threadId: "worker-b",
      turnId: "turn-1",
    });

    // First verify disjoint pair (A, B) runs ZERO merge-tree commands
    observedGitCommands.length = 0;
    const disjointRes = await worktrees.detectAllWorktreeConflicts({
      repoPath,
      repoId: "repo-1",
      baseCommit,
      checkpoints: [
        { threadId: "worker-a", checkpointRef: cpA.refName },
        { threadId: "worker-b", checkpointRef: cpB.refName },
      ],
    });

    expect(disjointRes.evaluatedPairs).toBe(1);
    expect(disjointRes.skippedPairs).toBe(1);
    expect(disjointRes.mergeTreeCalls).toBe(0);
    expect(disjointRes.conflictsByThread["worker-a"]).toEqual([]);
    expect(disjointRes.conflictsByThread["worker-b"]).toEqual([]);
    expect(observedGitCommands.some((args) => args[0] === "merge-tree")).toBe(false);

    // Worker C edits the SAME line of shared.txt (uncommitted!) -> conflicts with A, disjoint from B
    writeFileSync(join(wtC.worktreePath, "shared.txt"), "alpha\nworker-C-change\ngamma\n");
    const cpC = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtC.worktreePath,
      threadId: "worker-c",
      turnId: "turn-1",
    });

    observedGitCommands.length = 0;
    const allRes = await worktrees.detectAllWorktreeConflicts({
      repoPath,
      repoId: "repo-1",
      baseCommit,
      checkpoints: [
        { threadId: "worker-a", checkpointRef: cpA.refName },
        { threadId: "worker-b", checkpointRef: cpB.refName },
        { threadId: "worker-c", checkpointRef: cpC.refName },
      ],
    });

    // 3 pairs total: (A,B) disjoint, (B,C) disjoint, (A,C) intersecting -> ONLY 1 merge-tree call!
    expect(allRes.evaluatedPairs).toBe(3);
    expect(allRes.skippedPairs).toBe(2);
    expect(allRes.mergeTreeCalls).toBe(1);

    const mergeTreeInvocations = observedGitCommands.filter((args) => args[0] === "merge-tree");
    expect(mergeTreeInvocations).toHaveLength(1);

    // Also verify changed-files cache avoided re-running `git diff --name-only` for A and B
    const diffNameOnlyInvocations = observedGitCommands.filter(
      (args) => args[0] === "diff" && args[1] === "--name-only",
    );
    expect(diffNameOnlyInvocations).toHaveLength(1);

    expect(allRes.conflictsByThread["worker-a"]).toEqual([
      {
        threadId: "worker-a",
        conflictingThreadId: "worker-c",
        conflictingFiles: ["shared.txt"],
      },
    ]);
    expect(allRes.conflictsByThread["worker-c"]).toEqual([
      {
        threadId: "worker-c",
        conflictingThreadId: "worker-a",
        conflictingFiles: ["shared.txt"],
      },
    ]);
    expect(allRes.conflictsByThread["worker-b"]).toEqual([]);
  });
});
