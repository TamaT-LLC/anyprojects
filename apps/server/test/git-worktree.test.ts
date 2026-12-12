import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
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
  buildDetachedReadOnlyDirName,
  buildWorktreeBranchName,
  GitCheckpointService,
  GitWorktreeService,
  RepoSemaphorePool,
  SETUP_ARTIFACTS_MARKER,
  SETUP_STATUS_MARKER,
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

  it("branches a new worktree from an invisible checkpoint ref via fromCommit without touching main checkout", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-fork-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const source = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-source-01",
      slug: "source-task",
      baseBranch: "main",
    });

    // Uncommitted edits inside source worktree captured only as an invisible checkpoint ref
    writeFileSync(join(source.worktreePath, "shared.txt"), "alpha\nfrom-checkpoint\ngamma\n");
    writeFileSync(join(source.worktreePath, "checkpoint-only.txt"), "captured in ref\n");

    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: source.worktreePath,
      threadId: "worker-source-01",
      turnId: "turn-fork-1",
    });

    const forked = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-fork-02",
      slug: "fork-from-cp",
      baseBranch: "main",
      fromCommit: cp.refName,
    });

    expect(forked.alreadyExisted).toBe(false);
    expect(forked.baseCommit).toBe(cp.commitSha);
    expect(readFileSync(join(forked.worktreePath, "shared.txt"), "utf8")).toBe(
      "alpha\nfrom-checkpoint\ngamma\n",
    );
    expect(readFileSync(join(forked.worktreePath, "checkpoint-only.txt"), "utf8")).toBe(
      "captured in ref\n",
    );

    const forkedHead = execFileSync("git", ["-C", forked.worktreePath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    expect(forkedHead).toBe(cp.commitSha);

    // Main checkout remains untouched
    expect(readFileSync(join(repoPath, "shared.txt"), "utf8")).toBe("alpha\nbeta\ngamma\n");
    expect(existsSync(join(repoPath, "checkpoint-only.txt"))).toBe(false);
  });

  it("executes worktreeSetupScript with ANYPROJECTS_WORKTREE_PATH & ANYPROJECTS_REPO_ROOT and respects bounded timeout", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-setup-");
    const worktrees = new GitWorktreeService();

    // Untracked local env template in repo root (not committed, like .env.local)
    writeFileSync(join(repoPath, ".env.example"), "API_MODE=local\nPORT=4200\n");

    const copyEnvCmd =
      process.platform === "win32"
        ? 'copy "%ANYPROJECTS_REPO_ROOT%\\.env.example" "%ANYPROJECTS_WORKTREE_PATH%\\.env" && echo env-ready'
        : 'cp "$ANYPROJECTS_REPO_ROOT/.env.example" "$ANYPROJECTS_WORKTREE_PATH/.env" && echo "env-ready"';

    const created = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-setup-01",
      slug: "setup-script",
      baseBranch: "main",
      setupScript: copyEnvCmd,
    });

    expect(created.alreadyExisted).toBe(false);
    expect(created.setupExitCode).toBe(0);
    expect(created.setupOutput).toContain("env-ready");
    expect(readFileSync(join(created.worktreePath, ".env"), "utf8")).toBe(
      "API_MODE=local\nPORT=4200\n",
    );

    // Idempotent second call skips setupScript
    const again = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-setup-01",
      slug: "setup-script",
      baseBranch: "main",
      setupScript: 'echo "should-not-run"',
    });
    expect(again.alreadyExisted).toBe(true);
    expect(again.setupExitCode).toBeUndefined();
    expect(again.setupOutput).toBeUndefined();

    // Non-zero exit returns exit code & output without throwing away the worktree
    const failedSetup = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-setup-fail",
      slug: "setup-fail",
      baseBranch: "main",
      setupScript:
        process.platform === "win32"
          ? "echo setup failed 1>&2 & exit /b 7"
          : 'echo "setup failed" >&2; exit 7',
    });
    expect(failedSetup.setupExitCode).toBe(7);
    expect(failedSetup.setupOutput).toContain("setup failed");
    expect(existsSync(failedSetup.worktreePath)).toBe(true);

    // Bounded timeout kills runaway setup script cleanly
    const timedOut = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-setup-timeout",
      slug: "setup-timeout",
      baseBranch: "main",
      setupScript: process.platform === "win32" ? "ping -n 6 127.0.0.1 >nul" : "sleep 5",
      setupTimeoutMs: 150,
    });
    expect(timedOut.setupExitCode).toBe(124);
    expect(timedOut.setupOutput).toContain("timed out");
  });

  it("adopts winning Arena branch into baseBranch (fast-forward uncommitted worktree, checkpoint merge, detached baseBranch, and conflict abort)", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-adopt-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    // 1. Fast-forward adoption committing uncommitted winner worktree changes
    const winner1 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "arena-win-01",
      slug: "arena-codex",
      baseBranch: "main",
    });
    writeFileSync(join(winner1.worktreePath, "arena-winner.txt"), "codex solution\n");

    const adopted1 = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      winnerBranch: winner1.branchName,
      worktreePath: winner1.worktreePath,
      commitMessage: "Adopt codex arena winner",
    });

    expect(adopted1.mergedIntoBranch).toBe("main");
    expect(adopted1.fastForward).toBe(true);
    expect(adopted1.committedWorktreeChanges).toBe(true);
    const mainHead1 = execFileSync("git", ["-C", repoPath, "rev-parse", "refs/heads/main"], {
      encoding: "utf8",
    }).trim();
    expect(mainHead1).toBe(adopted1.adoptedCommit);
    expect(readFileSync(join(repoPath, "arena-winner.txt"), "utf8")).toBe("codex solution\n");

    // 2. Non-FF merge from invisible winnerCheckpointRef when main has advanced concurrently
    const winner2 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "arena-win-02",
      slug: "arena-claude",
      baseBranch: "main",
    });
    writeFileSync(join(winner2.worktreePath, "claude-feature.txt"), "claude checkpoint work\n");
    const winner2Cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: winner2.worktreePath,
      threadId: "arena-win-02",
      turnId: "turn-1",
    });

    // Advance main on a disjoint file so merge is non-FF
    writeFileSync(join(repoPath, "main-concurrent.txt"), "main moved forward\n");
    execFileSync("git", ["-C", repoPath, "add", "main-concurrent.txt"]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "main concurrent change"]);

    const adopted2 = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      winnerBranch: winner2.branchName,
      winnerCheckpointRef: winner2Cp.refName,
      commitMessage: "Merge claude arena winner",
    });

    expect(adopted2.mergedIntoBranch).toBe("main");
    expect(adopted2.fastForward).toBe(false);
    expect(adopted2.committedWorktreeChanges).toBe(true);
    expect(readFileSync(join(repoPath, "claude-feature.txt"), "utf8")).toBe(
      "claude checkpoint work\n",
    );
    expect(readFileSync(join(repoPath, "main-concurrent.txt"), "utf8")).toBe(
      "main moved forward\n",
    );

    // 3. Adopt into main while repoPath is checked out on a different branch (no checkout disturbance)
    execFileSync("git", ["-C", repoPath, "checkout", "-b", "user-other-branch"]);
    const winner3 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "arena-win-03",
      slug: "arena-grok",
      baseBranch: "main",
    });
    writeFileSync(join(winner3.worktreePath, "grok-work.txt"), "grok solution\n");

    const adopted3 = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      winnerBranch: winner3.branchName,
      worktreePath: winner3.worktreePath,
      commitMessage: "Adopt grok while main not checked out",
    });

    expect(adopted3.mergedIntoBranch).toBe("main");
    expect(
      execFileSync("git", ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("user-other-branch");
    expect(
      execFileSync("git", ["-C", repoPath, "show", `${adopted3.adoptedCommit}:grok-work.txt`], {
        encoding: "utf8",
      }),
    ).toBe("grok solution\n");

    // 4. Conflict aborts cleanly leaving main checkout clean
    execFileSync("git", ["-C", repoPath, "checkout", "main"]);
    const conflicting = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "arena-conflict-04",
      slug: "arena-conflict",
      baseBranch: "main",
    });
    writeFileSync(join(conflicting.worktreePath, "shared.txt"), "alpha\nwinner-conflict\ngamma\n");
    writeFileSync(join(repoPath, "shared.txt"), "alpha\nmain-conflict\ngamma\n");
    execFileSync("git", ["-C", repoPath, "add", "shared.txt"]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "main conflicting edit"]);

    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: conflicting.branchName,
        worktreePath: conflicting.worktreePath,
        commitMessage: "Conflicting adoption",
      }),
    ).rejects.toThrow(/Failed to merge/);

    // Verify merge was aborted cleanly (no conflict markers or dirty index on main)
    expect(
      execFileSync("git", ["-C", repoPath, "status", "--porcelain"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("");
  });

  it("creates detached read-only worktrees for /btw --read-only without creating a branch", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-btw-ro-");
    const worktrees = new GitWorktreeService();

    expect(buildDetachedReadOnlyDirName("thread-btw-01JXYZ9999")).toBe(
      "btw-ro-thread-btw-01JXYZ9999",
    );
    expect(buildDetachedReadOnlyDirName("worker-a-12345678")).not.toBe(
      buildDetachedReadOnlyDirName("worker-b-12345678"),
    );

    const ro = await worktrees.createDetachedReadOnlyWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "thread-btw-01JXYZ9999",
      baseBranch: "main",
    });

    expect(ro.alreadyExisted).toBe(false);
    expect(ro.branchName).toBeNull();
    expect(ro.baseCommit).toBe(baseCommit);
    expect(ro.worktreePath).toBe(join(worktreesRoot, "proj-1", "btw-ro-thread-btw-01JXYZ9999"));
    expect(existsSync(join(ro.worktreePath, "shared.txt"))).toBe(true);

    // HEAD is detached
    expect(
      execFileSync("git", ["-C", ro.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("HEAD");

    // Idempotent second call
    const roAgain = await worktrees.createDetachedReadOnlyWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "thread-btw-01JXYZ9999",
      baseBranch: "main",
    });
    expect(roAgain.alreadyExisted).toBe(true);
    expect(roAgain.worktreePath).toBe(ro.worktreePath);
  });

  it("refuses reusing existing branch when fromCommit differs, kills setup child process tree on timeout, rejects stale checkpoint overwrite, and resolves non-ASCII paths with -z", async () => {
    const parent = makeTempDir("anyprojects-wt-hardening-");
    const repoPath = join(parent, "開発-repo");
    mkdirSync(repoPath, { recursive: true });
    execFileSync("git", ["init", "-b", "main", repoPath]);
    execFileSync("git", ["-C", repoPath, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repoPath, "config", "user.email", "test@example.com"]);
    writeFileSync(join(repoPath, "shared.txt"), "base\n", "utf8");
    execFileSync("git", ["-C", repoPath, "add", "."]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "initial"]);
    const baseCommit = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    writeFileSync(join(repoPath, "shared.txt"), "second\n", "utf8");
    execFileSync("git", ["-C", repoPath, "add", "shared.txt"]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "second"]);
    const secondCommit = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const worktreesRoot = makeTempDir("anyprojects-wt-hardening-out-");
    const worktrees = new GitWorktreeService();

    // 1. Existing branch tip mismatch against fromCommit must be rejected cleanly
    const mismatchWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h1",
      worktreesRoot,
      projectId: "proj-h",
      threadId: "th-branch-mismatch",
      slug: "mismatch",
      baseBranch: "main",
      fromCommit: baseCommit,
    });
    await worktrees.removeWorktree({
      repoPath,
      repoId: "repo-h1",
      worktreePath: mismatchWt.worktreePath,
      force: true,
    });
    await expect(
      worktrees.createWorktree({
        repoPath,
        repoId: "repo-h1",
        worktreesRoot,
        projectId: "proj-h",
        threadId: "th-branch-mismatch",
        slug: "mismatch",
        baseBranch: "main",
        fromCommit: secondCommit,
      }),
    ).rejects.toThrow(/does not match requested fromCommit/);
    expect(
      execFileSync("git", ["-C", repoPath, "rev-parse", mismatchWt.branchName], {
        encoding: "utf8",
      }).trim(),
    ).toBe(baseCommit);

    // 2. Non-ASCII repo checkout path is detected cleanly by --porcelain -z when adopting
    const asciiSafeWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h1",
      worktreesRoot,
      projectId: "proj-h",
      threadId: "th-unicode-adopt",
      slug: "unicode-adopt",
      baseBranch: "main",
      fromCommit: secondCommit,
    });
    writeFileSync(join(asciiSafeWt.worktreePath, "feature.txt"), "unicode-ok\n", "utf8");
    execFileSync("git", ["-C", asciiSafeWt.worktreePath, "add", "feature.txt"]);
    execFileSync("git", ["-C", asciiSafeWt.worktreePath, "commit", "-m", "unicode feature"]);
    const adoptedUnicode = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h1",
      baseBranch: "main",
      winnerBranch: asciiSafeWt.branchName,
      worktreePath: asciiSafeWt.worktreePath,
      commitMessage: "Adopt unicode branch",
    });
    expect(adoptedUnicode.mergedIntoBranch).toBe("main");
    expect(existsSync(join(repoPath, "feature.txt"))).toBe(true);

    // 3. Stale checkpoint must NOT overwrite newer winner commits
    const winnerWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h1",
      worktreesRoot,
      projectId: "proj-h",
      threadId: "th-stale-cp",
      slug: "stale-cp",
      baseBranch: "main",
    });
    writeFileSync(join(winnerWt.worktreePath, "old-cp.txt"), "cp\n", "utf8");
    execFileSync("git", ["-C", winnerWt.worktreePath, "add", "old-cp.txt"]);
    execFileSync("git", ["-C", winnerWt.worktreePath, "commit", "-m", "cp commit"]);
    const staleCpRef = "refs/anyprojects/checkpoints/th-stale-cp/t1";
    const cpSha = execFileSync("git", ["-C", repoPath, "rev-parse", winnerWt.branchName], {
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["-C", repoPath, "update-ref", staleCpRef, cpSha]);

    execFileSync("git", ["-C", winnerWt.worktreePath, "reset", "--hard", "HEAD~1"]);
    writeFileSync(join(winnerWt.worktreePath, "fix.txt"), "real fix\n", "utf8");
    execFileSync("git", ["-C", winnerWt.worktreePath, "add", "fix.txt"]);
    execFileSync("git", ["-C", winnerWt.worktreePath, "commit", "-m", "winner fix 1"]);
    writeFileSync(join(winnerWt.worktreePath, "fix2.txt"), "real fix 2\n", "utf8");
    execFileSync("git", ["-C", winnerWt.worktreePath, "add", "fix2.txt"]);
    execFileSync("git", ["-C", winnerWt.worktreePath, "commit", "-m", "winner fix 2"]);

    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-h1",
        baseBranch: "main",
        winnerBranch: winnerWt.branchName,
        winnerCheckpointRef: staleCpRef,
        worktreePath: winnerWt.worktreePath,
        commitMessage: "Adopt stale checkpoint",
      }),
    ).rejects.toThrow(/newer commits past checkpoint/);

    // 4. Setup script timeout terminates child process tree before resolving setupExitCode 124
    if (process.platform !== "win32") {
      const pidPath = join(worktreesRoot, "late-child.pid");
      const timeoutWt = await worktrees.createWorktree({
        repoPath,
        repoId: "repo-h1",
        worktreesRoot,
        projectId: "proj-h",
        threadId: "th-timeout-tree",
        slug: "timeout-tree",
        baseBranch: "main",
        // Redirected stdio + trapped SIGTERM child outliving /bin/sh must still be SIGKILLed before setup finishes
        setupScript: `sh -c 'trap "" TERM; sleep 30 & child=$!; echo "$$ $child" > "${pidPath}"; wait' </dev/null >/dev/null 2>&1 & wait`,
        setupTimeoutMs: 120,
      });
      expect(timeoutWt.setupExitCode).toBe(124);
      expect(existsSync(pidPath)).toBe(true);
      const recordedPids = readFileSync(pidPath, "utf8")
        .trim()
        .split(/\s+/)
        .map((v) => Number.parseInt(v, 10));
      expect(recordedPids).toHaveLength(2);
      for (const pid of recordedPids) {
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
      }

      const isPidAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
        } catch (err) {
          return (err as NodeJS.ErrnoException).code !== "ESRCH";
        }
        if (process.platform === "linux") {
          try {
            const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
              encoding: "utf8",
            }).trim();
            if (stat === "" || stat.startsWith("Z")) {
              return false;
            }
          } catch {
            return false;
          }
        }
        return true;
      };
      const deadline = Date.now() + 2_000;
      while (recordedPids.some((pid) => isPidAlive(pid)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      for (const pid of recordedPids) {
        expect(isPidAlive(pid)).toBe(false);
      }
    }
  });

  it("verifies fromCommit on existing worktree reuse, excludes setup artifacts from checkpoints/adoption, and protects baseBranch adoption", async () => {
    const { repoPath, baseCommit: commitA } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-hard2-");
    const semaphores = new RepoSemaphorePool();
    const worktrees = new GitWorktreeService({ semaphores });
    const checkpoints = new GitCheckpointService(semaphores);

    writeFileSync(join(repoPath, "commit-b.txt"), "B\n", "utf8");
    execFileSync("git", ["-C", repoPath, "add", "commit-b.txt"]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "commit B"]);
    const commitB = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["-C", repoPath, "checkout", "-q", "-B", "main", commitA]);

    // 1. Create worktree from commitA with setupScript producing unignored .env
    const envSourcePath = join(worktreesRoot, ".env.local.src");
    writeFileSync(envSourcePath, "SECRET=dev\n", "utf8");
    const envCopyScript =
      process.platform === "win32"
        ? `copy "${envSourcePath}" "%ANYPROJECTS_WORKTREE_PATH%\\.env"`
        : `cp "${envSourcePath}" "$ANYPROJECTS_WORKTREE_PATH/.env"`;
    const wtA = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h2",
      worktreesRoot,
      projectId: "proj-h2",
      threadId: "th-reuse-base",
      slug: "reuse-base",
      baseBranch: "main",
      fromCommit: commitA,
      setupScript: envCopyScript,
    });
    expect(wtA.baseCommit).toBe(commitA);
    expect(existsSync(join(wtA.worktreePath, ".env"))).toBe(true);

    // Worker creates normal source file + subsequent commit on top of commitA
    writeFileSync(join(wtA.worktreePath, "feature.ts"), "export const ok = true;\n", "utf8");
    execFileSync("git", ["-C", wtA.worktreePath, "add", "feature.ts"]);
    execFileSync("git", ["-C", wtA.worktreePath, "commit", "-m", "worker feature commit"]);

    // Reuse with SAME initial fromCommit A succeeds even with newer worker commits; different fromCommit B rejects
    const reusedSame = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h2",
      worktreesRoot,
      projectId: "proj-h2",
      threadId: "th-reuse-base",
      slug: "reuse-base",
      baseBranch: "main",
      fromCommit: commitA,
    });
    expect(reusedSame.alreadyExisted).toBe(true);
    expect(reusedSame.baseCommit).toBe(commitA);

    // Even if main advances to commitB and no fromCommit is passed, reuse returns original commitA
    execFileSync("git", ["-C", repoPath, "reset", "--hard", commitB]);
    const reusedWithoutFromCommit = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h2",
      worktreesRoot,
      projectId: "proj-h2",
      threadId: "th-reuse-base",
      slug: "reuse-base",
      baseBranch: "main",
    });
    expect(reusedWithoutFromCommit.alreadyExisted).toBe(true);
    expect(reusedWithoutFromCommit.baseCommit).toBe(commitA);
    execFileSync("git", ["-C", repoPath, "reset", "--hard", commitA]);
    await expect(
      worktrees.createWorktree({
        repoPath,
        repoId: "repo-h2",
        worktreesRoot,
        projectId: "proj-h2",
        threadId: "th-reuse-base",
        slug: "reuse-base",
        baseBranch: "main",
        fromCommit: commitB,
      }),
    ).rejects.toThrow(/does not match requested fromCommit/);

    // 2. Worker creates a second normal untracked file -> checkpoint & adopt MUST include normal file but EXCLUDE .env
    writeFileSync(join(wtA.worktreePath, "extra.ts"), "export const extra = 1;\n", "utf8");
    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-h2",
      worktreePath: wtA.worktreePath,
      threadId: "th-reuse-base",
      turnId: "turn-1",
    });
    const cpTree = execFileSync(
      "git",
      ["-C", repoPath, "ls-tree", "-r", "--name-only", cp.refName],
      {
        encoding: "utf8",
      },
    );
    expect(cpTree).toContain("extra.ts");
    expect(cpTree).not.toContain(".env");

    // 3. Winner worktree checked out on wrong branch must be rejected before commit
    execFileSync("git", ["-C", wtA.worktreePath, "checkout", "-b", "wrong-branch"]);
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-h2",
        baseBranch: "main",
        winnerBranch: wtA.branchName,
        worktreePath: wtA.worktreePath,
        commitMessage: "Adopt wrong branch",
      }),
    ).rejects.toThrow(/expected refs\/heads\//);
    execFileSync("git", ["-C", wtA.worktreePath, "checkout", wtA.branchName]);

    // 4. Clean adoption commits extra.ts + feature.ts into main and EXCLUDES unignored setup .env
    const adoptRes = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h2",
      baseBranch: "main",
      winnerBranch: wtA.branchName,
      worktreePath: wtA.worktreePath,
      commitMessage: "Adopt clean worker",
    });
    expect(adoptRes.mergedIntoBranch).toBe("main");
    const mainTree = execFileSync("git", ["-C", repoPath, "ls-tree", "-r", "--name-only", "main"], {
      encoding: "utf8",
    });
    expect(mainTree).toContain("feature.ts");
    expect(mainTree).toContain("extra.ts");
    expect(mainTree).not.toContain(".env");
  });

  it("treats setup artifact paths literally, tracks staged setup files, recovers incomplete setup preserving baselinePaths, and isolates baseBranch push updates", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-hard3-");
    const semaphores = new RepoSemaphorePool();
    const worktrees = new GitWorktreeService({ semaphores });
    const checkpoints = new GitCheckpointService(semaphores);

    // 1. Setup creates `.env-staged` (and on POSIX, glob-character untracked file `report?.txt`)
    const setupScript =
      process.platform === "win32"
        ? "echo local>.env-first && echo STAGED=1>.env-staged && git add .env-staged"
        : 'printf "local\\n" > "report?.txt" && printf "local\\n" > ".env-first" && printf "STAGED=1\\n" > ".env-staged" && git add ".env-staged"';
    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h3",
      worktreesRoot,
      projectId: "proj-h3",
      threadId: "th-lit-setup",
      slug: "lit-setup",
      baseBranch: "main",
      fromCommit: baseCommit,
      setupScript,
    });
    if (process.platform !== "win32") {
      expect(existsSync(join(wt.worktreePath, "report?.txt"))).toBe(true);
    }
    expect(existsSync(join(wt.worktreePath, ".env-first"))).toBe(true);
    expect(existsSync(join(wt.worktreePath, ".env-staged"))).toBe(true);

    // Simulate interrupted setup crash AFTER setup wrote artifacts but BEFORE SETUP_ARTIFACTS_MARKER persisted:
    // baselinePaths holds pre-setup candidates (`[]` on fresh worktree) and must stay preserved across retries.
    const wtGitDir = execFileSync("git", ["-C", wt.worktreePath, "rev-parse", "--git-dir"], {
      encoding: "utf8",
    }).trim();
    const resolvedWtGitDir =
      wtGitDir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(wtGitDir)
        ? wtGitDir
        : join(wt.worktreePath, wtGitDir);
    const setupStatusPath = join(resolvedWtGitDir, SETUP_STATUS_MARKER);
    const prevStatus = JSON.parse(readFileSync(setupStatusPath, "utf8")) as {
      completed: boolean;
    };
    expect(prevStatus.completed).toBe(true);
    rmSync(join(resolvedWtGitDir, SETUP_ARTIFACTS_MARKER), { force: true });
    writeFileSync(setupStatusPath, JSON.stringify({ completed: false, baselinePaths: [] }), "utf8");
    const setupRerunMarker = join(worktreesRoot, "setup-rerun.ok");
    const recoveredWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h3",
      worktreesRoot,
      projectId: "proj-h3",
      threadId: "th-lit-setup",
      slug: "lit-setup",
      baseBranch: "main",
      fromCommit: baseCommit,
      setupScript: `echo rerun > "${setupRerunMarker}"`,
    });
    expect(recoveredWt.alreadyExisted).toBe(true);
    expect(recoveredWt.setupExitCode).toBe(0);
    expect(existsSync(setupRerunMarker)).toBe(true);

    // 2. Worker writes `report1.txt` (matches `?` wildcard if unescaped on POSIX!) -> excluded baseline artifacts stay excluded even after crash recovery
    writeFileSync(join(wt.worktreePath, "report1.txt"), "real worker output\n", "utf8");
    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-h3",
      worktreePath: wt.worktreePath,
      threadId: "th-lit-setup",
      turnId: "turn-lit-1",
    });
    const cpTree = execFileSync(
      "git",
      ["-C", repoPath, "ls-tree", "-r", "--name-only", cp.refName],
      { encoding: "utf8" },
    );
    expect(cpTree).toContain("report1.txt");
    expect(cpTree).not.toContain(".env-first");
    expect(cpTree).not.toContain(".env-staged");
    if (process.platform !== "win32") {
      expect(cpTree).not.toContain("report?.txt");
    }

    // 3. First adoption fails due to dirty main -> winner branch remains clean / retryable with same checkpointRef
    writeFileSync(join(repoPath, "dirty.txt"), "temp dirty\n", "utf8");
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-h3",
        baseBranch: "main",
        winnerBranch: wt.branchName,
        winnerCheckpointRef: cp.refName,
        worktreePath: wt.worktreePath,
        commitMessage: "Adopt lit worker",
      }),
    ).rejects.toThrow(/uncommitted changes/i);
    unlinkSync(join(repoPath, "dirty.txt"));

    // Switch checked-out repo away from `main` to `feature` BEFORE retrying adoption:
    // ONLY `main` must advance to the adopted commit; `feature` must stay on baseCommit!
    execFileSync("git", ["-C", repoPath, "checkout", "-q", "-b", "feature", baseCommit]);
    const retryAdopt = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h3",
      baseBranch: "main",
      winnerBranch: wt.branchName,
      winnerCheckpointRef: cp.refName,
      worktreePath: wt.worktreePath,
      commitMessage: "Adopt lit worker retry",
    });
    expect(retryAdopt.mergedIntoBranch).toBe("main");
    expect(
      execFileSync("git", ["-C", repoPath, "rev-parse", "refs/heads/feature"], {
        encoding: "utf8",
      }).trim(),
    ).toBe(baseCommit);
    const mainTree = execFileSync("git", ["-C", repoPath, "ls-tree", "-r", "--name-only", "main"], {
      encoding: "utf8",
    });
    expect(mainTree).toContain("report1.txt");
    expect(mainTree).not.toContain(".env-first");
    expect(mainTree).not.toContain(".env-staged");
    if (process.platform !== "win32") {
      expect(mainTree).not.toContain("report?.txt");
    }

    // 4. Merge-conflict adoption failure keeps winnerBranch untouched & retryable with same winnerCheckpointRef
    const wtConflict = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h3-c",
      worktreesRoot,
      projectId: "proj-h3",
      threadId: "th-conflict-retry",
      slug: "conflict-retry",
      baseBranch: "main",
      fromCommit: baseCommit,
    });
    writeFileSync(join(wtConflict.worktreePath, "shared.txt"), "worker-version\n", "utf8");
    const cpConflict = await checkpoints.createCheckpoint({
      repoId: "repo-h3-c",
      worktreePath: wtConflict.worktreePath,
      threadId: "th-conflict-retry",
      turnId: "turn-conflict-1",
    });
    const winnerHeadBefore = execFileSync(
      "git",
      ["-C", repoPath, "rev-parse", `refs/heads/${wtConflict.branchName}`],
      { encoding: "utf8" },
    ).trim();

    // Advance main with a conflicting change on shared.txt
    execFileSync("git", ["-C", repoPath, "checkout", "-q", "main"]);
    const preConflictMain = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    writeFileSync(join(repoPath, "shared.txt"), "main-conflicting-version\n", "utf8");
    execFileSync("git", ["-C", repoPath, "add", "shared.txt"]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "main conflict commit"]);

    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-h3-c",
        baseBranch: "main",
        winnerBranch: wtConflict.branchName,
        winnerCheckpointRef: cpConflict.refName,
        worktreePath: wtConflict.worktreePath,
        commitMessage: "Adopt conflicting winner",
      }),
    ).rejects.toThrow();

    // winnerBranch must NOT have been mutated with an unmerged/re-indexed commit!
    expect(
      execFileSync("git", ["-C", repoPath, "rev-parse", `refs/heads/${wtConflict.branchName}`], {
        encoding: "utf8",
      }).trim(),
    ).toBe(winnerHeadBefore);

    // Reset main back to preConflictMain and retry with the EXACT SAME winnerCheckpointRef
    execFileSync("git", ["-C", repoPath, "reset", "--hard", preConflictMain]);
    const conflictRetryOk = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h3-c",
      baseBranch: "main",
      winnerBranch: wtConflict.branchName,
      winnerCheckpointRef: cpConflict.refName,
      worktreePath: wtConflict.worktreePath,
      commitMessage: "Adopt winner after conflict resolved",
    });
    expect(conflictRetryOk.mergedIntoBranch).toBe("main");
    expect(readFileSync(join(repoPath, "shared.txt"), "utf8")).toBe("worker-version\n");

    // 5. Repeating adoptWorktreeBranch after main already landed the adopted commit is a no-op (no duplicate merge commit)
    const revCountBeforeRepeat = execFileSync(
      "git",
      ["-C", repoPath, "rev-list", "--count", "main"],
      {
        encoding: "utf8",
      },
    ).trim();
    const repeatedAdopt = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h3-c",
      baseBranch: "main",
      winnerBranch: wtConflict.branchName,
      winnerCheckpointRef: cpConflict.refName,
      worktreePath: wtConflict.worktreePath,
      commitMessage: "Adopt winner repeat should be idempotent",
    });
    expect(repeatedAdopt.adoptedCommit).toBe(conflictRetryOk.adoptedCommit);
    expect(
      execFileSync("git", ["-C", repoPath, "rev-list", "--count", "main"], {
        encoding: "utf8",
      }).trim(),
    ).toBe(revCountBeforeRepeat);
  });

  it("distinguishes missing branches from failed branch deletions during removeWorktree", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-rem-branch-");
    const worktrees = new GitWorktreeService();

    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-rb",
      worktreesRoot,
      projectId: "proj-rb",
      threadId: "th-rb-1",
      slug: "rb-1",
      baseBranch: "main",
    });

    // Missing branch is a benign deletedBranch: false
    const missingRes = await worktrees.removeWorktree({
      repoPath,
      repoId: "repo-rb",
      worktreePath: wt.worktreePath,
      branchName: "ap/nonexistent-branch",
      force: true,
    });
    expect(missingRes.deletedBranch).toBe(false);

    // Checked-out branch in repoPath cannot be deleted (`git branch -D` fails) -> removeWorktree throws
    execFileSync("git", ["-C", repoPath, "checkout", "-q", wt.branchName]);
    await expect(
      worktrees.removeWorktree({
        repoPath,
        repoId: "repo-rb",
        worktreePath: join(worktreesRoot, "already-gone-path"),
        branchName: wt.branchName,
        force: true,
      }),
    ).rejects.toThrow(/Failed to delete worktree branch/);
  });
});
