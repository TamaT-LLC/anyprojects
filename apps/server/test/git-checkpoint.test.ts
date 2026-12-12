import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCheckpointRefName,
  GitCheckpointService,
  RepoSemaphorePool,
} from "../src/git/index.js";

const tempDirs: string[] = [];

function createTempRepo(): { repoPath: string; baseCommit: string } {
  const repoPath = mkdtempSync(join(tmpdir(), "anyprojects-git-cp-"));
  tempDirs.push(repoPath);

  execFileSync("git", ["init", "-b", "main", repoPath]);
  execFileSync("git", ["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);

  writeFileSync(join(repoPath, "tracked.txt"), "line1\nline2\n");
  writeFileSync(join(repoPath, "to-delete.txt"), "delete me\n");
  writeFileSync(join(repoPath, "staged.txt"), "original\n");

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

describe("GitCheckpointService (Temporary GIT_INDEX_FILE)", () => {
  it("captures modified, deleted, and untracked files into refs/anyprojects/checkpoints/<threadId>/<turnId> without touching real .git/index or working tree", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const service = new GitCheckpointService();

    // User stages one change, leaves another modified unstaged, deletes a tracked file, and adds an untracked file
    writeFileSync(join(repoPath, "staged.txt"), "staged-by-user\n");
    execFileSync("git", ["-C", repoPath, "add", "staged.txt"]);
    writeFileSync(join(repoPath, "tracked.txt"), "line1\nmodified-unstaged\n");
    unlinkSync(join(repoPath, "to-delete.txt"));
    writeFileSync(join(repoPath, "brand-new.txt"), "untracked content\n");

    const indexPath = join(repoPath, ".git", "index");
    const indexBytesBefore = readFileSync(indexPath);
    const statusBefore = execFileSync("git", ["-C", repoPath, "status", "--porcelain"], {
      encoding: "utf8",
    });
    const cachedDiffBefore = execFileSync("git", ["-C", repoPath, "diff", "--cached"], {
      encoding: "utf8",
    });

    const cp = await service.createCheckpoint({
      repoId: "repo-1",
      worktreePath: repoPath,
      threadId: "thread-alpha",
      turnId: "turn-001",
    });

    expect(cp.refName).toBe("refs/anyprojects/checkpoints/thread-alpha/turn-001");
    expect(cp.parentSha).toBe(baseCommit);

    // Real .git/index and working tree MUST be byte-for-byte unchanged
    const indexBytesAfter = readFileSync(indexPath);
    expect(indexBytesAfter.equals(indexBytesBefore)).toBe(true);
    expect(
      execFileSync("git", ["-C", repoPath, "status", "--porcelain"], {
        encoding: "utf8",
      }),
    ).toBe(statusBefore);
    expect(
      execFileSync("git", ["-C", repoPath, "diff", "--cached"], {
        encoding: "utf8",
      }),
    ).toBe(cachedDiffBefore);

    // Ref is invisible to normal `git branch`, but resolves via `git show`
    const branches = execFileSync("git", ["-C", repoPath, "branch", "-a"], {
      encoding: "utf8",
    });
    expect(branches).not.toContain("checkpoints");

    expect(
      execFileSync("git", ["-C", repoPath, "show", `${cp.refName}:brand-new.txt`], {
        encoding: "utf8",
      }),
    ).toBe("untracked content\n");
    expect(
      execFileSync("git", ["-C", repoPath, "show", `${cp.refName}:tracked.txt`], {
        encoding: "utf8",
      }),
    ).toBe("line1\nmodified-unstaged\n");
    expect(
      execFileSync("git", ["-C", repoPath, "show", `${cp.refName}:staged.txt`], {
        encoding: "utf8",
      }),
    ).toBe("staged-by-user\n");

    // Deleted file is absent from the checkpoint tree
    const lsTree = execFileSync(
      "git",
      ["-C", repoPath, "ls-tree", "--name-only", cp.refName],
      { encoding: "utf8" },
    );
    expect(lsTree).not.toContain("to-delete.txt");

    // Disable auto-gc config check
    await service.disableAutoGc("repo-1", repoPath);
    expect(
      execFileSync("git", ["-C", repoPath, "config", "--get", "gc.auto"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("0");
  });

  it("serializes shared .git mutations per repoId via Semaphore(1) while allowing distinct repos in parallel", async () => {
    const pool = new RepoSemaphorePool();
    const events: string[] = [];

    const task = (repoId: string, label: string, delayMs: number) =>
      pool.runExclusive(repoId, async () => {
        events.push(`start:${label}`);
        await new Promise((r) => setTimeout(r, delayMs));
        events.push(`end:${label}`);
      });

    // Two tasks on same repo MUST not interleave
    await Promise.all([task("repo-A", "A1", 30), task("repo-A", "A2", 10)]);
    expect(events).toEqual(["start:A1", "end:A1", "start:A2", "end:A2"]);

    // Two tasks on different repos MAY overlap
    const crossEvents: string[] = [];
    await Promise.all([
      pool.runExclusive("repo-X", async () => {
        crossEvents.push("start:X");
        await new Promise((r) => setTimeout(r, 40));
        crossEvents.push("end:X");
      }),
      pool.runExclusive("repo-Y", async () => {
        await new Promise((r) => setTimeout(r, 5));
        crossEvents.push("start:Y");
        crossEvents.push("end:Y");
      }),
    ]);
    expect(crossEvents.indexOf("start:Y")).toBeLessThan(
      crossEvents.indexOf("end:X"),
    );
  });

  it("skips merge-tree when changed file sets are disjoint and detects conflicts when intersecting", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const service = new GitCheckpointService();

    // Checkpoint A modifies tracked.txt
    writeFileSync(join(repoPath, "tracked.txt"), "line1\nfrom-worker-A\n");
    const cpA = await service.createCheckpoint({
      repoId: "repo-1",
      worktreePath: repoPath,
      threadId: "worker-a",
      turnId: "t1",
    });

    // Reset working tree and create Checkpoint B modifying ONLY brand-b.txt (disjoint!)
    execFileSync("git", ["-C", repoPath, "checkout", "--", "tracked.txt"]);
    writeFileSync(join(repoPath, "brand-b.txt"), "worker B file\n");
    const cpB = await service.createCheckpoint({
      repoId: "repo-1",
      worktreePath: repoPath,
      threadId: "worker-b",
      turnId: "t1",
    });

    const disjoint = await service.detectConflict(
      "repo-1",
      repoPath,
      baseCommit,
      cpA.refName,
      cpB.refName,
    );
    expect(disjoint.hasConflict).toBe(false);
    expect(disjoint.skippedMergeTree).toBe(true);
    expect(disjoint.intersectingFiles).toEqual([]);

    // Now create Checkpoint C modifying the SAME line of tracked.txt -> real conflict!
    unlinkSync(join(repoPath, "brand-b.txt"));
    writeFileSync(join(repoPath, "tracked.txt"), "line1\nfrom-worker-C\n");
    const cpC = await service.createCheckpoint({
      repoId: "repo-1",
      worktreePath: repoPath,
      threadId: "worker-c",
      turnId: "t1",
    });

    const conflicting = await service.detectConflict(
      "repo-1",
      repoPath,
      baseCommit,
      cpA.refName,
      cpC.refName,
    );
    expect(conflicting.skippedMergeTree).toBe(false);
    expect(conflicting.hasConflict).toBe(true);
    expect(conflicting.conflictingFiles).toContain("tracked.txt");
  });

  it("cleans stale index.lock only in managed linked worktrees and rejects unsafe ref segments", async () => {
    const { repoPath } = createTempRepo();
    const service = new GitCheckpointService();
    const wtBase = mkdtempSync(join(tmpdir(), "anyprojects-wt-"));
    tempDirs.push(wtBase);
    const managedWt = join(wtBase, "worker-wt");

    execFileSync("git", [
      "-C",
      repoPath,
      "worktree",
      "add",
      "-b",
      "ap/task-1",
      managedWt,
      "main",
    ]);

    const wtGitDir = execFileSync("git", ["-C", managedWt, "rev-parse", "--git-dir"], {
      encoding: "utf8",
    }).trim();
    const wtLock = join(wtGitDir, "index.lock");
    const mainLock = join(repoPath, ".git", "index.lock");
    writeFileSync(wtLock, "stale");
    writeFileSync(mainLock, "user-active");

    const res = await service.cleanupStaleLocks({
      repoId: "repo-1",
      repoPath,
      managedWorktreePaths: [managedWt, repoPath],
    });
    expect(res.pruned).toBe(true);
    expect(existsSync(wtLock)).toBe(false);
    // Main repo lock is NOT a managed linked worktree under .git/worktrees/ so it is untouched
    expect(existsSync(mainLock)).toBe(true);

    expect(() => buildCheckpointRefName("../escape", "t1")).toThrow();
    expect(() => buildCheckpointRefName("th1", "a..b")).toThrow();
  });
});
